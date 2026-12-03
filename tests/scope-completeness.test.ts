import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GovernedLoop } from "../src/governed-loop.js";
import { HarnessConformanceChecker } from "../src/harness-conformance.js";
import { parseTrace } from "../src/skill-gate.js";

// A skill's scope bounds the prompt it was chosen for: a choice the planner refuses is not dropped, and a scope that
// names nothing pi-kcp can enforce admits no action.
const MANIFEST = [
  "project: t",
  "units:",
  "  - id: reader",
  "    kind: skill",
  "    path: skills/reader/SKILL.md",
  "    action_scope:",
  "      tools: [read]",
  "  - id: other",
  "    kind: skill",
  "    path: skills/other/SKILL.md",
  "    action_scope:",
  "      tools: [read, bash]",
  "  - id: capsonly",
  "    kind: skill",
  "    path: skills/capsonly/SKILL.md",
  "    action_scope:",
  "      capabilities: [net.read]",
  "  - id: spendonly",
  "    kind: skill",
  "    path: skills/spendonly/SKILL.md",
  "    action_scope:",
  "      spend: { max_spend: 5 }",
  "  - id: emptytools",
  "    kind: skill",
  "    path: skills/emptytools/SKILL.md",
  "    action_scope:",
  "      tools: []",
  "      paths: [src/]",
  "  - id: capsplustools",
  "    kind: skill",
  "    path: skills/capsplustools/SKILL.md",
  "    action_scope:",
  "      tools: [read]",
  "      capabilities: [net.read]",
  "",
].join("\n");

let d = "";
beforeAll(async () => {
  d = await mkdtemp(join(tmpdir(), "pikcp-scope-complete-"));
  await writeFile(join(d, "knowledge.yaml"), MANIFEST);
});
afterAll(async () => {
  await rm(d, { recursive: true, force: true });
});

const refused = parseTrace(
  JSON.stringify({
    units: [
      {
        id: "reader",
        path: "skills/reader/SKILL.md",
        outcome: "rejected",
        gates: [{ gate: "temporal", passed: false, detail: "expired 2026-01-01" }],
      },
    ],
  }),
);
const admitted = parseTrace(
  JSON.stringify({ units: [{ id: "reader", path: "skills/reader/SKILL.md", outcome: "admitted", gates: [] }] }),
);

const loopOf = () => new GovernedLoop({ checker: new HarnessConformanceChecker() });
const act = (loop: GovernedLoop, tool: string, input: Record<string, unknown>) => loop.evaluateToolCall(tool, input, { cwd: d });

describe("a skill the user chose and the planner refused", () => {
  it("holds every action for the rest of the prompt, with the reason", async () => {
    const loop = loopOf();
    expect(loop.observeInput("/skill:reader")?.skillName).toBe("reader");
    expect((await act(loop, "bash", { command: "id" })).block).toBe(true); // bounded while selected
    expect(loop.setTracedUnits(refused)?.skillName).toBe("reader");
    for (const [tool, input] of [
      ["bash", { command: "id" }],
      ["write", { path: "x.txt", content: "y" }],
      ["read", { path: "notes.txt" }],
    ] as const) {
      const verdict = await act(loop, tool, input);
      expect(verdict.block).toBe(true);
      expect(verdict.reason).toContain('"reader"');
      expect(verdict.reason).toContain("until a new prompt");
    }
  });

  it("is not replaced by a skill the agent picks up afterwards", async () => {
    const loop = loopOf();
    loop.observeInput("/skill:reader");
    loop.setTracedUnits(refused);
    const read = await act(loop, "read", { path: "skills/other/SKILL.md" });
    expect(read.block).toBe(true);
    expect(loop.currentSkill()).toBeUndefined();
  });

  it("is cleared by the next prompt", async () => {
    const loop = loopOf();
    loop.observeInput("/skill:reader");
    loop.setTracedUnits(refused);
    expect((await act(loop, "bash", { command: "id" })).block).toBe(true);
    loop.observeInput("a new request with no skill");
    expect((await act(loop, "bash", { command: "id" })).block).toBe(false);
  });

  it("control: a skill the planner admitted keeps its own scope", async () => {
    const loop = loopOf();
    loop.observeInput("/skill:reader");
    expect(loop.setTracedUnits(admitted)).toBeUndefined();
    expect((await act(loop, "read", { path: "notes.txt" })).block).toBe(false);
    expect((await act(loop, "bash", { command: "id" })).block).toBe(true);
  });
});

describe("a scope that names nothing pi-kcp can enforce", () => {
  const under = async (skill: string, tool: string, input: Record<string, unknown>) => {
    const loop = loopOf();
    expect(loop.observeInput(`/skill:${skill}`)?.skillName).toBe(skill);
    return act(loop, tool, input);
  };

  it("capabilities only: every tool call is held", async () => {
    expect((await under("capsonly", "bash", { command: "id" })).block).toBe(true);
    expect((await under("capsonly", "write", { path: "x.txt", content: "y" })).block).toBe(true);
  });

  it("spend only: a tool call that is not a purchase is held", async () => {
    const verdict = await under("spendonly", "bash", { command: "id" });
    expect(verdict.block).toBe(true);
    expect(verdict.reason).toContain("capabilities and/or spend");
  });

  it("an empty tools list: nothing is allowed under it", async () => {
    const verdict = await under("emptytools", "bash", { command: "id" });
    expect(verdict.block).toBe(true);
    expect(verdict.reason).toContain("empty list");
  });

  it("control: capabilities next to a tools allow-list still bound by the allow-list", async () => {
    expect((await under("capsplustools", "read", { path: "notes.txt" })).block).toBe(false);
    expect((await under("capsplustools", "bash", { command: "id" })).block).toBe(true);
  });
});
