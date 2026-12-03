// `gateFailurePosture: "block"` against the real Pi `AgentSession` from node_modules.
//
// The rule: once a stage has errored in a prompt, every later tool call of that prompt is refused, in whatever round,
// and the next prompt starts clean. Real Pi is what makes this worth checking here: it starts a new round
// (`turn_start`) after every tool call, and it fires `before_agent_start` (where the plan stage runs) before
// `agent_start`.
//
// NO NETWORK, with the same guard as tests/pi-run-start.test.ts. The session model is pi-ai's faux model (provider
// "faux", base URL http://localhost:0), and the agent's stream function is replaced by the faux stream. Each prompt is
// refused unless both hold (`assertOffline`), `fetch` is replaced by a function that rejects and records for the
// duration of this file, and provider credentials are removed from the environment. The planner is a stub handed to
// pi-kcp in place of `pi.exec`: no process is started.
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentSession,
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionAPI,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";

import register from "../src/index.js";
import { plannerExec } from "./fixtures/planner-stub.js";

const FAUX_PROVIDER = "faux";

/** Environment variables a provider client would read a credential from. Removed for this file. */
const CREDENTIAL_ENV = /(_API_KEY|_OAUTH_TOKEN|_AUTH_TOKEN|_ACCESS_KEY_ID|_SECRET_ACCESS_KEY|_SESSION_TOKEN)$/;
const savedEnv = new Map<string, string | undefined>();
const realFetch = globalThis.fetch;
const fetchAttempts: string[] = [];

let agentDir = "";
const workspaces: string[] = [];

beforeAll(() => {
  for (const name of Object.keys(process.env)) {
    if (!CREDENTIAL_ENV.test(name)) continue;
    savedEnv.set(name, process.env[name]);
    delete process.env[name];
  }
  const refuse = async (input: Parameters<typeof fetch>[0]): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    fetchAttempts.push(url);
    throw new Error(`tests/pi-block-posture.test.ts makes no network request (attempted: ${url})`);
  };
  globalThis.fetch = Object.assign(refuse, { preconnect: realFetch.preconnect });
  agentDir = mkdtempSync(join(tmpdir(), "pi-kcp-block-agent-"));
});

afterAll(() => {
  globalThis.fetch = realFetch;
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const dir of workspaces) rmSync(dir, { recursive: true, force: true });
  rmSync(agentDir, { recursive: true, force: true });
});

function workspaceFor(gateFailurePosture: "block" | "announce"): string {
  const workspace = mkdtempSync(join(tmpdir(), `pi-kcp-block-${gateFailurePosture}-`));
  workspaces.push(workspace);
  mkdirSync(join(workspace, ".pi"), { recursive: true });
  mkdirSync(join(workspace, "docs"), { recursive: true });
  writeFileSync(join(workspace, "docs", "deploy.md"), "deploy notes\n");
  writeFileSync(
    join(workspace, ".pi", "kcp.json"),
    JSON.stringify({ enabled: true, governance: "full", gateFailurePosture, autoRecall: false }),
  );
  writeFileSync(join(workspace, "knowledge.yaml"), ["project: t", "units: []", ""].join("\n"));
  return workspace;
}

interface Outcome {
  /** One entry per tool result of the first prompt, in order: `EXECUTED :: <text>` or `REFUSED :: <text>`. */
  first: string[];
  /** The same for the second prompt. */
  second: string[];
  /** The `turnIndex` of each `turn_start`, in order, across both prompts. */
  rounds: number[];
  modelCalls: number;
}

const SETTLE_TIMEOUT_MS = 8000;

/**
 * Two prompts in one session. In the first the planner's `plan --trace` run fails, so the plan stage errors; the model
 * then calls a tool in round 1 and again in round 2. In the second the planner answers, and the model calls a tool once.
 */
async function play(gateFailurePosture: "block" | "announce"): Promise<Outcome> {
  const workspace = workspaceFor(gateFailurePosture);
  const toolResults: string[] = [];
  const rounds: number[] = [];
  let settled: () => void = () => {};

  const planner = { broken: true };
  const healthy = plannerExec();
  const exec: ExtensionAPI["exec"] = async (command, args = []) =>
    planner.broken && args.includes("--trace")
      ? { stdout: "", stderr: "planner crashed", code: 1, killed: false, truncated: false }
      : healthy(command, args);
  // pi-kcp sees the real extension API with `exec` replaced by the planner stub.
  const withStubbedExec = (api: ExtensionAPI): ExtensionAPI =>
    new Proxy(api, {
      get(target, property) {
        if (property === "exec") return exec;
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  // Registered AFTER pi-kcp, so it sees what pi-kcp decided.
  const observer = (api: ExtensionAPI): void => {
    api.on("turn_start", async (event) => {
      rounds.push(event.turnIndex);
    });
    api.on("message_start", async (event) => {
      const message = event.message;
      if (message.role !== "toolResult") return;
      const text = message.content.map((part) => (part.type === "text" ? part.text : "")).join(" ").trim();
      toolResults.push(`${message.isError ? "REFUSED" : "EXECUTED"} :: ${text}`);
    });
    api.on("agent_settled", async () => {
      settled();
    });
  };

  const faux = fauxProvider({ provider: FAUX_PROVIDER });
  const model = faux.getModel();
  const readCall = (id: string) =>
    fauxAssistantMessage([fauxToolCall("read", { path: "docs/deploy.md" }, { id })], { stopReason: "toolUse" });
  faux.setResponses([readCall("a1"), readCall("a2"), fauxAssistantMessage("first done"), readCall("b1"), fauxAssistantMessage("second done")]);

  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, `auth-${gateFailurePosture}.json`),
    modelsPath: join(agentDir, `models-${gateFailurePosture}.json`),
  });
  // Pi's preflight starts a run only for a model whose provider it knows and has auth for.
  modelRuntime.registerNativeProvider(faux.provider);

  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({
    cwd: workspace,
    agentDir,
    settingsManager,
    extensionFactories: [
      { name: "pi-kcp", factory: (api) => register(withStubbedExec(api)) },
      { name: "observer", factory: observer },
    ],
    noExtensions: true,
    noPromptTemplates: true,
    noThemes: true,
  });
  await resourceLoader.reload();
  const { session, extensionsResult } = await createAgentSession({
    cwd: workspace,
    agentDir,
    model,
    thinkingLevel: "off",
    modelRuntime,
    settingsManager,
    resourceLoader,
    sessionManager: SessionManager.inMemory(workspace),
    tools: ["read"],
  });

  const fauxStream: AgentSession["agent"]["streamFunction"] = (_model, context, options) =>
    faux.provider.streamSimple(faux.getModel(), context, options);
  session.agent.streamFunction = fauxStream;
  /** Refuse to go on unless every model call of this session is served by the faux stream. */
  const assertOffline = (): void => {
    if (session.agent.streamFunction !== fauxStream) throw new Error("the faux stream function is not attached; not prompting");
    if (session.model?.provider !== FAUX_PROVIDER || session.model.baseUrl !== "http://localhost:0") {
      throw new Error(`the session model is not the faux model (${session.model?.provider}/${session.model?.id}); not prompting`);
    }
    if (globalThis.fetch === realFetch) throw new Error("fetch is not replaced; not prompting");
  };
  /** One prompt, to its `agent_settled`. */
  const promptAndSettle = async (text: string): Promise<void> => {
    assertOffline();
    const done = new Promise<void>((resolve) => (settled = resolve));
    await session.prompt(text);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out waiting for agent_settled after "${text}"`)), SETTLE_TIMEOUT_MS);
    });
    await Promise.race([done, timeout]).finally(() => clearTimeout(timer));
  };

  let first: string[] = [];
  try {
    expect(extensionsResult.errors).toEqual([]);
    await promptAndSettle("read the deploy notes twice");
    first = toolResults.splice(0);
    planner.broken = false;
    await promptAndSettle("read them once more");
  } finally {
    session.dispose();
  }
  return { first, second: toolResults, rounds, modelCalls: faux.state.callCount };
}

describe('gateFailurePosture "block" across the rounds of a prompt (real Pi AgentSession, faux model)', () => {
  it("block: a plan stage that errored refuses the tool call of round 1 and of round 2; the next prompt is clean", async () => {
    const { first, second, rounds, modelCalls } = await play("block");

    expect(rounds).toEqual([0, 1, 2, 0, 1]); // each tool call is followed by a new round
    expect(first).toHaveLength(2);
    for (const result of first) {
      expect(result).toStartWith("REFUSED");
      expect(result).toContain("governance could not be established for this prompt");
      expect(result).toContain('gateFailurePosture: "block"');
    }
    expect(second).toEqual(["EXECUTED :: deploy notes"]);
    expect(modelCalls).toBe(5);
  });

  it("announce: the same failure refuses nothing", async () => {
    const { first, second, rounds } = await play("announce");

    expect(rounds).toEqual([0, 1, 2, 0, 1]);
    expect(first).toEqual(["EXECUTED :: deploy notes", "EXECUTED :: deploy notes"]);
    expect(second).toEqual(["EXECUTED :: deploy notes"]);
  });

  it("made no network request", () => {
    expect(fetchAttempts).toEqual([]);
  });
});
