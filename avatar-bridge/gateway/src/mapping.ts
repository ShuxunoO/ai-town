/**
 * The AI-Town <-> abp.social/1 mapping (F7.2), per ../HOST-ADAPTER.md §3. Pure, unit-testable.
 * Full delegation: the avatar decides whom to approach, where to move, what to say, and when to
 * leave — the host keeps only the mechanical execution (pathfinding, invite/typing locks).
 */
import type { HostEvent } from "@agent-bridge/host";
import type { DecisionRequest, EngineAction } from "./engine.ts";

/** allowed_actions offered at each kind of decision point. */
export const DO_SOMETHING_ACTIONS = ["interact_start", "move", "emote", "noop"];
export const MESSAGE_ACTIONS = ["say", "interact_leave"];

const TURN_DEADLINE_MS = 30_000;

/**
 * Map an AI-Town decision request to the ABP events the connector receives: a `perception`
 * snapshot, then a `turn` carrying the allowed actions for this decision point. (Prior `message`
 * events stream as the conversation happens; the avatar already has history by the time it speaks.)
 */
export function requestToEvents(req: DecisionRequest): HostEvent[] {
  const perception: HostEvent = {
    kind: "perception",
    data: {
      self: req.perception.self,
      nearby: req.perception.nearby,
      ...(req.perception.world ? { world: req.perception.world } : {}),
    },
  };
  if (req.kind === "generate_message") {
    const history: HostEvent[] = (req.history ?? []).map((m) => ({
      kind: "message",
      data: {
        from_role: { id: m.fromId, display_name: m.fromName ?? m.fromId },
        conversation_id: req.conversationId,
        content: m.text,
        seq: m.seq,
      },
    }));
    const turn: HostEvent = { kind: "turn", data: { conversation_id: req.conversationId, deadline_ms: TURN_DEADLINE_MS, allowed_actions: MESSAGE_ACTIONS } };
    return [perception, ...history, turn];
  }
  const turn: HostEvent = { kind: "turn", data: { deadline_ms: TURN_DEADLINE_MS, allowed_actions: DO_SOMETHING_ACTIONS } };
  return [perception, turn];
}

/** Map an ABP action (the avatar's decision) back to an AI-Town engine action. */
export function actionToEngine(kind: string, data: Record<string, unknown>): EngineAction {
  switch (kind) {
    case "say":
      return { type: "say", conversationId: String(data.conversation_id ?? ""), text: String(data.text ?? "") };
    case "interact_leave":
      return { type: "leave", conversationId: String(data.conversation_id ?? "") };
    case "interact_start":
      return { type: "invite", target: String(data.target_role ?? "") };
    case "move": {
      const to = (data.to ?? {}) as Record<string, unknown>;
      if (typeof to.target_role === "string") return { type: "move", to: { targetRole: to.target_role } };
      return { type: "move", to: { x: Number(to.x ?? 0), y: Number(to.y ?? 0) } };
    }
    case "emote":
    case "noop":
    default:
      // AI-Town "activity" is richer than emote; for the first slice both map to noop (HOST-ADAPTER §4).
      return { type: "noop" };
  }
}
