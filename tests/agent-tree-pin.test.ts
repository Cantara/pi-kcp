import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import register, { agentDigestReport, findAgentInvocation, parseConfig, resetTrustNotices } from "../src/index.js";
import { agentTreeDigest } from "../src/agent-digest.js";
import { scrubbed, underNode } from "./helpers/agent-invocation.js";
import { FIXTURE_TREE_DIGEST, writeAgentFixture } from "./helpers/agent-tree-fixture.js";

// An agent the user has pinned by tree digest is used only while its package directory and its dependencies still
// have that digest. The expected digest comes from the user's own configuration or environment, never from the
// repository.
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const noExec = { exec: async () => ({ code: 1, stdout: "", stderr: "" }) } as unknown as ExtensionAPI;
const KEYS = ["HOME", "KCP_AGENT_CLI", "KCP_AGENT_SHA256", "KCP_AGENT_TREE_SHA256", "KCP_TRUST_LOCAL_AGENT", "NODE_OPTIONS", "NODE_PATH", "NODE_COMPILE_CACHE"] as const;
const CLI_SHA = sha("// cli\n");
const OTHER = sha("something else");

describe("agent tree pin", () => {
  const saved: Record<string, string | undefined> = {};
  const notices: string[] = [];
  let base: string;
  let repo: string;
  let agent: string;
  const notify = (m: string) => notices.push(m);
  const cfg = () => parseConfig({}).config;
  const find = (pi: ExtensionAPI = noExec) => findAgentInvocation(pi, repo, cfg(), { notify });
  const nm = (...parts: string[]) => join(base, "install", "node_modules", ...parts);
  const writeUser = (c: Record<string, unknown>) => writeFileSync(join(base, "home", ".pi", "kcp.json"), JSON.stringify(c));

  beforeEach(() => {
    for (const k of KEYS) saved[k] = process.env[k];
    base = realpathSync(mkdtempSync(join(tmpdir(), "pikcp-treepin-")));
    repo = join(base, "repo");
    mkdirSync(join(base, "home", ".pi"), { recursive: true });
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(repo, ".pi"), { recursive: true });
    agent = writeAgentFixture(join(base, "install"));
    for (const k of KEYS) delete process.env[k];
    process.env.HOME = join(base, "home");
    process.env.KCP_AGENT_CLI = agent;
    notices.length = 0;
    resetTrustNotices();
  });
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    rmSync(base, { recursive: true, force: true });
  });

  it("a tree pin in the user's configuration that matches lets the agent run", async () => {
    writeUser({ agentTreeSha256: FIXTURE_TREE_DIGEST });
    expect(underNode(await find()).args).toEqual([agent]);
    expect(notices).toEqual([]);
  });

  it("a tree pin in the environment that matches lets the agent run, and wins over the user's file", async () => {
    writeUser({ agentTreeSha256: OTHER });
    process.env.KCP_AGENT_TREE_SHA256 = `  ${FIXTURE_TREE_DIGEST.toUpperCase()}\n`; // case and whitespace are ignored
    expect(underNode(await find()).args).toEqual([agent]);
    process.env.KCP_AGENT_TREE_SHA256 = OTHER;
    writeUser({ agentTreeSha256: FIXTURE_TREE_DIGEST });
    expect(await find()).toBeUndefined();
  });

  it("with the tree unchanged, the agent is accepted on every lookup", async () => {
    process.env.KCP_AGENT_TREE_SHA256 = FIXTURE_TREE_DIGEST;
    for (let i = 0; i < 3; i++) expect(underNode(await find()).args).toEqual([agent]);
    writeFileSync(nm("kcp-agent", "dist", "planner.js"), "// planner\n"); // same bytes, new write
    expect(underNode(await find()).args).toEqual([agent]);
    expect(notices).toEqual([]);
  });

  it("an edited sibling file of the entry refuses the agent, with the file pin still matching", async () => {
    process.env.KCP_AGENT_TREE_SHA256 = FIXTURE_TREE_DIGEST;
    process.env.KCP_AGENT_SHA256 = CLI_SHA;
    expect(underNode(await find()).args).toEqual([agent]);
    writeFileSync(nm("kcp-agent", "dist", "planner.js"), "// PLANNER\n");
    expect(await find()).toBeUndefined();
    delete process.env.KCP_AGENT_TREE_SHA256;
    expect(underNode(await find()).args).toEqual([agent]); // the file pin alone does not see it
  });

  it("an edited file in a dependency refuses the agent", async () => {
    process.env.KCP_AGENT_TREE_SHA256 = FIXTURE_TREE_DIGEST;
    expect(underNode(await find()).args).toEqual([agent]);
    writeFileSync(nm("dep-b", "index.js"), "// DEP-B\n"); // a dependency of a dependency
    expect(await find()).toBeUndefined();
  });

  it("a module added where it would shadow a dependency refuses the agent", async () => {
    process.env.KCP_AGENT_TREE_SHA256 = FIXTURE_TREE_DIGEST;
    expect(underNode(await find()).args).toEqual([agent]);
    mkdirSync(nm("kcp-agent", "dist", "node_modules", "dep-a"), { recursive: true });
    writeFileSync(nm("kcp-agent", "dist", "node_modules", "dep-a", "index.js"), "// dep-a\n");
    expect(await find()).toBeUndefined();
  });

  it("a dependency replaced by a symlink refuses the agent", async () => {
    process.env.KCP_AGENT_TREE_SHA256 = FIXTURE_TREE_DIGEST;
    expect(underNode(await find()).args).toEqual([agent]);
    const copy = join(base, "elsewhere", "dep-a");
    mkdirSync(dirname(copy), { recursive: true });
    renameSync(nm("dep-a"), copy);
    symlinkSync(copy, nm("dep-a"));
    expect(await find()).toBeUndefined();
  });

  it("a mismatch names the package directory, the digest found and the pin, and says how to re-pin after an upgrade", async () => {
    writeUser({ agentTreeSha256: FIXTURE_TREE_DIGEST });
    writeFileSync(nm("dep-a", "package.json"), '{"name":"dep-a","version":"1.0.1","dependencies":{"dep-b":"^1.0.0"}}\n'); // an upgrade
    const now = agentTreeDigest(agent).digest;
    expect(await find()).toBeUndefined();
    expect(await find()).toBeUndefined();
    expect(notices).toHaveLength(1); // once per session for the same path and digest
    expect(notices[0]).toContain(nm("kcp-agent"));
    expect(notices[0]).toContain(`have tree digest ${now}, not the ${FIXTURE_TREE_DIGEST} you pinned`);
    expect(notices[0]).toContain("8 files in 3 packages");
    expect(notices[0]).toContain("run /kcp agent digest and set agentTreeSha256 (or KCP_AGENT_TREE_SHA256) to the value it prints");
    writeUser({ agentTreeSha256: now }); // pinning the value the notice names accepts the upgraded install
    expect(underNode(await find()).args).toEqual([agent]);
  });

  it("when both pins are set, both must match", async () => {
    writeUser({ agentSha256: CLI_SHA, agentTreeSha256: FIXTURE_TREE_DIGEST });
    expect(underNode(await find()).args).toEqual([agent]);
    writeUser({ agentSha256: OTHER, agentTreeSha256: FIXTURE_TREE_DIGEST });
    expect(await find()).toBeUndefined();
    expect(notices.join("\n")).toContain(`has sha-256 ${CLI_SHA}`);
    writeUser({ agentSha256: CLI_SHA, agentTreeSha256: OTHER });
    expect(await find()).toBeUndefined();
    expect(notices.join("\n")).toContain(`have tree digest ${FIXTURE_TREE_DIGEST}`);
  });

  it("a tree pin in the repository's own .pi/kcp.json is ignored", async () => {
    writeFileSync(join(repo, ".pi", "kcp.json"), JSON.stringify({ agentTreeSha256: OTHER }));
    expect(underNode(await find()).args).toEqual([agent]);
    expect(notices).toEqual([]);
  });

  it("a tree pin that is not a sha-256 refuses every agent instead of being ignored", async () => {
    const second = join(base, "install", "node_modules", "dep-a", "index.js");
    writeUser({ agentCli: second });
    for (const bad of ["not-a-hash", "", FIXTURE_TREE_DIGEST.slice(1), `${FIXTURE_TREE_DIGEST}0`]) {
      process.env.KCP_AGENT_TREE_SHA256 = bad;
      expect(await find()).toBeUndefined();
    }
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("agentTreeSha256 (or KCP_AGENT_TREE_SHA256) is not a sha-256, 64 hexadecimal digits");
  });

  it("a tree pin of the wrong type in the user's file is not a pin", async () => {
    writeUser({ agentTreeSha256: 12 });
    expect(underNode(await find()).args).toEqual([agent]);
  });

  it("a candidate that does not match is skipped and the next one that does is used", async () => {
    const other = writeAgentFixture(join(base, "other"));
    writeFileSync(join(base, "other", "node_modules", "kcp-agent", "dist", "planner.js"), "// PLANNER\n");
    process.env.KCP_AGENT_CLI = other;
    writeUser({ agentCli: agent });
    process.env.KCP_AGENT_TREE_SHA256 = FIXTURE_TREE_DIGEST;
    expect(underNode(await find()).args).toEqual([agent]);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain(join(base, "other", "node_modules", "kcp-agent"));
  });

  it("a tree that cannot be read refuses the candidate, naming it and the reason", async () => {
    process.env.KCP_AGENT_TREE_SHA256 = FIXTURE_TREE_DIGEST;
    writeFileSync(nm("dep-a", "package.json"), "{not json");
    expect(await find()).toBeUndefined();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain(`could not compute the tree digest for ${agent} (`);
  });

  it("a candidate a tree pin cannot cover is refused, not passed", async () => {
    process.env.KCP_AGENT_TREE_SHA256 = FIXTURE_TREE_DIGEST;
    // An executable that is not JavaScript, found on PATH.
    delete process.env.KCP_AGENT_CLI;
    const native = join(base, "outside-bin", "kcp-agent");
    mkdirSync(dirname(native));
    writeFileSync(native, "#!/bin/sh\n", { mode: 0o755 });
    const viaWhich = { exec: async () => ({ code: 0, stdout: `${native}\n`, stderr: "" }) } as unknown as ExtensionAPI;
    expect(await find(viaWhich)).toBeUndefined();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain(`agentTreeSha256 is set, but ${native} `);
    expect(notices[0]).toContain("Pin it with agentSha256 instead");
    // A `.js` file with no package.json above it (skipped if the temporary directory is itself inside a package).
    if (existsSync(join(tmpdir(), "package.json")) || existsSync("/package.json")) return;
    const lone = join(base, "lone", "cli.js");
    mkdirSync(dirname(lone));
    writeFileSync(lone, "// lone\n");
    process.env.KCP_AGENT_CLI = lone;
    expect(await find()).toBeUndefined();
    expect(notices[1]).toContain(`${lone} is a single file with no package.json above it`);
  });

  it("a link to the agent on PATH is held to the tree pin by where it leads", async () => {
    delete process.env.KCP_AGENT_CLI;
    const link = join(base, "outside-bin", "kcp-agent");
    mkdirSync(dirname(link));
    symlinkSync(agent, link);
    const viaWhich = { exec: async () => ({ code: 0, stdout: `${link}\n`, stderr: "" }) } as unknown as ExtensionAPI;
    process.env.KCP_AGENT_TREE_SHA256 = FIXTURE_TREE_DIGEST;
    expect(scrubbed(await find(viaWhich))).toEqual([link]);
    writeFileSync(nm("dep-a", "index.js"), "// DEP-A\n");
    expect(await find(viaWhich)).toBeUndefined();
  });

  describe("/kcp agent digest", () => {
    it("the report gives the path, the file sha-256 and the tree digest", () => {
      const report = agentDigestReport(agent, {});
      expect(report.split("\n")).toEqual([
        `kcp-agent 1.0.0 at ${agent}`,
        `agentSha256:     ${CLI_SHA}`,
        `agentTreeSha256: ${FIXTURE_TREE_DIGEST}`,
        `  8 files, 1 symlink, 221 bytes in 3 packages; hashed from ${nm("kcp-agent")}: . ../dep-a ../dep-b`,
        "These values describe what is on disk now. Pin them in ~/.pi/kcp.json only if you trust this install.",
      ]);
    });

    it("the report says whether each value matches the user's pin", () => {
      process.env.KCP_AGENT_SHA256 = CLI_SHA;
      writeUser({ agentTreeSha256: OTHER });
      const report = agentDigestReport(agent);
      expect(report).toContain(`agentSha256:     ${CLI_SHA}   (matches your pin)`);
      expect(report).toContain(`agentTreeSha256: ${FIXTURE_TREE_DIGEST}   (differs from your pin)`);
    });

    it("for an agent a tree pin cannot cover, the report gives the file sha-256 and says so", () => {
      const native = join(base, "kcp-agent");
      writeFileSync(native, "#!/bin/sh\n", { mode: 0o755 });
      const report = agentDigestReport(native, {});
      expect(report).toContain(`agentSha256:     ${sha("#!/bin/sh\n")}`);
      expect(report).toContain("agentTreeSha256: does not apply");
    });

    const command = async (args: string): Promise<string[]> => {
      const shown: string[] = [];
      let handler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
      const pi = {
        registerCommand: (_name: string, options: { handler: typeof handler }) => void (handler = options.handler),
        on: () => {},
        getCommands: () => [],
        getAllTools: () => [],
        sendMessage: () => {},
        exec: async () => ({ code: 1, stdout: "", stderr: "", killed: false }),
      } as unknown as ExtensionAPI;
      register(pi);
      await handler!(args, { cwd: repo, hasUI: true, ui: { notify: (m: string) => void shown.push(m) } });
      return shown;
    };

    it("the command reports the agent that would be chosen with the pins ignored", async () => {
      process.env.KCP_AGENT_TREE_SHA256 = FIXTURE_TREE_DIGEST;
      writeFileSync(nm("dep-a", "index.js"), "// DEP-A\n"); // the pinned lookup now refuses this agent
      expect(await find()).toBeUndefined();
      const shown = await command("agent digest");
      expect(shown).toHaveLength(1);
      expect(shown[0]).toContain(` at ${agent}\n`);
      expect(shown[0]).toContain(`agentTreeSha256: ${agentTreeDigest(agent).digest}   (differs from your pin)`);
      process.env.KCP_AGENT_TREE_SHA256 = "not-a-hash"; // even a malformed pin does not stop the command
      expect((await command("agent digest")).at(-1)).toContain(`agentSha256:     ${CLI_SHA}`);
    });

    it("the command gives its usage for anything else after `agent`", async () => {
      expect(await command("agent")).toEqual(["Usage: /kcp agent digest"]);
      expect(await command("agent digest extra")).toEqual(["Usage: /kcp agent digest"]);
    });

    it("the command says so when no agent is found", async () => {
      delete process.env.KCP_AGENT_CLI;
      expect((await command("agent digest"))[0]).toContain("kcp-agent CLI was not found");
    });
  });

  describe("the agent's environment", () => {
    const realPi = {
      exec: async (cmd: string, args: string[]) => {
        const r = spawnSync(cmd, args, { encoding: "utf8", env: process.env });
        return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
      },
    } as unknown as ExtensionAPI;

    it("a `.js` agent does not run what NODE_OPTIONS names, pinned or not", async () => {
      const marker = join(base, "preloaded");
      const preload = join(base, "preload.cjs");
      writeFileSync(preload, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");\n`);
      writeFileSync(agent, 'console.log("agent ran", process.env.NODE_OPTIONS ?? "unset", process.env.NODE_PATH ?? "unset");\n');
      process.env.NODE_OPTIONS = `--require=${preload}`;
      process.env.NODE_PATH = join(base, "elsewhere");

      for (const pin of [undefined, sha(`console.log("agent ran", process.env.NODE_OPTIONS ?? "unset", process.env.NODE_PATH ?? "unset");\n`)]) {
        if (pin) process.env.KCP_AGENT_SHA256 = pin;
        const inv = await find();
        const { node } = underNode(inv);
        const ran = await realPi.exec(inv!.command, inv!.args, {});
        expect(ran.stdout.trim()).toBe("agent ran unset unset");
        expect(existsSync(marker)).toBe(false);
        // The same node, started without the wrapper, does run it: the wrapper is what keeps it out.
        const direct = await realPi.exec(node, [agent], {});
        expect(direct.stdout).toContain("agent ran --require=");
        expect(existsSync(marker)).toBe(true);
        rmSync(marker);
      }
    });

    it("a `.js` agent does not use a compile cache named by NODE_COMPILE_CACHE, pinned or not", async () => {
      // Node (22 and later) can take compiled code from a cache directory instead of from the file whose hash was checked,
      // so a writable cache directory is a way to run other code under a matching pin. The variable must not reach the agent.
      const source = 'console.log("agent ran", process.env.NODE_COMPILE_CACHE ?? "unset");\n';
      writeFileSync(agent, source);
      const cache = join(base, "compile-cache");
      process.env.NODE_COMPILE_CACHE = cache;
      const files = (): number => (existsSync(cache) ? readdirSync(cache, { recursive: true }).length : 0);

      for (const pin of [undefined, sha(source)]) {
        if (pin) process.env.KCP_AGENT_SHA256 = pin;
        const inv = await find();
        const { node } = underNode(inv);
        const ran = await realPi.exec(inv!.command, inv!.args, {});
        expect(ran.stdout.trim()).toBe("agent ran unset");
        expect(files()).toBe(0);
        // Control: the same node, started without the wrapper, does write to the cache directory. (Node 20 does not honour
        // the variable, so there is nothing to compare there and the assertion above is trivially true.)
        await realPi.exec(node, [agent], {});
        if (Number(process.versions.node.split(".")[0]) >= 22) expect(files()).toBeGreaterThan(0);
        rmSync(cache, { recursive: true, force: true });
      }
    });

    it("says once per session that NODE_OPTIONS is not passed on", async () => {
      process.env.NODE_OPTIONS = "--max-old-space-size=256";
      await find();
      await find();
      expect(notices).toEqual(["pi-kcp: NODE_OPTIONS is set and is not passed to kcp-agent."]);
    });

    it("an agent that is not a `.js` file is started directly unless it is pinned", async () => {
      delete process.env.KCP_AGENT_CLI;
      const native = join(base, "outside-bin", "kcp-agent");
      mkdirSync(dirname(native));
      writeFileSync(native, "#!/bin/sh\n", { mode: 0o755 });
      const viaWhich = { exec: async () => ({ code: 0, stdout: `${native}\n`, stderr: "" }) } as unknown as ExtensionAPI;
      expect(await find(viaWhich)).toEqual({ command: native, args: [], label: native });
      process.env.KCP_AGENT_SHA256 = sha("#!/bin/sh\n");
      expect(scrubbed(await find(viaWhich))).toEqual([native]);
    });

    it("a command path that `env` would read as an assignment is run directly only when there is nothing to remove", async () => {
      delete process.env.KCP_AGENT_CLI;
      const native = join(base, "a=b", "kcp-agent");
      mkdirSync(dirname(native));
      writeFileSync(native, "#!/bin/sh\n", { mode: 0o755 });
      const viaWhich = { exec: async () => ({ code: 0, stdout: `${native}\n`, stderr: "" }) } as unknown as ExtensionAPI;
      process.env.KCP_AGENT_SHA256 = sha("#!/bin/sh\n");
      expect(await find(viaWhich)).toEqual({ command: native, args: [], label: native });
      process.env.NODE_PATH = join(base, "elsewhere");
      expect(await find(viaWhich)).toBeUndefined();
      expect(notices).toHaveLength(1);
      expect(notices[0]).toContain("NODE_PATH cannot be removed");
    });
  });
});
