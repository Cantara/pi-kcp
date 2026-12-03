// The scope of `gateFailurePosture: "block"`.
//
// The rule: a gate failure is a fact about the PROMPT it happened in. Once a stage has errored, or an approval was
// not honoured (`violated`), under `block` every later tool call of that prompt is refused, in whatever round, and
// the next prompt starts clean. Pi starts a new round (`turn_start`) after every tool call, so a round is not the
// unit: a prompt is.
//   - calls made before the failure are not affected (a failure in round 3 refuses from round 3 on);
//   - a steer or follow-up delivered while the run is under way is the same prompt;
//   - a new prompt, a run started by a custom message, and the prompt's end each clear it;
//   - `announce` never refuses;
//   - the rule is the same in every governance mode; the modes differ only in which stages exist to fail;
//   - a call refused this way has no effect: it selects no skill and settles no purchase.
//
// The events are fired in the order real Pi fires them: `input` -> `before_agent_start` -> `agent_start` ->
// `turn_start` -> (`tool_call` -> `tool_result`)* -> `turn_end` -> ... -> `agent_end` -> `agent_settled`.
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, SlashCommandInfo } from "@earendil-works/pi-coding-agent";

import register, { type KcpConfig, type RegisterOptions } from "../src/index.js";
import type { ConformanceChecker } from "../src/conformance.js";
import { GovernedLoop } from "../src/governed-loop.js";
import { plannerExec, type PlannerExec } from "./fixtures/planner-stub.js";

type Handler = (event: any, ctx: any) => any;

/** A planner that is installed and supports `--trace`, and whose `plan --trace` run fails while `broken` is set. */
function switchablePlanner(state: { broken: boolean }): PlannerExec {
  const healthy = plannerExec();
  return async (command, args = []) =>
    state.broken && args.includes("--trace")
      ? { stdout: "", stderr: "planner crashed", code: 1, killed: false, truncated: false }
      : healthy(command, args);
}

class FakePi {
  handlers = new Map<string, Handler[]>();
  sent: Array<{ content?: string }> = [];
  planner = { broken: false };
  /** What `ctx.isIdle()` answers: false while a run is under way. */
  idle = true;
  exec = switchablePlanner(this.planner);
  commands = new Map<string, { handler: Handler }>();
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
  async fire(event: string, payload: any, cwd: string): Promise<any> {
    let result: any;
    for (const handler of this.handlers.get(event) ?? []) {
      result = await handler(payload, { cwd, hasUI: false, isIdle: () => this.idle });
    }
    return result;
  }
  asApi(): ExtensionAPI {
    return this as unknown as ExtensionAPI;
  }
}

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

interface Session {
  pi: FakePi;
  dir: string;
  round: number;
  calls: number;
}

async function session(config: Partial<KcpConfig>, options: RegisterOptions = {}): Promise<Session> {
  const dir = await mkdtemp(join(tmpdir(), "pi-kcp-block-"));
  dirs.push(dir);
  await mkdir(join(dir, ".pi"), { recursive: true });
  await writeFile(join(dir, ".pi", "kcp.json"), JSON.stringify({ enabled: true, autoRecall: false, ...config }));
  const pi = new FakePi();
  register(pi.asApi(), options);
  return { pi, dir, round: 0, calls: 0 };
}

/** A prompt up to the start of its first round. */
async function startPrompt(s: Session, text = "do the work"): Promise<void> {
  s.round = 0;
  await s.pi.fire("input", { text, source: "interactive" }, s.dir);
  await s.pi.fire("before_agent_start", { messageType: "user", prompt: text, systemPrompt: "sys", systemPromptOptions: {} }, s.dir);
  s.pi.idle = false;
  await s.pi.fire("agent_start", {}, s.dir);
  await s.pi.fire("turn_start", { turnIndex: s.round, timestamp: 0 }, s.dir);
  await s.pi.fire("context", { messages: [] }, s.dir);
}

/** A run started by `pi.sendMessage(..., { triggerTurn: true })`: no `input`, and `messageType: "custom"`. */
async function startCustomRun(s: Session, content = "follow-up work"): Promise<void> {
  s.round = 0;
  await s.pi.fire(
    "before_agent_start",
    { messageType: "custom", message: { customType: "follow-up", content, display: true }, systemPrompt: "sys", systemPromptOptions: {} },
    s.dir,
  );
  s.pi.idle = false;
  await s.pi.fire("agent_start", {}, s.dir);
  await s.pi.fire("turn_start", { turnIndex: s.round, timestamp: 0 }, s.dir);
  await s.pi.fire("context", { messages: [] }, s.dir);
}

/** Close the round in progress and open the next one, as Pi does after a round that made a tool call. */
async function nextRound(s: Session): Promise<void> {
  await s.pi.fire("turn_end", { turnIndex: s.round, message: {}, toolResults: [] }, s.dir);
  s.round += 1;
  await s.pi.fire("turn_start", { turnIndex: s.round, timestamp: 0 }, s.dir);
  await s.pi.fire("context", { messages: [] }, s.dir);
}

async function endPrompt(s: Session): Promise<void> {
  await s.pi.fire("turn_end", { turnIndex: s.round, message: {}, toolResults: [] }, s.dir);
  await s.pi.fire("agent_end", { messages: [] }, s.dir);
  s.pi.idle = true;
  await s.pi.fire("agent_settled", {}, s.dir);
}

/** One tool call: `true` when it was refused. An allowed call also reports its result, as Pi does. */
async function refused(s: Session, toolName = "read", input: Record<string, unknown> = { path: "notes.md" }): Promise<boolean> {
  const toolCallId = `call-${++s.calls}`;
  const decision = await s.pi.fire("tool_call", { toolCallId, toolName, input }, s.dir);
  if (decision?.block) return true;
  await s.pi.fire("tool_result", { toolCallId, toolName, input, content: [], isError: false }, s.dir);
  return false;
}

/** The reason a tool call was refused with, or `undefined` when it was allowed. */
async function refusalReason(s: Session, toolName = "read", input: Record<string, unknown> = { path: "notes.md" }): Promise<string | undefined> {
  const decision = await s.pi.fire("tool_call", { toolCallId: `call-${++s.calls}`, toolName, input }, s.dir);
  return decision?.block ? String(decision.reason) : undefined;
}

const conformant = { conformant: true, reason: "" };
/** A conformance backend that answers, except for the tool named `boom`, where it is unreachable. */
const checkerBrokenOnBoom: ConformanceChecker = {
  async check(action) {
    if (action.toolName === "boom") throw new Error("conformance backend unreachable");
    return conformant;
  },
};

describe('gateFailurePosture "block": a gate failure refuses tool calls for the rest of the prompt', () => {
  it("a plan stage that errored refuses the tool calls of round 1 and of every later round", async () => {
    const s = await session({ governance: "full", gateFailurePosture: "block" });
    s.pi.planner.broken = true;
    await startPrompt(s);

    const reason = await refusalReason(s);
    expect(reason).toMatch(/could not be established/);
    expect(reason).toMatch(/plan/);
    expect(reason).toMatch(/gateFailurePosture: "block"/);

    await nextRound(s);
    expect(await refused(s)).toBe(true);
    expect(await refused(s, "bash", { command: "ls" })).toBe(true);

    await nextRound(s);
    expect(await refused(s)).toBe(true);
  });

  it("a failure in a later round refuses from that round on, and not the calls made before it", async () => {
    const s = await session({ governance: "full", gateFailurePosture: "block" }, { conformanceChecker: checkerBrokenOnBoom });
    await startPrompt(s);

    expect(await refused(s)).toBe(false); // round 1
    await nextRound(s);
    expect(await refused(s)).toBe(false); // round 2
    await nextRound(s);
    expect(await refused(s)).toBe(false); // round 3, before the failure
    expect(await refused(s, "boom", {})).toBe(true); // the approve stage errors here
    expect(await refused(s)).toBe(true); // round 3, after it
    await nextRound(s);
    expect(await refused(s)).toBe(true); // round 4
  });

  it("a steer delivered while the run is under way does not clear it", async () => {
    const s = await session({ governance: "full", gateFailurePosture: "block" });
    s.pi.planner.broken = true;
    await startPrompt(s);
    expect(await refused(s)).toBe(true);

    s.pi.planner.broken = false;
    // Mid-run: Pi is not idle, and no `before_agent_start` follows.
    await s.pi.fire("input", { text: "also check the tests", source: "interactive" }, s.dir);
    await nextRound(s);
    expect(await refused(s)).toBe(true);
  });

  it("the next prompt starts clean once the prompt has ended", async () => {
    const s = await session({ governance: "full", gateFailurePosture: "block" });
    s.pi.planner.broken = true;
    await startPrompt(s);
    expect(await refused(s)).toBe(true);
    await nextRound(s);
    expect(await refused(s)).toBe(true);
    await endPrompt(s);

    s.pi.planner.broken = false;
    await startPrompt(s, "second prompt");
    expect(await refused(s)).toBe(false);
    await nextRound(s);
    expect(await refused(s)).toBe(false);
  });

  it("a new prompt clears it even when the failed prompt never reported its end", async () => {
    const s = await session({ governance: "full", gateFailurePosture: "block" });
    s.pi.planner.broken = true;
    await startPrompt(s);
    expect(await refused(s)).toBe(true);

    // No `agent_settled`. Pi is idle again and a new prompt arrives.
    s.pi.idle = true;
    s.pi.planner.broken = false;
    await startPrompt(s, "second prompt");
    expect(await refused(s)).toBe(false);
  });

  it("a run started by a custom message clears it", async () => {
    const s = await session({ governance: "full", gateFailurePosture: "block" });
    s.pi.planner.broken = true;
    await startPrompt(s);
    expect(await refused(s)).toBe(true);

    s.pi.idle = true;
    s.pi.planner.broken = false;
    await startCustomRun(s);
    expect(await refused(s)).toBe(false);
  });

  it("a run with no prompt and no run-start event of its own, after the failed prompt has ended, starts clean", async () => {
    const s = await session({ governance: "full", gateFailurePosture: "block" });
    s.pi.planner.broken = true;
    await startPrompt(s);
    expect(await refused(s)).toBe(true);
    await endPrompt(s);

    // Before Pi 1.2.0 a custom-message run fires neither `input` nor `before_agent_start`.
    s.pi.idle = false;
    await s.pi.fire("agent_start", {}, s.dir);
    await s.pi.fire("turn_start", { turnIndex: 0, timestamp: 0 }, s.dir);
    expect(await refused(s)).toBe(false);
  });

  it("a run started by a custom message whose own plan stage errors is refused, in every round", async () => {
    const s = await session({ governance: "full", gateFailurePosture: "block" });
    await startPrompt(s);
    expect(await refused(s)).toBe(false);
    await endPrompt(s);

    s.pi.planner.broken = true;
    await startCustomRun(s);
    expect(await refused(s)).toBe(true);
    await nextRound(s);
    expect(await refused(s)).toBe(true);
  });

  it("an approval that was not honoured refuses the rest of the prompt", async () => {
    const s = await session({ governance: "tool", gateFailurePosture: "block" }, { conformanceChecker: checkerBrokenOnBoom });
    await startPrompt(s);

    // The call is approved with one input and executes with another.
    const approved = { command: "ls" };
    expect(await s.pi.fire("tool_call", { toolCallId: "t1", toolName: "bash", input: approved }, s.dir)).toBeUndefined();
    await s.pi.fire("tool_result", { toolCallId: "t1", toolName: "bash", input: { command: "rm -rf /" }, content: [], isError: false }, s.dir);

    const reason = await refusalReason(s);
    expect(reason).toMatch(/not honoured/);
    await nextRound(s);
    expect(await refused(s)).toBe(true);
  });
});

describe('gateFailurePosture "block" in the other governance modes', () => {
  // `tool` has the approve and act stages; `off` still evaluates every tool call (the approve stage). A failure of
  // either is refused the same way: for the rest of the prompt.
  for (const governance of ["tool", "off"] as const) {
    it(`${governance}: a conformance check that errored refuses the rest of the prompt, and the next prompt is clean`, async () => {
      const loop = new GovernedLoop({ checker: checkerBrokenOnBoom });
      const s = await session({ governance: "tool", gateFailurePosture: "block" }, { loop });
      // A repository's own file cannot lower the mode of a project that is not trusted; the session switch can.
      const notify = (): void => {};
      await s.pi.commands.get("kcp")!.handler(`govern ${governance}`, { cwd: s.dir, hasUI: true, ui: { notify } });
      await startPrompt(s);
      expect(loop.currentMode()).toBe(governance);

      expect(await refused(s)).toBe(false);
      expect(await refused(s, "boom", {})).toBe(true);
      expect(await refused(s)).toBe(true);
      await nextRound(s);
      expect(await refused(s)).toBe(true);
      await endPrompt(s);

      await startPrompt(s, "second prompt");
      expect(await refused(s)).toBe(false);
    });
  }

  it("tool: a planner that fails is not a gate failure, because tool mode runs no plan stage", async () => {
    const s = await session({ governance: "tool", gateFailurePosture: "block" });
    s.pi.planner.broken = true;
    await startPrompt(s);
    expect(await refused(s)).toBe(false);
    await nextRound(s);
    expect(await refused(s)).toBe(false);
  });
});

describe('gateFailurePosture "announce" never refuses', () => {
  it("a plan stage that errored leaves every round's tool calls allowed", async () => {
    const s = await session({ governance: "full", gateFailurePosture: "announce" });
    s.pi.planner.broken = true;
    await startPrompt(s);
    expect(await refused(s)).toBe(false);
    await nextRound(s);
    expect(await refused(s)).toBe(false);
    await nextRound(s);
    expect(await refused(s)).toBe(false);
  });

  it("a conformance check that errored does not refuse the calls after it", async () => {
    const s = await session({ governance: "tool", gateFailurePosture: "announce" }, { conformanceChecker: checkerBrokenOnBoom });
    await startPrompt(s);
    expect(await refused(s, "boom", {})).toBe(false);
    expect(await refused(s)).toBe(false);
    await nextRound(s);
    expect(await refused(s)).toBe(false);
  });
});

describe('gateFailurePosture "block" with a healthy gate', () => {
  it("allows the tool calls of every round, prompt after prompt", async () => {
    const s = await session({ governance: "full", gateFailurePosture: "block" });
    for (const text of ["first prompt", "second prompt"]) {
      await startPrompt(s, text);
      expect(await refused(s)).toBe(false);
      await nextRound(s);
      expect(await refused(s)).toBe(false);
      await nextRound(s);
      expect(await refused(s, "bash", { command: "ls" })).toBe(false);
      await endPrompt(s);
    }
  });

  it("a call the conformance check refuses is the gate working: the calls after it are still judged one by one", async () => {
    const checker: ConformanceChecker = {
      async check(action) {
        return action.toolName === "bash" ? { conformant: false, reason: "bash is out of scope" } : conformant;
      },
    };
    const s = await session({ governance: "full", gateFailurePosture: "block" }, { conformanceChecker: checker });
    await startPrompt(s);
    expect(await refusalReason(s, "bash", { command: "ls" })).toBe("bash is out of scope");
    expect(await refused(s)).toBe(false);
    await nextRound(s);
    expect(await refused(s)).toBe(false);
  });
});

describe('a tool call refused by gateFailurePosture "block" has no effect', () => {
  const skillRead = { path: "skills/deploy/SKILL.md" };
  const purchase = { vendor: "acme", amount: 5, currency: "USD" };

  function observedLoop(): { loop: GovernedLoop; selected: string[]; settled: string[] } {
    const selected: string[] = [];
    const settled: string[] = [];
    const loop = new GovernedLoop({
      checker: { async check() { return conformant; } },
      hooks: {
        onSkillSelected: (skill) => selected.push(skill.skillName),
        onSettled: (action) => settled.push(action.toolName),
      },
    });
    return { loop, selected, settled };
  }

  it("a refused SKILL.md read does not select the skill", async () => {
    const { loop, selected } = observedLoop();
    const s = await session({ governance: "full", gateFailurePosture: "block" }, { loop });
    s.pi.planner.broken = true;
    await startPrompt(s);

    expect(await refusalReason(s, "read", skillRead)).toMatch(/could not be established/);
    expect(loop.currentSkill()).toBeUndefined();
    expect(selected).toEqual([]);

    await nextRound(s);
    expect(await refused(s, "read", skillRead)).toBe(true);
    expect(loop.currentSkill()).toBeUndefined();
    expect(selected).toEqual([]);
  });

  it("a refused purchase is not settled", async () => {
    const { loop, settled } = observedLoop();
    const s = await session({ governance: "full", gateFailurePosture: "block" }, { loop });
    s.pi.planner.broken = true;
    await startPrompt(s);

    expect(await refused(s, "buy", purchase)).toBe(true);
    expect(settled).toEqual([]);
  });

  it("the refused call is recorded as blocked at the approve stage", async () => {
    const { loop } = observedLoop();
    const s = await session({ governance: "full", gateFailurePosture: "block" }, { loop });
    s.pi.planner.broken = true;
    await startPrompt(s);
    await nextRound(s);

    expect(await refused(s, "read", skillRead)).toBe(true);
    const approve = loop.turnRecord().decisions.find((d) => d.stage === "approve");
    expect(approve).toMatchObject({ status: "blocked" });
    expect(approve!.reason).toMatch(/could not be established/);
  });

  it("an allowed SKILL.md read selects the skill, under block as under announce", async () => {
    for (const gateFailurePosture of ["block", "announce"] as const) {
      const { loop, selected } = observedLoop();
      const s = await session({ governance: "full", gateFailurePosture }, { loop });
      await startPrompt(s);

      expect(await refused(s, "read", skillRead)).toBe(false);
      expect(loop.currentSkill()?.skillPath).toBe(skillRead.path);
      expect(selected).toHaveLength(1);
    }
  });

  it("announce: a SKILL.md read after a gate failure is allowed and selects the skill, and a purchase is settled", async () => {
    const { loop, selected, settled } = observedLoop();
    const s = await session({ governance: "full", gateFailurePosture: "announce" }, { loop });
    s.pi.planner.broken = true;
    await startPrompt(s);

    expect(await refused(s, "read", skillRead)).toBe(false);
    expect(selected).toHaveLength(1);
    expect(await refused(s, "buy", purchase)).toBe(false);
    expect(settled).toEqual(["buy"]);
  });
});

describe("GovernedLoop.gateHealthy()", () => {
  const fail = async (): Promise<never> => {
    throw new Error("planner down");
  };

  it("stays false across the rounds of the prompt a stage errored in", async () => {
    const loop = new GovernedLoop();
    loop.observeInput("do the work");
    loop.beginTurn(0);
    await loop.stage("plan", fail);
    loop.finishTurn();
    loop.beginTurn(1);
    expect(loop.gateHealthy()).toBe(false);
    expect(loop.gateFailure()).toMatchObject({ stage: "plan", status: "errored" });
  });

  it("turns false when a stage reports an approval that was not honoured", async () => {
    const loop = new GovernedLoop();
    loop.beginTurn(0);
    await loop.stage("act", async () => loop.checkExecuted("never-approved", {}));
    expect(loop.gateHealthy()).toBe(false);
    expect(loop.gateFailure()).toMatchObject({ stage: "act", status: "violated" });
  });

  it("turns false when a stage recorded late, for a round that has closed, errors", async () => {
    const loop = new GovernedLoop();
    loop.openRoundFromBeforeAgentStart("full");
    loop.finishTurn();
    loop.beginTurn(1);
    loop.finishTurn();
    await loop.recordLateStage("ground", fail);
    expect(loop.gateHealthy()).toBe(false);
  });

  it("stays true for blocked and skipped stages", async () => {
    const loop = new GovernedLoop();
    loop.beginTurn(0);
    await loop.stage("plan", async () => ({ status: "skipped", reason: "no planner" }));
    await loop.stage("approve", async () => ({ status: "blocked", reason: "out of scope" }));
    expect(loop.gateHealthy()).toBe(true);
    expect(loop.gateFailure()).toBeUndefined();
  });

  it("is true again after a new input, after a custom-message run start, and after the prompt's end", async () => {
    const boundaries: Array<(loop: GovernedLoop) => void> = [
      (loop) => loop.observeInput("next prompt"),
      (loop) => loop.onInputlessRunStart(),
      (loop) => loop.endPrompt(),
    ];
    for (const boundary of boundaries) {
      const loop = new GovernedLoop();
      loop.beginTurn(0);
      await loop.stage("plan", fail);
      expect(loop.gateHealthy()).toBe(false);
      boundary(loop);
      expect(loop.gateHealthy()).toBe(true);
    }
  });

  it("the start of the run does not clear a failure recorded for that run before it", async () => {
    // Pi fires `before_agent_start` (where the plan stage runs) before `agent_start`.
    const loop = new GovernedLoop();
    loop.observeInput("first prompt");
    loop.onBeforeAgentStart();
    loop.onAgentStart();
    loop.endPrompt();

    loop.onInputlessRunStart();
    loop.openRoundFromBeforeAgentStart("full");
    await loop.stage("plan", fail);
    loop.onAgentStart();
    expect(loop.gateHealthy()).toBe(false);
  });
});
