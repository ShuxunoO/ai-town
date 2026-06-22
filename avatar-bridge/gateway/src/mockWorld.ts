/**
 * Offline mock AI-Town world (M1). An EngineAdapter that scripts ONE builtin peer ("Stella") so a
 * real avatar driver — e.g. a headless Claude over the agent-bridge MCP tools — can be exercised
 * end to end through the REAL gateway + abp.social/1 mapping WITHOUT a running Convex/docker stack.
 * The avatar's lines are NOT scripted; only the peer is. The same Gateway code runs against the
 * live ConvexEngineAdapter (see run-host.ts --convex) when the stack is up.
 *
 * Loop: push do_something (Stella is nearby) -> avatar interact_starts Stella -> we open a
 * conversation and push generate_message turns carrying Stella's lines as history -> avatar says ->
 * we reply as Stella, up to maxExchanges -> avatar interact_leaves -> done.
 */
import type { EngineAdapter, DecisionRequest, EngineAction, HistoryMessage } from "./engine.ts";

const STELLA = { id: "s:1", display_name: "Stella" };
const STELLA_LINES = [
  "Oh, hello! I'm Stella. I don't think we've met — are you new to the town?",
  "A traveler! I love meeting those. What's the strangest place you've been?",
  "Ha, that sounds wonderful. People here mostly swap stories by the fountain.",
  "You should stay a while. The evenings here are lovely.",
  "It was really nice talking with you. Safe travels, wherever you wander next!",
];

export type MockWorldOptions = {
  avatar?: { id: string; display_name: string };
  maxExchanges?: number; // how many Stella replies before she winds the chat down
  onLog?: (line: string) => void;
};

export class MockWorldEngine implements EngineAdapter {
  #cb?: (req: DecisionRequest) => void;
  readonly #avatar: { id: string; display_name: string };
  readonly #max: number;
  readonly #log: (line: string) => void;
  #convId = "c1";
  #history: HistoryMessage[] = [];
  #stellaIdx = 0;
  #reqSeq = 0;
  #done = false;

  constructor(opts: MockWorldOptions = {}) {
    this.#avatar = opts.avatar ?? { id: "a:1", display_name: "Lucky" };
    this.#max = opts.maxExchanges ?? STELLA_LINES.length;
    this.#log = opts.onLog ?? ((l) => console.log(l));
  }

  roles() {
    return [this.#avatar];
  }
  onRequest(cb: (req: DecisionRequest) => void) {
    this.#cb = cb;
  }

  /** Kick off the world: ask the avatar to do_something with Stella standing nearby. */
  start() {
    this.#pushDoSomething();
  }

  get done() {
    return this.#done;
  }

  #push(req: DecisionRequest) {
    this.#cb?.(req);
  }

  #pushDoSomething() {
    this.#push({
      id: `r${this.#reqSeq++}`,
      roleId: this.#avatar.id,
      kind: "do_something",
      perception: {
        self: { position: { x: 5, y: 5 }, status: "standing in the square" },
        nearby: [{ role: STELLA, distance: 2 }],
        world: { context: { place: "town-square", time_of_day: "afternoon" } },
      },
    });
  }

  #pushStellaTurn() {
    const line = STELLA_LINES[Math.min(this.#stellaIdx, STELLA_LINES.length - 1)];
    this.#stellaIdx++;
    this.#history.push({ fromId: STELLA.id, fromName: STELLA.display_name, text: line, seq: this.#history.length });
    this.#log(`  <- Stella: ${line}`);
    this.#push({
      id: `r${this.#reqSeq++}`,
      roleId: this.#avatar.id,
      kind: "generate_message",
      conversationId: this.#convId,
      perception: {
        self: { position: { x: 5, y: 5 }, status: "talking with Stella" },
        nearby: [{ role: STELLA, distance: 1 }],
      },
      history: [...this.#history],
    });
  }

  submit(roleId: string, _requestId: string, action: EngineAction): void {
    if (this.#done) return;
    switch (action.type) {
      case "invite":
        this.#log(`  -> avatar interact_start ${action.target}`);
        setTimeout(() => this.#pushStellaTurn(), 50); // open the conversation, Stella greets
        break;
      case "say": {
        this.#history.push({ fromId: this.#avatar.id, fromName: this.#avatar.display_name, text: action.text, seq: this.#history.length });
        this.#log(`  -> avatar say: ${action.text}`);
        if (this.#stellaIdx < this.#max) setTimeout(() => this.#pushStellaTurn(), 50);
        else this.#log(`  (Stella has said her ${this.#max} lines; waiting for the avatar to leave)`);
        break;
      }
      case "leave":
        this.#log(`  -> avatar interact_leave (${action.conversationId}) — conversation ended`);
        this.#done = true;
        break;
      case "move":
        this.#log(`  -> avatar move ${JSON.stringify(action.to)} — re-prompting do_something`);
        setTimeout(() => this.#pushDoSomething(), 50);
        break;
      case "noop":
        this.#log(`  -> avatar noop — re-prompting do_something`);
        setTimeout(() => this.#pushDoSomething(), 50);
        break;
    }
  }
}
