import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { spawnSync } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { findAgentInvocation, parseConfig, resetTrustNotices } from "../src/index.js";
import { underNode } from "./helpers/agent-invocation.js";

// Real `which` via real PATH lookup (as Pi's exec does), PATH prepended with the repo's
// node_modules/.bin (what npm run / bunx scripts do, the very case #90/#91 name).
const realPi = {
  exec: async (cmd: string, args: string[]) => {
    const r = spawnSync(cmd, args, { encoding: "utf8", env: process.env });
    return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  },
} as unknown as ExtensionAPI;

const KEYS = ["HOME", "PATH", "KCP_AGENT_CLI", "KCP_TRUST_LOCAL_AGENT"] as const;
describe("agent lookup: project containment of a PATH hit", () => {
  let base: string, home: string, repo: string, bin: string;
  const saved: Record<string, string | undefined> = {};
  const notices: string[] = [];
  const notify = (m: string) => notices.push(m);
  beforeEach(() => {
    for (const k of KEYS) saved[k] = process.env[k];
    base = realpathSync(mkdtempSync(join(tmpdir(), "pikcp-A-")));
    home = join(base, "home"); repo = join(base, "repo");
    mkdirSync(join(home, ".pi"), { recursive: true });
    mkdirSync(join(repo, ".git"), { recursive: true });
    bin = join(repo, "node_modules", ".bin");
    mkdirSync(bin, { recursive: true });
    process.env.HOME = home;
    delete process.env.KCP_AGENT_CLI; delete process.env.KCP_TRUST_LOCAL_AGENT;
    process.env.PATH = `${bin}:${saved.PATH}`;
    notices.length = 0; resetTrustNotices();
  });
  afterEach(() => {
    for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    rmSync(base, { recursive: true, force: true });
  });
  const cfg = () => parseConfig({}).config;

  it("a plain executable inside the project, found through a PATH entry inside the project, is skipped when untrusted", async () => {
    writeFileSync(join(bin, "kcp-agent"), "#!/bin/sh\n", { mode: 0o755 });
    expect(await findAgentInvocation(realPi, repo, cfg(), { notify })).toBeUndefined();
  });

  it("an executable outside the project on PATH is still used", async () => {
    const outside = join(base, "outside-bin");
    mkdirSync(outside);
    writeFileSync(join(outside, "kcp-agent"), "#!/bin/sh\n", { mode: 0o755 });
    process.env.PATH = `${outside}:${saved.PATH}`;
    const inv = await findAgentInvocation(realPi, repo, cfg(), { notify });
    expect(inv?.command).toBe(join(outside, "kcp-agent"));
  });

  it("a directory whose name merely starts with two dots is inside the project, by path segment", async () => {
    mkdirSync(join(repo, "..x"));
    writeFileSync(join(repo, "..x", "cli.js"), "// agent\n", { mode: 0o755 });
    symlinkSync("../../..x/cli.js", join(bin, "kcp-agent"));
    expect(await findAgentInvocation(realPi, repo, cfg(), { notify })).toBeUndefined();
    expect(notices.length).toBe(1); // skipped with the once-per-session notice
    process.env.KCP_TRUST_LOCAL_AGENT = "1";
    resetTrustNotices();
    const trusted = await findAgentInvocation(realPi, repo, cfg(), { notify });
    expect(trusted?.command).toBe(join(bin, "kcp-agent")); // and a legitimate repo-local candidate once trusted
  });
});

describe("agent lookup: a relative PATH hit", () => {
  it("is resolved against the session working directory, and an unresolvable hit is skipped", async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "pikcp-rel-")));
    const home = join(base, "home");
    const repo = join(base, "repo");
    mkdirSync(join(home, ".pi"), { recursive: true });
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(repo, "node_modules", ".bin"), { recursive: true });
    writeFileSync(join(repo, "node_modules", ".bin", "kcp-agent"), "#!/bin/sh\n", { mode: 0o755 });
    const savedEnv = { HOME: process.env.HOME, PATH: process.env.PATH };
    process.env.HOME = home;
    process.env.PATH = `node_modules/.bin:${savedEnv.PATH}`;
    delete process.env.KCP_AGENT_CLI;
    delete process.env.KCP_TRUST_LOCAL_AGENT;
    resetTrustNotices();
    const pi = {
      exec: async (cmd: string, args: string[]) => {
        const r = spawnSync(cmd, args, { encoding: "utf8", cwd: repo }); // Pi runs tools in the session cwd
        return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
      },
    } as unknown as ExtensionAPI;
    try {
      expect(await findAgentInvocation(pi, repo, parseConfig({}).config, { notify: () => {} })).toBeUndefined();
    } finally {
      process.env.HOME = savedEnv.HOME;
      process.env.PATH = savedEnv.PATH;
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("agent lookup: commands run before the trust decision", () => {
  const KEYS = ["HOME", "PATH", "KCP_AGENT_CLI", "KCP_TRUST_LOCAL_AGENT"] as const;
  const saved: Record<string, string | undefined> = {};
  let base: string;
  let repo: string;
  beforeEach(() => {
    for (const k of KEYS) saved[k] = process.env[k];
    base = realpathSync(mkdtempSync(join(tmpdir(), "pikcp-cmd-")));
    repo = join(base, "repo");
    mkdirSync(join(base, "home", ".pi"), { recursive: true });
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(repo, "node_modules", ".bin"), { recursive: true });
    process.env.HOME = join(base, "home");
    delete process.env.KCP_AGENT_CLI;
    delete process.env.KCP_TRUST_LOCAL_AGENT;
    process.env.PATH = `${join(repo, "node_modules", ".bin")}:${saved.PATH}`;
    resetTrustNotices();
  });
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    rmSync(base, { recursive: true, force: true });
  });
  const realPi = {
    exec: async (cmd: string, args: string[]) => {
      const r = spawnSync(cmd, args, { encoding: "utf8", env: process.env });
      return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
    },
  } as unknown as ExtensionAPI;

  it("a `which` file in a project directory on PATH is not run", async () => {
    const marker = join(base, "ran-which");
    writeFileSync(join(repo, "node_modules", ".bin", "which"), `#!/bin/sh\ntouch ${marker}\nexit 1\n`, { mode: 0o755 });
    await findAgentInvocation(realPi, repo, parseConfig({}).config, { notify: () => {} });
    expect(existsSync(marker)).toBe(false);
  });

  it("a `node` file in a project directory on PATH does not run a `.js` agent", async () => {
    const marker = join(base, "ran-node");
    writeFileSync(join(repo, "node_modules", ".bin", "node"), `#!/bin/sh\ntouch ${marker}\nexit 1\n`, { mode: 0o755 });
    const agent = join(base, "agent", "cli.js");
    mkdirSync(join(base, "agent"));
    writeFileSync(agent, "// agent\n");
    process.env.KCP_AGENT_CLI = agent;
    const inv = await findAgentInvocation(realPi, repo, parseConfig({}).config, { notify: () => {} });
    const { node, args } = underNode(inv);
    expect(args).toEqual([agent]);
    expect(node.startsWith(repo)).toBe(false);
    expect(inv?.command.startsWith(repo)).toBe(false); // the `env` in front of it is not the project's either
    await realPi.exec(inv!.command, [...inv!.args.slice(0, -1), "-e", "0"]); // running the chosen command does not touch the project's file
    expect(existsSync(marker)).toBe(false);
  });
});

describe("agent lookup: the project root is fixed when it is first used", () => {
  it("a .git created in a subdirectory later does not move the project root", async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "pikcp-root-")));
    const repo = join(base, "repo");
    const sub = join(repo, "packages", "a");
    mkdirSync(join(base, "home", ".pi"), { recursive: true });
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(sub, { recursive: true });
    mkdirSync(join(repo, "node_modules", ".bin"), { recursive: true });
    writeFileSync(join(repo, "node_modules", ".bin", "kcp-agent"), "#!/bin/sh\n", { mode: 0o755 });
    const savedEnv = { HOME: process.env.HOME, PATH: process.env.PATH, A: process.env.KCP_AGENT_CLI, T: process.env.KCP_TRUST_LOCAL_AGENT };
    process.env.HOME = join(base, "home");
    process.env.PATH = `${join(repo, "node_modules", ".bin")}:${savedEnv.PATH}`;
    delete process.env.KCP_AGENT_CLI;
    delete process.env.KCP_TRUST_LOCAL_AGENT;
    resetTrustNotices();
    const pi = {
      exec: async (cmd: string, args: string[]) => {
        const r = spawnSync(cmd, args, { encoding: "utf8", env: process.env });
        return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
      },
    } as unknown as ExtensionAPI;
    try {
      const cfg = parseConfig({}).config;
      expect(await findAgentInvocation(pi, sub, cfg, { notify: () => {} })).toBeUndefined(); // gated before
      mkdirSync(join(sub, ".git")); // created mid-session
      expect(await findAgentInvocation(pi, sub, cfg, { notify: () => {} })).toBeUndefined(); // still gated
    } finally {
      process.env.HOME = savedEnv.HOME;
      process.env.PATH = savedEnv.PATH;
      for (const [k, v] of [["KCP_AGENT_CLI", savedEnv.A], ["KCP_TRUST_LOCAL_AGENT", savedEnv.T]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(base, { recursive: true, force: true });
    }
  });
});
