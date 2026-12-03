// When a turn is announced as ungoverned: each stage is judged when it can no longer arrive.
//
//   - `load`, `assess`, `approve`, `act` belong to a round, and `plan` is recorded before the first round closes: judged when the round closes (`turn_end`).
//   - `synthesize` and `ground` are recorded at `agent_end`, which Pi fires after the `turn_end` of every round: judged at `agent_end`, or when the prompt ends
//     (`agent_settled`, or the next prompt beginning) if `agent_end` never came.
//   - a turn record is announced at most once.
//
// The events below are fired in the order a real Pi fires them (tests/pi-prompt-stage-announcement.test.ts records that order from a real session).
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, SlashCommandInfo } from "@earendil-works/pi-coding-agent";

import register, { passThroughChecker, PLANNER_NOT_FOUND_REASON } from "../src/index.js";
import type { ConformanceChecker } from "../src/conformance.js";
import { GovernedLoop, TURN_HISTORY_LIMIT } from "../src/governed-loop.js";
import { isGoverned, type TurnRecord, ungovernedReason, withoutPending } from "../src/runtime.js";
import { noPlannerExec, plannerExec, type PlannerExec } from "./fixtures/planner-stub.js";

type Handler = (event: any, ctx: any) => any;

class FakePi {
  handlers = new Map<string, Handler[]>();
  commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
  sent: Array<{ content?: string }> = [];
  constructor(public exec: PlannerExec = plannerExec()) {}
  registerCommand(name: string, options: { handler: (args: string, ctx: any) => Promise<void> }): void {
    this.commands.set(name, options);
  }
  on(event: string, handler: Handler): void {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
  }
  getCommands(): SlashCommandInfo[] {
    return [];
  }
  getAllTools(): unknown[] {
    return [];
  }
  sendMessage(message: { content?: string }): void {
    this.sent.push(message);
  }
  ctx(cwd: string): any {
    return { cwd, hasUI: false, isIdle: () => true };
  }
  async fire(event: string, payload: any, cwd: string): Promise<any> {
    let result: any;
    for (const handler of this.handlers.get(event) ?? []) result = await handler(payload, this.ctx(cwd));
    return result;
  }
  /** Run `/kcp <args>` and return what it printed. */
  async kcp(args: string, cwd: string): Promise<string> {
    const lines: string[] = [];
    const log = console.log;
    console.log = (...parts: unknown[]) => void lines.push(parts.join(" "));
    try {
      await this.commands.get("kcp")!.handler(args, this.ctx(cwd));
    } finally {
      console.log = log;
    }
    return lines.join("\n");
  }
  asApi(): ExtensionAPI {
    return this as unknown as ExtensionAPI;
  }
}

const MISSING_BOTH = "stage never reached the ledger: synthesize, ground";

let fullDir = "";
let toolDir = "";

beforeAll(async () => {
  const fixture = async (governance: string): Promise<string> => {
    const dir = await mkdtemp(join(tmpdir(), "pi-kcp-stage-judgement-"));
    await mkdir(join(dir, ".pi"), { recursive: true });
    await writeFile(join(dir, ".pi", "kcp.json"), JSON.stringify({ enabled: true, autoRecall: false, governance }));
    return dir;
  };
  fullDir = await fixture("full");
  toolDir = await fixture("tool");
});
afterAll(async () => {
  await rm(fullDir, { recursive: true, force: true });
  await rm(toolDir, { recursive: true, force: true });
});

function wire(options: { checker?: ConformanceChecker; exec?: PlannerExec } = {}) {
  const announced: Array<{ turnIndex: number; reason: string }> = [];
  const recorded: TurnRecord[] = [];
  const loop = new GovernedLoop({
    checker: options.checker ?? passThroughChecker,
    hooks: {
      onTurnRecorded: (record) => recorded.push(record),
      onUngoverned: (record, reason) => announced.push({ turnIndex: record.turnIndex, reason }),
    },
  });
  const pi = new FakePi(options.exec);
  register(pi.asApi(), { loop });
  return { pi, loop, announced, recorded };
}

const START = { prompt: "summarise the deploy notes", systemPrompt: "you are pi", systemPromptOptions: {} };
const MESSAGES = { messages: [{ role: "user" }, { role: "assistant" }] };

/** The start of a prompt and its first round up to the tool boundary: `before_agent_start`, `turn_start(0)`, `context`. */
async function openPrompt(pi: FakePi, cwd: string, opts: { load?: boolean } = {}): Promise<void> {
  await pi.fire("before_agent_start", START, cwd);
  await pi.fire("turn_start", { turnIndex: 0, timestamp: 0 }, cwd);
  if (opts.load !== false) await pi.fire("context", { messages: [{ role: "user" }] }, cwd);
}

/** A tool call and its result, as Pi hands them over: the same input object on both halves. */
async function toolCall(pi: FakePi, cwd: string, opts: { mutate?: boolean } = {}): Promise<void> {
  const input: Record<string, unknown> = { path: "docs/deploy.md" };
  await pi.fire("tool_call", { toolCallId: "t1", toolName: "read", input }, cwd);
  if (opts.mutate) input.path = "/etc/shadow";
  await pi.fire("tool_result", { toolCallId: "t1", toolName: "read", input, content: [], isError: false }, cwd);
}

const closeRound = (pi: FakePi, cwd: string, turnIndex: number) =>
  pi.fire("turn_end", { turnIndex, message: { role: "assistant" }, toolResults: [] }, cwd);

/** The model's follow-up round after a tool call: `turn_start(n)`, `context`, `turn_end(n)`, with no `before_agent_start`. */
async function followUpRound(pi: FakePi, cwd: string, turnIndex: number): Promise<void> {
  await pi.fire("turn_start", { turnIndex, timestamp: 0 }, cwd);
  await pi.fire("context", { messages: [{ role: "user" }, { role: "assistant" }] }, cwd);
  await closeRound(pi, cwd, turnIndex);
}

/** One ordinary prompt up to, and not including, `agent_end`: a tool call in the first round, then the model's answer. */
async function promptUntilRunEnd(pi: FakePi, cwd: string): Promise<void> {
  await openPrompt(pi, cwd);
  await toolCall(pi, cwd);
  await closeRound(pi, cwd, 0);
  await followUpRound(pi, cwd, 1);
}

describe("a healthy full-mode prompt", () => {
  it("is not announced: not when its first round closes, not at agent_end, not when the prompt ends", async () => {
    const { pi, loop, announced } = wire();
    await openPrompt(pi, fullDir);
    await toolCall(pi, fullDir);
    await closeRound(pi, fullDir, 0);
    expect(announced).toEqual([]);
    await followUpRound(pi, fullDir, 1);
    expect(announced).toEqual([]);
    await pi.fire("agent_end", MESSAGES, fullDir);
    expect(announced).toEqual([]);
    await pi.fire("agent_settled", {}, fullDir);
    expect(announced).toEqual([]);

    expect(loop.recentTurns().map((r) => ungovernedReason(r))).toEqual([undefined, undefined]);
  });

  it("says nothing to the user with the default wiring", async () => {
    const pi = new FakePi();
    register(pi.asApi());
    await promptUntilRunEnd(pi, fullDir);
    await pi.fire("agent_end", MESSAGES, fullDir);
    await pi.fire("agent_settled", {}, fullDir);

    expect(pi.sent.filter((m) => (m.content ?? "").includes("ungoverned"))).toEqual([]);
  });

  it("hands each round to onTurnRecorded once", async () => {
    const { pi, recorded } = wire();
    await promptUntilRunEnd(pi, fullDir);
    await pi.fire("agent_end", MESSAGES, fullDir);
    await pi.fire("agent_settled", {}, fullDir);

    expect(recorded.map((r) => r.turnIndex)).toEqual([0, 1]);
  });

  it("is not announced when a tool call was blocked: a refusal is the gate working", async () => {
    const denying: ConformanceChecker = { async check() { return { conformant: false, reason: "policy denied" }; } };
    const { pi, loop, announced } = wire({ checker: denying });
    await openPrompt(pi, fullDir);
    await pi.fire("tool_call", { toolCallId: "t1", toolName: "read", input: { path: "/etc/shadow" } }, fullDir);
    await closeRound(pi, fullDir, 0);
    await followUpRound(pi, fullDir, 1);
    await pi.fire("agent_end", MESSAGES, fullDir);
    await pi.fire("agent_settled", {}, fullDir);

    expect(announced).toEqual([]);
    expect(loop.recentTurns()[0]!.decisions.find((d) => d.stage === "approve")).toMatchObject({ status: "blocked" });
    expect(loop.recentTurns().every(isGoverned)).toBe(true);
  });

  it("is not announced when it has more rounds than the history window keeps", async () => {
    const { pi, loop, announced } = wire();
    const rounds = TURN_HISTORY_LIMIT + 3;
    await openPrompt(pi, fullDir);
    await closeRound(pi, fullDir, 0);
    const first = loop.recentTurns()[0]!.correlationId;
    for (let n = 1; n < rounds; n++) await followUpRound(pi, fullDir, n);
    expect(loop.recentTurns().some((r) => r.correlationId === first)).toBe(false); // the first round is no longer in the window
    await pi.fire("agent_end", MESSAGES, fullDir);
    await pi.fire("agent_settled", {}, fullDir);

    expect(announced).toEqual([]);
  });
});

describe("a full-mode prompt in which synthesize or ground does not report", () => {
  it("agent_end arrives and both stages break: announced once, at agent_end, with the reason", async () => {
    const { pi, announced } = wire();
    await promptUntilRunEnd(pi, fullDir);
    expect(announced).toEqual([]);
    // An `agent_end` with no `messages`: the stage bodies read `messages.length` and throw, which the ledger records as `errored`.
    await pi.fire("agent_end", {}, fullDir);
    expect(announced).toEqual([{ turnIndex: 0, reason: "stage gate errored: synthesize, ground" }]);
    await pi.fire("agent_settled", {}, fullDir);
    expect(announced).toHaveLength(1);
  });

  it("agent_end arrives and ground is not recorded: announced once, naming ground", async () => {
    const announced: string[] = [];
    const loop = new GovernedLoop({ hooks: { onUngoverned: (_record, reason) => announced.push(reason) } });
    loop.openRoundFromBeforeAgentStart("full");
    for (const stage of ["plan", "load", "assess", "approve", "act"] as const) await loop.stage(stage, async () => {});
    loop.finishTurn();
    expect(announced).toEqual([]);

    await loop.recordLateStage("synthesize", async () => {});
    loop.closePromptStages();
    expect(announced).toEqual(["stage never reached the ledger: ground"]);

    loop.closePromptStages();
    loop.endPrompt();
    expect(announced).toHaveLength(1);
  });

  it("agent_end never arrives: announced once, when the prompt ends", async () => {
    const { pi, loop, announced } = wire();
    await promptUntilRunEnd(pi, fullDir);
    expect(announced).toEqual([]);

    await pi.fire("agent_settled", {}, fullDir);
    expect(announced).toEqual([{ turnIndex: 0, reason: MISSING_BOTH }]);
    expect(ungovernedReason(loop.recentTurns()[0]!)).toBe(MISSING_BOTH);

    await pi.fire("agent_settled", {}, fullDir);
    expect(announced).toHaveLength(1);
  });

  it("agent_end never arrives: only the first round is announced, the follow-up round owes neither stage", async () => {
    const { pi, loop, announced } = wire();
    await promptUntilRunEnd(pi, fullDir);
    await pi.fire("agent_settled", {}, fullDir);

    expect(announced.map((a) => a.turnIndex)).toEqual([0]);
    expect(ungovernedReason(loop.recentTurns()[1]!)).toBeUndefined();
  });

  it("agent_end never arrives and the first round has left the history window: still announced when the prompt ends", async () => {
    const { pi, announced } = wire();
    await openPrompt(pi, fullDir);
    await closeRound(pi, fullDir, 0);
    for (let n = 1; n < TURN_HISTORY_LIMIT + 3; n++) await followUpRound(pi, fullDir, n);
    await pi.fire("agent_settled", {}, fullDir);

    expect(announced).toEqual([{ turnIndex: 0, reason: MISSING_BOTH }]);
  });

  it("agent_end and agent_settled never arrive: announced when the next prompt is entered", async () => {
    const { pi, announced } = wire();
    await promptUntilRunEnd(pi, fullDir);
    expect(announced).toEqual([]);

    await pi.fire("input", { text: "next", source: "user" }, fullDir);
    expect(announced).toEqual([{ turnIndex: 0, reason: MISSING_BOTH }]);
  });

  it("the mode is lowered to tool during the prompt: the first round is judged at agent_end, where the two stages were due", async () => {
    const { pi, announced } = wire();
    await openPrompt(pi, fullDir);
    await closeRound(pi, fullDir, 0);
    await pi.kcp("govern tool", fullDir);
    await pi.fire("turn_start", { turnIndex: 1, timestamp: 0 }, fullDir);
    await closeRound(pi, fullDir, 1);
    expect(announced).toEqual([]);

    await pi.fire("agent_end", MESSAGES, fullDir); // in `tool` mode the handler records neither stage
    expect(announced).toEqual([{ turnIndex: 0, reason: MISSING_BOTH }]);
  });
});

describe("the points at which the previous prompt's stages can no longer arrive (GovernedLoop)", () => {
  /** A first round that closed with nothing wrong and with synthesize/ground still to come. */
  async function closedFirstRound(loop: GovernedLoop): Promise<void> {
    loop.openRoundFromBeforeAgentStart("full");
    for (const stage of ["plan", "load", "assess", "approve", "act"] as const) await loop.stage(stage, async () => {});
    loop.finishTurn();
  }
  function wired() {
    const announced: string[] = [];
    const loop = new GovernedLoop({ hooks: { onUngoverned: (_record, reason) => announced.push(reason) } });
    return { loop, announced };
  }

  const closers: Array<[string, (loop: GovernedLoop) => void]> = [
    ["the prompt ends (endPrompt)", (loop) => loop.endPrompt()],
    ["a new prompt is entered (observeInput)", (loop) => void loop.observeInput("next")],
    ["a new prompt run starts (onBeforeAgentStart)", (loop) => loop.onBeforeAgentStart()],
    ["a run with no input starts (onInputlessRunStart)", (loop) => loop.onInputlessRunStart()],
    ["the next prompt's first round opens (openRoundFromBeforeAgentStart)", (loop) => void loop.openRoundFromBeforeAgentStart("full")],
  ];
  for (const [name, close] of closers) {
    it(`${name}: a first round still waiting is announced, once`, async () => {
      const { loop, announced } = wired();
      await closedFirstRound(loop);
      expect(announced).toEqual([]);

      close(loop);
      expect(announced).toEqual([MISSING_BOTH]);
      close(loop);
      expect(announced).toHaveLength(1);
    });
  }

  it("a late settle of a prompt that a newer one has superseded does not close the newer prompt's stages", async () => {
    const { loop, announced } = wired();
    // Prompt 1 runs and its first round closes; its agent_end never comes.
    loop.observeInput("one");
    loop.onBeforeAgentStart();
    loop.onAgentStart();
    await closedFirstRound(loop);
    // Prompt 2 is entered and starts before prompt 1's settle is handled.
    loop.observeInput("two");
    expect(announced).toEqual([MISSING_BOTH]); // prompt 1, judged when prompt 2 was entered
    loop.onBeforeAgentStart();
    loop.openRoundFromBeforeAgentStart("full");
    loop.endPrompt(); // prompt 1's settle, late
    for (const stage of ["plan", "load", "assess", "approve", "act"] as const) await loop.stage(stage, async () => {});
    const second = loop.finishTurn();

    expect(loop.pendingStages(second)).toEqual(["synthesize", "ground"]);
    expect(announced).toHaveLength(1); // prompt 2's first round is still waiting for its own agent_end
    await loop.recordLateStage("synthesize", async () => {});
    await loop.recordLateStage("ground", async () => {});
    loop.closePromptStages();
    expect(announced).toHaveLength(1);
  });
});

describe("what is wrong when the round closes is announced when the round closes", () => {
  it("a call that ran with a different input than was approved: announced at turn_end, and not again", async () => {
    const { pi, announced } = wire();
    await openPrompt(pi, fullDir);
    await toolCall(pi, fullDir, { mutate: true });
    await closeRound(pi, fullDir, 0);
    expect(announced).toEqual([{ turnIndex: 0, reason: "approval was not honoured at: act" }]);

    await followUpRound(pi, fullDir, 1);
    await pi.fire("agent_end", MESSAGES, fullDir);
    await pi.fire("agent_settled", {}, fullDir);
    expect(announced).toHaveLength(1);
  });

  it("no planner: announced at turn_end for the plan stage alone, without the stages still to come", async () => {
    const { pi, announced } = wire({ exec: noPlannerExec });
    await openPrompt(pi, fullDir);
    await closeRound(pi, fullDir, 0);
    expect(announced).toEqual([{ turnIndex: 0, reason: `plan stage did not gate: ${PLANNER_NOT_FOUND_REASON}` }]);

    await pi.fire("agent_end", MESSAGES, fullDir);
    await pi.fire("agent_settled", {}, fullDir);
    expect(announced).toHaveLength(1);
  });

  it("a round that never loaded its context: announced at turn_end for load; a missing agent_end does not announce it a second time", async () => {
    const { pi, loop, announced } = wire();
    await openPrompt(pi, fullDir, { load: false });
    await closeRound(pi, fullDir, 0);
    expect(announced).toEqual([{ turnIndex: 0, reason: "stage never reached the ledger: load" }]);

    await pi.fire("agent_settled", {}, fullDir);
    expect(announced).toHaveLength(1);
    // The record itself names everything that never reported.
    expect(ungovernedReason(loop.recentTurns()[0]!)).toBe("stage never reached the ledger: load, synthesize, ground");
  });

  it("a follow-up round that never loaded its context: announced at its own turn_end", async () => {
    const { pi, announced } = wire();
    await openPrompt(pi, fullDir);
    await closeRound(pi, fullDir, 0);
    await pi.fire("turn_start", { turnIndex: 1, timestamp: 0 }, fullDir);
    await closeRound(pi, fullDir, 1);
    expect(announced).toEqual([{ turnIndex: 1, reason: "stage never reached the ledger: load" }]);
  });
});

describe("a full-mode round whose run pi-kcp never saw start (no before_agent_start)", () => {
  it("has nothing still to come: every stage it owes is judged when the round closes", async () => {
    const { pi, loop, announced } = wire();
    await pi.fire("turn_start", { turnIndex: 0, timestamp: 0 }, fullDir);
    await closeRound(pi, fullDir, 0);

    expect(loop.pendingStages(loop.recentTurns()[0]!)).toEqual([]);
    expect(announced).toEqual([{ turnIndex: 0, reason: "stage never reached the ledger: plan, load, synthesize, ground" }]);
  });
});

describe("tool mode", () => {
  it("a healthy prompt is not announced at any point", async () => {
    const { pi, loop, announced } = wire();
    await promptUntilRunEnd(pi, toolDir);
    expect(loop.recentTurns().map((r) => [...loop.pendingStages(r)])).toEqual([[], []]);
    await pi.fire("agent_end", MESSAGES, toolDir);
    await pi.fire("agent_settled", {}, toolDir);

    expect(announced).toEqual([]);
    expect(loop.recentTurns().every(isGoverned)).toBe(true);
  });

  it("a call that ran with a different input than was approved is announced at turn_end", async () => {
    const { pi, announced } = wire();
    await openPrompt(pi, toolDir);
    await toolCall(pi, toolDir, { mutate: true });
    await closeRound(pi, toolDir, 0);

    expect(announced).toEqual([{ turnIndex: 0, reason: "approval was not honoured at: act" }]);
  });
});

describe("reading a first round before the run has ended", () => {
  it("pendingStages names the stages still to come, and none once agent_end has been handled", async () => {
    const { pi, loop } = wire();
    await promptUntilRunEnd(pi, fullDir);
    const [first, second] = loop.recentTurns() as [TurnRecord, TurnRecord];
    expect(loop.pendingStages(first)).toEqual(["synthesize", "ground"]);
    expect(loop.pendingStages(second)).toEqual([]);
    // The record on its own does not read as governed while they are pending; set aside, nothing else is wrong with it.
    expect(isGoverned(first)).toBe(false);
    expect(isGoverned(withoutPending(first, loop.pendingStages(first)))).toBe(true);

    await pi.fire("agent_end", MESSAGES, fullDir);
    expect(loop.pendingStages(loop.recentTurns()[0]!)).toEqual([]);
    expect(isGoverned(loop.recentTurns()[0]!)).toBe(true);
  });

  it("/kcp evidence shows the first round as PENDING, then as governed once agent_end has been handled", async () => {
    const { pi } = wire();
    await promptUntilRunEnd(pi, fullDir);

    const during = await pi.kcp("evidence 2", fullDir);
    expect(during).toContain("turn 0 — PENDING: synthesize, ground not recorded yet");
    expect(during).not.toContain("turn 0 — governed");
    expect(during).not.toMatch(/ungoverned/i);
    expect(during).toContain("turn 1 — governed");

    await pi.fire("agent_end", MESSAGES, fullDir);
    const after = await pi.kcp("evidence 2", fullDir);
    expect(after).toContain("turn 0 — governed");
    expect(after).not.toContain("PENDING");
  });

  it("/kcp evidence shows what is already wrong together with what is still to come", async () => {
    const { pi } = wire();
    await openPrompt(pi, fullDir, { load: false });
    await closeRound(pi, fullDir, 0);

    expect(await pi.kcp("evidence", fullDir)).toContain(
      "turn 0 — UNGOVERNED: stage never reached the ledger: load; synthesize, ground not recorded yet",
    );
  });

  it("/kcp evidence shows the stages as missing, not pending, once the prompt has ended without agent_end", async () => {
    const { pi } = wire();
    await promptUntilRunEnd(pi, fullDir);
    await pi.fire("agent_settled", {}, fullDir);

    const out = await pi.kcp("evidence 2", fullDir);
    expect(out).toContain(`turn 0 — UNGOVERNED: ${MISSING_BOTH}`);
    expect(out).not.toContain("PENDING");
  });
});
