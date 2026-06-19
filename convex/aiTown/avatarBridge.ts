/**
 * AI-Town side of the Avatar Bridge (F7.2b). When an `external`-controlled agent reaches a
 * decision point, runAgentOperation (agent.ts) enqueues an actionRequest here instead of calling
 * the LLM. The gateway (a Node sidecar speaking ABP, in avatar-bridge/gateway/) subscribes to
 * pending requests, drives the avatar's local agent, and posts the decision back via
 * submitExternalAction — which maps it to the SAME engine inputs the LLM path would have produced
 * (finishDoSomething / agentSendMessage), so the engine advances identically.
 */
import { v } from 'convex/values';
import { MutationCtx, QueryCtx, mutation, query } from '../_generated/server';
import { Id } from '../_generated/dataModel';
import { insertInput } from './insertInput';
import { distance } from '../util/geometry';
import { agentId, playerId } from './ids';

type AnyArgs = Record<string, any>;

function statusOf(player: AnyArgs, now: number): string {
  if (player.pathfinding) return 'walking';
  if (player.activity && player.activity.until > now) return String(player.activity.description ?? 'busy');
  return 'idle';
}

async function playerName(ctx: QueryCtx, worldId: Id<'worlds'>, playerIdStr: string): Promise<string> {
  const desc = await ctx.db
    .query('playerDescriptions')
    .withIndex('worldId', (q) => q.eq('worldId', worldId).eq('playerId', playerIdStr))
    .first();
  return desc?.name ?? playerIdStr;
}

/** Resolve an agent's controller ('builtin' default). Used by runAgentOperation to branch. */
export async function agentController(
  ctx: QueryCtx,
  worldId: Id<'worlds'>,
  agentIdStr: string,
): Promise<'builtin' | 'external'> {
  if (!agentIdStr) return 'builtin';
  const desc = await ctx.db
    .query('agentDescriptions')
    .withIndex('worldId', (q) => q.eq('worldId', worldId).eq('agentId', agentIdStr))
    .first();
  return desc?.controller === 'external' ? 'external' : 'builtin';
}

/** Enqueue a do_something decision for the gateway (perception snapshot of self + nearby free roles). */
export async function enqueueExternalDoSomething(ctx: MutationCtx, args: AnyArgs): Promise<void> {
  const now = Date.now();
  const self = { position: args.player.position, status: statusOf(args.player, now) };
  const nearby = [];
  for (const p of args.otherFreePlayers ?? []) {
    nearby.push({
      role: { id: p.id, display_name: await playerName(ctx, args.worldId, p.id) },
      distance: distance(args.player.position, p.position),
    });
  }
  await ctx.db.insert('actionRequests', {
    worldId: args.worldId,
    agentId: args.agent.id,
    playerId: args.player.id,
    operationId: args.operationId,
    kind: 'do_something',
    status: 'pending',
    context: { perception: { self, nearby } },
    createdAt: now,
  });
}

/** Enqueue a generate_message decision (the gateway fetches conversation history via listMessages). */
export async function enqueueExternalGenerateMessage(ctx: MutationCtx, args: AnyArgs): Promise<void> {
  const now = Date.now();
  await ctx.db.insert('actionRequests', {
    worldId: args.worldId,
    agentId: args.agentId,
    playerId: args.playerId,
    operationId: args.operationId,
    kind: 'generate_message',
    status: 'pending',
    context: {
      conversationId: args.conversationId,
      otherPlayerId: args.otherPlayerId,
      otherPlayerName: await playerName(ctx, args.worldId, args.otherPlayerId),
      type: args.type,
      messageUuid: args.messageUuid,
    },
    createdAt: now,
  });
}

// --- gateway-facing API ---

/** Drivable (external-controlled) roles, for the gateway's roles() / ABP roles_list. */
export const listDrivableAgents = query({
  args: { worldId: v.id('worlds') },
  handler: async (ctx, { worldId }) => {
    const world = await ctx.db.get(worldId);
    if (!world) return [];
    const descs = await ctx.db
      .query('agentDescriptions')
      .withIndex('worldId', (q) => q.eq('worldId', worldId))
      .collect();
    const out: { id: string; display_name: string }[] = [];
    for (const d of descs) {
      if (d.controller !== 'external') continue;
      const agent = world.agents.find((a) => a.id === d.agentId);
      if (!agent) continue;
      out.push({ id: d.agentId, display_name: await playerName(ctx, worldId, agent.playerId) });
    }
    return out;
  },
});

/** Pending decision requests for the gateway to handle (reactive subscription target). */
export const pendingActionRequests = query({
  args: { worldId: v.id('worlds') },
  handler: async (ctx, { worldId }) => {
    const rows = await ctx.db
      .query('actionRequests')
      .withIndex('pending', (q) => q.eq('worldId', worldId).eq('status', 'pending'))
      .collect();
    return rows
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((r) => ({ requestId: r._id, agentId: r.agentId, kind: r.kind, context: r.context }));
  },
});

/** Mark an agent's controller (external = driven by an avatar over ABP). */
export const setAgentController = mutation({
  args: {
    worldId: v.id('worlds'),
    agentId,
    controller: v.union(v.literal('builtin'), v.literal('external')),
  },
  handler: async (ctx, { worldId, agentId, controller }) => {
    const desc = await ctx.db
      .query('agentDescriptions')
      .withIndex('worldId', (q) => q.eq('worldId', worldId).eq('agentId', agentId))
      .first();
    if (!desc) throw new Error(`No agentDescription for ${agentId}`);
    await ctx.db.patch(desc._id, { controller });
    return { ok: true };
  },
});

/** Dev helper: clear queued action requests for a world (e.g. after a gateway restart). */
export const clearActionRequests = mutation({
  args: { worldId: v.id('worlds') },
  handler: async (ctx, { worldId }) => {
    const rows = await ctx.db
      .query('actionRequests')
      .withIndex('pending', (q) => q.eq('worldId', worldId).eq('status', 'pending'))
      .collect();
    for (const r of rows) await ctx.db.delete(r._id);
    return { cleared: rows.length };
  },
});

/** The gateway posts the avatar's decision; map it to the same engine inputs the LLM path produces. */
export const submitExternalAction = mutation({
  args: {
    worldId: v.id('worlds'),
    requestId: v.id('actionRequests'),
    action: v.object({
      type: v.union(
        v.literal('say'),
        v.literal('leave'),
        v.literal('invite'),
        v.literal('move'),
        v.literal('noop'),
      ),
      text: v.optional(v.string()),
      target: v.optional(v.string()),
      to: v.optional(
        v.object({ x: v.optional(v.number()), y: v.optional(v.number()), targetRole: v.optional(v.string()) }),
      ),
    }),
  },
  handler: async (ctx, { worldId, requestId, action }) => {
    const req = await ctx.db.get(requestId);
    if (!req || req.status !== 'pending') return { ok: false, reason: 'not-pending' };
    await ctx.db.patch(requestId, { status: 'done' });
    const c = req.context as AnyArgs;

    if (req.kind === 'do_something') {
      if (action.type === 'invite' && action.target) {
        await insertInput(ctx, worldId, 'finishDoSomething', {
          operationId: req.operationId,
          agentId: req.agentId as any,
          invitee: action.target as any,
        });
      } else if (action.type === 'move' && action.to && typeof action.to.x === 'number' && typeof action.to.y === 'number') {
        await insertInput(ctx, worldId, 'finishDoSomething', {
          operationId: req.operationId,
          agentId: req.agentId as any,
          destination: { x: Math.floor(action.to.x), y: Math.floor(action.to.y) },
        });
      } else {
        await insertInput(ctx, worldId, 'finishDoSomething', {
          operationId: req.operationId,
          agentId: req.agentId as any,
        });
      }
      return { ok: true };
    }

    // generate_message
    const conversationId = c.conversationId;
    if (action.type === 'say') {
      await ctx.db.insert('messages', {
        conversationId,
        author: req.playerId,
        text: action.text ?? '',
        messageUuid: c.messageUuid,
        worldId,
      });
      await insertInput(ctx, worldId, 'agentFinishSendingMessage', {
        agentId: req.agentId as any,
        conversationId,
        timestamp: Date.now(),
        operationId: req.operationId,
        leaveConversation: false,
      });
    } else {
      // leave (avatar chose interact_leave): leave without a message
      await insertInput(ctx, worldId, 'agentFinishSendingMessage', {
        agentId: req.agentId as any,
        conversationId,
        timestamp: Date.now(),
        operationId: req.operationId,
        leaveConversation: true,
      });
    }
    return { ok: true };
  },
});
