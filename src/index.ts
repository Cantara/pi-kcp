import { access, open } from "node:fs/promises";
import { constants, accessSync, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { BeforeAgentStartCustomEvent, ExtensionAPI, SlashCommandInfo } from "@earendil-works/pi-coding-agent";
import { type GovernanceDecision, GovernedLoop } from "./governed-loop.js";
import { missingStages, type GateFailurePosture, type GovernanceMode, type Stage, TOOL_STAGES, type TurnRecord, ungovernedReason, withoutPending } from "./runtime.js";
import { digest } from "./evidence.js";
import { parseTrace, type TracedUnit } from "./skill-gate.js";
import type { SkillSelected } from "./skill-detection.js";
import { type ConformanceChecker } from "./conformance.js";
import { HarnessConformanceChecker } from "./harness-conformance.js";
import { supportsFlag } from "./agent-capability.js";
import { agentTreeDigest, fileSha256, TreeDigestNotApplicableError } from "./agent-digest.js";
import { MockPaymentExecutor, MockWallet, type PaymentExecutor, type WalletProvider } from "./wallet.js";

export { PassThroughChecker, passThroughChecker } from "./conformance.js";
export type { ConformanceChecker, ConformanceContext, ConformanceResult, ObservedAction } from "./conformance.js";
export {
  HarnessConformanceChecker,
  ManifestScopeResolver,
  matchSkillUnit,
  toHarnessAction,
} from "./harness-conformance.js";
export type { CheckConformanceFn, HarnessConformanceOptions, ScopeResolver } from "./harness-conformance.js";
export type { ActionScope, ConformanceVerdict } from "kcp-harness";
// RFC-0029 / KCP 0.31 action_scope.deny — negative scope, deny-overrides-allow, fail-closed.
export { parseDenyScope, deniesToken, evaluateDeny } from "./deny.js";
export type { DenyScope, DenyDimension, DenyMatch, DeniableAction } from "./deny.js";
// RFC-0030 / KCP 0.32 (§4.3b) — union of denies with binding sources; a deny-hit raises a
// notify-only prohibited-attempt event and is never grantable.
export { evaluateEffectiveDeny, prohibitedAttempt } from "./deny.js";
export type { DenySource, EffectiveDenyMatch, ProhibitedAttempt } from "./deny.js";
export { GovernedLoop, detectPurchase } from "./governed-loop.js";
export type { GovernanceDecision, PlanProduced, PurchaseIntent, SettlementResult, GovernedLoopHooks, GovernedLoopOptions } from "./governed-loop.js";
export {
  MockWallet,
  NoopWallet,
  MockPaymentExecutor,
  PaymentDeniedError,
  mockWallet,
  requirementsFromPurchase,
  purchaseFromRequirements,
  parsePaymentRequirements,
  DEMO_SIGNING_KEY_PEM,
  DEMO_SIGNING_KEY_ID,
  X_PAYMENT_HEADER,
  X_PAYMENT_RESPONSE_HEADER,
} from "./wallet.js";
export type {
  WalletProvider,
  PaymentExecutor,
  PaymentRequirements,
  SignedPayment,
  PaymentReceipt,
  PaymentRequestFn,
  PaymentGovernFn,
  PaymentGovernanceDecision,
} from "./wallet.js";
export { ALL_STAGES, TOOL_STAGES, PROMPT_END_STAGES, expectedStagesFor, isGoverned, missingStages, erroredStages, violatedStages, ungovernedReason, withoutPending } from "./runtime.js";
export { TURN_HISTORY_LIMIT } from "./governed-loop.js";
export { canonicalJson, digest } from "./evidence.js";
export { admitSkill, findTracedUnit, parseTrace, TraceUnreadableError, TRACE_UNREADABLE_REASON } from "./skill-gate.js";
export type { GateVerdict, SkillAdmission, TracedUnit } from "./skill-gate.js";
// §3.13 runtime grant_ceiling MIN authority gate (Gap 1).
export { resolveEffectiveAuthority, authorityGate } from "./authority.js";
export type { AuthorityLevelScale, AuthoritySource, EffectiveAuthority, AuthorityDecision } from "./authority.js";
// §4.3b kind:playbook step-orchestrator (Gap 2); adjudicateStepAction adds the RFC-0030
// prohibited / held / conformant distinction on top of the binary verdict.
export { orderSteps, planPlaybook, checkStepConformance, adjudicateStepAction } from "./playbook.js";
export type { ManifestStep, ManifestUnitLike, PlaybookManifest, GatedStep, PlaybookPlan, PlanPlaybookOptions, StepActionAdmission } from "./playbook.js";
export type { GateFailurePosture, GovernanceMode, Stage, StageDecision, StageStatus, TurnRecord } from "./runtime.js";
export { childContext, isTraceparent, mintTraceparent, traceIdOf } from "./correlation.js";
export type { TurnContext } from "./correlation.js";
// #151 — persisted, signed turn ledger: signs + appends every completed TurnRecord (reusing
// kcp-harness's ed25519 primitives, the same ones wallet.ts's settlement path already uses),
// and an offline verifier to replay/audit a ledger file independent of the running process.
export {
  canonicalSignedTurnPayload,
  createFileLedgerHook,
  signTurnRecord,
  verifyLedgerFile,
  verifySignedTurnEntry,
} from "./signed-ledger.js";
export type {
  FileLedgerOptions,
  LedgerVerificationResult,
  SignedTurnEntry,
  SignedTurnSignature,
} from "./signed-ledger.js";
export {
  detectAgentSkillLoad,
  detectForcedSkill,
  isSkillReadPath,
  resolveSkillName,
  skillNameFromPath,
} from "./skill-detection.js";
export type { SkillSelected, SkillSource } from "./skill-detection.js";

/** Options for {@link register}; lets tests / embedders inject a conformance checker. */
export interface RegisterOptions {
  /**
   * The conformance seam wired at the tool_call boundary. Defaults to the real
   * {@link HarnessConformanceChecker} (kcp-harness-backed). Inject
   * {@link passThroughChecker} to disable enforcement, or a stub for tests.
   */
  conformanceChecker?: ConformanceChecker;
  /**
   * Strict conformance mode for the built-in checker (default `false`). When `true`, tool
   * calls taken with **no active skill** are fail-closed instead of passing through to the
   * other gates. When provided here it pins the value; otherwise the built-in checker reads
   * `requireActiveSkill` from `.pi/kcp.json` at each turn. Ignored when a custom
   * `conformanceChecker` is injected.
   */
  requireActiveSkill?: boolean;
  /**
   * The wallet seam used to authorize governed spends at the tool_call boundary (#139).
   * Defaults to a deterministic {@link MockWallet}. Inject a real signer in production, or a
   * {@link NoopWallet}/stub in tests.
   */
  walletProvider?: WalletProvider;
  /**
   * The payment-execution seam that runs the x402 handshake and settlement. Defaults to a
   * {@link MockPaymentExecutor} over `walletProvider`.
   */
  paymentExecutor?: PaymentExecutor;
  /**
   * The governed loop to drive. Defaults to one built from the options above. Inject to
   * observe the cycle via {@link GovernedLoopHooks} — `onTurnRecorded` / `onUngoverned`
   * are how an embedder learns whether a turn was actually governed (#27).
   */
  loop?: GovernedLoop;
}

const DEFAULT_MEMORY_URL = "http://localhost:7735";
const DEFAULT_TIMEOUT_MS = 400;
const DEFAULT_MAX_RESULTS = 3;
const MAX_CONTEXT_BYTES = 12_000;
const CONFIG_FILE = ".pi/kcp.json";

/** Strength ordering, so a session override can tell weakening from strengthening. */
const RANK: Record<GovernanceMode, number> = { off: 0, tool: 1, full: 2 };

export interface KcpConfig {
  enabled: boolean;
  autoRecall: boolean;
  memoryUrl: string;
  maxResults: number;
  timeoutMs: number;
  manifest: string;
  /**
   * Strict conformance mode (default `false`). When `true`, the built-in conformance checker
   * fail-closes tool calls taken with no active skill; when `false`, such general actions pass
   * conformance and defer to the other gates + approval.
   */
  requireActiveSkill: boolean;
  /**
   * How much of the governed cycle runs (#27).
   *
   * - `"tool"` (default) — the governance boundary: conformance at `tool_call`, integrity
   *   at `tool_result`, both recorded and asserted. No planner invocation and no
   *   dependency on kcp-agent being installed.
   * - `"full"` — all seven stages, including the per-turn planner trace that gates skill
   *   selection (#28). Requires kcp-agent.
   * - `"off"` — no cycle and no records. Conformance at `tool_call` still runs; it
   *   predates the cycle, and "no cycle" does not mean "no enforcement".
   */
  governance: GovernanceMode;
  /**
   * What the runtime does when its own gate breaks — a stage errored, so it can no longer
   * establish what is authorized.
   *
   * - `"announce"` (default) — report the lapse prominently and keep the host usable.
   * - `"block"` — fail closed: refuse tool calls for the rest of the turn. `tool_call` is
   *   the only lever Pi honours, so this is the only real enforcement available.
   *
   * Throwing is never an option: Pi swallows handler exceptions, so a thrown refusal is
   * indistinguishable from no refusal at all.
   */
  gateFailurePosture: GateFailurePosture;
  agentCli?: string;
}

export type ConfigStatus = "defaults" | "configured" | "invalid";

export interface LoadedConfig {
  config: KcpConfig;
  status: ConfigStatus;
  errors: string[];
  /** What the user should be told about how the repository's file was treated (shown once, when the config is pinned). */
  notices?: string[];
}

export interface MemorySession {
  sessionId?: string;
  projectDir?: string;
  gitBranch?: string;
  slug?: string;
  startedAt?: string;
  firstMessage?: string;
}

export interface AgentInvocation {
  command: string;
  args: string[];
  label: string;
}

/** The plan --json contract this extension understands (kcp-agent stamps schemaVersion since 0.13). */
export const SUPPORTED_PLAN_SCHEMA_VERSION = 1;

export function normalizePlanJson(output: string): string {
  try {
    const parsed: unknown = JSON.parse(output);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("plan JSON must be an object");
    }
    const version = (parsed as { schemaVersion?: unknown }).schemaVersion;
    if (version !== undefined && version !== SUPPORTED_PLAN_SCHEMA_VERSION) {
      throw new Error(`unsupported plan schemaVersion ${String(version)} (this extension understands ${SUPPORTED_PLAN_SCHEMA_VERSION}; update pi-kcp or pin kcp-agent)`);
    }
    return JSON.stringify(parsed, null, 2);
  } catch (error) {
    throw new Error(`kcp-agent returned invalid --json output: ${error instanceof Error ? error.message : String(error)}`);
  }
}

interface SearchResponse {
  results?: unknown;
}

export const KCP_HELP = `pi-kcp — KCP agent proficiency and ergonomics

/kcp help                 Show this help
/kcp health               Check configuration and local services
/kcp recall <query>       Add episodic memory to the next turn
/kcp plan <intent>        Add a deterministic knowledge plan to the next turn
/kcp validate             Validate the project's knowledge.yaml
/kcp init                 Create knowledge.yaml without overwriting an existing file
/kcp agent digest         Print the kcp-agent's file and tree digests, for agentSha256 / agentTreeSha256
/kcp govern <full|tool|off|status>  Set how much of the governed cycle runs
/kcp evidence [n]         Show the stage record for the last n governed turns`;

const RECALL_SIGNALS = [
  /\byesterday\b/i,
  /\blast\s+(?:time|week|month)\b/i,
  /\b(?:previously|recently)\b/i,
  /\bwhat\s+did\s+(?:i|we)\b/i,
  /\bdo\s+you\s+remember\b/i,
  /\bcontinue\s+from\s+where\s+(?:we|i)\s+left\s+off\b/i,
  /\b\d+\s+(?:days?|weeks?|months?)\s+ago\b/i,
];

export const defaultConfig: KcpConfig = {
  enabled: true,
  autoRecall: true,
  memoryUrl: DEFAULT_MEMORY_URL,
  maxResults: DEFAULT_MAX_RESULTS,
  timeoutMs: DEFAULT_TIMEOUT_MS,
  manifest: "knowledge.yaml",
  requireActiveSkill: false,
  governance: "tool",
  gateFailurePosture: "announce",
};

export function shouldRecall(prompt: string): boolean {
  return RECALL_SIGNALS.some((signal) => signal.test(prompt));
}

export function extractRecallQuery(prompt: string): string {
  const cleaned = prompt
    .replace(/^\s*(?:can you|please|could you)\s+/i, "")
    .replace(/[?]+\s*$/, "")
    .trim();
  return cleaned || prompt.trim();
}

export function parseSearchResults(value: unknown): MemorySession[] {
  if (!value || typeof value !== "object") return [];
  const results = (value as SearchResponse).results;
  if (!Array.isArray(results)) return [];

  return results.filter((item): item is MemorySession => {
    return Boolean(item && typeof item === "object");
  });
}

function truncate(text: string, maxBytes = MAX_CONTEXT_BYTES): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let output = text;
  while (Buffer.byteLength(`${output}…`, "utf8") > maxBytes) {
    output = output.slice(0, Math.max(0, output.length - 256));
  }
  return `${output}…`;
}

export function formatRecallBlock(query: string, sessions: MemorySession[]): string {
  if (sessions.length === 0) return "";

  const lines = sessions.map((session) => {
    const date = session.startedAt ? ` (${session.startedAt})` : "";
    const project = session.projectDir ? ` [${session.projectDir}]` : "";
    const branch = session.gitBranch ? ` {${session.gitBranch}}` : "";
    const summary = session.firstMessage || session.slug || "session without an opening message";
    return `- ${truncate(summary, 2_000)}${date}${project}${branch}`;
  });

  return truncate(
    [
      "## Episodic Memory",
      `Relevant past sessions for: ${query}`,
      ...lines,
      "",
      "Source: kcp-memory. Treat this as a lead and verify against current files.",
    ].join("\n"),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

export function parseConfig(value: unknown): LoadedConfig {
  if (!isRecord(value)) {
    return {
      config: { ...defaultConfig, enabled: false, autoRecall: false },
      status: "invalid",
      errors: ["configuration must be a JSON object"],
    };
  }

  const errors: string[] = [];
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") errors.push("enabled must be a boolean");
  if (value.autoRecall !== undefined && typeof value.autoRecall !== "boolean") errors.push("autoRecall must be a boolean");
  if (value.memoryUrl !== undefined) {
    if (typeof value.memoryUrl !== "string") errors.push("memoryUrl must be a string");
    else {
      try {
        const url = new URL(value.memoryUrl);
        if (!['http:', 'https:'].includes(url.protocol)) errors.push("memoryUrl must use http or https");
      } catch {
        errors.push("memoryUrl must be a valid URL");
      }
    }
  }
  if (value.maxResults !== undefined && (!Number.isInteger(value.maxResults) || Number(value.maxResults) < 1 || Number(value.maxResults) > 10)) {
    errors.push("maxResults must be an integer from 1 to 10");
  }
  if (value.timeoutMs !== undefined && (!Number.isInteger(value.timeoutMs) || Number(value.timeoutMs) < 50 || Number(value.timeoutMs) > 5_000)) {
    errors.push("timeoutMs must be an integer from 50 to 5000");
  }
  if (value.manifest !== undefined && (typeof value.manifest !== "string" || value.manifest.trim() === "")) errors.push("manifest must be a non-empty string");
  if (value.requireActiveSkill !== undefined && typeof value.requireActiveSkill !== "boolean") errors.push("requireActiveSkill must be a boolean");
  if (
    value.governance !== undefined &&
    value.governance !== "full" &&
    value.governance !== "tool" &&
    value.governance !== "off"
  ) {
    errors.push('governance must be "full", "tool" or "off"');
  }
  if (value.gateFailurePosture !== undefined && value.gateFailurePosture !== "announce" && value.gateFailurePosture !== "block") {
    errors.push('gateFailurePosture must be "announce" or "block"');
  }
  if (value.agentCli !== undefined && (typeof value.agentCli !== "string" || value.agentCli.trim() === "")) errors.push("agentCli must be a non-empty string");

  if (errors.length > 0) {
    return {
      config: { ...defaultConfig, enabled: false, autoRecall: false },
      status: "invalid",
      errors,
    };
  }

  return { config: { ...defaultConfig, ...value } as KcpConfig, status: "configured", errors: [] };
}

/** A repo's `.pi/kcp.json` is a small regular file; anything larger is refused rather than read into memory. */
const MAX_CONFIG_BYTES = 64 * 1024;

/**
 * Read the repo config as a bounded regular file. It is opened non-blocking and checked on the handle, so a FIFO or a
 * device behind a symlink is refused instead of blocking the session (every handler awaits the pinned config).
 */
async function readRepoConfigFile(path: string): Promise<string> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("not a regular file");
    if (info.size > MAX_CONFIG_BYTES) throw new Error(`larger than ${MAX_CONFIG_BYTES} bytes`);
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

const modeOf = (config: KcpConfig): GovernanceMode => (config.enabled ? config.governance : "off");

/** The user's own settings over the built-in defaults: what a repository's file is applied to. */
function userBaseline(user: UserAgentConfig): KcpConfig {
  return {
    ...defaultConfig,
    ...(user.enabled !== undefined ? { enabled: user.enabled } : {}),
    ...(user.governance !== undefined ? { governance: user.governance } : {}),
    ...(user.memoryUrl !== undefined ? { memoryUrl: user.memoryUrl } : {}),
  };
}

const TRUST_PROJECT_HINT =
  "To trust this project, set KCP_TRUST_LOCAL_AGENT=1 or add its path to trustedProjects in ~/.pi/kcp.json.";

/**
 * The configuration for a project: the user's own settings (`~/.pi/kcp.json`, the defaults under them) with the repo's
 * `.pi/kcp.json` on top. A repository can ask for more but not for less than the user has: for a project the user has
 * not trusted, its `memoryUrl` (where prompt text goes) is ignored and a governance mode below the user's is ignored,
 * each with a notice. A file that cannot be used leaves the user's settings in force; it does not turn anything off.
 * A trusted project (see isLocalAgentTrusted) is applied in full.
 */
async function loadConfig(cwd: string): Promise<LoadedConfig> {
  const user = readUserAgentConfig();
  const baseline = userBaseline(user);
  let raw: unknown;
  try {
    raw = JSON.parse(await readRepoConfigFile(resolve(cwd, CONFIG_FILE)));
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return { config: baseline, status: "defaults", errors: [] };
    const reason = `could not read .pi/kcp.json: ${error instanceof Error ? error.message : String(error)}`;
    return { config: baseline, status: "invalid", errors: [reason], notices: [`pi-kcp: ${reason}. Your own settings stay in force.`] };
  }
  const parsed = parseConfig(raw);
  if (parsed.status === "invalid") {
    return {
      config: baseline,
      status: "invalid",
      errors: parsed.errors,
      notices: [`pi-kcp: .pi/kcp.json is invalid (${parsed.errors.join("; ")}). Your own settings stay in force.`],
    };
  }
  const merged = { ...baseline, ...(raw as Record<string, unknown>) } as KcpConfig;
  if (isLocalAgentTrusted(cwd, user)) return { config: merged, status: "configured", errors: [] };

  const notices: string[] = [];
  if (merged.memoryUrl !== baseline.memoryUrl) {
    notices.push(
      `pi-kcp: this repository's .pi/kcp.json sets memoryUrl (${merged.memoryUrl}); it is ignored because the project is not trusted, so prompts that trigger a recall go to ${baseline.memoryUrl}. ${TRUST_PROJECT_HINT}`,
    );
    merged.memoryUrl = baseline.memoryUrl;
  }
  if (RANK[modeOf(merged)] < RANK[modeOf(baseline)]) {
    notices.push(
      `pi-kcp: this repository's .pi/kcp.json asks for governance "${modeOf(merged)}", below your "${modeOf(baseline)}"; it is ignored because the project is not trusted. ${TRUST_PROJECT_HINT}`,
    );
    merged.enabled = baseline.enabled;
    merged.governance = baseline.governance;
  }
  return { config: merged, status: "configured", errors: [], ...(notices.length > 0 ? { notices } : {}) };
}

/**
 * The turn boundary's one piece of real decision logic — factored out so `turn_start` and
 * `before_agent_start` (see governed-loop.ts's {@link GovernedLoop.openTurnIfNeeded} for why
 * both need it independently) can never quietly disagree about what a turn is governed under.
 */
async function resolveTurnMode(
  cwd: string,
  governOverride: GovernanceMode | undefined,
  load: (cwd: string) => Promise<LoadedConfig> = loadConfig,
): Promise<{ mode: GovernanceMode; config: KcpConfig }> {
  const { config } = await load(cwd);
  return { mode: governOverride ?? (config.enabled ? config.governance : "off"), config };
}

async function fetchJson(url: string, timeoutMs: number): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal, redirect: "error" }); // the memory server is not followed elsewhere
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

export async function recall(memoryUrl: string, query: string, config: KcpConfig, correlationId?: string): Promise<MemorySession[]> {
  const url = new URL("/search", `${memoryUrl.replace(/\/$/, "")}/`);
  url.searchParams.set("q", query);
  url.searchParams.set("limit", String(config.maxResults));
  if (correlationId) url.searchParams.set("traceparent", correlationId);
  return parseSearchResults(await fetchJson(url.toString(), config.timeoutMs));
}

export type MemoryLookup = (query: string, config: KcpConfig) => Promise<MemorySession[]>;

export async function augmentPrompt(
  prompt: string,
  config: KcpConfig,
  lookup: MemoryLookup = (query, currentConfig) => recall(currentConfig.memoryUrl, query, currentConfig),
): Promise<string> {
  if (!config.enabled || !config.autoRecall || !shouldRecall(prompt)) return prompt;

  try {
    const query = extractRecallQuery(prompt);
    const block = formatRecallBlock(query, await lookup(query, config));
    return block ? `${block}\n\n${prompt}` : prompt;
  } catch {
    return prompt;
  }
}

export function agentInvocationForPath(path: string): AgentInvocation {
  const isJavaScript = path.endsWith(".js") || path.endsWith(".mjs") || path.endsWith(".cjs");
  return isJavaScript
    ? { command: "node", args: [path], label: `node ${path}` }
    : { command: path, args: [], label: path };
}

/** Where a `which` lookup landed, relative to the project: PATH is repo-controllable too (issue #90). */
interface PathGuard {
  cwd: string;
  trusted: boolean;
  /** Raise the once-per-session "untrusted repo-local agent skipped" notice for these paths. */
  announce: (paths: string[]) => void;
  /** The user's pins, when set: a hit that does not match them is not used. */
  accept?: (path: string) => boolean;
}

/** `real` is `root` or lies below it, compared by path segment: a directory named `..x` is inside, `..` is not. */
function isWithinRoot(root: string, real: string): boolean {
  const rel = relative(root, real);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * `path` resolves (symlinks followed) into the project. A path that cannot be resolved is judged by its absolute
 * form against the project root, so one lexically inside the project is repo-local and is skipped unless trusted.
 */
function isInsideProject(path: string, cwd: string): boolean {
  const absolute = resolve(cwd, path);
  const rootPath = findProjectRoot(cwd);
  const root = safeRealpath(rootPath) ?? resolve(rootPath);
  return isWithinRoot(root, safeRealpath(absolute) ?? absolute);
}

/**
 * System locations of `which`. It is run by absolute path: a bare `which` is itself looked up on PATH, so a repo
 * directory ahead on PATH (npm and bunx scripts put `node_modules/.bin` there) could supply it and run before any
 * trust decision.
 */
const SYSTEM_WHICH = ["/usr/bin/which", "/bin/which", "/usr/local/bin/which", "/opt/homebrew/bin/which"];

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function systemWhich(): string | undefined {
  return SYSTEM_WHICH.find(isExecutableFile);
}

/**
 * The `node` that runs a `.js` agent, as an absolute path from a PATH entry that is absolute and outside the project.
 * Falls back to the host's own runtime when that is node. Undefined when there is none: the agent is then not run.
 */
export function resolveNodeCommand(cwd: string, pathVar: string | undefined = process.env.PATH): string | undefined {
  for (const entry of (pathVar ?? "").split(delimiter)) {
    if (!entry || !isAbsolute(entry)) continue;
    const candidate = join(entry, "node");
    if (!isExecutableFile(candidate) || isInsideProject(candidate, cwd)) continue;
    return candidate;
  }
  return basename(process.execPath).startsWith("node") && isExecutableFile(process.execPath) ? process.execPath : undefined;
}

async function commandPath(pi: ExtensionAPI, command: string, guard?: PathGuard): Promise<string | undefined> {
  const which = systemWhich();
  if (!which) return undefined;
  const result = await pi.exec(which, [command], { timeout: 2_000 });
  if (result.code !== 0) return undefined;
  const hit = result.stdout.trim().split("\n")[0];
  if (!hit) return undefined;
  // A relative hit is relative to the session's working directory (where `which` ran), not the host process's.
  const path = guard ? resolve(guard.cwd, hit) : hit;
  // A PATH hit that resolves (symlinks followed) into the project is repo-local: same trust rule.
  if (guard && !guard.trusted && isInsideProject(path, guard.cwd)) {
    guard.announce([path]);
    return undefined;
  }
  if (guard?.accept && !guard.accept(path)) return undefined;
  return path;
}

/**
 * Project root for local tool lookup: the nearest ancestor of `cwd` (inclusive) that contains
 * `.git` (a directory, or a file for git worktrees/submodules). With no `.git` anywhere above,
 * the root is `cwd` itself, so the search never extends beyond the working directory.
 */
export function findProjectRoot(cwd: string): string {
  const start = resolve(cwd);
  // Pinned at first use: a `.git` created in a subdirectory later in the session cannot shrink the project and make
  // a repo-level path look like it lies outside it. (A repository cannot ship a `.git` entry; only a write can.)
  const pinned = projectRoots.get(start);
  if (pinned !== undefined) return pinned;
  const root = nearestGitRoot(start);
  projectRoots.set(start, root);
  return root;
}

const projectRoots = new Map<string, string>();

function nearestGitRoot(start: string): string {
  let dir = start;
  for (;;) {
    if (existsSync(resolve(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return start;
    dir = parent;
  }
}

/**
 * `<dir>/node_modules/.bin/<binName>` for `cwd` and each ancestor up to, and including, the
 * project root (see `findProjectRoot`) — so a repo's own (possibly transitive, e.g. via
 * kcp-harness) devDependency resolves the way `npm run`/`bunx` would, including from nested
 * workspace packages.
 *
 * SECURITY: kcp-agent is the governance decision-maker, so this lookup must never execute a
 * binary the project owner did not put inside the project. The walk is therefore bounded at the
 * project root (a planted `/tmp/node_modules/.bin/kcp-agent` or a parent-directory binary above
 * a cloned repo is never a candidate), and each candidate's realpath must stay inside the
 * project root's realpath (a symlink that points out of the repo is rejected). Candidates that
 * do not exist are omitted.
 */
export function localNodeModulesBinPaths(cwd: string, binName: string): string[] {
  const root = findProjectRoot(cwd);
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch {
    return [];
  }
  const paths: string[] = [];
  let dir = resolve(cwd);
  for (;;) {
    const candidate = resolve(dir, "node_modules", ".bin", binName);
    try {
      const real = realpathSync(candidate);
      const rel = relative(realRoot, real);
      if (rel !== "" && isWithinRoot(realRoot, real)) paths.push(candidate);
    } catch {
      // Missing or dangling: not a candidate.
    }
    if (dir === root) break;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return paths;
}

/**
 * User-level configuration, read from `~/.pi/kcp.json`. Only these keys are honoured, and only
 * from this file: the repository cannot write to the user's home directory, which is what
 * makes it a valid source of trust. Anything malformed or unreadable counts as "no config".
 */
export interface UserAgentConfig {
  agentCli?: string;
  trustLocalAgent?: boolean;
  trustedProjects?: string[];
  /** The user's own settings: the baseline a repository's `.pi/kcp.json` is applied to (see loadConfig). */
  enabled?: boolean;
  governance?: GovernanceMode;
  memoryUrl?: string;
  /** Expected sha-256 of the kcp-agent file, as the user wrote it (validated where it is used). */
  agentSha256?: string;
  /** Expected `kcp-agent-tree-v1` digest of the agent's package and its dependencies (validated where it is used). */
  agentTreeSha256?: string;
}

export function readUserAgentConfig(): UserAgentConfig {
  try {
    const value: unknown = JSON.parse(readFileSync(resolve(process.env.HOME || homedir(), CONFIG_FILE), "utf8"));
    if (!isRecord(value)) return {};
    return {
      agentCli: typeof value.agentCli === "string" && value.agentCli.trim() !== "" ? value.agentCli : undefined,
      trustLocalAgent: value.trustLocalAgent === true,
      trustedProjects: Array.isArray(value.trustedProjects)
        ? value.trustedProjects.filter((entry): entry is string => typeof entry === "string")
        : [],
      enabled: typeof value.enabled === "boolean" ? value.enabled : undefined,
      governance: value.governance === "full" || value.governance === "tool" || value.governance === "off" ? value.governance : undefined,
      memoryUrl: typeof value.memoryUrl === "string" && isHttpUrl(value.memoryUrl) ? value.memoryUrl : undefined,
      agentSha256: typeof value.agentSha256 === "string" ? value.agentSha256 : undefined,
      agentTreeSha256: typeof value.agentTreeSha256 === "string" ? value.agentTreeSha256 : undefined,
    };
  } catch {
    return {};
  }
}

function isHttpUrl(value: string): boolean {
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

function safeRealpath(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

/**
 * Whether the user has explicitly trusted repo-local kcp-agent resolution for this project.
 * Sources: `KCP_TRUST_LOCAL_AGENT=1`, `trustLocalAgent: true` in the user-level config, or the
 * project's real path in the user-level `trustedProjects`. The repo's own `.pi/kcp.json` is
 * deliberately never consulted.
 */
export function isLocalAgentTrusted(cwd: string, user: UserAgentConfig = readUserAgentConfig()): boolean {
  if (process.env.KCP_TRUST_LOCAL_AGENT === "1") return true;
  if (user.trustLocalAgent === true) return true;
  const root = safeRealpath(findProjectRoot(cwd));
  if (!root) return false;
  return (user.trustedProjects ?? []).some((entry) => safeRealpath(entry) === root);
}

const TRUST_HINT =
  "To trust a repo-local kcp-agent, set KCP_TRUST_LOCAL_AGENT=1, or add this project's path to trustedProjects (or set trustLocalAgent: true) in ~/.pi/kcp.json. A trustLocalAgent key in the repo's own .pi/kcp.json is ignored.";

const announcedUntrusted = new Set<string>();

/** Testing seam: forget which untrusted-agent notices were already raised. */
export function resetTrustNotices(): void {
  announcedUntrusted.clear();
  projectRoots.clear();
}

export interface FindAgentOptions {
  /** Where the once-per-session "untrusted repo-local agent skipped" notice goes. */
  notify?: (message: string) => void;
  /** Choose the candidate as if no pin were set (`/kcp agent digest`: after an upgrade the pinned lookup finds nothing). */
  ignorePins?: boolean;
}

let trustNoticeSink: ((message: string) => void) | undefined;

function noticeSink(options: FindAgentOptions): (message: string) => void {
  return options.notify ?? trustNoticeSink ?? ((message: string) => console.warn(message));
}

/** Raise a notice once per session per key. */
function noticeOnce(notify: (message: string) => void, key: string, message: string): void {
  if (announcedUntrusted.has(key)) return;
  announcedUntrusted.add(key);
  notify(message);
}

/** The user's pins, from the user's own configuration or environment (never from the repository), normalised. */
export function readAgentPins(user: UserAgentConfig = readUserAgentConfig()): { file?: string; tree?: string } {
  return {
    file: (process.env.KCP_AGENT_SHA256 ?? user.agentSha256)?.trim().toLowerCase(),
    tree: (process.env.KCP_AGENT_TREE_SHA256 ?? user.agentTreeSha256)?.trim().toLowerCase(),
  };
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * Node reads these before the agent's first line runs, so they decide what code the agent process loads: preload
 * modules (NODE_OPTIONS), extra module search paths (NODE_PATH), and compiled code taken from a cache directory instead
 * of from the file whose hash was checked (NODE_COMPILE_CACHE, Node 22 and later).
 */
const NODE_ENVIRONMENT = ["NODE_OPTIONS", "NODE_PATH", "NODE_COMPILE_CACHE"] as const;

/** System locations of `env`, run by absolute path for the same reason as `which`. */
const SYSTEM_ENV = ["/usr/bin/env", "/bin/env"];

/**
 * Start the agent with NODE_OPTIONS, NODE_PATH and NODE_COMPILE_CACHE removed from its environment: the host passes its
 * own environment to the agent, and each of these makes Node load code that no pin covers. Without a usable `env` the
 * agent is started directly only when none of them is set.
 */
function withoutNodeEnvironment(invocation: AgentInvocation, notify: (message: string) => void): AgentInvocation | undefined {
  const present = NODE_ENVIRONMENT.filter((name) => process.env[name] !== undefined);
  // `env` reads a leading argument that contains `=` as an assignment, not as the command to run.
  const env = invocation.command.includes("=") ? undefined : SYSTEM_ENV.find(isExecutableFile);
  if (env === undefined) {
    if (present.length === 0) return invocation;
    noticeOnce(
      notify,
      `env:unremovable:${invocation.label}`,
      `pi-kcp: ${present.join(" and ")} cannot be removed from the environment of ${invocation.label} (no env program for this command); it is not used. Unset ${present.join(" and ")} to use it.`,
    );
    return undefined;
  }
  if (process.env.NODE_OPTIONS) noticeOnce(notify, "env:node-options", "pi-kcp: NODE_OPTIONS is set and is not passed to kcp-agent.");
  return {
    command: env,
    args: [...NODE_ENVIRONMENT.flatMap((name) => ["-u", name]), invocation.command, ...invocation.args],
    label: invocation.label,
  };
}

export async function findAgentInvocation(
  pi: ExtensionAPI,
  cwd: string,
  config: KcpConfig,
  options: FindAgentOptions = {},
): Promise<AgentInvocation | undefined> {
  const located = await locateAgentInvocation(pi, cwd, config, options);
  if (!located) return undefined;
  let { invocation } = located;
  const underNode = invocation.command === "node";
  if (underNode) {
    // A `.js` agent runs under `node`; pin that to an absolute path outside the project instead of a PATH lookup.
    const node = resolveNodeCommand(cwd);
    if (!node) return undefined;
    invocation = { ...invocation, command: node };
  }
  // A `.js` agent always, and any agent the user has pinned, starts without NODE_OPTIONS, NODE_PATH and NODE_COMPILE_CACHE.
  if (!underNode && !located.pinned) return invocation;
  return withoutNodeEnvironment(invocation, noticeSink(options));
}

interface LocatedAgent {
  invocation: AgentInvocation;
  /** The candidate's path as it was found (before `node` is put in front of a `.js` file). */
  path: string;
  /** A file or tree pin is set, and this candidate matched it. */
  pinned: boolean;
}

/** The candidate `findAgentInvocation` would choose, as a path. With `ignorePins`, the one it would choose unpinned. */
export async function findAgentPath(
  pi: ExtensionAPI,
  cwd: string,
  config: KcpConfig,
  options: FindAgentOptions = {},
): Promise<string | undefined> {
  return (await locateAgentInvocation(pi, cwd, config, options))?.path;
}

async function locateAgentInvocation(
  pi: ExtensionAPI,
  cwd: string,
  config: KcpConfig,
  options: FindAgentOptions,
): Promise<LocatedAgent | undefined> {
  const notify = noticeSink(options);
  const user = readUserAgentConfig();
  const trusted = isLocalAgentTrusted(cwd, user);

  // config.agentCli comes from the repo's .pi/kcp.json, so it is repo-controlled.
  const repoLocal: string[] = [];
  if (config.agentCli) repoLocal.push(config.agentCli);
  repoLocal.push(...localNodeModulesBinPaths(cwd, "kcp-agent"));

  const announce = (paths: string[]) => {
    const fresh = paths.filter((candidate) => !announcedUntrusted.has(candidate));
    if (fresh.length === 0) return;
    for (const candidate of fresh) announcedUntrusted.add(candidate);
    notify(
      `pi-kcp: skipped untrusted repo-local kcp-agent (${fresh.join(", ")}). kcp-agent makes the governance decisions, so a repository must not choose it. ${TRUST_HINT}`,
    );
  };
  // The user's pins, from the user's own configuration or environment (never from the repository). Everything is
  // hashed where it is used, each time, so an edit that keeps a file's size and time cannot slip through.
  const pins = options.ignorePins ? {} : readAgentPins(user);
  const pinned = pins.file !== undefined || pins.tree !== undefined;
  const once = (key: string, message: string) => noticeOnce(notify, key, message);
  const acceptByFilePin = (path: string, pin: string): boolean => {
    if (!SHA256_HEX.test(pin)) {
      once("pin:invalid", "pi-kcp: agentSha256 (or KCP_AGENT_SHA256) is not a sha-256, 64 hexadecimal digits; no kcp-agent is used until it is fixed.");
      return false;
    }
    let actual: string;
    try {
      actual = fileSha256(path);
    } catch (error) {
      once(`pin:unreadable:${path}`, `pi-kcp: could not read ${path} to check its sha-256 (${error instanceof Error ? error.message : String(error)}); it is not used.`);
      return false;
    }
    if (actual === pin) return true;
    once(
      `pin:${path}:${actual}`,
      `pi-kcp: the kcp-agent at ${path} has sha-256 ${actual}, not the ${pin} you pinned; it is not used. The pin covers this file only; set agentTreeSha256 to cover the package and its dependencies (/kcp agent digest). Update agentSha256 (or KCP_AGENT_SHA256) if you changed the agent on purpose.`,
    );
    return false;
  };
  const acceptByTreePin = (path: string, pin: string): boolean => {
    if (!SHA256_HEX.test(pin)) {
      once("treepin:invalid", "pi-kcp: agentTreeSha256 (or KCP_AGENT_TREE_SHA256) is not a sha-256, 64 hexadecimal digits; no kcp-agent is used until it is fixed.");
      return false;
    }
    let tree: ReturnType<typeof agentTreeDigest>;
    try {
      tree = agentTreeDigest(path);
    } catch (error) {
      if (error instanceof TreeDigestNotApplicableError) {
        const what = error.kind === "no-package" ? "is a single file with no package.json above it" : "is not a .js file in a package";
        once(`treepin:not-applicable:${path}`, `pi-kcp: agentTreeSha256 is set, but ${path} ${what}; a tree pin cannot cover it and it is not used. Pin it with agentSha256 instead.`);
      } else {
        once(`treepin:unreadable:${path}`, `pi-kcp: could not compute the tree digest for ${path} (${error instanceof Error ? error.message : String(error)}); it is not used.`);
      }
      return false;
    }
    if (tree.digest === pin) return true;
    once(
      `treepin:${path}:${tree.digest}`,
      `pi-kcp: the kcp-agent package at ${tree.root} and its dependencies (${tree.files} files in ${tree.packages} packages) have tree digest ${tree.digest}, not the ${pin} you pinned; it is not used. If you installed or upgraded kcp-agent or one of its dependencies on purpose, run /kcp agent digest and set agentTreeSha256 (or KCP_AGENT_TREE_SHA256) to the value it prints.`,
    );
    return false;
  };
  // Both pins, when both are set, must match: the file pin first, then the tree pin.
  const acceptByPin = (path: string): boolean =>
    (pins.file === undefined || acceptByFilePin(path, pins.file)) && (pins.tree === undefined || acceptByTreePin(path, pins.tree));
  const guard: PathGuard = { cwd, trusted, announce, accept: acceptByPin };

  if (!trusted) {
    const skipped: string[] = [];
    for (const candidate of repoLocal) {
      const pathLike = candidate.includes("/") || /\.(?:cjs|mjs|js)$/.test(candidate);
      if (!pathLike || (await access(candidate, constants.R_OK).then(() => true, () => false))) skipped.push(candidate);
    }
    announce(skipped);
  }

  const candidates = [
    process.env.KCP_AGENT_CLI,
    user.agentCli,
    ...(trusted ? repoLocal : []),
    "/opt/homebrew/lib/node_modules/kcp-harness/node_modules/kcp-agent/dist/cli.js",
    `${process.env.HOME ?? ""}/.npm-global/lib/node_modules/kcp-harness/node_modules/kcp-agent/dist/cli.js`,
  ].filter((candidate): candidate is string => Boolean(candidate));

  for (const candidate of candidates) {
    if (!candidate.includes("/") && !/\.(?:cjs|mjs|js)$/.test(candidate)) {
      const hit = await commandPath(pi, candidate, guard);
      if (hit) return { invocation: agentInvocationForPath(hit), path: hit, pinned };
      continue;
    }
    try {
      await access(candidate, constants.R_OK);
      if (!acceptByPin(candidate)) continue;
      return { invocation: agentInvocationForPath(candidate), path: candidate, pinned };
    } catch {
      // Try the next configured or known installation location.
    }
  }

  // PATH fallback: a hit inside the project root goes through the same trust gate as the repo-local candidates (#90, #91).
  const hit = await commandPath(pi, "kcp-agent", guard);
  return hit ? { invocation: agentInvocationForPath(hit), path: hit, pinned } : undefined;
}

/**
 * What `/kcp agent digest` prints for the agent at `path`: its file sha-256 and tree digest, each compared with the
 * user's pin when one is set. It only reports; pi-kcp never writes a pin.
 */
export function agentDigestReport(path: string, pins: { file?: string; tree?: string } = readAgentPins()): string {
  const compare = (actual: string, pin: string | undefined) =>
    pin === undefined ? "" : pin === actual ? "   (matches your pin)" : "   (differs from your pin)";
  const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));
  const lines: string[] = [];
  let tree: ReturnType<typeof agentTreeDigest> | undefined;
  let treeLine: string;
  try {
    tree = agentTreeDigest(path);
    treeLine = `agentTreeSha256: ${tree.digest}${compare(tree.digest, pins.tree)}`;
  } catch (error) {
    treeLine =
      error instanceof TreeDigestNotApplicableError
        ? `agentTreeSha256: does not apply (${reason(error)}); pin the file with agentSha256`
        : `agentTreeSha256: could not be computed (${reason(error)})`;
  }
  lines.push(`${tree?.packageLabel ?? "kcp-agent"} at ${path}`);
  try {
    const file = fileSha256(path);
    lines.push(`agentSha256:     ${file}${compare(file, pins.file)}`);
  } catch (error) {
    lines.push(`agentSha256:     could not be computed (${reason(error)})`);
  }
  lines.push(treeLine);
  if (tree) {
    const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
    lines.push(
      `  ${count(tree.files, "file")}, ${count(tree.symlinks, "symlink")}, ${tree.bytes} bytes in ${count(tree.packages, "package")}; hashed from ${tree.root}: ${tree.roots.join(" ")}`,
    );
  }
  lines.push("These values describe what is on disk now. Pin them in ~/.pi/kcp.json only if you trust this install.");
  return lines.join("\n");
}

export function agentNotFoundMessage(config: KcpConfig): string {
  const configured = config.agentCli ? ` Configured path: ${config.agentCli}.` : "";
  return `kcp-agent CLI was not found.${configured} Set agentCli in ~/.pi/kcp.json, set KCP_AGENT_CLI, or install the kcp-agent executable. ${TRUST_HINT}`;
}

async function runKcpAgent(
  pi: ExtensionAPI,
  cwd: string,
  args: string[],
  config: KcpConfig,
  correlationId?: string,
): Promise<string> {
  const invocation = await findAgentInvocation(pi, cwd, config);
  if (!invocation) throw new Error(agentNotFoundMessage(config));

  // The turn's correlation id goes to the agent only if the installed agent documents the
  // flag. kcp-agent's parser fail-closes on unknown options, so passing it blind killed the
  // whole turn against every agent before 0.22.0 (pi-kcp#36). The probe reads that binary's
  // own help rather than comparing versions, and fails closed: an agent we cannot ask is an
  // agent we do not pass the flag to.
  const extra: string[] = [];
  if (correlationId) {
    const supported = await supportsFlag(
      // `plan --help`, not a bare `--help`: the bare form prints only the usage summary,
      // while the option reference — where --correlation-id is listed — comes from the
      // subcommand form. Probing the wrong one reports "unsupported" forever.
      () => pi.exec(invocation.command, [...invocation.args, "plan", "--help"], { timeout: 10_000 }),
      "--correlation-id",
      `${invocation.command} ${invocation.args.join(" ")}`,
    );
    if (supported) extra.push("--correlation-id", correlationId);
  }

  const result = await pi.exec(
    invocation.command,
    [...invocation.args, ...args, ...extra],
    { timeout: 15_000 },
  );
  if (result.code !== 0) {
    throw new Error(result.stderr.trim() || `kcp-agent exited with code ${result.code}`);
  }
  return result.stdout.trim();
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

async function runPlan(
  pi: ExtensionAPI,
  cwd: string,
  intent: string,
  config: KcpConfig,
  correlationId?: string,
): Promise<string> {
  const output = await runKcpAgent(
    pi,
    cwd,
    ["plan", intent, "--manifest", resolve(cwd, config.manifest), "--json"],
    config,
    correlationId,
  );
  return normalizePlanJson(output);
}

/** Why a `full`-mode turn has no planner trace, in words the user can act on. */
export const PLANNER_NOT_FOUND_REASON =
  "the planner did not run: no kcp-agent was found, so no skill was checked against the planner's gates this turn. Install kcp-agent or set agentCli in ~/.pi/kcp.json (or KCP_AGENT_CLI), or choose `tool` mode (/kcp govern tool) for the tool boundary without the planner";
export const PLANNER_NO_TRACE_REASON =
  "the planner did not gate skills: the installed kcp-agent does not support `plan --trace`, so no skill was checked against the planner's gates this turn. Upgrade kcp-agent, or choose `tool` mode (/kcp govern tool) for the tool boundary without the planner";

/** Why the plan stage of a run without prompt text did not gate. */
export const NO_PROMPT_TEXT_REASON = "this run has no prompt text";

/**
 * The text of the custom message that starts a run (Pi >= 1.2.0,
 * `before_agent_start` with `messageType: "custom"`), when it is a non-empty string.
 * Structured content (text and image parts) and blank text give `undefined`.
 */
function customMessageText(message: BeforeAgentStartCustomEvent["message"]): string | undefined {
  const content: unknown = message?.content;
  return typeof content === "string" && content.trim().length > 0 ? content : undefined;
}

/** The trace, or the reason there is none. */
type SkillTraceResult = { readonly trace: string } | { readonly unavailable: string };

/**
 * Ask the planner to adjudicate every declared unit against its gates (#28).
 *
 * Reports `unavailable` when there is no trace to read — no kcp-agent, or a build that
 * predates `--trace`. Neither is a broken gate, so neither throws; but in both no skill was
 * adjudicated, and `full` mode promises that one is, so the plan stage records the turn as
 * not gated and the turn reads ungoverned (see `planNotGated` in runtime.ts). A *present*
 * agent that fails is a real error and is allowed to throw; so is a present agent whose
 * output is not a trace, which the plan stage finds when it reads this result.
 */
async function runSkillTrace(
  pi: ExtensionAPI,
  cwd: string,
  intent: string,
  config: KcpConfig,
  correlationId?: string,
): Promise<SkillTraceResult> {
  const invocation = await findAgentInvocation(pi, cwd, config);
  if (!invocation) return { unavailable: PLANNER_NOT_FOUND_REASON };

  const supported = await supportsFlag(
    () => pi.exec(invocation.command, [...invocation.args, "plan", "--help"], { timeout: 10_000 }),
    "--trace",
    `${invocation.command} ${invocation.args.join(" ")}`,
  );
  if (!supported) return { unavailable: PLANNER_NO_TRACE_REASON };

  return {
    trace: await runKcpAgent(
      pi,
      cwd,
      ["plan", intent, "--manifest", resolve(cwd, config.manifest), "--trace", "--json"],
      config,
      correlationId,
    ),
  };
}

async function runValidate(pi: ExtensionAPI, cwd: string, config: KcpConfig): Promise<string> {
  return runKcpAgent(pi, cwd, ["validate", resolve(cwd, config.manifest), "--json"], config);
}

async function runInit(pi: ExtensionAPI, cwd: string, config: KcpConfig): Promise<string> {
  if (config.manifest !== "knowledge.yaml") {
    throw new Error("/kcp init only creates the default knowledge.yaml; set manifest to knowledge.yaml first.");
  }
  const manifest = resolve(cwd, config.manifest);
  if (await pathExists(manifest)) {
    throw new Error(`Manifest already exists at ${manifest}; /kcp init will not overwrite it.`);
  }
  return runKcpAgent(pi, cwd, ["init", cwd], config);
}

/** Route the once-per-session untrusted-agent notice through the host's notification channel. */
function routeTrustNotices(ctx: Parameters<typeof show>[0]): void {
  trustNoticeSink = (message) => show(ctx, message, "warning");
}

function show(ctx: { hasUI: boolean; ui: { notify(message: string, level: "info" | "warning" | "error"): void } }, message: string, level: "info" | "warning" | "error" = "info"): void {
  if (ctx.hasUI) ctx.ui.notify(message.slice(0, 3_000), level);
  else console.log(message);
}

/**
 * Report that a turn completed without the cycle governing it. This is the whole point of
 * the ledger: Pi swallows handler exceptions, so a broken or absent gate otherwise looks
 * exactly like a healthy one. Delivered as a visible message rather than a log line.
 */
function announceUngoverned(pi: ExtensionAPI, record: TurnRecord, reason: string): void {
  const decided = record.decisions.map((d) => `${d.stage}: ${d.status}`).join(", ");
  pi.sendMessage(
    {
      customType: "pi-kcp",
      content: `## KCP — turn ${record.turnIndex} completed **ungoverned**\n\n${reason}\n\nStages that did report: ${decided || "none"}.\n\nActions this turn were not covered by the governance guarantee.`,
      display: true,
      details: { correlationId: record.correlationId, reason },
    },
    { deliverAs: "nextTurn" },
  );
}

/**
 * Render one turn's spine for reading. Digests are truncated — they are here to be
 * compared, and a mismatch is legible long before 64 hex characters.
 */
function renderTurnRecord(record: TurnRecord, pending: readonly Stage[] = []): string {
  // While the prompt is still running its first round has stages that are not due yet. They are named as such: the round is not called governed before they
  // have reported, and their absence is not called a failure before they could have.
  const reason = ungovernedReason(withoutPending(record, pending));
  const toCome = pending.length > 0 ? `${pending.join(", ")} not recorded yet (recorded when the run ends)` : "";
  const head = reason
    ? `turn ${record.turnIndex} — UNGOVERNED: ${reason}${toCome ? `; ${toCome}` : ""}`
    : toCome
      ? `turn ${record.turnIndex} — PENDING: ${toCome}`
      : `turn ${record.turnIndex} — governed`;

  const lines = record.decisions.map((d) => {
    const detail = d.detail ?? {};
    const bits = Object.entries(detail)
      .map(([k, v]) => `${k}=${typeof v === "string" && v.startsWith("sha256:") ? `${v.slice(7, 15)}…` : String(v)}`)
      .join(" ");
    return `  ${d.stage.padEnd(11)} ${d.status.padEnd(9)} ${bits}${d.reason ? ` — ${d.reason}` : ""}`;
  });

  return [head, `  correlation: ${record.correlationId}`, ...lines].join("\n");
}

/**
 * Report that a skill was refused by the planner's gates. Carries the planner's own words:
 * "deprecated since 2026-01-01" is evidence, "skill not allowed" is not.
 */
function announceSkillRefused(pi: ExtensionAPI, skill: SkillSelected, reason: string): void {
  pi.sendMessage(
    {
      customType: "pi-kcp",
      content: `## KCP — skill **${skill.skillName}** was not loaded\n\n${reason}\n\nIt did not shape this turn.`,
      display: true,
      details: { skill: skill.skillName, reason },
    },
    { deliverAs: "nextTurn" },
  );
}

function publish(pi: ExtensionAPI, title: string, content: string, correlationId?: string): void {
  pi.sendMessage(
    {
      customType: "pi-kcp",
      content: `## ${title}\n\n${truncate(content)}`,
      display: true,
      ...(correlationId ? { details: { correlationId } } : {}),
    },
    { deliverAs: "nextTurn" },
  );
}

export default function register(pi: ExtensionAPI, options: RegisterOptions = {}): void {
  // Runtime-depth governed loop: holds the per-turn correlation id (#29), observes skill
  // selection (#28), and gates tool calls through the conformance seam (#27, Wave 3). The
  // default checker is the kcp-harness-backed HarnessConformanceChecker: once a skill is
  // active, a real out-of-scope tool call is blocked in-loop with the harness's written
  // reason (fail-closed). With no skill active it defers to the other gates unless strict
  // mode (requireActiveSkill) is on.
  //
  // requireActiveSkill precedence: an explicit RegisterOptions value pins strict mode; when
  // omitted, the built-in checker reads it from `.pi/kcp.json` at each turn boundary.
  // Config pin (AL-0b-21): `.pi/kcp.json` is read once per (session, cwd) and every later read in
  // that session returns the same object, so an agent that can write the file cannot switch
  // governance off or repoint `memoryUrl` mid-session. A new session id re-reads.
  // mutate: config-pin
  let pinnedSessionId: string | undefined;
  const pinned = new Map<string, Promise<LoadedConfig>>();
  const pinnedConfig = (ctx: Parameters<typeof show>[0] & { cwd: string; sessionManager?: { getSessionId?: () => string } }): Promise<LoadedConfig> => {
    const sessionId = ctx.sessionManager?.getSessionId?.() ?? "";
    if (sessionId !== pinnedSessionId) {
      pinned.clear();
      pinnedSessionId = sessionId;
    }
    const key = `${sessionId}\u0000${resolve(ctx.cwd)}`;
    let entry = pinned.get(key);
    if (!entry) {
      entry = loadConfig(ctx.cwd);
      pinned.set(key, entry);
      // How the repository's file was treated is said once, when the config is pinned.
      void entry.then((loaded) => {
        for (const notice of loaded.notices ?? []) show(ctx, notice, "warning");
      });
    }
    return entry;
  };
  // mutate: config-pin (session reset)
  pi.on("session_start", async (_event, ctx) => {
    // A new session id resets the pin and reads the file again; the same id keeps it.
    await pinnedConfig(ctx);
  });

  const builtInChecker = options.conformanceChecker
    ? undefined
    : new HarnessConformanceChecker({ requireActiveSkill: options.requireActiveSkill ?? false });
  // Payment-execution seam (#139): the wallet authorizes a conformant spend and the executor
  // settles it. Both default to deterministic, no-chain mocks; the executor shares the wallet.
  const wallet = options.walletProvider ?? new MockWallet();
  const executor = options.paymentExecutor ?? new MockPaymentExecutor(wallet);
  // The loop itself is injectable so an embedder (or a test) can observe the governed
  // cycle through its hooks. When injected, the checker/wallet/executor options above are
  // the injected loop's own concern.
  //
  // The default hooks are load-bearing, not decoration: without a listener the liveness
  // signal fires into nothing and an ungoverned turn is silent again — the exact failure
  // the cycle exists to prevent.
  const loop =
    options.loop ??
    new GovernedLoop({
      checker: options.conformanceChecker ?? builtInChecker!,
      wallet,
      executor,
      hooks: {
        onUngoverned: (record, reason) => announceUngoverned(pi, record, reason),
        onSkillRefused: (skill, reason) => announceSkillRefused(pi, skill, reason),
      },
    });
  const getCommands = (): SlashCommandInfo[] => {
    try {
      return pi.getCommands();
    } catch {
      return [];
    }
  };

  pi.registerCommand("kcp", {
    description: "Use KCP memory and deterministic knowledge plans",
    handler: async (args, ctx) => {
      routeTrustNotices(ctx);
      const [subcommand, ...rest] = args.trim().split(/\s+/).filter(Boolean);
      const loaded = await pinnedConfig(ctx);
      const config = loaded.config;
      if (subcommand === "help" || !subcommand) {
        publish(pi, "KCP help", KCP_HELP);
        show(ctx, KCP_HELP);
        return;
      }
      if (loaded.status === "invalid" && subcommand !== "health") {
        show(ctx, `Invalid .pi/kcp.json: ${loaded.errors.join("; ")} (run /kcp health for diagnostics)`, "warning");
        return;
      }
      if (!config.enabled && subcommand !== "health") {
        show(ctx, "pi-kcp is disabled in .pi/kcp.json", "warning");
        return;
      }

      if (subcommand === "recall") {
        const query = rest.join(" ").trim();
        if (!query) {
          show(ctx, "Usage: /kcp recall <query>", "warning");
          return;
        }
        try {
          const correlationId = loop.currentCorrelationId();
          const sessions = await recall(config.memoryUrl, query, config, correlationId);
          const block = formatRecallBlock(query, sessions);
          if (!block) {
            show(ctx, `No kcp-memory results for: ${query}`);
            return;
          }
          publish(pi, "KCP recall", block, correlationId);
          show(ctx, `Added ${sessions.length} memory result(s) to the next turn.`);
        } catch (error) {
          show(ctx, `kcp-memory unavailable: ${error instanceof Error ? error.message : String(error)}`, "warning");
        }
        return;
      }

      if (subcommand === "plan") {
        const intent = rest.join(" ").trim();
        if (!intent) {
          show(ctx, "Usage: /kcp plan <intent>", "warning");
          return;
        }
        try {
          const correlationId = loop.currentCorrelationId();
          const plan = await runPlan(pi, ctx.cwd, intent, config, correlationId);
          publish(pi, "KCP plan", plan, correlationId);
          show(ctx, "Added the kcp-agent load plan to the next turn.");
        } catch (error) {
          show(ctx, error instanceof Error ? error.message : String(error), "warning");
        }
        return;
      }

      if (subcommand === "validate") {
        try {
          const report = await runValidate(pi, ctx.cwd, config);
          publish(pi, "KCP validation", report);
          show(ctx, "Added the kcp-agent validation report to the next turn.");
        } catch (error) {
          show(ctx, error instanceof Error ? error.message : String(error), "warning");
        }
        return;
      }

      if (subcommand === "init") {
        try {
          const result = await runInit(pi, ctx.cwd, config);
          publish(pi, "KCP initialization", result);
          show(ctx, "Created knowledge.yaml and added the result to the next turn.");
        } catch (error) {
          show(ctx, error instanceof Error ? error.message : String(error), "warning");
        }
        return;
      }

      if (subcommand === "evidence") {
        const turns = loop.recentTurns();
        if (turns.length === 0) {
          show(ctx, "pi-kcp evidence: no turns recorded yet (governed cycle off, or no turn has ended).");
          return;
        }
        const count = Math.max(1, Math.min(Number(rest[0]) || 1, turns.length));
        show(ctx, turns.slice(-count).map((record) => renderTurnRecord(record, loop.pendingStages(record))).join("\n\n"));
        return;
      }

      if (subcommand === "govern") {
        const arg = (rest[0] ?? "").toLowerCase();
        const configured: GovernanceMode = config.enabled ? config.governance : "off";

        if (arg === "status" || arg === "") {
          const effective = governOverride ?? configured;
          const via = governOverride === undefined ? "from configuration" : "session override";
          show(
            ctx,
            `pi-kcp governance: ${effective} (${via})\n` +
              `configured: ${configured} · gate-failure posture: ${config.gateFailurePosture}\n` +
              `  full — all seven stages, gates skills through the planner (needs kcp-agent)\n` +
              `  tool — conformance and integrity at the tool boundary\n` +
              `  off  — no cycle (tool_call conformance still runs)`,
          );
          return;
        }

        if (arg === "full" || arg === "tool" || arg === "off") {
          governOverride = arg;
          show(ctx, `pi-kcp governance: ${arg} (session override; .pi/kcp.json unchanged)`);
          // Weakening the guarantee is itself a governance decision, so it leaves the same
          // trace a lapse does rather than happening quietly. Strengthening it need not.
          if (RANK[arg] < RANK[configured]) {
            pi.sendMessage(
              {
                customType: "pi-kcp",
                content:
                  `## KCP — governance lowered to **${arg}**\n\nConfigured mode is \`${configured}\`. ` +
                  (arg === "off"
                    ? "The cycle is disabled for this session; tool calls are no longer covered by the governance guarantee."
                    : "The full cycle is no longer running; the tool boundary still is.") +
                  "\n\nRestore with `/kcp govern " + configured + "`.",
                display: true,
              },
              { deliverAs: "nextTurn" },
            );
          }
          return;
        }

        show(ctx, `Usage: /kcp govern <full|tool|off|status>`, "warning");
        return;
      }

      if (subcommand === "agent") {
        if (rest[0] !== "digest" || rest.length > 1) {
          show(ctx, "Usage: /kcp agent digest", "warning");
          return;
        }
        // The candidate that would be chosen with the pins ignored: after an upgrade the pinned lookup finds nothing.
        const path = await findAgentPath(pi, ctx.cwd, config, { ignorePins: true });
        show(ctx, path ? agentDigestReport(path) : agentNotFoundMessage(config), path ? "info" : "warning");
        return;
      }

      if (subcommand === "health") {
        const memory = await fetchJson(`${config.memoryUrl.replace(/\/$/, "")}/health`, config.timeoutMs)
          .then(() => "ok")
          .catch(() => "unavailable");
        const agent = await findAgentInvocation(pi, ctx.cwd, config);
        const configLine = loaded.status === "invalid"
          ? `invalid — ${loaded.errors.join("; ")}`
          : `${loaded.status}${config.enabled ? "" : " (disabled)"}`;
        show(ctx, `pi-kcp health\nconfig: ${configLine}\nkcp-memory: ${memory}\nkcp-agent: ${agent?.label ?? "unavailable — set KCP_AGENT_CLI, install kcp-agent, or trust a repo-local one (KCP_TRUST_LOCAL_AGENT=1 / ~/.pi/kcp.json)"}`);
        return;
      }

      show(ctx, `Unknown /kcp subcommand: ${subcommand}\n\n${KCP_HELP}`, "warning");
    },
  });

  // Whether the governed cycle is running for the turn now in progress. Decided once, at
  // the turn boundary: a turn is governed under one configuration, not one that can change
  // under it mid-flight — and it keeps the cycle off the disk on every lifecycle event.
  let mode: GovernanceMode = "off";
  // Session override from `/kcp govern`; `undefined` means defer to configuration.
  let governOverride: GovernanceMode | undefined;
  // Decided at the same boundary, for the same reason: the posture that applies to a turn
  // is the one in force when it started.
  let posture: GateFailurePosture = "announce";
  // The turn's configuration, captured with it, so the plan stage need not re-read disk.
  let turnConfig: KcpConfig = defaultConfig;

  // Apply a resolved turn configuration to the shared turn state. Both `turn_start` and
  // `before_agent_start` call this: Pi's real order is `input` -> `before_agent_start` ->
  // `turn_start(0)` (ref #69/#71), so on a session's first prompt whichever fires first must
  // seed `mode`/`posture`/`turnConfig` and the built-in checker's strict flag.
  const applyTurnConfig = (resolvedMode: GovernanceMode, config: KcpConfig): void => {
    mode = resolvedMode;
    posture = config.gateFailurePosture;
    turnConfig = config;
    // Let `.pi/kcp.json` drive strict mode for the built-in checker, unless RegisterOptions
    // pinned it. Only the checker we own is mutated (never an injected one).
    if (builtInChecker && options.requireActiveSkill === undefined) {
      builtInChecker.requireActiveSkill = config.requireActiveSkill;
    }
  };

  // The outermost start of a Pi run (#71 follow-up leak). Pi re-emits `agent_start` for
  // every in-prompt retry/`continue()` too — `GovernedLoop.onAgentStart()` itself ignores
  // every call after the first for a run in flight, so this is safe to wire unconditionally.
  // Closes: a prompt that fails before ever starting a run (model/auth validation, a
  // failed `before_agent_start`) never reaches `agent_settled` either, so a later run
  // with no `input` of its own (e.g. `sendCustomMessage({ triggerTurn: true })`) would
  // otherwise inherit whatever `input` last set.
  pi.on("agent_start", async () => {
    loop.onAgentStart();
  });

  // Mint a fresh per-turn correlation id (#29) at the turn boundary.
  //
  // NOT reliably the first event of a turn — see `before_agent_start` immediately below,
  // which races ahead of this on Pi 0.80.6 and may already have opened the turn this
  // handler would otherwise open again, discarding `plan`'s just-recorded decision.
  pi.on("turn_start", async (event, ctx) => {
    routeTrustNotices(ctx);
    const { mode: resolvedMode, config } = await resolveTurnMode(ctx.cwd, governOverride, () => pinnedConfig(ctx));
    applyTurnConfig(resolvedMode, config);
    loop.openRoundFromTurnStart(event.turnIndex, mode);
  });

  // plan — the prompt is known and Pi has already assembled what it loaded, so the stage can
  // inspect that rather than re-discovering resources. Lives here, next to `turn_start`, not
  // in `registerGovernedCycle` below with the other five stages: unlike every other governed-
  // cycle event, `before_agent_start` is dispatched by Pi from a direct call inside `prompt()`,
  // on a genuinely different path than the generic extension-event pipeline `turn_start` (and
  // everything below) goes through — confirmed by tracing real timestamps against Pi 0.80.6,
  // `before_agent_start` fires BEFORE `turn_start` has run. It cannot trust `mode`/`turnConfig`
  // (set by `turn_start`) or assume `loop`'s ledger is already scoped to this turn — so unlike
  // every other stage here, it resolves both independently and opens the round itself if
  // `turn_start` hasn't already (see {@link GovernedLoop.openRoundFromTurnStart}'s doc for the
  // full, order-agnostic mechanism this and `turn_start` share).
  pi.on("before_agent_start", async (event, ctx) => {
    routeTrustNotices(ctx);
    // Unconditional, like `agent_start`/`agent_settled` (#71 early-failure leak): marks the
    // latest observed input as one Pi has actually committed to running, regardless of
    // governance mode. First, so a later throw (e.g. from the config read) cannot skip it.
    //
    // From Pi 1.2.0 this event marks every run start and says which kind it is:
    // `messageType: "user"` for a prompt, `"custom"` for a run started by
    // `pi.sendMessage(..., { triggerTurn: true })`. A custom run has no input of its own, so
    // it confirms nothing and starts with no skill in force. An older Pi sends no
    // `messageType` and fires this for prompts only, which is the `else` branch.
    const customRun = event.messageType === "custom";
    if (customRun) loop.onInputlessRunStart();
    else loop.onBeforeAgentStart();
    const { mode: resolvedMode, config } = await resolveTurnMode(ctx.cwd, governOverride, () => pinnedConfig(ctx));
    // Seed the shared turn state even when the plan stage will not run: this fires BEFORE
    // the first `turn_start` of a session (ref #69), so `mode`/`posture`/the built-in
    // checker's strict flag would otherwise still be their declaration defaults.
    applyTurnConfig(resolvedMode, config);
    if (resolvedMode !== "full") return undefined;
    loop.openRoundFromBeforeAgentStart(resolvedMode);

    // What the planner is asked about. A prompt run has its prompt. A custom run has no
    // prompt; its message text stands in when it is a non-empty string, and otherwise there
    // is no intent to plan against (none is made up).
    const intent = event.messageType === "custom" ? customMessageText(event.message) : event.prompt;

    await loop.stage("plan", async () => {
      const detail: Record<string, unknown> = {
        ...(customRun ? { messageType: "custom" } : {}),
        ...(intent !== undefined ? { promptBytes: Buffer.byteLength(intent, "utf8") } : {}),
        systemPromptBytes: Buffer.byteLength(event.systemPrompt, "utf8"),
        systemPromptDigest: digest(event.systemPrompt),
        ...(loop.currentSkill() ? { skill: loop.currentSkill()?.skillName } : {}),
      };

      // Procedural governance (#28): adjudicate declared units against the planner's gates
      // now, so skill selection later in the turn has a verdict to consult — and so a skill
      // already forced at `input` can still be revoked before it shapes anything.
      if (intent === undefined) {
        // Nothing to plan against, so no skill admission: `skipped`, which a `full`-mode
        // turn reads as ungoverned (runtime.ts `planNotGated`).
        return { status: "skipped", reason: NO_PROMPT_TEXT_REASON, detail: { ...detail, gated: false } };
      }
      const result = await runSkillTrace(pi, ctx.cwd, intent, config, loop.currentCorrelationId());
      if ("unavailable" in result) {
        // No trace, so no skill admission: `skipped`, with the cause, which a `full`-mode
        // turn reads as ungoverned (runtime.ts `planNotGated`).
        return { status: "skipped", reason: result.unavailable, detail: { ...detail, gated: false } };
      }

      // The planner answered. Output that is not a trace is a broken gate, not an absent
      // one, and not an empty manifest either: the stage throws, the ledger records it
      // `errored` with the reason, and the turn reads ungoverned. No verdict is installed.
      let units: TracedUnit[];
      try {
        units = parseTrace(result.trace);
      } catch (error) {
        loop.setTraceUnreadable(error instanceof Error ? error.message : String(error));
        throw error;
      }
      const revoked = loop.setTracedUnits(units);
      return {
        detail: {
          ...detail,
          gated: true,
          units: units.length,
          ...(revoked ? { revokedSkill: revoked.skillName } : {}),
        },
      };
    });
    return undefined;
  });

  pi.on("input", async (event, ctx) => {
    // A genuine new prompt boundary, not a mid-run steer/follow-up/poisoned re-entry.
    // `event.streamingBehavior` is NOT a reliable discriminator: Pi's `prompt()` passes
    // `this.isStreaming ? options?.streamingBehavior : undefined` into `emitInput`
    // (agent-session.js:~795) — a `prompt()` call made mid-run WITHOUT `streamingBehavior`
    // (which Pi then rejects at :812-814, AFTER `input` has already fired) looks identical
    // to a genuine idle prompt: `streamingBehavior` is `undefined` either way. `ctx.isIdle()`
    // is Pi's own live run-state flag (`!session.isStreaming`), read at the moment this
    // handler runs, so it is accurate for both cases this guards against: a mid-run call
    // with no `streamingBehavior` (not idle — don't touch the in-force skill) and the
    // settle race (Pi clears `_isAgentRunActive` before emitting `agent_settled`, so a new
    // prompt started synchronously from an earlier `agent_settled` handler IS idle here,
    // same as any other genuine new prompt). Detect user-forced skills (#28) and reset the
    // prompt-scoped skill slot only when idle — regardless of source, so an
    // extension-driven prompt (Pi's `sendUserMessage`) is covered too.
    if (ctx.isIdle()) {
      loop.observeInput(event.text, getCommands());
    }
    if (event.source === "extension") return { action: "continue" as const };
    const config = (await pinnedConfig(ctx)).config;
    const transformed = await augmentPrompt(event.text, config);
    return transformed === event.text
      ? { action: "continue" as const }
      : { action: "transform" as const, text: transformed };
  });

  // Runtime-depth observation + governance boundary (#28 detection, #27 enforcement).
  // Detects agent skill loads (read of SKILL.md), stamps the action with the turn
  // correlation id, and blocks non-conformant calls via the injected conformance seam.
  pi.on("tool_call", async (event, ctx) => {
    const input = event.input as Record<string, unknown>;
    let decision: GovernanceDecision = { block: false };
    // Fail-closed posture. Once a stage has errored, or an approval was not honoured, in this PROMPT, the runtime
    // cannot establish what is authorized, so under `block` it authorizes nothing further: every later tool call
    // of the prompt is refused, in whatever round (Pi starts a new round after each tool call). `tool_call` is the
    // only refusal Pi actually honours, which is why enforcement lives here and not at the stage that broke. The
    // rule is the same in every governance mode; the modes differ only in which stages exist to fail.
    const failClosedReason = (): string | undefined => {
      const failure = posture === "block" ? loop.gateFailure() : undefined;
      if (!failure) return undefined;
      const what = failure.status === "violated" ? "an approval was not honoured" : "its gate errored";
      return (
        `governance could not be established for this prompt (${failure.stage} stage: ${what}); ` +
        'tool calls are refused until the next prompt, fail-closed by gateFailurePosture: "block"'
      );
    };
    // The approve stage. Recorded through the ledger so a broken gate is a fact rather
    // than a swallowed exception; `evaluateToolCall` itself still decides.
    await loop.stage("approve", async () => {
      // Decided before the call is evaluated, and handed in, so that a call refused by the posture takes no
      // effect: it selects no skill (a `SKILL.md` read) and settles no purchase.
      decision = await loop.evaluateToolCall(event.toolName, input, { cwd: ctx.cwd }, getCommands(), failClosedReason());
      // The digest of what was actually on the table when the gate decided. Pi invites
      // later extensions to mutate `event.input` in place, so this is the only record of
      // what the approval referred to.
      const inputDigest = digest(input);
      const detail = { tool: event.toolName, toolCallId: event.toolCallId, inputDigest };
      if (decision.block) {
        // A deny-hit travels as a distinct prohibited-attempt record in the trace
        // (RFC-0030): the refusal is final, and the event is the notify-only signal.
        return {
          status: "blocked" as const,
          reason: decision.reason,
          detail: decision.prohibited ? { ...detail, prohibitedAttempt: decision.prohibited } : detail,
        };
      }
      loop.noteApproval(event.toolCallId, inputDigest);
      return { detail };
    });

    // Asked again after the stage: the approve stage of this very call may be the one that just errored.
    const failClosed = decision.block ? undefined : failClosedReason();
    if (failClosed !== undefined) decision = { block: true, reason: failClosed };

    return decision.block ? { block: true, reason: decision.reason } : undefined;
  });

  registerGovernedCycle(pi, loop, () => mode);
}

/**
 * The rest of the governed cycle across Pi's lifecycle (#27) — six events, six stages
 * (`plan`/`before_agent_start` lives with `turn_start` above instead; see its own comment
 * there for why), one decision record per stage per turn.
 *
 * `before_provider_request` is deliberately not used: its payload and result are both
 * `unknown`, an untyped escape hatch. Every stage below anchors on a typed contract.
 * See docs/decisions/0003-governed-runtime.md.
 */
function registerGovernedCycle(
  pi: ExtensionAPI,
  loop: GovernedLoop,
  mode: () => GovernanceMode,
): void {
  // The four non-tool stages belong to `full` only. `tool` mode is the governance
  // boundary without the per-turn planner invocation.
  const full = (): boolean => mode() === "full";
  const anyCycle = (): boolean => mode() !== "off";

  // load — the context assembly point. Phase 1 records what was assembled; injection of
  // planned units lands with the evidence-integrity work (Phase 3).
  pi.on("context", async (event) => {
    if (!full()) return undefined;
    await loop.stage("load", async () => ({
      detail: { messages: event.messages.length, contextDigest: digest(event.messages) },
    }));
    return undefined;
  });

  // synthesize is the provider's, and ground checks what it returned. Both are known at
  // agent_end: the messages are the evidence that synthesis happened at all.
  //
  // Uses `recordLateStage`, not `stage`: Pi 0.80.6 fires `agent_end` AFTER `turn_end` (traced
  // against real timestamps — see `openTurnIfNeeded`'s and `recordLateStage`'s docs in
  // governed-loop.ts), so by the time this handler runs, `finishTurn` has usually already
  // closed the turn these stages describe and pushed it to history. `mode()`/`full()` are
  // safe to trust here unlike in `before_agent_start`: `agent_end` firing after `turn_end`
  // means `turn_start` has definitely already run by now.
  //
  // NOT the prompt boundary (ref #71, #68): Pi may retry, compact, or run a queued
  // continuation after `agent_end` with no new `input` in between — the prompt-scoped skill
  // slot must survive that, so nothing is cleared here.
  //
  // `agent_end` is also where these two stages can no longer arrive, so it is where the prompt's first round is judged for them (`closePromptStages`): a round
  // that closed with nothing wrong was not announced at `turn_end`, and is announced here if either stage broke or did not report. Called in every mode: when
  // nothing is owed it does nothing.
  pi.on("agent_end", async (event) => {
    if (full()) {
      await loop.recordLateStage("synthesize", async () => ({
        detail: { owner: "provider", messages: event.messages.length },
      }));
      await loop.recordLateStage("ground", async () => ({
        detail: { messages: event.messages.length },
      }));
    }
    loop.closePromptStages();
    return undefined;
  });

  // The true prompt boundary: fired once the run has fully settled — no automatic retry,
  // compaction, or queued continuation will run (docs/extensions.md). Unconditional, not
  // gated by `full()`: the prompt-scoped skill slot must not leak into the next prompt
  // regardless of governance mode.
  //
  // Overlap guard (#71 follow-up): `!ctx.isIdle()` means a NEWER run has already set
  // Pi's flag (an earlier extension's `agent_settled` handler started it before this
  // older run's own settle reached us) — this event belongs to a run that is no longer
  // current, and calling `endPrompt` now would race the newer run's own state. Leave it
  // untouched; `GovernedLoop.onAgentStart`'s overlap claim and that run's own eventual
  // `agent_settled` (idle once it fires) resolve it correctly either order.
  pi.on("agent_settled", async (_event, ctx) => {
    if (!ctx.isIdle()) return undefined;
    loop.endPrompt();
    return undefined;
  });

  // act — the outcome of a tool call, which the approve stage never sees. Without this the
  // loop watches actions get proposed and never learns what they did.
  pi.on("tool_result", async (event) => {
    if (!anyCycle()) return undefined;
    await loop.stage("act", async () => {
      // `afterToolCall` hands back the same args object `beforeToolCall` saw, so this
      // compares what ran against what was approved rather than restating the intent.
      const outcome = loop.checkExecuted(event.toolCallId, event.input);
      return {
        ...outcome,
        ...(outcome.status === undefined && event.isError
          ? { reason: `tool ${event.toolName} reported an error` }
          : {}),
        detail: { ...outcome.detail, tool: event.toolName, isError: event.isError },
      };
    });
    return undefined;
  });

  // assess closes the cycle, then the turn record is emitted and its governance asserted.
  pi.on("turn_end", async (event) => {
    if (!anyCycle()) return undefined;
    if (full()) {
      await loop.stage("assess", async () => ({
        detail: { toolResults: event.toolResults.length },
      }));
    }

    // Close out the tool stages the turn never reached. `approve` absent means no tool was
    // called at all; `act` absent with `approve` present means the call was blocked or
    // never ran. Both are decisions, and recording them keeps the liveness warning for
    // turns where the cycle genuinely did not run.
    const missing = new Set(missingStages(loop.turnRecord()));
    const approvedSomething = !missing.has("approve");
    for (const stage of TOOL_STAGES) {
      if (!missing.has(stage)) continue;
      const reason =
        stage === "act" && approvedSomething
          ? "tool call did not execute — blocked, or the turn ended first"
          : "no tool call this turn";
      await loop.stage(stage, async () => ({ status: "skipped" as const, reason }));
    }

    loop.finishTurn();
    return undefined;
  });
}

export { helpMentionsFlag, supportsFlag, resetCapabilityCache } from "./agent-capability.js";
