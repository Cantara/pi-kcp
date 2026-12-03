// When each stage of a `full`-mode prompt is judged, against the real Pi `AgentSession` from node_modules.
//
// The rule: a stage is judged when it can no longer arrive.
//   - `load`, `assess`, `approve` and `act` belong to a round and are judged when the round closes (`turn_end`);
//   - `plan` is recorded at `before_agent_start`, before the first round closes, and is judged there too;
//   - `synthesize` and `ground` are recorded at `agent_end`, which Pi fires AFTER the first round's `turn_end`.
//     They are judged at `agent_end`, or when the prompt ends (`agent_settled`) if `agent_end` never came.
// So a healthy prompt is not announced at all, and a prompt whose `synthesize`/`ground` never report is announced
// once, with the plain reason.
//
// NO NETWORK. Same guard as tests/pi-run-start.test.ts: the session model is pi-ai's faux model (provider "faux",
// base URL http://localhost:0), the agent's stream function is replaced by the faux stream, each scenario refuses to
// prompt unless both hold (`assertOffline`), `fetch` is replaced by a function that rejects and records for the
// duration of this file, and provider credentials are removed from the environment. The planner is the stub from
// tests/fixtures/planner-stub.ts, handed to pi-kcp in place of Pi's `exec`, so no kcp-agent process is started.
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

import register, { passThroughChecker } from "../src/index.js";
import { GovernedLoop } from "../src/governed-loop.js";
import { ALL_STAGES, isGoverned, type TurnRecord, ungovernedReason } from "../src/runtime.js";
import { plannerExec } from "./fixtures/planner-stub.js";

const FAUX_PROVIDER = "faux";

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
    throw new Error(`tests/pi-prompt-stage-announcement.test.ts makes no network request (attempted: ${url})`);
  };
  globalThis.fetch = Object.assign(refuse, { preconnect: realFetch.preconnect });

  workspace = mkdtempSync(join(tmpdir(), "pi-kcp-prompt-stage-"));
  agentDir = mkdtempSync(join(tmpdir(), "pi-kcp-prompt-stage-agent-"));
  mkdirSync(join(workspace, ".pi"), { recursive: true });
  mkdirSync(join(workspace, "docs"), { recursive: true });
  writeFileSync(join(workspace, "docs", "deploy.md"), "deploy notes\n");
  // `autoRecall: false` keeps the `input` handler from asking kcp-memory for anything.
  writeFileSync(join(workspace, ".pi", "kcp.json"), JSON.stringify({ enabled: true, governance: "full", autoRecall: false }));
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

/** The lifecycle events whose order this file is about. */
const WATCHED = ["input", "before_agent_start", "agent_start", "turn_start", "context", "tool_call", "tool_result", "turn_end", "agent_end", "agent_settled"] as const;

type Scenario =
  /** One ordinary prompt: a `read` tool call, then the model's answer. */
  | "healthy"
  /** The same prompt, with the run aborted while the tool call is being decided. */
  | "aborted";

interface Outcome {
  /** The watched events, in the order an extension registered after pi-kcp saw them. */
  events: string[];
  /** One entry per `onUngoverned` call, in order, with the events seen when it was made. */
  announcements: Array<{ turnIndex: number; correlationId: string; reason: string; after: string }>;
  /** One entry per `onTurnRecorded` call, in order. */
  recorded: TurnRecord[];
  /** The loop's own records, read after the prompt ended. */
  final: TurnRecord[];
  /** What the loop said was still to come for the first round, read at the first `turn_end` and again at `agent_end`. */
  pendingAtFirstTurnEnd: string[];
  pendingAtAgentEnd: string[];
  modelCalls: number;
}

const SETTLE_TIMEOUT_MS = 8000;
let scenarios = 0;

async function play(scenario: Scenario): Promise<Outcome> {
  const events: string[] = [];
  const announcements: Outcome["announcements"] = [];
  const recorded: TurnRecord[] = [];
  let pendingAtFirstTurnEnd: string[] | undefined;
  let pendingAtAgentEnd: string[] | undefined;
  let allSettled: () => void = () => {};
  const done = new Promise<void>((resolve) => (allSettled = resolve));

  const loop = new GovernedLoop({
    checker: passThroughChecker,
    hooks: {
      onTurnRecorded: (record) => recorded.push(record),
      onUngoverned: (record, reason) =>
        announcements.push({ turnIndex: record.turnIndex, correlationId: record.correlationId, reason, after: events[events.length - 1] ?? "" }),
    },
  });
  const firstRound = (): TurnRecord | undefined => loop.recentTurns()[0];

  // Registered AFTER pi-kcp, so each event is logged once pi-kcp has handled it.
  const observer = (api: ExtensionAPI): void => {
    for (const name of WATCHED) {
      // `on` is overloaded per event name; the handler only logs, so one loose signature serves them all.
      (api.on as (event: string, handler: (event: unknown, ctx: { abort(): void }) => Promise<void>) => void)(name, async (_event, ctx) => {
        events.push(name);
        if (name === "turn_end" && pendingAtFirstTurnEnd === undefined) pendingAtFirstTurnEnd = [...loop.pendingStages(firstRound()!)];
        if (name === "agent_end" && pendingAtAgentEnd === undefined) pendingAtAgentEnd = firstRound() ? [...loop.pendingStages(firstRound()!)] : [];
        if (name === "tool_call" && scenario === "aborted") ctx.abort();
        if (name === "agent_settled") allSettled();
      });
    }
  };

  const faux = fauxProvider({ provider: FAUX_PROVIDER });
  const model = faux.getModel();
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("read", { path: "docs/deploy.md" }, { id: "a1" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("done"),
  ]);

  const id = `${scenario}-${++scenarios}`;
  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, `auth-${id}.json`), modelsPath: join(agentDir, `models-${id}.json`) });
  modelRuntime.registerNativeProvider(faux.provider);

  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
  // pi-kcp sees Pi's own API, except that `exec` is the planner stub: the plan stage gets a trace and no process is started.
  const stubExec = plannerExec();
  const withPlanner = (api: ExtensionAPI): ExtensionAPI =>
    new Proxy(api, { get: (target, key, receiver) => (key === "exec" ? stubExec : Reflect.get(target, key, receiver)) });
  const resourceLoader = new DefaultResourceLoader({
    cwd: workspace,
    agentDir,
    settingsManager,
    extensionFactories: [
      { name: "pi-kcp", factory: (api) => register(withPlanner(api), { loop }) },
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

  try {
    expect(extensionsResult.errors).toEqual([]);
    assertOffline();
    await session.prompt("summarise the deploy notes");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("timed out waiting for agent_settled")), SETTLE_TIMEOUT_MS);
    });
    await Promise.race([done, timeout]).finally(() => clearTimeout(timer));
  } finally {
    session.dispose();
  }
  return {
    events,
    announcements,
    recorded,
    final: [...loop.recentTurns()],
    pendingAtFirstTurnEnd: pendingAtFirstTurnEnd ?? [],
    pendingAtAgentEnd: pendingAtAgentEnd ?? [],
    modelCalls: faux.state.callCount,
  };
}

const stagesOf = (record: TurnRecord): string => record.decisions.map((d) => `${d.stage}=${d.status}`).join(", ");

describe("a full-mode prompt on a real Pi AgentSession (faux model, planner stub)", () => {
  it("fires agent_end after the turn_end of every round", async () => {
    const { events } = await play("healthy");

    expect(events).toEqual([
      "input",
      "before_agent_start",
      "agent_start",
      "turn_start",
      "context",
      "tool_call",
      "tool_result",
      "turn_end",
      "turn_start",
      "context",
      "turn_end",
      "agent_end",
      "agent_settled",
    ]);
  });

  it("does not announce a healthy prompt: one tool call, one answer, every stage reported", async () => {
    const { announcements, recorded, final, modelCalls } = await play("healthy");

    expect(modelCalls).toBe(2);
    expect(announcements).toEqual([]);
    // One record per round, each handed to `onTurnRecorded` once.
    expect(recorded.map((r) => r.turnIndex)).toEqual([0, 1]);
    expect(final.map((r) => r.turnIndex)).toEqual([0, 1]);
    const [first, second] = final as [TurnRecord, TurnRecord];
    expect(new Set(first.decisions.map((d) => d.stage)), stagesOf(first)).toEqual(new Set(ALL_STAGES));
    expect(first.decisions.every((d) => d.status === "ok"), stagesOf(first)).toBe(true);
    expect(ungovernedReason(first)).toBeUndefined();
    expect(ungovernedReason(second), stagesOf(second)).toBeUndefined();
    expect(final.every(isGoverned)).toBe(true);
  });

  it("says which stages are still to come while the prompt runs, and none once agent_end has been handled", async () => {
    const { pendingAtFirstTurnEnd, pendingAtAgentEnd } = await play("healthy");

    expect(pendingAtFirstTurnEnd).toEqual(["synthesize", "ground"]);
    expect(pendingAtAgentEnd).toEqual([]);
  });

  it("hands onTurnRecorded the first round as it stands at turn_end: without synthesize and ground, so not reading as governed", async () => {
    const { recorded, final } = await play("healthy");

    // What a consumer of the hook alone holds (the signed ledger, `pi-kcp persona-turn`): incomplete, and never a false "governed".
    expect(isGoverned(recorded[0]!)).toBe(false);
    expect(ungovernedReason(recorded[0]!)).toBe("stage never reached the ledger: synthesize, ground");
    // The loop's own record of the same round, read after the prompt ended, is complete.
    expect(final[0]!.correlationId).toBe(recorded[0]!.correlationId);
    expect(isGoverned(final[0]!)).toBe(true);
  });

  it("an aborted run still gets its agent_end from Pi, and is not announced for synthesize or ground", async () => {
    const { events, announcements, final } = await play("aborted");

    expect(events).not.toContain("tool_result"); // the call was aborted before it ran
    expect(events.slice(-2)).toEqual(["agent_end", "agent_settled"]);
    expect(announcements).toEqual([]);
    expect(final[0]!.decisions.filter((d) => d.stage === "synthesize" || d.stage === "ground").map((d) => d.status)).toEqual(["ok", "ok"]);
  });

  it("made no network request", () => {
    expect(fetchAttempts).toEqual([]);
  });
});
