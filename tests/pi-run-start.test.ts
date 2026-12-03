// Skill scoping at run start, against the real Pi `AgentSession` from node_modules.
//
// The rule: a skill selected with `/skill:<name>` belongs to the prompt that selected it.
//   - a run started with `pi.sendMessage(..., { triggerTurn: true })` has no prompt of its own
//     and starts with no skill in force, whenever it is started (after the previous run has
//     settled, or from inside an `agent_settled` handler);
//   - a prompt that was observed at `input` but never started a run leaves nothing behind for
//     the next run;
//   - an in-run retry is the same prompt and keeps its skill.
// Pi >= 1.2.0 tells the two kinds of run apart on `before_agent_start` (`messageType`), and
// Pi >= 0.87.0 defers a run requested from `agent_settled` until that settle has finished.
//
// NO NETWORK. The session model is pi-ai's faux model (provider "faux", base URL
// http://localhost:0), and the agent's stream function is replaced by the faux stream. Each
// test refuses to prompt unless both hold (`assertOffline`), `fetch` is replaced by a
// function that rejects and records for the duration of this file, and provider credentials
// are removed from the environment.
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

const FAUX_PROVIDER = "faux";
const STRICT_REFUSAL = "no active skill — fail-closed (requireActiveSkill)";

/** Environment variables a provider client would read a credential from. Removed for this file. */
const CREDENTIAL_ENV = /(_API_KEY|_OAUTH_TOKEN|_AUTH_TOKEN|_ACCESS_KEY_ID|_SECRET_ACCESS_KEY|_SESSION_TOKEN)$/;
const savedEnv = new Map<string, string | undefined>();
const realFetch = globalThis.fetch;
const fetchAttempts: string[] = [];

let workspace = "";
let agentDir = "";

beforeAll(() => {
  for (const name of Object.keys(process.env)) {
    if (!CREDENTIAL_ENV.test(name)) continue;
    savedEnv.set(name, process.env[name]);
    delete process.env[name];
  }
  const refuse = async (input: Parameters<typeof fetch>[0]): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    fetchAttempts.push(url);
    throw new Error(`tests/pi-run-start.test.ts makes no network request (attempted: ${url})`);
  };
  globalThis.fetch = Object.assign(refuse, { preconnect: realFetch.preconnect });

  workspace = mkdtempSync(join(tmpdir(), "pi-kcp-run-start-"));
  agentDir = mkdtempSync(join(tmpdir(), "pi-kcp-run-start-agent-"));
  mkdirSync(join(workspace, ".pi"), { recursive: true });
  mkdirSync(join(workspace, "docs"), { recursive: true });
  mkdirSync(join(workspace, "skills", "deploy"), { recursive: true });
  writeFileSync(join(workspace, "docs", "deploy.md"), "deploy notes\n");
  writeFileSync(join(workspace, "skills", "deploy", "SKILL.md"), "---\nname: deploy\ndescription: d\n---\nbody\n");
  // Strict mode: a tool call with no skill in force is refused, which is what makes "which
  // skill was in force" observable from the outside.
  writeFileSync(
    join(workspace, ".pi", "kcp.json"),
    JSON.stringify({ enabled: true, governance: "tool", requireActiveSkill: true, autoRecall: false }),
  );
  writeFileSync(
    join(workspace, "knowledge.yaml"),
    ["project: t", "units:", "  - id: deploy", "    kind: skill", "    path: skills/deploy/SKILL.md", "    action_scope:", "      tools: [read]", ""].join("\n"),
  );
});

afterAll(() => {
  globalThis.fetch = realFetch;
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(workspace, { recursive: true, force: true });
  rmSync(agentDir, { recursive: true, force: true });
});

type Scenario =
  /** Prompt A settles completely; then a triggerTurn run B is started. */
  | "triggerTurn-after-settle"
  /** An earlier extension starts triggerTurn run B from inside prompt A's `agent_settled`. */
  | "triggerTurn-from-agent-settled"
  /** Prompt A is observed at `input` but rejected before any run; then a triggerTurn run B. */
  | "prompt-never-ran-then-triggerTurn"
  /** Prompt A's first model call fails with a retryable error; Pi retries inside the same run. */
  | "retry-in-run";

interface Outcome {
  /** One entry per tool result, in order: `EXECUTED :: <text>` or `REFUSED :: <text>`. */
  toolResults: string[];
  /** `messageType` of each `before_agent_start`, in order. */
  runStarts: string[];
  /** How many model calls the faux stream served. */
  modelCalls: number;
  /** Why prompt A was rejected before a run, when it was. */
  rejected?: string;
}

const followUp = { customType: "follow-up", content: "follow-up work", display: true };
const SETTLE_TIMEOUT_MS = 8000;

async function play(scenario: Scenario): Promise<Outcome> {
  const toolResults: string[] = [];
  const runStarts: string[] = [];
  let settles = 0;
  let allSettled: () => void = () => {};
  const done = new Promise<void>((resolve) => (allSettled = resolve));
  const expectedSettles = scenario === "retry-in-run" || scenario === "prompt-never-ran-then-triggerTurn" ? 1 : 2;

  // Registered BEFORE pi-kcp, so its `agent_settled` handler runs first.
  const starter = (api: ExtensionAPI): void => {
    let started = false;
    api.on("agent_settled", async () => {
      if (scenario !== "triggerTurn-from-agent-settled" || started) return;
      started = true;
      api.sendMessage(followUp, { triggerTurn: true });
    });
  };
  // Registered AFTER pi-kcp, so it sees what pi-kcp decided.
  const observer = (api: ExtensionAPI): void => {
    api.on("before_agent_start", async (event) => {
      runStarts.push(event.messageType);
    });
    api.on("message_start", async (event) => {
      const message = event.message;
      if (message.role !== "toolResult") return;
      const text = message.content.map((part) => (part.type === "text" ? part.text : "")).join(" ").trim();
      toolResults.push(`${message.isError ? "REFUSED" : "EXECUTED"} :: ${text}`);
    });
    api.on("agent_settled", async () => {
      settles += 1;
      if (settles >= expectedSettles) allSettled();
    });
  };

  const faux = fauxProvider({ provider: FAUX_PROVIDER });
  const model = faux.getModel();
  const readCall = (id: string) =>
    fauxAssistantMessage([fauxToolCall("read", { path: "docs/deploy.md" }, { id })], { stopReason: "toolUse" });
  const runA = [readCall("a1"), fauxAssistantMessage("A done")];
  const runB = [readCall("b1"), fauxAssistantMessage("B done")];
  if (scenario === "prompt-never-ran-then-triggerTurn") faux.setResponses(runB);
  else if (scenario === "retry-in-run") {
    faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "529 overloaded_error: Overloaded" }), ...runA]);
  } else faux.setResponses([...runA, ...runB]);

  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, `auth-${scenario}.json`),
    modelsPath: join(agentDir, `models-${scenario}.json`),
  });
  // Pi's preflight starts a run only for a model whose provider it knows and has auth for.
  // Registering the faux provider satisfies it; until then a prompt is rejected before any run.
  const allowRuns = (): void => modelRuntime.registerNativeProvider(faux.provider);
  if (scenario !== "prompt-never-ran-then-triggerTurn") allowRuns();

  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false },
    retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 },
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd: workspace,
    agentDir,
    settingsManager,
    extensionFactories: [
      { name: "starter", factory: starter },
      { name: "pi-kcp", factory: (api) => register(api, { requireActiveSkill: true }) },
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

  let rejected: string | undefined;
  try {
    expect(extensionsResult.errors).toEqual([]);
    assertOffline();
    if (scenario === "prompt-never-ran-then-triggerTurn") {
      // `input` fires (pi-kcp observes `/skill:deploy`), then Pi's preflight rejects the
      // prompt: no `before_agent_start`, no run, no `agent_settled`.
      rejected = await session.prompt("/skill:deploy go").then(
        () => "",
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      );
      allowRuns();
      assertOffline();
      await session.sendCustomMessage(followUp, { triggerTurn: true });
    } else {
      await session.prompt("/skill:deploy go");
    }
    if (scenario === "triggerTurn-after-settle") {
      assertOffline();
      await session.sendCustomMessage(followUp, { triggerTurn: true });
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out waiting for ${expectedSettles} agent_settled`)), SETTLE_TIMEOUT_MS);
    });
    await Promise.race([done, timeout]).finally(() => clearTimeout(timer));
  } finally {
    session.dispose();
  }
  return { toolResults, runStarts, modelCalls: faux.state.callCount, ...(rejected !== undefined ? { rejected } : {}) };
}

describe("skill scoping at run start (real Pi AgentSession, faux model)", () => {
  it("a triggerTurn run started after the prompt has settled starts with no skill", async () => {
    const { toolResults, runStarts, modelCalls } = await play("triggerTurn-after-settle");

    expect(runStarts).toEqual(["user", "custom"]);
    expect(toolResults).toHaveLength(2);
    expect(toolResults[0]).toBe("EXECUTED :: deploy notes"); // the prompt's own call, under its skill
    expect(toolResults[1]).toStartWith("REFUSED");
    expect(toolResults[1]).toContain(STRICT_REFUSAL);
    expect(modelCalls).toBe(4);
  });

  it("a triggerTurn run requested from an agent_settled handler starts with no skill", async () => {
    const { toolResults, runStarts, modelCalls } = await play("triggerTurn-from-agent-settled");

    expect(runStarts).toEqual(["user", "custom"]);
    expect(toolResults).toHaveLength(2);
    expect(toolResults[0]).toBe("EXECUTED :: deploy notes");
    expect(toolResults[1]).toStartWith("REFUSED");
    expect(toolResults[1]).toContain(STRICT_REFUSAL);
    expect(modelCalls).toBe(4);
  });

  it("a prompt that never started a run leaves no skill for the triggerTurn run that follows", async () => {
    const { toolResults, runStarts, modelCalls, rejected } = await play("prompt-never-ran-then-triggerTurn");

    expect(rejected).toContain("No API key found"); // rejected by Pi's preflight, after `input`
    expect(runStarts).toEqual(["custom"]);
    expect(toolResults).toHaveLength(1);
    expect(toolResults[0]).toStartWith("REFUSED");
    expect(toolResults[0]).toContain(STRICT_REFUSAL);
    expect(modelCalls).toBe(2);
  });

  it("an in-run retry keeps the prompt's skill", async () => {
    const { toolResults, runStarts, modelCalls } = await play("retry-in-run");

    expect(runStarts).toEqual(["user"]); // the retry does not announce a new run
    expect(toolResults).toEqual(["EXECUTED :: deploy notes"]);
    expect(modelCalls).toBe(3); // the failed call, then the two of the retried run
  });

  it("made no network request", () => {
    expect(fetchAttempts).toEqual([]);
  });
});
