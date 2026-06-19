import * as PIXI from 'pixi.js';
import { useApp } from '@pixi/react';
import { Player, SelectElement } from './Player.tsx';
import { MutableRefObject, useEffect, useRef, useState } from 'react';
import { GameId } from '../../convex/aiTown/ids.ts';

/** Imperative camera/movement controls exposed to the toolbar (U1) and automation (U3). */
export type AvatarControls = {
  /** Center the camera on your (human) character. */
  locate: () => void;
  /** Center the camera on any player by id. */
  centerOn: (playerId: string) => void;
  /** Select a player (opens their details/conversation panel). */
  select: (playerId: string) => void;
  /** Move your character one step (tiles): dx/dy in {-1,0,1}. */
  moveDir: (dx: number, dy: number) => void;
};
import { PixiStaticMap } from './PixiStaticMap.tsx';
import PixiViewport from './PixiViewport.tsx';
import { Viewport } from 'pixi-viewport';
import { Id } from '../../convex/_generated/dataModel';
import { useQuery } from 'convex/react';
import { api } from '../../convex/_generated/api.js';
import { useSendInput } from '../hooks/sendInput.ts';
import { toastOnError } from '../toasts.ts';
import { DebugPath } from './DebugPath.tsx';
import { PositionIndicator } from './PositionIndicator.tsx';
import { SHOW_DEBUG_UI } from './Game.tsx';
import { ServerGame } from '../hooks/serverGame.ts';

export const PixiGame = (props: {
  worldId: Id<'worlds'>;
  engineId: Id<'engines'>;
  game: ServerGame;
  historicalTime: number | undefined;
  width: number;
  height: number;
  setSelectedElement: SelectElement;
  controlsRef?: MutableRefObject<AvatarControls | undefined>;
}) => {
  // PIXI setup.
  const pixiApp = useApp();
  const viewportRef = useRef<Viewport | undefined>();

  const humanTokenIdentifier = useQuery(api.world.userStatus, { worldId: props.worldId }) ?? null;
  const humanPlayerId = [...props.game.world.players.values()].find(
    (p) => p.human === humanTokenIdentifier,
  )?.id;

  const moveTo = useSendInput(props.engineId, 'moveTo');

  // Latest-value refs so the imperative controls + keyboard handler always read fresh state.
  const gameRef = useRef(props.game);
  gameRef.current = props.game;
  const humanIdRef = useRef(humanPlayerId);
  humanIdRef.current = humanPlayerId;
  const moveToRef = useRef(moveTo);
  moveToRef.current = moveTo;
  const setSelectedRef = useRef(props.setSelectedElement);
  setSelectedRef.current = props.setSelectedElement;

  // Interaction for clicking on the world to navigate.
  const dragStart = useRef<{ screenX: number; screenY: number } | null>(null);
  const onMapPointerDown = (e: any) => {
    // https://pixijs.download/dev/docs/PIXI.FederatedPointerEvent.html
    dragStart.current = { screenX: e.screenX, screenY: e.screenY };
  };

  const [lastDestination, setLastDestination] = useState<{
    x: number;
    y: number;
    t: number;
  } | null>(null);
  const onMapPointerUp = async (e: any) => {
    if (dragStart.current) {
      const { screenX, screenY } = dragStart.current;
      dragStart.current = null;
      const [dx, dy] = [screenX - e.screenX, screenY - e.screenY];
      const dist = Math.sqrt(dx * dx + dy * dy);
      if (dist > 10) {
        console.log(`Skipping navigation on drag event (${dist}px)`);
        return;
      }
    }
    if (!humanPlayerId) {
      return;
    }
    const viewport = viewportRef.current;
    if (!viewport) {
      return;
    }
    const gameSpacePx = viewport.toWorld(e.screenX, e.screenY);
    const tileDim = props.game.worldMap.tileDim;
    const gameSpaceTiles = {
      x: gameSpacePx.x / tileDim,
      y: gameSpacePx.y / tileDim,
    };
    setLastDestination({ t: Date.now(), ...gameSpaceTiles });
    const roundedTiles = {
      x: Math.floor(gameSpaceTiles.x),
      y: Math.floor(gameSpaceTiles.y),
    };
    console.log(`Moving to ${JSON.stringify(roundedTiles)}`);
    await toastOnError(moveTo({ playerId: humanPlayerId, destination: roundedTiles }));
  };
  const { width, height, tileDim } = props.game.worldMap;
  const players = [...props.game.world.players.values()];

  // Zoom on the user’s avatar when it is created
  useEffect(() => {
    if (!viewportRef.current || humanPlayerId === undefined) return;

    const humanPlayer = props.game.world.players.get(humanPlayerId)!;
    viewportRef.current.animate({
      position: new PIXI.Point(humanPlayer.position.x * tileDim, humanPlayer.position.y * tileDim),
      scale: 1.5,
    });
  }, [humanPlayerId]);

  // Imperative controls (U1 locate, U3 select/center, used by the keyboard handler) — registered
  // once; they read fresh state via refs. Exposed to the toolbar (controlsRef) and to automation
  // (window.__aitown).
  useEffect(() => {
    const td = props.game.worldMap.tileDim;
    const centerOn = (playerId?: string) => {
      const vp = viewportRef.current;
      const pid = (playerId ?? humanIdRef.current) as GameId<'players'> | undefined;
      if (!vp || !pid) return;
      const p = gameRef.current.world.players.get(pid);
      if (!p) return;
      vp.animate({ position: new PIXI.Point(p.position.x * td, p.position.y * td), scale: 1.5, time: 500 });
    };
    const controls: AvatarControls = {
      locate: () => centerOn(),
      centerOn: (playerId: string) => centerOn(playerId),
      select: (playerId: string) => setSelectedRef.current({ kind: 'player', id: playerId as GameId<'players'> }),
      moveDir: (dx: number, dy: number) => {
        const pid = humanIdRef.current;
        if (!pid) return;
        const p = gameRef.current.world.players.get(pid);
        if (!p) return;
        const destination = { x: Math.round(p.position.x) + dx, y: Math.round(p.position.y) + dy };
        void toastOnError(moveToRef.current({ playerId: pid, destination }));
      },
    };
    if (props.controlsRef) props.controlsRef.current = controls;
    (window as any).__aitown = controls;
    return () => {
      if ((window as any).__aitown === controls) delete (window as any).__aitown;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // U2: continuous arrow-key / WASD movement. Holding a key walks the character smoothly by
  // re-targeting a few tiles ahead (one continuous path) instead of 1 tile per press; releasing
  // stops at the current tile. OS key-repeat is ignored and typing is not intercepted. This avoids
  // the per-tile, per-step stutter that made keyboard control feel laggy.
  useEffect(() => {
    const keyToDir: Record<string, [number, number]> = {
      ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0],
      w: [0, -1], s: [0, 1], a: [-1, 0], d: [1, 0],
    };
    const LOOKAHEAD = 6; // tiles ahead to aim for, so the walk is continuous
    const held = new Set<string>();
    let timer: ReturnType<typeof setInterval> | null = null;
    let moving = false;
    const norm = (k: string) => (k.length === 1 ? k.toLowerCase() : k);
    const isTyping = () => {
      const el = document.activeElement as HTMLElement | null;
      return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable);
    };
    const combined = (): [number, number] => {
      let dx = 0, dy = 0;
      for (const k of held) {
        const d = keyToDir[k];
        if (d) { dx += d[0]; dy += d[1]; }
      }
      return [Math.sign(dx), Math.sign(dy)];
    };
    const update = () => {
      const pid = humanIdRef.current;
      if (!pid) return;
      const p = gameRef.current.world.players.get(pid);
      if (!p) return;
      const [dx, dy] = combined();
      if (dx === 0 && dy === 0) {
        if (moving) {
          moving = false;
          void toastOnError(moveToRef.current({ playerId: pid, destination: { x: Math.round(p.position.x), y: Math.round(p.position.y) } }));
        }
        return;
      }
      moving = true;
      void toastOnError(
        moveToRef.current({ playerId: pid, destination: { x: Math.round(p.position.x) + dx * LOOKAHEAD, y: Math.round(p.position.y) + dy * LOOKAHEAD } }),
      );
    };
    const onDown = (e: KeyboardEvent) => {
      const k = norm(e.key);
      if (!keyToDir[k] || isTyping() || !humanIdRef.current) return;
      e.preventDefault();
      if (e.repeat) return; // ignore OS auto-repeat; the interval keeps us moving
      held.add(k);
      if (!timer) timer = setInterval(update, 300);
      update();
    };
    const onUp = (e: KeyboardEvent) => {
      const k = norm(e.key);
      if (!keyToDir[k]) return;
      held.delete(k);
      update();
      if (held.size === 0 && timer) {
        clearInterval(timer);
        timer = null;
      }
    };
    window.addEventListener('keydown', onDown);
    window.addEventListener('keyup', onUp);
    return () => {
      window.removeEventListener('keydown', onDown);
      window.removeEventListener('keyup', onUp);
      if (timer) clearInterval(timer);
    };
  }, []);

  return (
    <PixiViewport
      app={pixiApp}
      screenWidth={props.width}
      screenHeight={props.height}
      worldWidth={width * tileDim}
      worldHeight={height * tileDim}
      viewportRef={viewportRef}
    >
      <PixiStaticMap
        map={props.game.worldMap}
        onpointerup={onMapPointerUp}
        onpointerdown={onMapPointerDown}
      />
      {players.map(
        (p) =>
          // Only show the path for the human player in non-debug mode.
          (SHOW_DEBUG_UI || p.id === humanPlayerId) && (
            <DebugPath key={`path-${p.id}`} player={p} tileDim={tileDim} />
          ),
      )}
      {lastDestination && <PositionIndicator destination={lastDestination} tileDim={tileDim} />}
      {players.map((p) => (
        <Player
          key={`player-${p.id}`}
          game={props.game}
          player={p}
          isViewer={p.id === humanPlayerId}
          onClick={props.setSelectedElement}
          historicalTime={props.historicalTime}
        />
      ))}
    </PixiViewport>
  );
};
export default PixiGame;
