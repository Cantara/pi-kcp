// The planner's answer to `plan --trace --json` is read in one of three ways, and these tests
// pin the rule for each:
//   - a readable trace with units      -> plan `ok`, gated, each skill judged by its unit's gates
//   - a readable trace with `units: []` -> plan `ok`, gated, 0 units (a manifest with no units)
//   - output that is not a trace        -> plan `errored` with the reason, the turn reads
//                                          ungoverned, no verdict is installed, and
//                                          `gateFailurePosture` applies as for any errored stage
// "Not a trace" means: not JSON, not a JSON object, `units` missing or not an array, or a unit
// entry that cannot be read (not an object, no string `id`/`path`, no `gates` array, or a gate
// without a string `gate` and a boolean `passed`).
//
// The golden files under tests/fixtures/kcp-agent-0.22.1-trace*.json are what kcp-agent 0.22.1
// printed for `plan "<task>" --trace --json --manifest <manifest>`, byte for byte except
// `plan.manifest.source`, which is replaced by /work/knowledge.yaml.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, SlashCommandInfo } from "@earendil-works/pi-coding-agent";

import register, { resetCapabilityCache, TRACE_UNREADABLE_REASON, TraceUnreadableError } from "../src/index.js";
import { GovernedLoop } from "../src/governed-loop.js";
import { passThroughChecker } from "../src/conformance.js";
import { isGoverned, ungovernedReason, type GateFailurePosture, type TurnRecord } from "../src/runtime.js";
import { admitSkill, findTracedUnit, parseTrace } from "../src/skill-gate.js";
import type { SkillSelected } from "../src/skill-detection.js";
import { plannerExec, traceJson, type PlannerExec } from "./fixtures/planner-stub.js";

const golden = (name: string): Promise<string> => readFile(join(import.meta.dir, "fixtures", name), "utf8");

const skill = (name: string, source: "agent" | "user" = "agent"): SkillSelected => ({
  skillPath: source === "user" ? `skill:${name}` : `skills/${name}/SKILL.md`,
  skillName: name,
  source,
});

const PASS = { gate: "audience", passed: true, detail: "role 'agent' ok" };
const unit = (extra: Record<string, unknown>) => ({ id: "deploy", path: "skills/deploy/SKILL.md", outcome: "selected", gates: [PASS], ...extra });
const withUnits = (units: unknown): string => JSON.stringify({ schemaVersion: 1, kind: "trace", gateSummary: [], units });

/** Every kind of output that is not a trace, with the cause the reason must name. */
const UNREADABLE: Array<[label: string, output: string, why: RegExp]> = [
  ["empty output", "", /it is empty/],
  ["text that is not JSON", "kcp-agent: something went wrong", /it is not JSON \(it starts with "kcp-agent: something went wrong"\)/],
  ["text before the JSON", `warning: manifest is old\n${traceJson()}`, /it is not JSON \(it starts with "warning: manifest is old/],
  ["a JSON array", "[]", /it is a JSON array, not a JSON object/],
  ["JSON null", "null", /it is JSON null, not a JSON object/],
  ["a JSON string", '"trace"', /it is a JSON string, not a JSON object/],
  ["an object without units", "{}", /it has no `units`/],
  ["an object of another kind without units", JSON.stringify({ schemaVersion: 1, kind: "plan", selected: [] }), /it has no `units`/],
  ["units that is a string", withUnits("nope"), /`units` is a JSON string, not an array/],
  ["units that is an object", withUnits({ deploy: unit({}) }), /`units` is a JSON object, not an array/],
  ["units that is null", withUnits(null), /`units` is JSON null, not an array/],
  ["a unit entry that is a string", withUnits([unit({}), "deploy"]), /units\[1\] is a JSON string, not an object/],
  ["a unit entry that is null", withUnits([null]), /units\[0\] is JSON null, not an object/],
  ["a unit entry that is an array", withUnits([[unit({})]]), /units\[0\] is a JSON array, not an object/],
  ["a unit entry without id", withUnits([unit({ id: undefined })]), /units\[0\] has no string `id`/],
  ["a unit entry whose id is a number", withUnits([unit({ id: 7 })]), /units\[0\] has no string `id`/],
  ["a unit entry without path", withUnits([unit({ path: undefined })]), /units\[0\] has no string `path`/],
  ["a unit entry without gates", withUnits([unit({ gates: undefined })]), /units\[0\] has no `gates` array/],
  ["a unit entry whose gates is not an array", withUnits([unit({ gates: "audience" })]), /units\[0\] has no `gates` array/],
  ["a gate that is not an object", withUnits([unit({ gates: [PASS, "deprecated"] })]), /units\[0\]\.gates\[1\] is not a verdict/],
  ["a gate without a name", withUnits([unit({ gates: [{ passed: false }] })]), /units\[0\]\.gates\[0\] is not a verdict/],
  ["a gate whose passed is not a boolean", withUnits([unit({ gates: [{ gate: "deprecated", passed: "false" }] })]), /units\[0\]\.gates\[0\] is not a verdict/],
];

describe("parseTrace: a readable trace", () => {
  it("reads kcp-agent's own output, one unit per manifest unit, with every gate verdict", async () => {
    const units = parseTrace(await golden("kcp-agent-0.22.1-trace.json"));

    expect(units.map((u) => [u.id, u.path, u.outcome])).toEqual([
      ["deploy", "skills/deploy/SKILL.md", "selected"],
      ["old-runbook", "runbook.md", "skipped"],
    ]);
    expect(units[0]!.gates).toHaveLength(14);
    expect(units[0]!.gates.every((g) => g.passed)).toBe(true);
    expect(units[1]!.gates.at(-1)).toEqual({ gate: "deprecated", passed: false, detail: "deprecated" });
  });

  it("admits the skill whose unit passed every gate and refuses the one whose unit failed one", async () => {
    const units = parseTrace(await golden("kcp-agent-0.22.1-trace.json"));

    const deploy = admitSkill(findTracedUnit(units, skill("deploy")), skill("deploy"));
    expect(deploy).toMatchObject({ admitted: true, governed: true, reason: "passed 14 planner gate(s)", failedGates: [] });

    const old = admitSkill(findTracedUnit(units, skill("old-runbook")), skill("old-runbook"));
    expect(old).toMatchObject({ admitted: false, governed: true, failedGates: ["deprecated"] });
    expect(old.reason).toBe('skill "old-runbook" refused by the planner — deprecated: deprecated');
  });

  it("reads `units: []` as a trace with no units, from kcp-agent's own output and from a minimal object", async () => {
    expect(parseTrace(await golden("kcp-agent-0.22.1-trace-no-units.json"))).toEqual([]);
    expect(parseTrace('{"units":[]}')).toEqual([]);
    expect(parseTrace(traceJson())).toEqual([]);
  });

  // kcp-agent prints `"path": ""` for a manifest unit that declares no path. The entry is
  // readable; it names no file, so it matches a skill by id only.
  it("keeps a unit whose path is an empty string, as kcp-agent prints for a unit without one", async () => {
    const units = parseTrace(await golden("kcp-agent-0.22.1-trace-unit-without-path.json"));

    expect(units).toHaveLength(1);
    expect(units[0]).toMatchObject({ id: "nopath", path: "" });
    expect(findTracedUnit(units, skill("deploy"))).toBeUndefined();
    expect(findTracedUnit(units, skill("nopath"))?.id).toBe("nopath");
  });

  it("keeps a gate's detail only when it is a string", () => {
    const [read] = parseTrace(withUnits([unit({ gates: [{ gate: "temporal", passed: false, detail: 7 }, { gate: "audience", passed: true }] })]));
    expect(read!.gates).toEqual([{ gate: "temporal", passed: false }, { gate: "audience", passed: true }]);
  });
});

describe("parseTrace: output that is not a trace", () => {
  for (const [label, output, why] of UNREADABLE) {
    it(`throws for ${label}, naming the cause`, () => {
      let thrown: unknown;
      try {
        parseTrace(output);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(TraceUnreadableError);
      const message = (thrown as Error).message;
      expect(message.startsWith(`${TRACE_UNREADABLE_REASON}: `)).toBe(true);
      expect(message).toMatch(why);
    });
  }

  it("does not read the units before an unreadable one: one unreadable entry makes the trace unreadable", () => {
    const refusing = unit({ gates: [{ gate: "deprecated", passed: false, detail: "retired" }] });
    expect(() => parseTrace(withUnits([refusing, 42]))).toThrow(/units\[1\] is a JSON number, not an object/);
  });
});

describe("GovernedLoop: a prompt whose trace is unreadable", () => {
  const reason = `${TRACE_UNREADABLE_REASON}: it is not JSON (it starts with "x")`;
  const passing = () => parseTrace(withUnits([unit({})]));
  const refusing = () => parseTrace(withUnits([unit({ gates: [{ gate: "temporal", passed: false, detail: "expired" }] })]));

  it("adjudicates every skill as not checked, with the reason, and not as passed by a trace", () => {
    const loop = new GovernedLoop();
    loop.observeInput("ship it");
    loop.setTraceUnreadable(reason);

    const verdict = loop.adjudicateSkill(skill("deploy"));
    expect(verdict.governed).toBe(false);
    expect(verdict.failedGates).toEqual([]);
    expect(verdict.reason).toBe(`${reason}; skill "deploy" was not checked against the planner's gates`);
  });

  // The rule for a skill with no verdict is the one a prompt without a planner already has:
  // it is not refused and it is not governed. An unreadable trace gives it the same standing,
  // and a different reason.
  it("gives a skill the same standing as on a prompt whose planner did not run", () => {
    const without = new GovernedLoop();
    without.observeInput("ship it");
    const unreadable = new GovernedLoop();
    unreadable.observeInput("ship it");
    unreadable.setTraceUnreadable(reason);

    const a = without.adjudicateSkill(skill("deploy"));
    const b = unreadable.adjudicateSkill(skill("deploy"));
    expect({ admitted: b.admitted, governed: b.governed }).toEqual({ admitted: a.admitted, governed: a.governed });
    expect(a.reason).toBe("no planner trace for this prompt");
    expect(b.reason).not.toBe(a.reason);
  });

  it("drops a trace read earlier in the same prompt", () => {
    const loop = new GovernedLoop();
    loop.observeInput("ship it");
    loop.setTracedUnits(passing());
    expect(loop.adjudicateSkill(skill("deploy"))).toMatchObject({ admitted: true, governed: true });

    loop.setTraceUnreadable(reason);
    expect(loop.adjudicateSkill(skill("deploy")).governed).toBe(false);
  });

  it("is replaced by a readable trace, whose verdicts then apply", () => {
    const loop = new GovernedLoop();
    loop.observeInput("/skill:deploy ship it");
    loop.setTraceUnreadable(reason);
    expect(loop.currentSkill()?.skillName).toBe("deploy");

    expect(loop.setTracedUnits(refusing())?.skillName).toBe("deploy");
    expect(loop.currentSkill()).toBeUndefined();
    expect(loop.adjudicateSkill(skill("deploy"))).toMatchObject({ admitted: false, governed: true, failedGates: ["temporal"] });
  });

  it("ends with the prompt: a new input, an input-less run and the end of the prompt each clear it", () => {
    const cleared = "no planner trace for this prompt";

    const byInput = new GovernedLoop();
    byInput.observeInput("ship it");
    byInput.setTraceUnreadable(reason);
    byInput.observeInput("next prompt");
    expect(byInput.adjudicateSkill(skill("deploy")).reason).toBe(cleared);

    const byCustomRun = new GovernedLoop();
    byCustomRun.observeInput("ship it");
    byCustomRun.setTraceUnreadable(reason);
    byCustomRun.onInputlessRunStart();
    expect(byCustomRun.adjudicateSkill(skill("deploy")).reason).toBe(cleared);

    const bySettle = new GovernedLoop();
    bySettle.observeInput("ship it");
    bySettle.onBeforeAgentStart();
    bySettle.setTraceUnreadable(reason);
    bySettle.onAgentStart();
    bySettle.endPrompt();
    expect(bySettle.adjudicateSkill(skill("deploy")).reason).toBe(cleared);

    // A run that starts with no confirmed input of its own inherits nothing.
    const byUnconfirmedRun = new GovernedLoop();
    byUnconfirmedRun.observeInput("ship it");
    byUnconfirmedRun.setTraceUnreadable(reason);
    byUnconfirmedRun.onAgentStart();
    expect(byUnconfirmedRun.adjudicateSkill(skill("deploy")).reason).toBe(cleared);
  });
});

// ── the plan stage, through the registered handlers ─────────────────────────────────────

type Handler = (event: any, ctx: any) => any;

class FakePi {
  handlers = new Map<string, Handler[]>();
  commands = new Map<string, { handler: Handler }>();
  sent: Array<{ content?: string; details?: { reason?: string } }> = [];
  constructor(private readonly planner: PlannerExec) {}

  registerCommand(name: string, options: { handler: Handler }): void {
    this.commands.set(name, options);
  }
  on(event: string, handler: Handler): void {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
  }
  getCommands(): SlashCommandInfo[] {
    return [
      { name: "skill:deploy", description: "", source: "project" } as never,
      { name: "skill:old-runbook", description: "", source: "project" } as never,
    ];
  }
  getAllTools(): unknown[] {
    return [];
  }
  sendMessage(message: { content?: string }): void {
    this.sent.push(message);
  }
  async exec(command: string, args: string[] = []) {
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

async function fixture(gateFailurePosture: GateFailurePosture): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pi-kcp-trace-unreadable-"));
  await mkdir(join(dir, ".pi"), { recursive: true });
  await writeFile(join(dir, ".pi", "kcp.json"), JSON.stringify({ enabled: true, autoRecall: false, governance: "full", gateFailurePosture }));
  await writeFile(join(dir, "knowledge.yaml"), "project: t\nunits: []\n");
  return dir;
}

function wire(trace: string) {
  const ungoverned: Array<[TurnRecord, string]> = [];
  const refused: Array<[SkillSelected, string]> = [];
  const selected: SkillSelected[] = [];
  const loop = new GovernedLoop({
    checker: passThroughChecker,
    hooks: {
      onUngoverned: (r, why) => ungoverned.push([r, why]),
      onSkillRefused: (s, why) => refused.push([s, why]),
      onSkillSelected: (s) => selected.push(s),
    },
  });
  const pi = new FakePi(plannerExec({ trace }));
  register(pi.asApi(), { loop });
  return { pi, loop, ungoverned, refused, selected };
}

/** `input` then `before_agent_start`: the prompt up to and including its plan stage. */
async function upToPlan(pi: FakePi, cwd: string, text: string): Promise<void> {
  await pi.fire("input", { text, source: "user" }, cwd);
  await pi.fire("before_agent_start", { prompt: text, systemPrompt: "you are pi", systemPromptOptions: {} }, cwd);
}

const toolCall = (pi: FakePi, cwd: string, id: string, toolName: string, input: Record<string, unknown>) =>
  pi.fire("tool_call", { toolCallId: id, toolName, input }, cwd);

/** One complete prompt with one tool call, every stage reporting before the turn closes. */
async function completeTurn(pi: FakePi, cwd: string, text = "add a health check"): Promise<void> {
  await pi.fire("turn_start", { turnIndex: 1, timestamp: 0 }, cwd);
  await upToPlan(pi, cwd, text);
  await pi.fire("context", { messages: [{ role: "user" }] }, cwd);
  const input = { file_path: "a.ts" };
  await toolCall(pi, cwd, "t1", "read", input);
  await pi.fire("tool_result", { toolCallId: "t1", toolName: "read", input, content: [], isError: false }, cwd);
  await pi.fire("agent_end", { messages: [{ role: "assistant" }] }, cwd);
  await pi.fire("turn_end", { turnIndex: 1, message: { role: "assistant" }, toolResults: [] }, cwd);
}

const planOf = (record: TurnRecord) => record.decisions.find((d) => d.stage === "plan");

// Keep the host machine's own kcp-agent and configuration out of these tests.
const ENV_KEYS = ["HOME", "KCP_AGENT_CLI", "KCP_AGENT_SHA256", "KCP_AGENT_TREE_SHA256", "KCP_TRUST_LOCAL_AGENT"] as const;
const savedEnv: Record<string, string | undefined> = {};
let home = "";
let announceDir = "";
let blockDir = "";

beforeAll(async () => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  home = await mkdtemp(join(tmpdir(), "pi-kcp-trace-unreadable-home-"));
  process.env.HOME = home;
  delete process.env.KCP_AGENT_CLI;
  delete process.env.KCP_AGENT_SHA256;
  delete process.env.KCP_AGENT_TREE_SHA256;
  // The repository's own governance mode and posture apply in full only to a trusted project.
  process.env.KCP_TRUST_LOCAL_AGENT = "1";
  announceDir = await fixture("announce");
  blockDir = await fixture("block");
});
afterAll(async () => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  for (const dir of [home, announceDir, blockDir]) await rm(dir, { recursive: true, force: true });
  resetCapabilityCache();
});
beforeEach(() => resetCapabilityCache());

describe("plan stage: a readable trace", () => {
  it("is recorded ok and gated, with the number of units kcp-agent traced", async () => {
    const { pi, loop } = wire(await golden("kcp-agent-0.22.1-trace.json"));
    await completeTurn(pi, announceDir);

    const record = loop.recentTurns()[0]!;
    expect(planOf(record)).toMatchObject({ status: "ok", detail: { gated: true, units: 2 } });
    expect(isGoverned(record)).toBe(true);
  });

  it("keeps a forced skill whose unit passed every gate, as governed", async () => {
    const { pi, loop, refused } = wire(await golden("kcp-agent-0.22.1-trace.json"));
    await upToPlan(pi, announceDir, "/skill:deploy ship it");

    expect(loop.currentSkill()?.skillName).toBe("deploy");
    expect(loop.adjudicateSkill(loop.currentSkill()!)).toMatchObject({ admitted: true, governed: true });
    expect(refused).toEqual([]);
  });

  it("revokes a forced skill whose unit failed a gate, with the planner's words", async () => {
    const { pi, loop, refused } = wire(await golden("kcp-agent-0.22.1-trace.json"));
    await upToPlan(pi, announceDir, "/skill:old-runbook go");

    expect(loop.currentSkill()).toBeUndefined();
    expect(refused).toHaveLength(1);
    expect(refused[0]![1]).toBe('skill "old-runbook" refused by the planner — deprecated: deprecated');
    expect(planOf(loop.turnRecord())).toMatchObject({ status: "ok", detail: { gated: true, units: 2, revokedSkill: "old-runbook" } });
  });

  it("refuses an agent-selected skill whose unit failed a gate, and admits one whose unit passed", async () => {
    const { pi, loop, refused } = wire(await golden("kcp-agent-0.22.1-trace.json"));
    await upToPlan(pi, announceDir, "ship it");

    await toolCall(pi, announceDir, "t1", "read", { path: "skills/old-runbook/SKILL.md" });
    expect(loop.currentSkill()).toBeUndefined();
    expect(refused.map(([s]) => s.skillName)).toEqual(["old-runbook"]);

    await toolCall(pi, announceDir, "t2", "read", { path: "skills/deploy/SKILL.md" });
    expect(loop.currentSkill()?.skillName).toBe("deploy");
  });
});

describe("plan stage: a trace with `units: []`", () => {
  it("stays ok and gated with 0 units, and the turn reads governed", async () => {
    const { pi, loop, ungoverned } = wire(await golden("kcp-agent-0.22.1-trace-no-units.json"));
    await completeTurn(pi, announceDir);

    const record = loop.recentTurns()[0]!;
    expect(planOf(record)).toMatchObject({ status: "ok", detail: { gated: true, units: 0 } });
    expect(isGoverned(record)).toBe(true);
    expect(ungovernedReason(record)).toBeUndefined();
    expect(ungoverned).toEqual([]);
  });

  it("leaves a forced skill in force: the manifest declares no unit for it", async () => {
    const { pi, loop, refused } = wire('{"units":[]}');
    await upToPlan(pi, announceDir, "/skill:deploy ship it");

    expect(loop.currentSkill()?.skillName).toBe("deploy");
    expect(loop.adjudicateSkill(loop.currentSkill()!).reason).toBe('no governed procedure declared for skill "deploy" — admitted ungoverned');
    expect(refused).toEqual([]);
  });
});

describe("plan stage: output that is not a trace", () => {
  for (const [label, output, why] of UNREADABLE) {
    it(`errors for ${label}, with the reason, and the turn reads ungoverned`, async () => {
      const { pi, loop, ungoverned } = wire(output);
      await completeTurn(pi, announceDir);

      const record = loop.recentTurns()[0]!;
      const plan = planOf(record)!;
      expect(plan.status).toBe("errored");
      expect(plan.reason!.startsWith(`${TRACE_UNREADABLE_REASON}: `)).toBe(true);
      expect(plan.reason).toMatch(why);
      // Not gated: the record carries no `gated: true` and no unit count.
      expect(plan.detail).toBeUndefined();

      expect(isGoverned(record)).toBe(false);
      expect(ungovernedReason(record)).toBe("stage gate errored: plan");
      expect(ungoverned).toHaveLength(1);
      expect(ungoverned[0]![1]).toBe("stage gate errored: plan");

      // No skill has a verdict from this output.
      const verdict = loop.adjudicateSkill(skill("deploy"));
      expect(verdict.governed).toBe(false);
      expect(verdict.reason).toContain(TRACE_UNREADABLE_REASON);
    });
  }

  it("announces the turn as ungoverned by default", async () => {
    const pi = new FakePi(plannerExec({ trace: "not json" }));
    register(pi.asApi(), { conformanceChecker: passThroughChecker });
    await completeTurn(pi, announceDir);

    const notice = pi.sent.find((m) => (m.content ?? "").includes("ungoverned"));
    expect(notice).toBeDefined();
    expect(notice!.content).toContain("stage gate errored: plan");
    expect(notice!.content).toContain("plan: errored");
  });

  it("does not refuse a forced skill and does not record it as passed: it is in force, unchecked, with the reason", async () => {
    const { pi, loop, refused } = wire("not json");
    await upToPlan(pi, announceDir, "/skill:deploy ship it");

    expect(planOf(loop.turnRecord())!.status).toBe("errored");
    // Same standing as on a prompt whose planner did not run (tests/skill-gate-e2e.test.ts).
    expect(loop.currentSkill()?.skillName).toBe("deploy");
    expect(refused).toEqual([]);
    const verdict = loop.adjudicateSkill(loop.currentSkill()!);
    expect(verdict.governed).toBe(false);
    expect(verdict.reason).toBe(
      `${TRACE_UNREADABLE_REASON}: it is not JSON (it starts with "not json"); skill "deploy" was not checked against the planner's gates`,
    );
  });

  it("does not take a refusal from the readable part of an unreadable trace", async () => {
    // The first entry refuses `deploy`; the second cannot be read. No verdict is installed,
    // so the skill is neither refused nor passed, and the stage is errored.
    const refusing = unit({ gates: [{ gate: "deprecated", passed: false, detail: "retired" }] });
    const { pi, loop, refused } = wire(withUnits([refusing, 42]));
    await upToPlan(pi, announceDir, "/skill:deploy ship it");

    expect(planOf(loop.turnRecord())).toMatchObject({ status: "errored" });
    expect(refused).toEqual([]);
    expect(loop.adjudicateSkill(skill("deploy")).governed).toBe(false);
  });

  it("gives an agent-selected skill the same standing: in force, unchecked, with the reason", async () => {
    const { pi, loop, refused, selected } = wire("[]");
    await upToPlan(pi, announceDir, "ship it");

    expect(await toolCall(pi, announceDir, "t1", "read", { path: "skills/deploy/SKILL.md" })).toBeUndefined();
    expect(selected.map((s) => [s.skillName, s.source])).toEqual([["deploy", "agent"]]);
    expect(refused).toEqual([]);
    const verdict = loop.adjudicateSkill(loop.currentSkill()!);
    expect(verdict.governed).toBe(false);
    expect(verdict.reason).toContain(`${TRACE_UNREADABLE_REASON}: it is a JSON array, not a JSON object`);
  });

  it("does not carry over to the next prompt, whose own readable trace applies", async () => {
    const traces = ["not json", withUnits([unit({ gates: [{ gate: "temporal", passed: false, detail: "expired" }] })])];
    let call = 0;
    const stub = plannerExec();
    const planner: PlannerExec = async (command, args = []) => {
      const result = await stub(command, args);
      return args.includes("--trace") ? { ...result, stdout: traces[call++]! } : result;
    };
    const refused: Array<[SkillSelected, string]> = [];
    const loop = new GovernedLoop({ checker: passThroughChecker, hooks: { onSkillRefused: (s, why) => refused.push([s, why]) } });
    const pi = new FakePi(planner);
    register(pi.asApi(), { loop });

    await upToPlan(pi, announceDir, "/skill:deploy ship it");
    expect(loop.currentSkill()?.skillName).toBe("deploy");
    await pi.fire("agent_start", {}, announceDir);
    await pi.fire("agent_settled", {}, announceDir);

    await upToPlan(pi, announceDir, "/skill:deploy ship it again");
    expect(loop.currentSkill()).toBeUndefined();
    expect(refused.map(([, why]) => why)).toEqual(['skill "deploy" refused by the planner — temporal: expired']);
  });
});

describe("plan stage: an unreadable trace under each gateFailurePosture", () => {
  it("announce: tool calls in that round are not blocked", async () => {
    const { pi, loop } = wire("not json");
    await upToPlan(pi, announceDir, "ship it");

    expect(loop.gateHealthy()).toBe(false);
    expect(await toolCall(pi, announceDir, "t1", "bash", { command: "ls" })).toBeUndefined();
  });

  it("block: every tool call in that round is refused, with the fail-closed reason", async () => {
    const { pi, loop } = wire("not json");
    await upToPlan(pi, blockDir, "ship it");

    expect(loop.gateHealthy()).toBe(false);
    for (const [id, tool, input] of [["t1", "bash", { command: "ls" }], ["t2", "read", { path: "a.ts" }]] as const) {
      const decision = await toolCall(pi, blockDir, id, tool, input);
      expect(decision).toMatchObject({ block: true });
      expect(decision.reason).toContain('fail-closed by gateFailurePosture: "block"');
    }
  });

  it("block: a readable trace with no units blocks nothing", async () => {
    const { pi, loop } = wire('{"units":[]}');
    await upToPlan(pi, blockDir, "ship it");

    expect(loop.gateHealthy()).toBe(true);
    expect(await toolCall(pi, blockDir, "t1", "bash", { command: "ls" })).toBeUndefined();
  });

  it("block: a forced skill stays unchecked and its tool calls are refused in that round", async () => {
    const { pi, loop } = wire("null");
    await upToPlan(pi, blockDir, "/skill:deploy ship it");

    expect(loop.adjudicateSkill(skill("deploy", "user")).governed).toBe(false);
    expect(await toolCall(pi, blockDir, "t1", "bash", { command: "ls" })).toMatchObject({ block: true });
  });
});
