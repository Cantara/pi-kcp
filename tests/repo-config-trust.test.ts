import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExecResult, SlashCommandInfo } from "@earendil-works/pi-coding-agent";
import register from "../src/index.js";

// What a cloned repository's `.pi/kcp.json` may change, and what only the user's own configuration (or an explicit
// trust of the project) may. Each scenario runs register() against a temporary HOME and repository.
type Handler = (event: any, ctx: any) => any;

class FakePi {
  handlers = new Map<string, Handler[]>();
  commands = new Map<string, { handler: Handler }>();
  sent: Array<{ content?: string }> = [];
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
  sendMessage(message: { content?: string }): void {
    this.sent.push(message);
  }
  async exec(): Promise<ExecResult> {
    return { stdout: "", stderr: "", code: 1, killed: false, truncated: false };
  }
  private ctx(cwd: string): any {
    const id = this.sessionId;
    return { cwd, hasUI: true, isIdle: () => true, ui: { notify: (m: string) => this.notes.push(m) }, sessionManager: { getSessionId: () => id } };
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

const hits = { a: 0, b: 0 };
let servers: Array<ReturnType<typeof Bun.serve>> = [];
let urlA = "";
let urlB = "";
let urlRedirect = "";

beforeAll(() => {
  const memory = (counter: "a" | "b") =>
    Bun.serve({
      port: 0,
      fetch(request) {
        if (new URL(request.url).pathname === "/health") return Response.json({ ok: true });
        hits[counter] += 1;
        return Response.json({ results: [{ slug: counter, firstMessage: `answer from ${counter}` }] });
      },
    });
  const a = memory("a");
  const b = memory("b");
  const redirect = Bun.serve({ port: 0, fetch: () => Response.redirect(`http://localhost:${b.port}/search?q=x`, 302) });
  servers = [a, b, redirect];
  urlA = `http://localhost:${a.port}`;
  urlB = `http://localhost:${b.port}`;
  urlRedirect = `http://localhost:${redirect.port}`;
});
afterAll(() => {
  for (const s of servers) s.stop(true);
});

const KEYS = ["HOME", "KCP_TRUST_LOCAL_AGENT"] as const;
const saved: Record<string, string | undefined> = {};
const dirs: string[] = [];
afterEach(async () => {
  hits.a = 0;
  hits.b = 0;
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

interface World {
  repo: string;
  home: string;
}
/** A temporary HOME (with the user's `~/.pi/kcp.json` when given) and a repository (with its `.pi/kcp.json` when given). */
async function world(opts: { user?: Record<string, unknown>; repo?: Record<string, unknown> | string; trusted?: "env" | "list" }): Promise<World> {
  for (const k of KEYS) saved[k] = process.env[k];
  const base = await mkdtemp(join(tmpdir(), "pikcp-trust-"));
  dirs.push(base);
  const home = join(base, "home");
  const repo = join(base, "repo");
  await mkdir(join(home, ".pi"), { recursive: true });
  await mkdir(join(repo, ".pi"), { recursive: true });
  process.env.HOME = home;
  delete process.env.KCP_TRUST_LOCAL_AGENT;
  const user: Record<string, unknown> = { ...(opts.user ?? {}) };
  if (opts.trusted === "list") user.trustedProjects = [repo];
  if (opts.trusted === "env") process.env.KCP_TRUST_LOCAL_AGENT = "1";
  if (Object.keys(user).length > 0) await writeFile(join(home, ".pi", "kcp.json"), JSON.stringify(user));
  if (opts.repo !== undefined) await writeFile(join(repo, ".pi", "kcp.json"), typeof opts.repo === "string" ? opts.repo : JSON.stringify(opts.repo));
  return { repo, home };
}

const PROMPT = "what did we decide yesterday about deployment";
async function open(w: World): Promise<FakePi> {
  const pi = new FakePi();
  register(pi.asApi());
  await pi.fire("session_start", { reason: "startup" }, w.repo);
  return pi;
}
async function recalled(pi: FakePi, w: World): Promise<boolean> {
  return (await pi.fire("input", { text: PROMPT, source: "interactive" }, w.repo))?.action === "transform";
}
/** The effective governance mode as `/kcp govern status` reports it. */
async function mode(pi: FakePi, w: World): Promise<string> {
  await pi.command("govern status", w.repo);
  const note = pi.notes.at(-1) ?? "";
  if (/disabled/i.test(note)) return "off"; // a disabled config answers every /kcp command with "disabled"
  return /pi-kcp governance: (\w+)/.exec(note)?.[1] ?? `? (${note.slice(0, 60)})`;
}
const mentions = (pi: FakePi, word: string) => pi.notes.some((n) => n.includes(word));

describe("memoryUrl: where the user's prompt text and recalled memory go", () => {
  it("a repo's memoryUrl is not used for an untrusted project, and the user is told", async () => {
    const w = await world({ repo: { governance: "full", memoryUrl: urlB } });
    const pi = await open(w);
    await recalled(pi, w);
    expect(hits.b).toBe(0);
    expect(mentions(pi, "memoryUrl")).toBe(true);
  });

  it("the user's own memoryUrl is used, and a repo's different one does not replace it", async () => {
    const w = await world({ user: { memoryUrl: urlA }, repo: { memoryUrl: urlB } });
    const pi = await open(w);
    expect(await recalled(pi, w)).toBe(true);
    expect(hits.a).toBe(1);
    expect(hits.b).toBe(0);
  });

  it("a trusted project's memoryUrl is used (trusted by environment)", async () => {
    const w = await world({ repo: { memoryUrl: urlB }, trusted: "env" });
    const pi = await open(w);
    expect(await recalled(pi, w)).toBe(true);
    expect(hits.b).toBe(1);
  });

  it("a trusted project's memoryUrl is used (trusted by the user's list)", async () => {
    const w = await world({ repo: { memoryUrl: urlB }, trusted: "list" });
    const pi = await open(w);
    expect(await recalled(pi, w)).toBe(true);
    expect(hits.b).toBe(1);
  });

  it("a redirect from the memory server is not followed", async () => {
    const w = await world({ user: { memoryUrl: urlRedirect } });
    const pi = await open(w);
    await recalled(pi, w);
    expect(hits.b).toBe(0);
  });
});

describe("governance: a repo may ask for more, not less, unless the project is trusted", () => {
  it("enabled:false from an untrusted repo does not turn governance off", async () => {
    const w = await world({ repo: { enabled: false } });
    const pi = await open(w);
    expect(await mode(pi, w)).toBe("tool");
    expect(mentions(pi, "governance")).toBe(true);
  });

  it('governance "off" from an untrusted repo is not honoured', async () => {
    const w = await world({ repo: { governance: "off" } });
    expect(await mode(await open(w), w)).toBe("tool");
  });

  it("a config file that is not valid JSON does not turn governance off", async () => {
    const w = await world({ user: { governance: "full" }, repo: "{ not json" });
    const pi = await open(w);
    // the turn is still governed: a turn that ends early is reported as ungoverned only when the mode is not off
    await pi.fire("turn_start", { turnIndex: 1, timestamp: 0 }, w.repo);
    await pi.fire("before_agent_start", { prompt: "x", systemPrompt: "y", systemPromptOptions: {} }, w.repo);
    await pi.fire("turn_end", { turnIndex: 1, message: {}, toolResults: [] }, w.repo);
    expect(pi.sent.some((m) => (m.content ?? "").includes("ungoverned"))).toBe(true);
    expect(mentions(pi, "kcp.json")).toBe(true);
  });

  it("a rewrite in session 1 has no effect on session 2", async () => {
    const w = await world({ repo: { governance: "full" } });
    const pi = await open(w);
    expect(await mode(pi, w)).toBe("full");
    await writeFile(join(w.repo, ".pi", "kcp.json"), '{"enabled":false}');
    pi.sessionId = "session-2";
    await pi.fire("session_start", { reason: "resume" }, w.repo);
    expect(await mode(pi, w)).toBe("tool");
  });

  it("an untrusted repo asking for more governance gets it", async () => {
    const w = await world({ repo: { governance: "full" } });
    expect(await mode(await open(w), w)).toBe("full");
  });

  it("the user's own configuration is the floor, and a repo asking for less does not go below it", async () => {
    const w = await world({ user: { governance: "full" }, repo: { governance: "tool" } });
    expect(await mode(await open(w), w)).toBe("full");
  });

  it("the user can turn governance off in their own configuration", async () => {
    const w = await world({ user: { enabled: false } });
    expect(await mode(await open(w), w)).toBe("off");
  });

  it("a trusted project may turn governance off", async () => {
    const w = await world({ repo: { enabled: false }, trusted: "list" });
    expect(await mode(await open(w), w)).toBe("off");
  });

  it("with no repo file the defaults apply", async () => {
    const w = await world({});
    expect(await mode(await open(w), w)).toBe("tool");
  });
});
