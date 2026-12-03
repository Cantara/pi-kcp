// The repo's `.pi/kcp.json` is read as a small regular file: a FIFO, a device behind a symlink or an oversized file
// is refused as an invalid config instead of blocking the session.
import { describe, expect, it } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExecResult, SlashCommandInfo } from "@earendil-works/pi-coding-agent";

import register from "../src/index.js";

type Handler = (event: any, ctx: any) => any;

interface Sent {
  content?: string;
}

class FakePi {
  handlers = new Map<string, Handler[]>();
  commands = new Map<string, { handler: Handler }>();
  sent: Sent[] = [];
  notes: string[] = [];
  sessionId = "session-1";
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
  sendMessage(message: Sent): void {
    this.sent.push(message);
  }
  async exec(): Promise<ExecResult> {
    return { stdout: "{}", stderr: "", code: 0, killed: false, truncated: false };
  }
  private ctx(cwd: string): any {
    const id = this.sessionId;
    return {
      cwd,
      hasUI: true,
      isIdle: () => true,
      ui: { notify: (m: string) => this.notes.push(m) },
      sessionManager: { getSessionId: () => id },
    };
  }
  async fire(event: string, payload: any, cwd: string): Promise<any> {
    let result: any;
    for (const handler of this.handlers.get(event) ?? []) result = await handler(payload, this.ctx(cwd));
    return result;
  }
  async command(args: string, cwd: string): Promise<void> {
    await this.commands.get("kcp")!.handler(args, this.ctx(cwd));
  }
  asApi(): ExtensionAPI {
    return this as unknown as ExtensionAPI;
  }
}

import { execFileSync } from "node:child_process";
import { symlink } from "node:fs/promises";

// The repo config is read as a bounded regular file: a path that is not one is refused and the session carries on.
async function sessionOver(dir: string): Promise<{ returned: boolean; note: string | undefined }> {
  const pi = new FakePi();
  register(pi.asApi());
  const settled = await Promise.race([
    pi.fire("session_start", { reason: "startup" }, dir).then(() => true),
    new Promise<boolean>((res) => setTimeout(() => res(false), 3000)),
  ]);
  if (settled) await pi.command("health", dir);
  return { returned: settled, note: pi.notes.at(-1) };
}

describe("repo config file kinds", () => {
  it("a FIFO at .pi/kcp.json is refused and session_start returns", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cfg-kind-"));
    try {
      await mkdir(join(dir, ".pi"));
      execFileSync("mkfifo", [join(dir, ".pi", "kcp.json")]);
      const r = await sessionOver(dir);
      expect(r.returned).toBe(true);
      expect(r.note).toContain("not a regular file");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 15000);

  it("a symlink to a character device at .pi/kcp.json is refused and session_start returns", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cfg-kind-"));
    try {
      await mkdir(join(dir, ".pi"));
      await symlink("/dev/zero", join(dir, ".pi", "kcp.json"));
      const r = await sessionOver(dir);
      expect(r.returned).toBe(true);
      expect(r.note).toContain("not a regular file");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 15000);

  it("a config file larger than the bound is refused", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cfg-kind-"));
    try {
      await mkdir(join(dir, ".pi"));
      await writeFile(join(dir, ".pi", "kcp.json"), JSON.stringify({ enabled: true, pad: "x".repeat(70 * 1024) }));
      const r = await sessionOver(dir);
      expect(r.returned).toBe(true);
      expect(r.note).toContain("larger than");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 15000);

  it("a regular file, and a symlink to one, are read as before", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cfg-kind-"));
    try {
      await mkdir(join(dir, ".pi"));
      await writeFile(join(dir, "real.json"), JSON.stringify({ enabled: true, governance: "full" }));
      await symlink(join(dir, "real.json"), join(dir, ".pi", "kcp.json"));
      const r = await sessionOver(dir);
      expect(r.returned).toBe(true);
      expect(r.note).toContain("configured");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 15000);
});
