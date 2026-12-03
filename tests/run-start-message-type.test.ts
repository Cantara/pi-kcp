// `before_agent_start` and the kind of run it announces.
//
// From Pi 1.2.0 the event fires for every run start and carries `messageType`:
//   - "user"   — a prompt (`input` came first). The run owns the latest observed input, so a
//                `/skill:<name>` selected there stays in force for it.
//   - "custom" — a run started with `pi.sendMessage(..., { triggerTurn: true })`. It has no
//                input of its own: it starts with no skill, no refused choice and no planner
//                trace, and it does not mark the latest observed input as running.
// An older Pi sends no `messageType` and fires the event for prompts only; that is handled
// exactly like "user".
//
// Replayed through the real `register()` handlers with the built-in conformance checker over
// a real manifest, in strict mode, so "which skill is in force" shows as allow or refuse.
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExecResult, SlashCommandInfo } from "@earendil-works/pi-coding-agent";

import register from "../src/index.js";
import { GovernedLoop } from "../src/governed-loop.js";
import { parseTrace } from "../src/skill-gate.js";

type Handler = (event: any, ctx: any) => any;

class FakePi {
  handlers = new Map<string, Handler[]>();
  registerCommand(): void {}
  on(event: string, handler: Handler): void {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
  }
  getCommands(): SlashCommandInfo[] {
    return [];
  }
  getAllTools(): unknown[] {
    return [];
  }
  sendMessage(): void {}
  async exec(): Promise<ExecResult> {
    return { stdout: "{}", stderr: "", code: 0, killed: false, truncated: false };
  }
  async fire(event: string, payload: any, cwd: string, isIdle = true): Promise<any> {
    let result: any;
    for (const handler of this.handlers.get(event) ?? []) {
      result = await handler(payload, { cwd, hasUI: false, isIdle: () => isIdle });
    }
    return result;
  }
  asApi(): ExtensionAPI {
    return this as unknown as ExtensionAPI;
  }
}

let dir = "";
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "pi-kcp-run-start-type-"));
  await mkdir(join(dir, ".pi"), { recursive: true });
  await writeFile(
    join(dir, ".pi", "kcp.json"),
    JSON.stringify({ enabled: true, governance: "tool", requireActiveSkill: true, autoRecall: false }),
  );
  await writeFile(
    join(dir, "knowledge.yaml"),
    ["project: t", "units:", "  - id: deploy", "    kind: skill", "    path: skills/deploy/SKILL.md", "    action_scope:", "      tools: [read]", ""].join("\n"),
  );
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const STRICT_REFUSAL = "no active skill — fail-closed (requireActiveSkill)";
const read = (id: string) => ({ toolCallId: id, toolName: "read", input: { path: "docs/deploy.md" } });
const bash = (id: string) => ({ toolCallId: id, toolName: "bash", input: { command: "echo hi" } });

const base = { systemPrompt: "you are pi", systemPromptOptions: {} };
const userStart = { ...base, messageType: "user", prompt: "/skill:deploy go" };
const legacyStart = { ...base, prompt: "/skill:deploy go" }; // Pi < 1.2.0: no messageType
const customStart = {
  ...base,
  messageType: "custom",
  message: { role: "custom", customType: "follow-up", content: "follow-up work", display: true, timestamp: 0 },
};

function wire(): FakePi {
  const pi = new FakePi();
  register(pi.asApi());
  return pi;
}

/** The start of a run, after its `before_agent_start`: `agent_start`, then the first round. */
async function startRun(pi: FakePi): Promise<void> {
  await pi.fire("agent_start", {}, dir, false);
  await pi.fire("turn_start", { turnIndex: 0, timestamp: 0 }, dir, false);
}

describe("before_agent_start with messageType \"custom\"", () => {
  it("starts the run with no skill when the previous selection was never cleared by a settle", async () => {
    const pi = wire();
    // A prompt selects a skill and reaches `before_agent_start`, but its run never starts
    // and so never settles: the selection is still in place.
    await pi.fire("input", { text: "/skill:deploy go", source: "rpc" }, dir);
    await pi.fire("before_agent_start", userStart, dir, false);

    await pi.fire("before_agent_start", customStart, dir, false);
    await startRun(pi);

    const decision = await pi.fire("tool_call", read("b1"), dir, false);
    expect(decision?.block).toBe(true);
    expect(decision?.reason).toContain(STRICT_REFUSAL);
  });

  it("does not adopt an input that was observed but never ran", async () => {
    const pi = wire();
    // `input` only: the prompt was rejected before `before_agent_start`.
    await pi.fire("input", { text: "/skill:deploy go", source: "rpc" }, dir);

    await pi.fire("before_agent_start", customStart, dir, false);
    await startRun(pi);

    const decision = await pi.fire("tool_call", read("b1"), dir, false);
    expect(decision?.block).toBe(true);
    expect(decision?.reason).toContain(STRICT_REFUSAL);
  });

  it("leaves the next prompt's own selection alone", async () => {
    const pi = wire();
    await pi.fire("before_agent_start", customStart, dir, false);
    await startRun(pi);
    await pi.fire("agent_end", { messages: [] }, dir, false);
    await pi.fire("agent_settled", {}, dir, true);

    await pi.fire("input", { text: "/skill:deploy go", source: "rpc" }, dir);
    await pi.fire("before_agent_start", userStart, dir, false);
    await startRun(pi);

    expect(await pi.fire("tool_call", read("a1"), dir, false)).toBeUndefined();
  });
});

describe("before_agent_start for a prompt", () => {
  for (const [label, event] of [["messageType \"user\"", userStart], ["no messageType (Pi < 1.2.0)", legacyStart]] as const) {
    it(`${label}: the run keeps its /skill: selection and is held to its scope`, async () => {
      const pi = wire();
      await pi.fire("input", { text: "/skill:deploy go", source: "rpc" }, dir);
      await pi.fire("before_agent_start", event, dir, false);
      await startRun(pi);

      expect(await pi.fire("tool_call", read("a1"), dir, false)).toBeUndefined();
      // Refused by the skill's scope (it lists `read` only), not for the lack of a skill.
      const outside = await pi.fire("tool_call", bash("a2"), dir, false);
      expect(outside?.block).toBe(true);
      expect(outside?.reason).not.toContain(STRICT_REFUSAL);
    });
  }

  it("no messageType: a run that follows without a before_agent_start of its own starts with no skill, as before", async () => {
    const pi = wire();
    await pi.fire("input", { text: "/skill:deploy go", source: "rpc" }, dir);
    await pi.fire("before_agent_start", legacyStart, dir, false);
    await startRun(pi);
    expect(await pi.fire("tool_call", read("a1"), dir, false)).toBeUndefined();
    await pi.fire("agent_end", { messages: [] }, dir, false);
    await pi.fire("agent_settled", {}, dir, true);

    await startRun(pi); // Pi < 1.2.0: a triggerTurn run goes straight to agent_start
    const decision = await pi.fire("tool_call", read("b1"), dir, false);
    expect(decision?.block).toBe(true);
    expect(decision?.reason).toContain(STRICT_REFUSAL);
  });
});

describe("GovernedLoop.onInputlessRunStart", () => {
  const commands = [{ name: "skill:deploy", description: "", source: "project" } as never];
  const refusingTrace = () =>
    parseTrace(
      JSON.stringify({
        schemaVersion: 1,
        kind: "trace",
        gateSummary: [],
        units: [{ id: "deploy", path: "skills/deploy/SKILL.md", outcome: "selected", gates: [{ gate: "temporal", passed: false, detail: "expired" }] }],
      }),
    );
  const deploy = { skillPath: "skill:deploy", skillName: "deploy", source: "user" } as const;

  it("clears the skill in force", () => {
    const loop = new GovernedLoop();
    loop.observeInput("/skill:deploy go", commands);
    expect(loop.currentSkill()?.skillName).toBe("deploy");

    loop.onInputlessRunStart();
    expect(loop.currentSkill()).toBeUndefined();
  });

  it("clears a refused choice, so it no longer holds actions", async () => {
    const loop = new GovernedLoop();
    loop.observeInput("/skill:deploy go", commands);
    expect(loop.setTracedUnits(refusingTrace())?.skillName).toBe("deploy");
    expect((await loop.evaluateToolCall("read", { path: "a.md" }, { cwd: "/repo" })).block).toBe(true);

    loop.onInputlessRunStart();
    expect((await loop.evaluateToolCall("read", { path: "a.md" }, { cwd: "/repo" })).block).toBe(false);
  });

  it("clears the planner trace, so an earlier prompt's verdict is not applied to this run", () => {
    const loop = new GovernedLoop();
    loop.observeInput("go", commands);
    loop.setTracedUnits(refusingTrace());
    expect(loop.adjudicateSkill(deploy).admitted).toBe(false);

    loop.onInputlessRunStart();
    expect(loop.adjudicateSkill(deploy)).toMatchObject({ admitted: true, governed: false });
  });

  it("does not mark the latest observed input as running", async () => {
    const loop = new GovernedLoop();
    loop.observeInput("go", commands); // observed, never ran
    loop.onInputlessRunStart();
    // A selection made between the two events is still not this run's: only a prompt's own
    // before_agent_start lets a run keep what is in force when it starts.
    await loop.evaluateToolCall("read", { path: "skills/deploy/SKILL.md" }, { cwd: "/repo" });
    expect(loop.currentSkill()?.skillName).toBe("deploy");

    loop.onAgentStart();
    expect(loop.currentSkill()).toBeUndefined();
  });

  it("onBeforeAgentStart, by contrast, lets the run keep the input's selection", () => {
    const loop = new GovernedLoop();
    loop.observeInput("/skill:deploy go", commands);
    loop.onBeforeAgentStart();
    loop.onAgentStart();
    expect(loop.currentSkill()?.skillName).toBe("deploy");
  });
});
