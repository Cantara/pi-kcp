import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecResult, ExtensionAPI, SlashCommandInfo } from "@earendil-works/pi-coding-agent";
import register from "../src/index.js";
import { GovernedLoop } from "../src/governed-loop.js";
import { HarnessConformanceChecker, matchSkillUnit } from "../src/harness-conformance.js";

type Handler = (event: any, ctx: any) => any;

/** A minimal Pi host: records handlers, fires events in order. */
class FakePi {
  handlers = new Map<string, Handler[]>();
  registerCommand(): void {}
  on(e: string, h: Handler): void {
    this.handlers.set(e, [...(this.handlers.get(e) ?? []), h]);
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
  async fire(e: string, p: any, cwd: string): Promise<any> {
    let r: any;
    for (const h of this.handlers.get(e) ?? []) r = await h(p, { cwd, hasUI: false, isIdle: () => true });
    return r;
  }
  asApi(): ExtensionAPI {
    return this as unknown as ExtensionAPI;
  }
}

async function project(manifest: string): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "pikcp-scope-"));
  await mkdir(join(d, ".pi"), { recursive: true });
  await writeFile(join(d, ".pi", "kcp.json"), JSON.stringify({ enabled: true, governance: "tool", autoRecall: false }));
  await writeFile(join(d, "knowledge.yaml"), manifest);
  return d;
}

/** One prompt in a fresh loop; `text` may force a skill with `/skill:<id>`. */
async function session(cwd: string, text = "work"): Promise<{ pi: FakePi; loop: GovernedLoop }> {
  const pi = new FakePi();
  const loop = new GovernedLoop({ checker: new HarnessConformanceChecker() });
  register(pi.asApi(), { loop });
  await pi.fire("input", { text, source: "rpc" }, cwd);
  await pi.fire("before_agent_start", { prompt: text, systemPrompt: "s", systemPromptOptions: {} }, cwd);
  await pi.fire("agent_start", {}, cwd);
  await pi.fire("turn_start", { turnIndex: 0, timestamp: 0 }, cwd);
  return { pi, loop };
}

let n = 0;
const call = (pi: FakePi, cwd: string, toolName: string, input: Record<string, unknown>) =>
  pi.fire("tool_call", { toolCallId: `t${n++}`, toolName, input }, cwd);

const manifest = [
  "project: t",
  "units:",
  "  - id: reader",
  "    kind: skill",
  "    path: skills/reader/SKILL.md",
  "    action_scope:",
  "      tools: [read]",
  "  - id: ops",
  "    kind: skill",
  "    path: skills/ops/SKILL.md",
  "    action_scope:",
  "      tools: [read, bash, write]",
  "  - id: srcwork",
  "    kind: skill",
  "    path: skills/srcwork/SKILL.md",
  "    action_scope:",
  "      tools: [read, bash, write]",
  "      paths: [src/]",
  "  - id: gooddeny",
  "    kind: skill",
  "    path: skills/gooddeny/SKILL.md",
  "    action_scope:",
  "      tools: [read, bash, write]",
  "      deny: { tools: [write] }",
  "  - id: denystring",
  "    kind: skill",
  "    path: skills/denystring/SKILL.md",
  "    action_scope:",
  "      tools: [read, bash]",
  "      deny: { tools: write }",
  "  - id: denypartial",
  "    kind: skill",
  "    path: skills/denypartial/SKILL.md",
  "    action_scope:",
  "      tools: [read, bash, write]",
  "      deny: { tools: [write], paths: secrets/ }",
  "",
].join("\n");

let d = "";
let outside = "";
beforeAll(async () => {
  d = await project(manifest);
  outside = await mkdtemp(join(tmpdir(), "pikcp-outside-"));
  await writeFile(join(outside, "data.txt"), "x");
  await mkdir(join(d, "src", "real"), { recursive: true });
  await writeFile(join(d, "src", "a.txt"), "a");
  await writeFile(join(d, "src", "real", "b.txt"), "b");
  await symlink(outside, join(d, "src", "out-link"));
  await symlink(join(d, "src", "real"), join(d, "src", "in-link"));
  for (const id of ["reader", "ops"]) {
    await mkdir(join(d, "skills", id), { recursive: true });
    await writeFile(join(d, "skills", id, "SKILL.md"), `# ${id}\n`);
  }
  await symlink(join(d, "skills", "ops"), join(d, "skills", "ops-alias"));
});
afterAll(async () => {
  await rm(d, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

describe("a read selects a skill only when it is the SKILL.md of a registered skill unit", () => {
  it("control: reading a registered skill file selects that skill and its scope applies", async () => {
    const { pi, loop } = await session(d);
    expect(await call(pi, d, "read", { path: "skills/reader/SKILL.md" })).toBeUndefined();
    expect(loop.currentSkill()?.skillName).toBe("reader");
    expect((await call(pi, d, "bash", { command: "id" }))?.block).toBe(true);
  });

  it("a read of a SKILL.md path outside the registered skill files does not change the active skill", async () => {
    const { pi, loop } = await session(d);
    await call(pi, d, "read", { path: "skills/reader/SKILL.md" });
    expect(await call(pi, d, "read", { path: "/nonexistent/anything/ops/SKILL.md" })).toBeUndefined();
    expect(loop.currentSkill()?.skillName).toBe("reader");
    expect((await call(pi, d, "bash", { command: "id" }))?.block).toBe(true);
  });

  it("a read whose directory name equals a unit id but whose file is not that unit's file selects nothing", async () => {
    const { pi, loop } = await session(d);
    await call(pi, d, "read", { path: "elsewhere/ops/SKILL.md" });
    expect(loop.currentSkill()).toBeUndefined();
  });

  it("a bare SKILL.md read selects no unit", async () => {
    const { pi, loop } = await session(d);
    await call(pi, d, "read", { path: "SKILL.md" });
    expect(loop.currentSkill()).toBeUndefined();
  });

  it("a read through a symlink to a registered skill file selects that unit", async () => {
    const { pi, loop } = await session(d);
    await call(pi, d, "read", { path: "skills/ops-alias/SKILL.md" });
    expect(loop.currentSkill()?.skillName).toBe("ops");
  });
});

describe("action_scope.paths applies to the bash tool under either spelling of its name", () => {
  it("control: a direct read outside the allowed paths is refused", async () => {
    const { pi } = await session(d, "/skill:srcwork");
    expect((await call(pi, d, "read", { path: "/etc/passwd" }))?.block).toBe(true);
  });

  for (const tool of ["bash", "Bash"]) {
    it(`${tool}: commands that touch paths outside the allowed paths are refused`, async () => {
      const { pi } = await session(d, "/skill:srcwork");
      // Skill tools list only lowercase names, so the tool-name allowlist is not what refuses `Bash`:
      // assert the path reason for the lowercase tool, and a refusal for either.
      for (const command of ["cat /etc/passwd", "echo x > /tmp/outside"]) {
        const r = await call(pi, d, tool, { command });
        expect(r?.block).toBe(true);
        if (tool === "bash") expect(r?.reason).toContain("outside the skill's authorized paths");
      }
    });
  }

  it("control: bash on a path inside the allowed paths is allowed", async () => {
    const { pi } = await session(d, "/skill:srcwork");
    expect(await call(pi, d, "bash", { command: "cat src/a.txt" })).toBeUndefined();
  });
});

describe("the path scope is judged on real paths", () => {
  it("a symlink inside an allowed directory that points outside it is refused", async () => {
    const { pi } = await session(d, "/skill:srcwork");
    expect((await call(pi, d, "read", { path: "src/out-link/data.txt" }))?.block).toBe(true);
  });

  it("a not-yet-existing file below such a symlink is refused too", async () => {
    const { pi } = await session(d, "/skill:srcwork");
    expect((await call(pi, d, "write", { path: "src/out-link/new.txt", content: "y" }))?.block).toBe(true);
  });

  it("control: a plain file and a symlink that stays inside the allowed directory are allowed", async () => {
    const { pi } = await session(d, "/skill:srcwork");
    expect(await call(pi, d, "read", { path: "src/a.txt" })).toBeUndefined();
    expect(await call(pi, d, "read", { path: "src/in-link/b.txt" })).toBeUndefined();
    expect(await call(pi, d, "write", { path: "src/new.txt", content: "y" })).toBeUndefined();
  });
});

describe("a malformed action_scope.deny fails closed", () => {
  it("control: a well-formed deny refuses the denied tool and leaves the others", async () => {
    const { pi } = await session(d, "/skill:gooddeny");
    expect((await call(pi, d, "write", { path: "x", content: "y" }))?.block).toBe(true);
    expect(await call(pi, d, "bash", { command: "id" })).toBeUndefined();
  });

  it("a deny.tools that is a string refuses the action", async () => {
    const { pi } = await session(d, "/skill:denystring");
    const r = await call(pi, d, "bash", { command: "id" });
    expect(r?.block).toBe(true);
    expect(r?.reason).toContain("action_scope.deny.tools is malformed");
  });

  it("a malformed deny.paths refuses the action even when deny.tools is well-formed", async () => {
    const { pi } = await session(d, "/skill:denypartial");
    const r = await call(pi, d, "bash", { command: "id" });
    expect(r?.block).toBe(true);
    expect(r?.reason).toContain("action_scope.deny.paths is malformed");
  });
});

describe("a skill path matches a unit path only as a whole path", () => {
  const units = [{ id: "ops", path: "skills/ops/SKILL.md" }];
  const sel = (skillPath: string) => ({ skillPath, skillName: "unnamed", source: "agent" as const });

  it("control: the same path, relative or under a project root, matches", () => {
    expect(matchSkillUnit(units, sel("skills/ops/SKILL.md"))?.id).toBe("ops");
    expect(matchSkillUnit(units, sel("/proj/skills/ops/SKILL.md"))?.id).toBe("ops");
  });

  it("a bare file name, or a path that only shares the tail characters, matches no unit", () => {
    expect(matchSkillUnit(units, sel("SKILL.md"))).toBeUndefined();
    expect(matchSkillUnit(units, sel("/proj/myskills/ops/SKILL.md"))).toBeUndefined();
  });
});
