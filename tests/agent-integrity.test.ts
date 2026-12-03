import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { findAgentInvocation, parseConfig, resetTrustNotices } from "../src/index.js";
import { scrubbed, underNode } from "./helpers/agent-invocation.js";

// An agent the user has pinned by sha-256 is used only while the file still has that hash. The expected hash comes
// from the user's own configuration or environment, never from the repository.
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const noExec = { exec: async () => ({ code: 1, stdout: "", stderr: "" }) } as unknown as ExtensionAPI;
const KEYS = ["HOME", "KCP_AGENT_CLI", "KCP_AGENT_SHA256", "KCP_AGENT_TREE_SHA256", "KCP_TRUST_LOCAL_AGENT", "NODE_OPTIONS", "NODE_PATH"] as const;

describe("agent integrity pin", () => {
  const saved: Record<string, string | undefined> = {};
  const notices: string[] = [];
  let base: string;
  let repo: string;
  let agent: string;
  const notify = (m: string) => notices.push(m);
  const cfg = () => parseConfig({}).config;
  const find = () => findAgentInvocation(noExec, repo, cfg(), { notify });
  const writeUser = (c: Record<string, unknown>) => writeFileSync(join(base, "home", ".pi", "kcp.json"), JSON.stringify(c));

  beforeEach(() => {
    for (const k of KEYS) saved[k] = process.env[k];
    base = realpathSync(mkdtempSync(join(tmpdir(), "pikcp-integrity-")));
    repo = join(base, "repo");
    mkdirSync(join(base, "home", ".pi"), { recursive: true });
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(repo, ".pi"), { recursive: true });
    agent = join(base, "agent", "cli.js");
    mkdirSync(join(base, "agent"));
    writeFileSync(agent, "// the agent\n");
    process.env.HOME = join(base, "home");
    process.env.KCP_AGENT_CLI = agent;
    for (const k of ["KCP_AGENT_SHA256", "KCP_AGENT_TREE_SHA256", "KCP_TRUST_LOCAL_AGENT", "NODE_OPTIONS", "NODE_PATH"]) delete process.env[k];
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

  it("without a pin the agent is used as before", async () => {
    expect(underNode(await find()).args).toEqual([agent]);
  });

  it("a pin in the user's configuration that matches the file lets it run", async () => {
    writeUser({ agentSha256: sha("// the agent\n") });
    expect(underNode(await find()).args).toEqual([agent]);
    expect(notices).toEqual([]);
  });

  it("a pin in the environment that matches the file lets it run", async () => {
    process.env.KCP_AGENT_SHA256 = sha("// the agent\n");
    expect(underNode(await find()).args).toEqual([agent]);
  });

  it("a hash that does not match refuses the agent, naming the path and the hash it has", async () => {
    writeUser({ agentSha256: sha("something else") });
    expect(await find()).toBeUndefined();
    expect(notices.length).toBe(1);
    expect(notices[0]).toContain(agent);
    expect(notices[0]).toContain(sha("// the agent\n"));
    expect(notices[0]).toContain("The pin covers this file only; set agentTreeSha256 to cover the package and its dependencies (/kcp agent digest).");
  });

  it("the pin is compared case-insensitively and surrounding whitespace is ignored", async () => {
    process.env.KCP_AGENT_SHA256 = `  ${sha("// the agent\n").toUpperCase()}\n`;
    expect(underNode(await find()).args).toEqual([agent]);
  });

  it("a pin that is not a sha-256 refuses every agent instead of being ignored", async () => {
    process.env.KCP_AGENT_SHA256 = "not-a-hash";
    expect(await find()).toBeUndefined();
    expect(notices.join(" ")).toContain("64 hexadecimal digits"); // says the pin is malformed, not just that the hash differs
  });

  it("a pin in the repository's own .pi/kcp.json is ignored", async () => {
    writeFileSync(join(repo, ".pi", "kcp.json"), JSON.stringify({ agentSha256: sha("something else") }));
    expect(underNode(await find()).args).toEqual([agent]);
  });

  it("a file changed after it was first accepted is checked again and refused", async () => {
    process.env.KCP_AGENT_SHA256 = sha("// the agent\n");
    expect(underNode(await find()).args).toEqual([agent]);
    writeFileSync(agent, "// the agent\n"); // same bytes, new write: still accepted
    expect(underNode(await find()).args).toEqual([agent]);
    writeFileSync(agent, "// changed!!!\n");
    utimesSync(agent, new Date(), new Date(Date.now() + 5000)); // an edit that keeps size and time cannot hide
    expect(await find()).toBeUndefined();
  });

  it("an edit of the same size and modification time is still caught", async () => {
    process.env.KCP_AGENT_SHA256 = sha("// the agent\n");
    expect(underNode(await find()).args).toEqual([agent]);
    const { mtime } = (await import("node:fs")).statSync(agent);
    writeFileSync(agent, "// THE AGENT\n"); // same length
    utimesSync(agent, mtime, mtime);
    expect(await find()).toBeUndefined();
  });

  it("a candidate that does not match is skipped and the next one that does is used", async () => {
    const second = join(base, "agent", "second.js");
    writeFileSync(second, "// second\n");
    writeUser({ agentCli: second });
    process.env.KCP_AGENT_SHA256 = sha("// second\n");
    expect(underNode(await find()).args).toEqual([second]);
  });

  it("the file is hashed where a symlink leads", async () => {
    const link = join(base, "agent", "link.js");
    symlinkSync(agent, link);
    process.env.KCP_AGENT_CLI = link;
    process.env.KCP_AGENT_SHA256 = sha("// the agent\n");
    expect(underNode(await find()).args).toEqual([link]);
    process.env.KCP_AGENT_SHA256 = sha("// other\n");
    expect(await find()).toBeUndefined();
  });

  it("an agent found on PATH is held to the pin too", async () => {
    delete process.env.KCP_AGENT_CLI;
    const outside = join(base, "outside-bin", "kcp-agent");
    mkdirSync(join(base, "outside-bin"));
    writeFileSync(outside, "#!/bin/sh\n", { mode: 0o755 });
    const viaWhich = { exec: async () => ({ code: 0, stdout: `${outside}\n`, stderr: "" }) } as unknown as ExtensionAPI;
    const lookup = () => findAgentInvocation(viaWhich, repo, cfg(), { notify });
    process.env.KCP_AGENT_SHA256 = sha("#!/bin/sh\n");
    expect(scrubbed(await lookup())).toEqual([outside]); // a pinned agent of any kind starts without NODE_OPTIONS and NODE_PATH
    process.env.KCP_AGENT_SHA256 = sha("something else");
    expect(await lookup()).toBeUndefined();
  });
});
