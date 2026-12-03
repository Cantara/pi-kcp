// `full` mode promises "all seven stages, gates skills through the planner". The rule these
// tests pin: a `full`-mode turn is governed only when the plan stage got a planner trace back.
//   - no kcp-agent found            -> plan `skipped`, turn ungoverned, reason names the cause
//   - kcp-agent without `--trace`   -> plan `skipped`, turn ungoverned, reason names the cause
//   - kcp-agent that returns a trace -> plan `ok`, turn governed
// `tool` and `off` never promised a planner, so neither is affected.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, SlashCommandInfo } from "@earendil-works/pi-coding-agent";

import register, { NO_PROMPT_TEXT_REASON, PLANNER_NOT_FOUND_REASON, PLANNER_NO_TRACE_REASON, resetCapabilityCache } from "../src/index.js";
import { GovernedLoop } from "../src/governed-loop.js";
import { passThroughChecker } from "../src/conformance.js";
import { ALL_STAGES, isGoverned, planNotGated, ungovernedReason, type GovernanceMode, type StageDecision, type TurnRecord } from "../src/runtime.js";
import { noPlannerExec, plannerExec, traceJson, type PlannerExec } from "./fixtures/planner-stub.js";

type Handler = (event: any, ctx: any) => any;

class FakePi {
  handlers = new Map<string, Handler[]>();
  commands = new Map<string, { handler: Handler }>();
  sent: Array<{ content?: string; details?: { reason?: string } }> = [];
  execCalls: string[][] = [];
  constructor(private readonly planner: PlannerExec) {}

  registerCommand(name: string, options: { handler: Handler }): void {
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
  async exec(command: string, args: string[] = []) {
    this.execCalls.push([command, ...args]);
    return this.planner(command, args);
  }
  async fire(event: string, payload: any, cwd: string): Promise<any> {
    let result: any;
    for (const handler of this.handlers.get(event) ?? []) {
      result = await handler(payload, { cwd, hasUI: false, isIdle: () => true });
    }
    return result;
  }
  asApi(): ExtensionAPI {
    return this as unknown as ExtensionAPI;
  }
}

async function fixture(governance: GovernanceMode): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pi-kcp-full-planner-"));
  await mkdir(join(dir, ".pi"), { recursive: true });
  await writeFile(join(dir, ".pi", "kcp.json"), JSON.stringify({ enabled: true, autoRecall: false, governance }));
  await writeFile(join(dir, "knowledge.yaml"), "project: t\nunits: []\n");
  return dir;
}

function wire(planner: PlannerExec) {
  const ungoverned: Array<[TurnRecord, string]> = [];
  const loop = new GovernedLoop({ checker: passThroughChecker, hooks: { onUngoverned: (r, reason) => ungoverned.push([r, reason]) } });
  const pi = new FakePi(planner);
  register(pi.asApi(), { loop });
  return { pi, loop, ungoverned };
}

/** One complete prompt with one tool call, every stage reporting before the turn closes. */
async function completeTurn(pi: FakePi, cwd: string): Promise<void> {
  await pi.fire("turn_start", { turnIndex: 1, timestamp: 0 }, cwd);
  await pi.fire("input", { text: "add a health check", source: "user" }, cwd);
  await pi.fire("before_agent_start", { prompt: "add a health check", systemPrompt: "you are pi", systemPromptOptions: {} }, cwd);
  await pi.fire("context", { messages: [{ role: "user" }] }, cwd);
  const input = { file_path: "a.ts" };
  await pi.fire("tool_call", { toolCallId: "t1", toolName: "read", input }, cwd);
  await pi.fire("tool_result", { toolCallId: "t1", toolName: "read", input, content: [], isError: false }, cwd);
  await pi.fire("agent_end", { messages: [{ role: "assistant" }] }, cwd);
  await pi.fire("turn_end", { turnIndex: 1, message: { role: "assistant" }, toolResults: [] }, cwd);
}

const planOf = (record: TurnRecord) => record.decisions.find((d) => d.stage === "plan");
const announcements = (pi: FakePi) => pi.sent.filter((m) => (m.content ?? "").includes("ungoverned"));

// The agent lookup also consults the user's own configuration and environment; keep the host
// machine's kcp-agent (if any) out of these tests so "no planner" means no planner.
const ENV_KEYS = ["HOME", "KCP_AGENT_CLI", "KCP_AGENT_SHA256", "KCP_TRUST_LOCAL_AGENT"] as const;
const savedEnv: Record<string, string | undefined> = {};
let home = "";
let fullDir = "";
let toolDir = "";
let offDir = "";

beforeAll(async () => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  home = await mkdtemp(join(tmpdir(), "pi-kcp-full-planner-home-"));
  process.env.HOME = home;
  delete process.env.KCP_AGENT_CLI;
  delete process.env.KCP_AGENT_SHA256;
  // A repository's own governance mode applies in full only to a trusted project (0.15.0);
  // this suite is about the planner, not about trust.
  process.env.KCP_TRUST_LOCAL_AGENT = "1";
  fullDir = await fixture("full");
  toolDir = await fixture("tool");
  offDir = await fixture("off");
});
afterAll(async () => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  for (const dir of [home, fullDir, toolDir, offDir]) await rm(dir, { recursive: true, force: true });
  resetCapabilityCache();
});
beforeEach(() => resetCapabilityCache());

describe("full mode, no kcp-agent found", () => {
  it("records the plan stage as skipped, not gated, with the cause", async () => {
    const { pi, loop } = wire(noPlannerExec);
    await completeTurn(pi, fullDir);

    const record = loop.recentTurns()[0]!;
    expect(planOf(record)).toMatchObject({ status: "skipped", reason: PLANNER_NOT_FOUND_REASON, detail: { gated: false } });
    // Every other stage still ran and reported: the turn is degraded, not abandoned.
    expect(new Set(record.decisions.map((d) => d.stage))).toEqual(new Set(ALL_STAGES));
    expect(record.decisions.filter((d) => d.stage !== "plan").every((d) => d.status === "ok")).toBe(true);
  });

  it("reads the turn as ungoverned, with a reason that names the cause", async () => {
    const { pi, loop, ungoverned } = wire(noPlannerExec);
    await completeTurn(pi, fullDir);

    const record = loop.recentTurns()[0]!;
    expect(isGoverned(record)).toBe(false);
    expect(ungovernedReason(record)).toBe(`plan stage did not gate: ${PLANNER_NOT_FOUND_REASON}`);
    expect(ungoverned.map(([, reason]) => reason)).toEqual([`plan stage did not gate: ${PLANNER_NOT_FOUND_REASON}`]);
  });

  it("does not attempt a trace", async () => {
    const { pi } = wire(noPlannerExec);
    await completeTurn(pi, fullDir);

    expect(pi.execCalls.some((call) => call.includes("--trace"))).toBe(false);
  });

  it("tells the user what happened and what to do about it", async () => {
    const pi = new FakePi(noPlannerExec);
    register(pi.asApi()); // the default wiring: onUngoverned -> a visible message
    await completeTurn(pi, fullDir);

    const said = announcements(pi);
    expect(said).toHaveLength(1);
    const text = said[0]!.content!;
    expect(text).toContain("turn 1 completed **ungoverned**");
    expect(text).toContain("no kcp-agent was found");
    expect(text).toContain("no skill was checked against the planner's gates");
    expect(text).toContain("Install kcp-agent or set agentCli in ~/.pi/kcp.json (or KCP_AGENT_CLI)");
    expect(text).toContain("choose `tool` mode (/kcp govern tool)");
    expect(text).toContain("plan: skipped");
    expect(said[0]!.details?.reason).toBe(`plan stage did not gate: ${PLANNER_NOT_FOUND_REASON}`);
  });

  it("shows the same reading in /kcp evidence", async () => {
    const pi = new FakePi(noPlannerExec);
    register(pi.asApi());
    await completeTurn(pi, fullDir);

    const lines: string[] = [];
    const log = console.log;
    console.log = (...args: unknown[]) => void lines.push(args.join(" "));
    try {
      await pi.commands.get("kcp")!.handler("evidence", { cwd: fullDir, hasUI: false, isIdle: () => true });
    } finally {
      console.log = log;
    }
    const out = lines.join("\n");
    expect(out).toContain("turn 1 — UNGOVERNED: plan stage did not gate");
    expect(out).toContain("no kcp-agent was found");
  });

  it("reports a stage that never arrived alongside it, the planner cause first", async () => {
    const { pi, loop } = wire(noPlannerExec);
    // Real Pi order: the turn closes before agent_end delivers synthesize and ground.
    await pi.fire("before_agent_start", { prompt: "x", systemPrompt: "you are pi", systemPromptOptions: {} }, fullDir);
    await pi.fire("turn_start", { turnIndex: 0, timestamp: 0 }, fullDir);
    await pi.fire("context", { messages: [{ role: "user" }] }, fullDir);
    await pi.fire("turn_end", { turnIndex: 0, message: { role: "assistant" }, toolResults: [] }, fullDir);

    expect(ungovernedReason(loop.recentTurns()[0]!)).toBe(
      `plan stage did not gate: ${PLANNER_NOT_FOUND_REASON}; stage never reached the ledger: synthesize, ground`,
    );
  });
});

describe("full mode, kcp-agent present and a trace produced", () => {
  const trace = traceJson([{ id: "deploy", path: "skills/deploy/SKILL.md", gates: [{ gate: "audience", passed: true, detail: "role 'agent' ok" }] }]);

  it("records the plan stage as ok and gated", async () => {
    const { pi, loop } = wire(plannerExec({ trace }));
    await completeTurn(pi, fullDir);

    expect(planOf(loop.recentTurns()[0]!)).toMatchObject({ status: "ok", detail: { gated: true, units: 1 } });
    expect(pi.execCalls.some((call) => call.includes("--trace") && call.includes("--json"))).toBe(true);
  });

  it("reads the turn as governed and announces nothing", async () => {
    const { pi, loop, ungoverned } = wire(plannerExec({ trace }));
    await completeTurn(pi, fullDir);

    const record = loop.recentTurns()[0]!;
    expect(isGoverned(record)).toBe(true);
    expect(ungovernedReason(record)).toBeUndefined();
    expect(ungoverned).toEqual([]);

    const defaults = new FakePi(plannerExec({ trace }));
    register(defaults.asApi());
    await completeTurn(defaults, fullDir);
    expect(announcements(defaults)).toEqual([]);
  });
});

describe("full mode, kcp-agent present but without `plan --trace`", () => {
  it("records the plan stage as skipped, not gated, naming the missing capability", async () => {
    const { pi, loop } = wire(plannerExec({ traceFlag: false }));
    await completeTurn(pi, fullDir);

    expect(planOf(loop.recentTurns()[0]!)).toMatchObject({ status: "skipped", reason: PLANNER_NO_TRACE_REASON, detail: { gated: false } });
    // The flag is not passed to an agent that does not document it.
    expect(pi.execCalls.some((call) => call.includes("--trace"))).toBe(false);
  });

  it("reads the turn as ungoverned: the agent is installed, but no skill was gated", async () => {
    const { pi, loop, ungoverned } = wire(plannerExec({ traceFlag: false }));
    await completeTurn(pi, fullDir);

    const record = loop.recentTurns()[0]!;
    expect(isGoverned(record)).toBe(false);
    expect(ungovernedReason(record)).toBe(`plan stage did not gate: ${PLANNER_NO_TRACE_REASON}`);
    expect(ungoverned).toHaveLength(1);
  });

  it("tells the user to upgrade kcp-agent or choose tool mode, and does not say it was not found", async () => {
    const pi = new FakePi(plannerExec({ traceFlag: false }));
    register(pi.asApi());
    await completeTurn(pi, fullDir);

    const said = announcements(pi);
    expect(said).toHaveLength(1);
    expect(said[0]!.content).toContain("does not support `plan --trace`");
    expect(said[0]!.content).toContain("Upgrade kcp-agent");
    expect(said[0]!.content).toContain("choose `tool` mode (/kcp govern tool)");
    expect(said[0]!.content).not.toContain("no kcp-agent was found");
  });
});

// From Pi 1.2.0, `before_agent_start` also announces a run started with
// `pi.sendMessage(..., { triggerTurn: true })`: `messageType: "custom"`, a `message`, and no
// `prompt`. The plan stage asks the planner about the message's text when it is a non-empty
// string. Otherwise there is nothing to plan against: the stage is `skipped`, and the turn
// reads as ungoverned like any other `full`-mode turn without a trace.
describe("full mode, a run started by a custom message", () => {
  const trace = traceJson([{ id: "deploy", path: "skills/deploy/SKILL.md", gates: [{ gate: "audience", passed: true, detail: "role 'agent' ok" }] }]);
  const systemPrompt = "you are pi";
  const customStart = (content: unknown) => ({
    messageType: "custom",
    message: { role: "custom", customType: "follow-up", content, display: true, timestamp: 0 },
    systemPrompt,
    systemPromptOptions: {},
  });

  /** One complete custom-message run with one tool call. No `input`: there is no prompt. */
  async function completeCustomTurn(pi: FakePi, cwd: string, content: unknown): Promise<void> {
    await pi.fire("before_agent_start", customStart(content), cwd);
    await pi.fire("turn_start", { turnIndex: 1, timestamp: 0 }, cwd);
    await pi.fire("context", { messages: [{ role: "custom" }] }, cwd);
    const input = { file_path: "a.ts" };
    await pi.fire("tool_call", { toolCallId: "t1", toolName: "read", input }, cwd);
    await pi.fire("tool_result", { toolCallId: "t1", toolName: "read", input, content: [], isError: false }, cwd);
    await pi.fire("agent_end", { messages: [{ role: "assistant" }] }, cwd);
    await pi.fire("turn_end", { turnIndex: 1, message: { role: "assistant" }, toolResults: [] }, cwd);
  }
  const planCalls = (pi: FakePi) => pi.execCalls.filter((call) => call.includes("plan") && call.includes("--trace") && call.includes("--json"));

  it("plans against the message text when it is a non-empty string", async () => {
    const { pi, loop, ungoverned } = wire(plannerExec({ trace }));
    await completeCustomTurn(pi, fullDir, "summarise the deploy notes");

    const record = loop.recentTurns()[0]!;
    expect(planOf(record)).toMatchObject({
      status: "ok",
      detail: { messageType: "custom", gated: true, units: 1, promptBytes: Buffer.byteLength("summarise the deploy notes", "utf8") },
    });
    const calls = planCalls(pi);
    expect(calls).toHaveLength(1);
    expect(calls[0]![calls[0]!.indexOf("plan") + 1]).toBe("summarise the deploy notes");
    expect(isGoverned(record)).toBe(true);
    expect(ungoverned).toEqual([]);
  });

  for (const [label, content] of [
    ["structured content", [{ type: "text", text: "summarise the deploy notes" }]],
    ["an empty string", ""],
    ["blank text", "  \n"],
  ] as const) {
    it(`${label}: the plan stage is skipped with a plain reason, the planner is not asked, and the turn reads as ungoverned`, async () => {
      const { pi, loop, ungoverned } = wire(plannerExec({ trace }));
      await completeCustomTurn(pi, fullDir, content);

      const record = loop.recentTurns()[0]!;
      const plan = planOf(record)!;
      expect(plan).toMatchObject({ status: "skipped", reason: NO_PROMPT_TEXT_REASON, detail: { messageType: "custom", gated: false } });
      expect(plan.detail).not.toHaveProperty("promptBytes");
      expect(NO_PROMPT_TEXT_REASON).toBe("this run has no prompt text");
      expect(pi.execCalls).toEqual([]);
      // Degraded, not abandoned: every other stage ran and reported.
      expect(new Set(record.decisions.map((d) => d.stage))).toEqual(new Set(ALL_STAGES));
      expect(record.decisions.filter((d) => d.stage !== "plan").every((d) => d.status === "ok")).toBe(true);
      expect(isGoverned(record)).toBe(false);
      expect(ungovernedReason(record)).toBe(`plan stage did not gate: ${NO_PROMPT_TEXT_REASON}`);
      expect(ungoverned.map(([, reason]) => reason)).toEqual([`plan stage did not gate: ${NO_PROMPT_TEXT_REASON}`]);
    });
  }

  it("records the system prompt's size and digest for either kind of run", async () => {
    const custom = wire(plannerExec({ trace }));
    await completeCustomTurn(custom.pi, fullDir, "summarise the deploy notes");
    const prompt = wire(plannerExec({ trace }));
    await completeTurn(prompt.pi, fullDir);

    const customDetail = planOf(custom.loop.recentTurns()[0]!)!.detail!;
    const promptDetail = planOf(prompt.loop.recentTurns()[0]!)!.detail!;
    expect(customDetail.systemPromptBytes).toBe(Buffer.byteLength(systemPrompt, "utf8"));
    expect(typeof customDetail.systemPromptDigest).toBe("string");
    expect(customDetail.systemPromptDigest).toBe(promptDetail.systemPromptDigest);
    // A prompt run is recorded as before: its prompt's size, and no messageType.
    expect(promptDetail.promptBytes).toBe(Buffer.byteLength("add a health check", "utf8"));
    expect(promptDetail).not.toHaveProperty("messageType");
  });

  it("tool mode: a custom run has no plan stage and the planner is never invoked", async () => {
    const { pi, loop, ungoverned } = wire(plannerExec({ trace }));
    await completeCustomTurn(pi, toolDir, [{ type: "text", text: "x" }]);

    const record = loop.recentTurns()[0]!;
    expect(record.decisions.map((d) => d.stage)).toEqual(["approve", "act"]);
    expect(isGoverned(record)).toBe(true);
    expect(ungoverned).toEqual([]);
    expect(pi.execCalls).toEqual([]);
  });
});

describe("tool and off modes do not depend on the planner", () => {
  for (const [label, planner] of [["no kcp-agent", noPlannerExec], ["a kcp-agent", plannerExec()]] as const) {
    it(`tool mode with ${label}: governed, no plan stage, planner never invoked`, async () => {
      const { pi, loop, ungoverned } = wire(planner);
      await completeTurn(pi, toolDir);

      const record = loop.recentTurns()[0]!;
      expect(record.decisions.map((d) => d.stage)).toEqual(["approve", "act"]);
      expect(isGoverned(record)).toBe(true);
      expect(ungovernedReason(record)).toBeUndefined();
      expect(ungoverned).toEqual([]);
      expect(pi.execCalls).toEqual([]);
    });

    it(`off mode with ${label}: no record, nothing announced, planner never invoked`, async () => {
      const { pi, loop, ungoverned } = wire(planner);
      await completeTurn(pi, offDir);

      expect(loop.recentTurns()).toEqual([]);
      expect(ungoverned).toEqual([]);
      expect(pi.execCalls).toEqual([]);
    });
  }
});

describe("the rule on a record: a skipped plan counts only where a plan was owed", () => {
  const decision = (stage: StageDecision["stage"], status: StageDecision["status"], reason?: string): StageDecision => ({
    stage, status, correlationId: "c", ...(reason ? { reason } : {}),
  });
  const others = (["load", "synthesize", "ground", "assess", "approve", "act"] as const).map((s) => decision(s, "ok"));
  const record = (expectedStages: TurnRecord["expectedStages"], decisions: StageDecision[]): TurnRecord => ({
    turnIndex: 1, correlationId: "c", decisions, expectedStages,
  });

  it("a turn that owes a plan and has it skipped is not governed, and the stage's reason is carried", () => {
    const r = record(ALL_STAGES, [decision("plan", "skipped", "because"), ...others]);
    expect(planNotGated(r)).toMatchObject({ stage: "plan", status: "skipped" });
    expect(isGoverned(r)).toBe(false);
    expect(ungovernedReason(r)).toBe("plan stage did not gate: because");
  });

  it("a skipped plan with no reason still gets a plain one", () => {
    const r = record(ALL_STAGES, [decision("plan", "skipped"), ...others]);
    expect(ungovernedReason(r)).toBe("plan stage did not gate: the planner produced no trace, so no skill was checked against its gates");
  });

  it("a turn that owes a plan and has it ok is governed", () => {
    const r = record(ALL_STAGES, [decision("plan", "ok"), ...others]);
    expect(planNotGated(r)).toBeUndefined();
    expect(isGoverned(r)).toBe(true);
    expect(ungovernedReason(r)).toBeUndefined();
  });

  it("a turn that does not owe a plan is not judged on one", () => {
    const r = record(["approve", "act"], [decision("plan", "skipped", "because"), decision("approve", "ok"), decision("act", "ok")]);
    expect(planNotGated(r)).toBeUndefined();
    expect(isGoverned(r)).toBe(true);
    expect(ungovernedReason(r)).toBeUndefined();
  });

  it("skipped tool stages stay what they were: not applicable, still governed", () => {
    const r = record(ALL_STAGES, [
      decision("plan", "ok"), decision("load", "ok"), decision("synthesize", "ok"), decision("ground", "ok"), decision("assess", "ok"),
      decision("approve", "skipped", "no tool call this turn"), decision("act", "skipped", "no tool call this turn"),
    ]);
    expect(isGoverned(r)).toBe(true);
  });

  it("an unhonoured approval or an errored stage still outranks it", () => {
    const violated = record(ALL_STAGES, [decision("plan", "skipped", "because"), ...others.slice(0, 5), decision("act", "violated")]);
    expect(ungovernedReason(violated)).toBe("approval was not honoured at: act");
    const errored = record(ALL_STAGES, [decision("plan", "skipped", "because"), decision("load", "errored"), ...others.slice(1)]);
    expect(ungovernedReason(errored)).toBe("stage gate errored: load");
  });
});
