import { ObjectType, v } from 'convex/values';
import { GameId, agentId, parseGameId } from './ids';

/** Who drives this agent's decisions: the built-in server-side LLM, or an external avatar
 * (a local AI agent) over the Agent Bridge Protocol. Defaults to 'builtin' for back-compat. */
export type AgentController = 'builtin' | 'external';

export class AgentDescription {
  agentId: GameId<'agents'>;
  identity: string;
  plan: string;
  controller: AgentController;

  constructor(serialized: SerializedAgentDescription) {
    const { agentId, identity, plan, controller } = serialized;
    this.agentId = parseGameId('agents', agentId);
    this.identity = identity;
    this.plan = plan;
    this.controller = controller ?? 'builtin';
  }

  serialize(): SerializedAgentDescription {
    const { agentId, identity, plan, controller } = this;
    return { agentId, identity, plan, controller };
  }
}

export const serializedAgentDescription = {
  agentId,
  identity: v.string(),
  plan: v.string(),
  controller: v.optional(v.union(v.literal('builtin'), v.literal('external'))),
};
export type SerializedAgentDescription = ObjectType<typeof serializedAgentDescription>;
