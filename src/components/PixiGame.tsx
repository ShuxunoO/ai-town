import * as PIXI from 'pixi.js';
import { useApp } from '@pixi/react';
import { Player, SelectElement } from './Player.tsx';
import { MutableRefObject, useEffect, useRef, useState } from 'react';
import { GameId } from '../../convex/aiTown/ids.ts';
import { movementSpeed } from '../../data/characters.ts';
import { COLLISION_THRESHOLD } from '../../convex/constants.ts';

/** Client-side walkability for movement prediction (mirrors convex/aiTown/movement.blockedWithPositions
 * without importing server-only modules): out-of-bounds, blocked object tiles, or too close to another player. */
function predBlocked(
  map: { width: number; height: number; objectTiles: number[][][] },
  others: { x: number; y: number }[],
  x: number,
  y: number,
): boolean {
  if (x < 0 || y < 0 || x >= map.width || y >= map.height) return true;
  const fx = Math.floor(x);
  const fy = Math.floor(y);
  for (const layer of map.objectTiles) {
    const t = layer[fx]?.[fy];
    if (t !== undefined && t !== -1) return true;
  }
  for (const o of others) {
    const ddx = o.x - x;
    const ddy = o.y - y;
    if (ddx * ddx + ddy * ddy < COLLISION_THRESHOLD * COLLISION_THRESHOLD) return true;
  }
  return false;
}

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
  /** The viewer's current client-predicted location (or null when idle) — for debugging/automation. */
  getPrediction: () => { x: number; y: number; dx: number; dy: number } | null;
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

  // Client-side prediction state for the viewer's own movement (U2 real-time control).
  const predictionRef = useRef<{ x: number; y: number; dx: number; dy: number } | null>(null);
  const heldDirRef = useRef<[number, number]>([0, 0]);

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
      getPrediction: () => predictionRef.current,
    };
    if (props.controlsRef) props.controlsRef.current = controls;
    (window as any).__aitown = controls;
    return () => {
      if ((window as any).__aitown === controls) delete (window as any).__aitown;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // U2 (keys): track the held direction (ignore OS repeat / typing) and keep the SERVER roughly in
  // sync by sending moveTo toward where we're heading — so agents and other clients see the human
  // move. The instant visual feedback comes from client-side prediction (next effect).
  useEffect(() => {
    const keyToDir: Record<string, [number, number]> = {
      ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0],
      w: [0, -1], s: [0, 1], a: [-1, 0], d: [1, 0],
    };
    const LOOKAHEAD = 6;
    const held = new Set<string>();
    const norm = (k: string) => (k.length === 1 ? k.toLowerCase() : k);
    const isTyping = () => {
      const el = document.activeElement as HTMLElement | null;
      return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable);
    };
    const recompute = () => {
      let dx = 0, dy = 0;
      for (const k of held) {
        const d = keyToDir[k];
        if (d) { dx += d[0]; dy += d[1]; }
      }
      heldDirRef.current = [Math.sign(dx), Math.sign(dy)];
    };
    const syncServer = () => {
      const pid = humanIdRef.current;
      if (!pid) return;
      const p = predictionRef.current ?? gameRef.current.world.players.get(pid)?.position;
      if (!p) return;
      const [dx, dy] = heldDirRef.current;
      const dest =
        dx === 0 && dy === 0
          ? { x: Math.round(p.x), y: Math.round(p.y) }
          : { x: Math.round(p.x) + dx * LOOKAHEAD, y: Math.round(p.y) + dy * LOOKAHEAD };
      void toastOnError(moveToRef.current({ playerId: pid, destination: dest }));
    };
    let timer: ReturnType<typeof setInterval> | null = null;
    const onDown = (e: KeyboardEvent) => {
      const k = norm(e.key);
      if (!keyToDir[k] || isTyping() || !humanIdRef.current) return;
      e.preventDefault();
      if (e.repeat) return;
      held.add(k);
      recompute();
      if (!timer) timer = setInterval(syncServer, 300);
      syncServer();
    };
    const onUp = (e: KeyboardEvent) => {
      const k = norm(e.key);
      if (!keyToDir[k]) return;
      held.delete(k);
      recompute();
      if (held.size === 0) {
        syncServer();
        if (timer) { clearInterval(timer); timer = null; }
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

  // U2 (prediction): simulate the viewer's position locally every frame for INSTANT feedback,
  // matching the engine's speed + walkability; reconcile to the authoritative server position when
  // idle. The viewer's <Player> renders from predictionRef while it is set.
  useEffect(() => {
    let raf = 0;
    let prev = performance.now();
    const step = (nowTs: number) => {
      const dt = Math.min(nowTs - prev, 50) / 1000;
      prev = nowTs;
      const pid = humanIdRef.current;
      const sp = pid ? gameRef.current.world.players.get(pid)?.position : undefined;
      const map = gameRef.current.worldMap;
      if (pid && sp && map) {
        const [dx, dy] = heldDirRef.current;
        if (dx !== 0 || dy !== 0) {
          const base = predictionRef.current ?? { x: sp.x, y: sp.y, dx, dy };
          let s = movementSpeed * dt;
          if (dx !== 0 && dy !== 0) s /= Math.SQRT2;
          const others = [...gameRef.current.world.players.values()].filter((p) => p.id !== pid).map((p) => p.position);
          let nx = base.x + dx * s;
          let ny = base.y + dy * s;
          if (dx !== 0 && predBlocked(map, others, nx, base.y)) nx = base.x;
          if (dy !== 0 && predBlocked(map, others, nx, ny)) ny = base.y;
          predictionRef.current = { x: nx, y: ny, dx, dy };
        } else if (predictionRef.current) {
          const pr = predictionRef.current;
          if (Math.hypot(pr.x - sp.x, pr.y - sp.y) < 0.08) {
            predictionRef.current = null; // reconciled — hand back to server interpolation
          } else {
            predictionRef.current = { x: pr.x + (sp.x - pr.x) * 0.25, y: pr.y + (sp.y - pr.y) * 0.25, dx: pr.dx, dy: pr.dy };
          }
        }
      }
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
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
          predictionRef={p.id === humanPlayerId ? predictionRef : undefined}
        />
      ))}
    </PixiViewport>
  );
};
export default PixiGame;
