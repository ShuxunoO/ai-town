/**
 * The AI-Town engine seam (F7.2). The gateway talks to AI-Town only through this interface, so it
 * can be driven by a mock engine in tests and by a real Convex-backed adapter in production. These
 * types model AI-Town's actual decision points (Agent.tick -> agentDoSomething / agentGenerateMessage)
 * and the inputs they produce (finishDoSomething{invitee|destination} / agentSendMessage{text,leave}),
 * per ../HOST-ADAPTER.md. This file is AI-Town business logic and lives in the ai-town repo, never
 * in the protocol repo.
 */

export type Position = { x: number; y: number };

/** What the avatar is shown about its surroundings (maps to abp.social/1 `perception`). */
export type Perception = {
  self: { position: Position; status: string };
  nearby: { role: { id: string; display_name?: string }; distance: number }[];
  world?: { context?: Record<string, unknown> };
};

/** A prior utterance in the conversation, forwarded so the avatar has context. */
export type HistoryMessage = { fromId: string; fromName?: string; text: string; seq: number };

/** A point where AI-Town's engine would have called the LLM for an external agent. */
export type DecisionRequest =
  | { id: string; roleId: string; kind: "do_something"; perception: Perception }
  | { id: string; roleId: string; kind: "generate_message"; conversationId: string; perception: Perception; history?: HistoryMessage[] };

/** The avatar's decision, in AI-Town engine terms (what finishDoSomething / agentSendMessage need). */
export type EngineAction =
  | { type: "say"; conversationId: string; text: string }
  | { type: "leave"; conversationId: string }
  | { type: "invite"; target: string }
  | { type: "move"; to: Position | { targetRole: string } }
  | { type: "noop" };

export interface EngineAdapter {
  /** Drivable (externally-controlled) characters. */
  roles(): { id: string; display_name?: string }[];
  /** Register the callback the engine invokes when an external role reaches a decision point. */
  onRequest(cb: (req: DecisionRequest) => void): void;
  /** Apply the avatar's decision for a request (the real adapter calls a Convex mutation). */
  submit(roleId: string, requestId: string, action: EngineAction): void | Promise<void>;
}
