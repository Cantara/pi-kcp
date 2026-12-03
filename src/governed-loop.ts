/**
 * Governed-loop skeleton (#27, scaffolding).
 *
 * A small orchestration unit that:
 *   - mints/holds a per-turn correlation id (W3C traceparent, #29),
 *   - observes skill selection (#28) and remembers the active skill for the PROMPT
 *     (`input` … `agent_settled`), not just the Pi turn/round it was selected in (#67, #71),
 *   - checks a SKILL.md read against the skill already in force before letting it swap in,
 *     with a user-forced selection taking precedence over an agent-driven one (#70),
 *   - evaluates each `tool_call` against an injectable {@link ConformanceChecker} and
 *     blocks non-conformant calls before they execute,
 *   - composes recall → plan → emit events → publish, threading the correlation id.
 *
 * The conformance logic itself is out of scope (typed seam only). Everything that talks to
 * kcp-agent / kcp-memory is injected so the loop stays testable without those services.
 */

import { type ConformanceChecker, type ConformanceContext, type ObservedAction, passThroughChecker } from "./conformance.js";
import type { ProhibitedAttempt } from "./deny.js";
import { childContext, mintTraceparent, type TurnContext } from "./correlation.js";
import {
  expectedStagesFor,
  type GovernanceMode,
  missingStages,
  PROMPT_END_STAGES,
  runStageBody,
  type Stage,
  type StageDecision,
  type StageOutcome,
  TurnLedger,
  type TurnRecord,
  ungovernedReason,
  withoutPending,
} from "./runtime.js";
import { digest } from "./evidence.js";
import { admitSkill, findTracedUnit, type SkillAdmission, type TracedUnit } from "./skill-gate.js";
import { detectAgentSkillLoad, detectForcedSkill, type SkillSelected } from "./skill-detection.js";
import {
  DEMO_SIGNING_KEY_ID,
  DEMO_SIGNING_KEY_PEM,
  MockPaymentExecutor,
  MockWallet,
  type PaymentExecutor,
  type PaymentReceipt,
  type PaymentRequestFn,
  type PaymentRequirements,
  purchaseFromRequirements,
  requirementsFromPurchase,
  type WalletProvider,
} from "./wallet.js";
import {
  buildPurchaseEvent,
  signPurchaseReceipt,
  type AuditEvent,
  type PurchaseReceiptPayload,
  type PurchaseReceiptSignature,
} from "kcp-harness";
import type { SlashCommandInfo } from "@earendil-works/pi-coding-agent";

/** Result of evaluating a tool call: `block` mirrors Pi's ToolCallEventResult. */
export interface GovernanceDecision {
  readonly block: boolean;
  readonly reason?: string;
  /**
   * Present iff a `deny` bound the refusal (RFC-0030): the notify-only prohibited-attempt
   * event. The block is FINAL — the loop refuses to record any approval for the action, so
   * no escalation path can turn it into an enactment.
   */
  readonly prohibited?: ProhibitedAttempt;
}

/** Emitted after a deterministic knowledge plan is produced for the turn. */
export interface PlanProduced {
  readonly intent: string;
  readonly plan: string;
  readonly correlationId: string;
}

/** A purchase intent detected on a direct-buy tool call, or recovered from x402 requirements. */
export type PurchaseIntent = { vendor: string; amount: number; currency: string };

/**
 * The outcome of a settled, conformant purchase: the settlement receipt, the harness-signed
 * purchase receipt binding it, and the `purchase_settled`-shaped audit event handed to
 * `onSettled`.
 */
export interface SettlementResult {
  /** The executor's settlement receipt (network / txHash / settledAt). */
  readonly settlement: PaymentReceipt;
  /** The canonical purchase-receipt payload the signature commits to. */
  readonly receipt: PurchaseReceiptPayload;
  /** The detached ed25519 signature over the receipt (demo key in the default path). */
  readonly signature: PurchaseReceiptSignature;
  /** The `purchase_settled` audit event (also delivered to the `onSettled` hook). */
  readonly event: AuditEvent;
}

/** Detect a direct-buy purchase carried on a tool call's input (`{vendor, amount, currency}`). */
export function detectPurchase(input: Record<string, unknown>): PurchaseIntent | undefined {
  const { vendor, amount, currency } = input;
  if (
    typeof vendor === "string" && vendor.length > 0 &&
    typeof amount === "number" && Number.isFinite(amount) &&
    typeof currency === "string" && currency.length > 0
  ) {
    return { vendor, amount, currency };
  }
  return undefined;
}

/** Injected side-effect surface so the loop can be exercised without live services. */
export interface GovernedLoopHooks {
  /** Notified whenever a skill is selected (agent-loaded or user-forced). */
  onSkillSelected?: (event: SkillSelected) => void;
  /** Notified whenever a plan is produced by the governed orchestration. */
  onPlanProduced?: (event: PlanProduced) => void;
  /**
   * Notified when a skill is refused by the planner's gates (#28) — stale, out-of-audience,
   * deprecated, superseded. `reason` carries the planner's own words.
   */
  onSkillRefused?: (skill: SkillSelected, reason: string, admission: SkillAdmission) => void;
  /** Notified whenever a tool call is blocked as non-conformant. */
  onBlocked?: (action: ObservedAction, reason: string) => void;
  /**
   * Notified when a deny-hit refuses an action (RFC-0030) — the §17-style
   * prohibited-attempt event, raised IN ADDITION to `onBlocked`. Notify-only: repeated
   * attempts to do forbidden things is a governance signal, and the signal is only
   * trustworthy because no response to this event can enact the refused action.
   */
  onProhibitedAttempt?: (action: ObservedAction, event: ProhibitedAttempt) => void;
  /**
   * Notified whenever a conformant purchase settles — the mirror of `onBlocked` on the spend
   * path. `event` is the `purchase_settled` audit event carrying the signed receipt (#139).
   */
  onSettled?: (action: ObservedAction, event: AuditEvent) => void;
  /**
   * Notified at `finishTurn`, once per turn, with the turn's stage record as it stands when the round closes (#27). For the first round of a `full`-mode prompt
   * on real Pi that is before `agent_end`, so `synthesize` and `ground` are not in it yet; {@link GovernedLoop.recentTurns} has the completed record afterwards.
   */
  onTurnRecorded?: (record: TurnRecord) => void;
  /**
   * Notified when a turn was *not* governed — a stage gate broke, a decision was not honoured, or a stage never reported. At most once per turn record. Each
   * stage is judged when it can no longer arrive: a round's own stages (and `plan`) when the round closes, `synthesize` and `ground` at `agent_end`, or when
   * the prompt ends if `agent_end` never came. Pi swallows handler exceptions, so without this the turn would simply look fine. See
   * docs/decisions/0003-governed-runtime.md.
   */
  onUngoverned?: (record: TurnRecord, reason: string) => void;
}

export interface GovernedLoopOptions {
  /** The conformance seam. Defaults to the allow-all pass-through checker. */
  checker?: ConformanceChecker;
  hooks?: GovernedLoopHooks;
  /** The wallet seam used to authorize spends. Defaults to a deterministic {@link MockWallet}. */
  wallet?: WalletProvider;
  /** The payment-execution seam. Defaults to a {@link MockPaymentExecutor} over `wallet`. */
  executor?: PaymentExecutor;
  /** PKCS8 PEM key used to sign settlement receipts. Defaults to the demo key. */
  signingKeyPem?: string;
  /** Key id recorded on signed receipts. Defaults to the demo key id. */
  signingKeyId?: string;
  /** Session id stamped on settlement audit events. Defaults to `"pi-kcp-session"`. */
  sessionId?: string;
}

/** Injected async dependencies for {@link GovernedLoop.orchestrate}. */
export interface OrchestrationDeps {
  recall: (query: string, correlationId: string) => Promise<string>;
  runPlan: (intent: string, correlationId: string) => Promise<string>;
  publish: (title: string, content: string, correlationId: string) => void;
}

export interface OrchestrationInput {
  intent: string;
  /** Optional recall query; when omitted, recall is skipped. */
  recallQuery?: string;
}

export interface OrchestrationOutcome {
  correlationId: string;
  recallBlock?: string;
  plan?: string;
  skill?: SkillSelected;
}

/** How many completed turn records {@link GovernedLoop} keeps for inspection. */
export const TURN_HISTORY_LIMIT = 20;

export class GovernedLoop {
  private readonly checker: ConformanceChecker;
  private readonly hooks: GovernedLoopHooks;
  private readonly wallet: WalletProvider;
  private readonly executor: PaymentExecutor;
  private readonly signingKeyPem: string;
  private readonly signingKeyId: string;
  private readonly sessionId: string;
  private sequence = 0;
  private turn: TurnContext;
  /**
   * The skill selection in force for the current PROMPT (`input` … `agent_settled`), not
   * the current Pi turn — whether user-forced (`/skill:<name>`) or agent-driven (a
   * `SKILL.md` read).
   *
   * Precedence: a user-forced selection holds until a planner-gate revocation
   * ({@link setTracedUnits}) or the prompt ends ({@link endPrompt}); an agent-driven read
   * only fills this slot when no user force is already in effect (#70 — an agent must not
   * silently displace a deliberate `/skill:` choice; see {@link noteSkillSelected}).
   *
   * {@link beginTurn} does NOT touch this — a Pi turn is one LLM round, and `turn_start`
   * fires again for every round of the same prompt (retries and `continue()` included, via
   * `agent_end` with no new `input` — see docs/extensions.md's agent lifecycle). The
   * genuine boundaries are `input` (a real new prompt clears/replaces it —
   * {@link observeInput}, skipped for a mid-run steer/follow-up) and `agent_settled` (the
   * prompt is truly over — {@link endPrompt}). #67/#71 are two turn/run-scoped stand-ins
   * for this same prompt boundary that predate this field's current lifetime.
   */
  private activeSkill: SkillSelected | undefined;
  private ledger: TurnLedger;
  /** Input digests of tool calls approved this turn, keyed by Pi's toolCallId. */
  private approvals = new Map<string, string>();
  /**
   * Input digests refused by a deny this turn (RFC-0030). {@link noteApproval} refuses to
   * record an approval for any of them, so a prohibited action structurally cannot become
   * an approved one — an execution of it is a violation, never an enactment.
   */
  private prohibitedDigests = new Set<string>();
  /** Recent completed turn records, oldest first. Bounded — this is a window, not a store. */
  private history: TurnRecord[] = [];
  /**
   * The planner's traced units for the current PROMPT (#69) — set once at the plan stage
   * (`before_agent_start`), not cleared per turn, and consulted by every selection made
   * anywhere in the prompt, in whatever round. Cleared at {@link endPrompt}.
   */
  private tracedUnits: TracedUnit[] | undefined;
  /**
   * Why this PROMPT's planner output could not be read as a trace, when that is the case
   * ({@link setTraceUnreadable}). Set and cleared with {@link tracedUnits}, never alongside
   * it: a prompt has a readable trace, an unreadable one, or none.
   */
  private traceUnreadable: string | undefined;
  /**
   * The skill the user chose that the planner then refused, for the rest of the prompt. While it is set and no skill
   * is in force, every action is held: dropping the choice would leave the prompt with fewer limits than the one
   * the user asked for. A new prompt clears it.
   */
  private refusedChoice: { skill: SkillSelected; reason: string } | undefined;
  /**
   * The first stage decision of the current PROMPT that came back `errored` or `violated`: the runtime's own gate
   * broke, or its decision was not honoured. Prompt-scoped like {@link activeSkill}: {@link beginTurn} does NOT
   * clear it (a round is not a prompt), a new input, a custom-message run start and the prompt's end do. Read
   * through {@link gateHealthy} / {@link gateFailure}.
   */
  private gateFailed: StageDecision | undefined;
  /** How much of the cycle this turn is accountable for. */
  private mode: GovernanceMode = "full";
  /**
   * Which of `turn_start`/`before_agent_start` opened the round now starting, until the
   * OTHER one consumes it — `undefined` the rest of the time (including mid-round, once
   * both have run). See {@link openRoundFromTurnStart}'s doc for why this exists and why it
   * must work regardless of which one fires first.
   */
  private roundOpener: "turn_start" | "before_agent_start" | undefined;
  /**
   * The correlationId `agent_end`'s late-arriving synthesize/ground stages should attach
   * to — see {@link recordLateStage}'s doc for the companion event-ordering surprise this
   * exists for (Pi 0.80.6 fires `agent_end` AFTER `turn_end`, not before). Set once per
   * prompt by whichever of `openRoundFromTurnStart`/`openRoundFromBeforeAgentStart` actually
   * opens the round — NOT by every `beginTurn` (called again for every tool round within one
   * prompt; `agent_end` fires once per prompt, so this must not move with it).
   */
  private promptCorrelationId: string | undefined;
  /**
   * Whether the current prompt's `synthesize`/`ground` can no longer arrive: `agent_end` has been handled, or the prompt ended, or a new one began. False from
   * the prompt's `before_agent_start` until then. See {@link closePromptStages}.
   */
  private promptStagesClosed = false;
  /**
   * The prompt's first-round record whose verdict is still owed: its round closed with nothing wrong and with `synthesize`/`ground` still able to arrive, so
   * it was not announced then. {@link closePromptStages} judges it, once. Held here as well as in {@link history} so a prompt with more rounds than the
   * history window keeps a place for its late stages and is still judged.
   */
  private deferred: TurnRecord | undefined;
  /**
   * True from {@link finishTurn} until the next {@link beginTurn} — disambiguates, for
   * {@link recordLateStage}, "the live turn" from "the turn `this.turn`/`this.ledger` still
   * happen to reference because nothing newer has begun yet." See that method's doc for why
   * the distinction is load-bearing, not cosmetic.
   */
  private turnClosed = false;
  /**
   * Monotonic count of genuine new-prompt boundaries observed (#71/#67 race, #71-leak).
   * Bumped only by a real {@link observeInput} (never a mid-run steer). Paired with
   * {@link runStartGeneration} so {@link onAgentStart} and {@link endPrompt} can tell
   * whether the run they are bracketing still belongs to the newest observed prompt, or
   * has already been superseded by one.
   */
  private promptGeneration = 0;
  /** Whether a Pi run (`agent_start` … `agent_settled`) is currently under way. */
  private runActive = false;
  /**
   * The {@link promptGeneration} claimed by the outermost `agent_start` of the run
   * currently in flight (or the most recently finished one). `undefined` before the
   * first run ever starts.
   */
  private runStartGeneration: number | undefined;
  /**
   * The {@link promptGeneration} for which `before_agent_start` has actually run (#71
   * early-failure leak). Pi's real order for a genuine prompt is `input` →
   * `before_agent_start` → `agent_start`; `input` alone only *observes* a prompt, it does
   * not confirm one will ever run — `prompt()` can still throw before `before_agent_start`
   * (model/auth validation) or during it. A `triggerTurn` run skips `input`, and before Pi
   * 1.2.0 it skips `before_agent_start` too and goes straight to `agent_start`
   * (`_runAgentPrompt(appMessage)`, agent-session.js:1069), so its absence is the
   * discriminator {@link onAgentStart} needs: a run only "owns" the latest observed input
   * if `before_agent_start` actually ran for it. From Pi 1.2.0 a `triggerTurn` run does get
   * a `before_agent_start`, marked `messageType: "custom"`; that one is routed to
   * {@link onInputlessRunStart}, which leaves this field alone.
   */
  private consumedGeneration: number | undefined;
  /**
   * A custom-message run has started ({@link onInputlessRunStart}) and its `agent_start` has not arrived yet. What was
   * recorded in between (its plan stage's verdicts) belongs to that run, so {@link onAgentStart} must not clear it.
   */
  private inputlessRunPending = false;

  constructor(options: GovernedLoopOptions = {}) {
    this.checker = options.checker ?? passThroughChecker;
    this.hooks = options.hooks ?? {};
    this.wallet = options.wallet ?? new MockWallet();
    this.executor = options.executor ?? new MockPaymentExecutor(this.wallet);
    this.signingKeyPem = options.signingKeyPem ?? DEMO_SIGNING_KEY_PEM;
    this.signingKeyId = options.signingKeyId ?? DEMO_SIGNING_KEY_ID;
    this.sessionId = options.sessionId ?? "pi-kcp-session";
    this.turn = mintTraceparent();
    this.ledger = new TurnLedger({ turnIndex: 0, correlationId: this.turn.correlationId });
  }

  /** The governance mode in force for the turn now in progress. */
  currentMode(): GovernanceMode {
    return this.mode;
  }

  /**
   * Start a new Pi turn (one LLM round): mint a fresh correlation id and open a ledger
   * scoped to what `mode` is accountable for. Resets only ROUND artifacts — the
   * correlation id, the ledger, this round's approvals and prohibited-input record.
   *
   * Does NOT touch {@link activeSkill} or {@link tracedUnits}: both are prompt-scoped, and
   * `turn_start` is not a prompt boundary — it fires again for every round of the same
   * prompt, including a retry or `continue()` after `agent_end` with no new `input` in
   * between (#71). Clearing and re-selecting them here was the #67/#71 workaround; the
   * actual prompt boundaries are `input` ({@link observeInput}) and `agent_settled`
   * ({@link endPrompt}).
   */
  beginTurn(turnIndex?: number, mode: GovernanceMode = "full", continuation = false): TurnContext {
    this.turn = mintTraceparent(turnIndex);
    this.mode = mode;
    this.turnClosed = false;
    this.ledger = new TurnLedger({
      turnIndex: turnIndex ?? 0,
      correlationId: this.turn.correlationId,
      expectedStages: expectedStagesFor(mode, continuation),
    });
    this.approvals.clear();
    this.prohibitedDigests.clear();
    return this.turn;
  }

  /**
   * Open a round from `turn_start`, which alone carries Pi's real per-round `turnIndex`.
   *
   * `turn_start` and `before_agent_start` are dispatched on genuinely different paths —
   * `turn_start` through the generic extension-event pipeline, `before_agent_start` as a
   * direct call inside `prompt()` — with no ordering guarantee between them. Confirmed by
   * tracing real timestamps: Pi 0.80.6 fires `before_agent_start` FIRST; this repo's own
   * test fakes (and plausibly other Pi versions) fire `turn_start` first. Whichever fires
   * first genuinely opens the round; the other must reuse it, not replace it — replacing it
   * unconditionally either way loses whichever stage the first one already recorded (`plan`,
   * if `before_agent_start` went first).
   *
   * If `before_agent_start` already opened this round (with a placeholder index, since that
   * event carries none of its own), this patches in the real one rather than discarding that
   * ledger. Deliberately does NOT touch `promptCorrelationId` (see
   * {@link openRoundFromBeforeAgentStart}'s doc for why only `before_agent_start` may) — a
   * round-2+ call here, for a later tool round of the SAME prompt with no `before_agent_start`
   * firing again, must leave it pointing at round 1, where `agent_end`'s stages belong.
   */
  openRoundFromTurnStart(turnIndex: number, mode: GovernanceMode): TurnContext {
    if (this.roundOpener === "before_agent_start") {
      this.ledger.setTurnIndex(turnIndex);
      this.roundOpener = undefined;
      return this.turn;
    }
    // A CONTINUATION round: a later round of a prompt whose first round already closed (the model answering after a tool call, blocked or allowed). Real Pi fires no
    // `before_agent_start` for it, so it owes only the per-round stages; the prompt's `plan`, `synthesize` and `ground` are judged on the first round.
    const continuation = turnIndex > 0 && this.promptCorrelationId !== undefined && this.turnClosed;
    const ctx = this.beginTurn(turnIndex, mode, continuation);
    this.roundOpener = "turn_start";
    return ctx;
  }

  /**
   * Open a round from `before_agent_start`, which carries no `turnIndex` of its own — see
   * {@link openRoundFromTurnStart}'s doc for the full mechanism this is the other half of.
   * If `turn_start` already opened this round (this repo's own test fakes' order), reuses it
   * as-is — `turn_start`'s real index is already correct, nothing to patch.
   *
   * Sets `promptCorrelationId` in BOTH branches, unlike `openRoundFromTurnStart`: this is the
   * one call with "fires exactly once per prompt, regardless of how many tool rounds follow"
   * cardinality (`before_agent_start`'s own, real Pi property) — the right, and only reliable,
   * place to mark "this round is where `agent_end`'s late synthesize/ground stages belong."
   */
  openRoundFromBeforeAgentStart(mode: GovernanceMode): TurnContext {
    // Reuse the round `turn_start` opened ONLY while it is still open. A continuation round leaves `roundOpener` at "turn_start" for good (real Pi never fires
    // `before_agent_start` for it), so the NEXT prompt's `before_agent_start` arrives with that flag stale and the previous round closed: reusing it there put the new
    // prompt's `plan` into the old prompt's closed turn and pointed `promptCorrelationId` at it. A closed round means a new prompt: open a new one.
    // A new prompt: whatever the previous one still owed can no longer arrive, and this one's `synthesize`/`ground` are due from here.
    this.closePromptStages();
    this.promptStagesClosed = false;
    if (this.roundOpener === "turn_start" && !this.turnClosed) {
      this.roundOpener = undefined;
      this.promptCorrelationId = this.turn.correlationId;
      return this.turn;
    }
    const ctx = this.beginTurn(undefined, mode);
    this.roundOpener = "before_agent_start";
    this.promptCorrelationId = this.turn.correlationId;
    return ctx;
  }

  /**
   * Run one stage of the governed cycle, recording its outcome. Never throws — see
   * {@link TurnLedger.run} for why an error must not reach Pi.
   */
  async stage(stage: Stage, body: () => Promise<StageOutcome | void>): Promise<void> {
    const ledger = this.ledger;
    await ledger.run(stage, body);
    this.noteGateFailure(ledger.record().decisions);
  }

  /**
   * Remember the prompt's first `errored`/`violated` decision; see {@link gateFailed}. Callers hand in the round's
   * whole record rather than the one decision they produced: tool calls can be evaluated concurrently, so "the last
   * decision" is not reliably the caller's own.
   */
  private noteGateFailure(decisions: readonly StageDecision[]): void {
    this.gateFailed ??= decisions.find((d) => d.status === "errored" || d.status === "violated");
  }

  /**
   * Record a stage for the CURRENT prompt's turn, wherever that turn now is — still live,
   * or already closed and pushed to {@link recentTurns}. For `agent_end`'s synthesize/ground
   * stages: Pi 0.80.6 fires `agent_end` AFTER `turn_end`, the same real event-ordering
   * surprise {@link openRoundFromTurnStart}'s doc describes at the other end of the turn, so
   * by the time these stages are ready to record, `finishTurn` has usually already
   * snapshotted and pushed the record they belong in. A plain {@link stage} call would
   * silently land in whatever turn happens to be live NOW — a later tool round of the SAME
   * prompt, or nothing at all — never the turn synthesize/ground actually describe.
   *
   * Correlates by {@link promptCorrelationId} (set once per prompt, only by
   * `openRoundFromBeforeAgentStart` — see its own doc for why only that call may), not by
   * "the current turn," which is exactly the value this exists to not trust for a
   * late-arriving stage. A silent no-op if that turn isn't live and isn't in the (bounded)
   * history window either — aged out, or no turn was ever opened this prompt (mode wasn't
   * `full`) — matching {@link stage}'s own "a broken/absent gate degrades the turn, it does
   * not throw" posture.
   *
   * Deliberately does NOT invoke {@link GovernedLoopHooks.onTurnRecorded} again for a
   * patched, already-closed turn — that hook fires exactly once per turn by contract, and at
   * least one real consumer (`wrapper-cli.ts`'s persona-turn ledger) signs and appends a
   * ledger line on every call; a second notification for the same turn would double-sign it.
   * A late patch is visible to anything that re-reads {@link recentTurns} fresh (this is
   * exactly what `/kcp evidence` does) — not to something that cached the hook's first,
   * possibly-incomplete snapshot.
   */
  async recordLateStage(stage: Stage, body: () => Promise<StageOutcome | void>): Promise<void> {
    const targetId = this.promptCorrelationId;
    if (targetId === undefined) return;
    // `this.turn`/`this.ledger` still reference the target turn in TWO different cases that
    // must not be conflated: genuinely still open (no `finishTurn` yet), and just closed by
    // `finishTurn` with no NEWER turn having begun since (the common single-round case — the
    // multi-round case this was originally verified against masks this, since a second
    // `beginTurn` moves `this.turn` on and correctly forces the history-search branch below;
    // a single-round prompt never does). `turnClosed` disambiguates: true the instant
    // `finishTurn` snapshots and pushes, false again the instant any `beginTurn` runs. Only
    // the genuinely-still-open case may mutate the live ledger directly — mutating it after
    // `finishTurn` already copied its decisions into the pushed history entry would update
    // the live object silently, with nothing readable ever seeing the change.
    if (this.turn.correlationId === targetId && !this.turnClosed) {
      await this.stage(stage, body);
      return;
    }
    const index = this.history.findIndex((record) => record.correlationId === targetId);
    // A record that aged out of the history window while its verdict was still owed is kept in `deferred`, so its late stages still have a place.
    const held = this.deferred?.correlationId === targetId ? this.deferred : undefined;
    const entry = index === -1 ? held : this.history[index];
    if (entry === undefined) return;
    const decision = await runStageBody(stage, targetId, body);
    this.noteGateFailure([decision]);
    const patched = { ...entry, decisions: [...entry.decisions, decision] };
    if (index !== -1) this.history[index] = patched;
    if (held) this.deferred = patched;
  }

  /**
   * The stages `record` owes that have not reported and may still arrive: `synthesize` and `ground` of the current prompt's first round, from its
   * `before_agent_start` until {@link closePromptStages}. Empty for every other record: a continuation round and a `tool`-mode turn never owed them, and once
   * the prompt's stages are closed a stage that is absent is missing, not pending.
   *
   * For a reader that looks at a record while the prompt is still running (`/kcp evidence`): such a record is neither governed nor ungoverned yet.
   */
  pendingStages(record: TurnRecord): readonly Stage[] {
    if (this.promptStagesClosed || record.correlationId !== this.promptCorrelationId) return [];
    return missingStages(record).filter((stage) => PROMPT_END_STAGES.includes(stage));
  }

  /**
   * Close the current prompt's `synthesize`/`ground`: from here they can no longer arrive, so the first round whose verdict was held back for them at
   * {@link finishTurn} is judged now, against everything it owes, and announced if it is not governed. Called after `agent_end` has recorded them (the normal
   * case), when the prompt ends ({@link endPrompt}: a run whose `agent_end` never came), and when a new prompt begins. Calling it again changes nothing, so
   * a record is announced at most once.
   */
  closePromptStages(): void {
    this.promptStagesClosed = true;
    const held = this.deferred;
    if (held === undefined) return;
    this.deferred = undefined;
    // `held` is the record with every late stage it received: `recordLateStage` keeps it in step with the copy in `history`.
    const reason = ungovernedReason(held);
    if (reason) this.hooks.onUngoverned?.(held, reason);
  }

  /**
   * Recent completed turns, oldest first, capped at {@link TURN_HISTORY_LIMIT}. A window
   * for inspection — durable evidence belongs in the harness audit log, not in memory.
   */
  recentTurns(): readonly TurnRecord[] {
    return this.history;
  }

  /** The current turn's stage record. */
  turnRecord(): TurnRecord {
    return this.ledger.record();
  }

  /**
   * Whether the runtime's own gate is intact for this PROMPT: no stage has errored, and no approval went
   * unhonoured (`violated`), in any round of it so far. Once false, the runtime cannot claim to know what is
   * authorized, which is what the fail-closed posture (`gateFailurePosture: "block"`) acts on.
   *
   * A gate failure is a fact about the prompt it happened in, so it holds across rounds: Pi starts a new round
   * (`turn_start` -> {@link beginTurn}) after every tool call, and a posture that reset there would hold for one
   * round only. It clears where the prompt's other state clears: {@link observeInput} (a new prompt),
   * {@link onInputlessRunStart} (a custom-message run) and {@link endPrompt}. NOT at {@link onAgentStart}: Pi fires
   * `before_agent_start`, where the plan stage runs, before `agent_start`, so clearing there would discard a
   * failure that belongs to the very run that is starting. It is not retroactive: calls decided before the failure
   * stay decided.
   */
  gateHealthy(): boolean {
    return this.gateFailed === undefined;
  }

  /** The decision that made {@link gateHealthy} false for this prompt, when one did. */
  gateFailure(): StageDecision | undefined {
    return this.gateFailed;
  }

  /**
   * Remember what a tool call looked like when it was approved, keyed by Pi's
   * `toolCallId`. Cleared at {@link beginTurn}.
   *
   * A deny is never grantable (RFC-0030): an input a deny refused this turn cannot be
   * approved, whoever asks — the call is dropped, not recorded, so {@link checkExecuted}
   * reports any execution of it as a violation. The block posture on a deny-hit is not
   * convertible to announce/proceed by any escalation or approval outcome.
   */
  noteApproval(toolCallId: string, inputDigest: string): void {
    if (this.prohibitedDigests.has(inputDigest)) return;
    this.approvals.set(toolCallId, inputDigest);
  }

  /**
   * Compare a tool call as executed against the input this loop approved.
   *
   * Pi hands `beforeToolCall` and `afterToolCall` the same args object and invites
   * extensions to modify a call by mutating it in place, so a call can genuinely change
   * between approval and execution. When it does, the approval no longer describes what
   * ran — and the turn is not governed however healthy every gate looked.
   *
   * An unrecognised `toolCallId` is a violation too: something executed without passing
   * the gate at all.
   */
  checkExecuted(toolCallId: string, executedInput: unknown): StageOutcome {
    const executedDigest = digest(executedInput);
    const approvedDigest = this.approvals.get(toolCallId);

    if (approvedDigest === undefined) {
      return {
        status: "violated",
        reason: `tool call ${toolCallId} executed with no recorded approval`,
        detail: { toolCallId, executedDigest },
      };
    }
    if (approvedDigest !== executedDigest) {
      return {
        status: "violated",
        reason: `input for ${toolCallId} differs from what was approved — the call was modified after the gate`,
        detail: { toolCallId, approvedDigest, executedDigest },
      };
    }
    return { detail: { toolCallId, inputDigest: executedDigest } };
  }

  /**
   * Close the turn: emit its stage record and, when the cycle did not complete under
   * governance, say so explicitly. A turn that quietly skipped the gate is the failure
   * mode this exists to make impossible.
   *
   * `onTurnRecorded` fires exactly once, here, with whatever is known at THIS instant — an
   * honest snapshot, not a final one. `agent_end`'s synthesize/ground stages (see
   * {@link recordLateStage}) arrive after this call on real Pi and complete the picture for a
   * caller that re-reads {@link recentTurns} afterwards; a caller that only ever looks at this
   * call's own hook argument will not see the completed record.
   *
   * `onUngoverned` judges each stage when it can no longer arrive. Everything that belongs to the round is judged here, as is `plan`, which is recorded
   * before the round closes. `synthesize` and `ground` of the prompt's first round are not due until `agent_end` ({@link pendingStages}), so while they are
   * pending their absence is not a finding and is left out of the reason. A round with something else wrong is announced here, at once, for that. A round
   * with nothing else wrong is not announced here: {@link closePromptStages} judges it when the two stages can no longer arrive. Either way a record is
   * announced at most once, so a round announced here is not announced again if `synthesize`/`ground` later fail to report; the record itself shows it.
   */
  finishTurn(): TurnRecord {
    const record = this.ledger.record();
    this.history.push(record);
    if (this.history.length > TURN_HISTORY_LIMIT) this.history.shift();
    this.turnClosed = true;
    this.hooks.onTurnRecorded?.(record);
    const pending = this.pendingStages(record);
    const reason = ungovernedReason(withoutPending(record, pending));
    if (reason) this.hooks.onUngoverned?.(record, reason);
    else if (pending.length > 0) this.deferred = record;
    return record;
  }

  /** The current turn's correlation context. */
  get turnContext(): TurnContext {
    return this.turn;
  }

  /** The current turn's correlation id (W3C traceparent). */
  currentCorrelationId(): string {
    return this.turn.correlationId;
  }

  /** The skill currently active for this prompt, if any. */
  currentSkill(): SkillSelected | undefined {
    return this.activeSkill;
  }

  /**
   * Install the planner's traced units for the current PROMPT (#69) and re-adjudicate
   * whatever skill is already active. A forced skill is selected at `input`, before the
   * plan stage (`before_agent_start`) runs — so the verdict can arrive after the
   * selection, and must be able to revoke it. Once set, the trace is consulted by every
   * selection anywhere in the prompt (mid-prompt agent reads included), not just the round
   * it was produced in.
   *
   * Returns the skill that was revoked, if any.
   */
  setTracedUnits(units: TracedUnit[]): SkillSelected | undefined {
    this.tracedUnits = units;
    this.traceUnreadable = undefined;
    const active = this.activeSkill;
    if (!active) return undefined;

    const admission = this.adjudicateSkill(active);
    if (admission.admitted) return undefined;

    // A revoked selection is ended for the rest of the prompt, not resurrected next
    // turn — there is no re-selection at the turn boundary any more to re-arm it.
    this.activeSkill = undefined;
    this.refusedChoice = { skill: active, reason: admission.reason };
    this.hooks.onSkillRefused?.(active, admission.reason, admission);
    return active;
  }

  /**
   * Record that the planner answered this PROMPT with output that is not a trace. There is
   * then no verdict for any skill: an earlier trace is dropped, and every selection for
   * the rest of the prompt is adjudicated as unchecked ({@link adjudicateSkill}), with this
   * reason. The caller reports the plan stage as errored; this only keeps the skill record
   * from reading as if a trace had passed it.
   */
  setTraceUnreadable(reason: string): void {
    this.tracedUnits = undefined;
    this.traceUnreadable = reason;
  }

  /** The admission verdict for a skill against this prompt's traced units. */
  adjudicateSkill(skill: SkillSelected): SkillAdmission {
    // The planner answered and its output could not be read. Same rule as a prompt whose
    // planner did not run (below): the skill is not refused, and it is not governed. The
    // reason says which of the two it was.
    if (this.traceUnreadable !== undefined) {
      return {
        admitted: true,
        governed: false,
        reason: `${this.traceUnreadable}; skill "${skill.skillName}" was not checked against the planner's gates`,
        failedGates: [],
      };
    }
    // No trace means the plan stage did not run this prompt, not that everything is
    // refused. Gating is opt-in; a missing verdict must not become a silent denial.
    if (!this.tracedUnits) {
      return { admitted: true, governed: false, reason: "no planner trace for this prompt", failedGates: [] };
    }
    return admitSkill(findTracedUnit(this.tracedUnits, skill), skill);
  }

  /**
   * Record a skill selection and emit it — unless precedence or the planner's gates refuse
   * it, in which case it never becomes active (#28).
   *
   * Precedence (#70): a user-forced selection (`source: "user"`) always takes the slot. An
   * agent-driven selection (`source: "agent"`, a `SKILL.md` read) fills the slot only when
   * no user force is already active — it must not silently displace a deliberate
   * `/skill:` choice. Whichever source wins, it then still needs the planner's admission.
   */
  private noteSkillSelected(event: SkillSelected): SkillSelected | undefined {
    if (event.source === "agent" && this.activeSkill?.source === "user") {
      // Visible, not silent (#70 follow-up): the swap was refused by precedence, not by
      // a failed gate — still worth a distinct reason so callers can tell the two apart.
      this.hooks.onSkillRefused?.(event, "a user-forced skill is active — an agent-driven read cannot displace it", {
        admitted: false,
        governed: false,
        reason: "a user-forced skill is active — an agent-driven read cannot displace it",
        failedGates: [],
      });
      return undefined;
    }
    const admission = this.adjudicateSkill(event);
    if (!admission.admitted) {
      this.hooks.onSkillRefused?.(event, admission.reason, admission);
      return undefined;
    }
    this.activeSkill = event;
    this.hooks.onSkillSelected?.(event);
    return event;
  }

  /**
   * Observe a user input line for a `/skill:<name>` forced-skill selection.
   * Returns the SkillSelected when detected (also emitted via hooks).
   *
   * Each genuine new prompt stands alone: a new input ends whatever {@link activeSkill}
   * AND {@link tracedUnits} carried over from the previous prompt — forced or
   * agent-driven, gated or not — and an input without a `/skill:` prefix leaves none in
   * force. Clearing the trace too (stale-trace fix, #71 follow-up) matters because a new
   * `/skill:` selected here is adjudicated via {@link adjudicateSkill}, which treats a
   * stale trace from the PREVIOUS prompt as a real (and possibly wrong) verdict rather
   * than "no trace yet" — the correct state until this prompt's own plan stage runs
   * {@link setTracedUnits} and re-adjudicates. Callers must only invoke this for a real
   * prompt boundary, not a mid-run steer/follow-up (`ctx.isIdle()` distinguishes them —
   * see `src/index.ts`'s `input` handler); this method itself always resets, so calling it
   * mid-run would wrongly end an in-force selection.
   */
  observeInput(text: string, commands: readonly SlashCommandInfo[] = []): SkillSelected | undefined {
    // A new prompt while idle: the previous prompt's run is over, so nothing of it can still arrive.
    this.closePromptStages();
    this.activeSkill = undefined;
    this.refusedChoice = undefined;
    this.tracedUnits = undefined;
    this.traceUnreadable = undefined;
    this.gateFailed = undefined;
    this.promptGeneration += 1;
    const forced = detectForcedSkill(text, commands);
    return forced ? this.noteSkillSelected(forced) : undefined;
  }

  /**
   * Mark that `before_agent_start` has actually run for the latest observed input (#71
   * early-failure leak). `input` alone only *observes* a prompt — it does not confirm one
   * will ever run: `prompt()` can still throw before `before_agent_start` at all (model/auth
   * validation), or return early (`handled`), with no run and no `agent_settled` to follow.
   * `before_agent_start` running is the earliest point at which Pi has committed to
   * actually starting a run for this input, which is why {@link onAgentStart} uses it
   * (rather than {@link observeInput} itself) as the "this run owns the latest input"
   * discriminator.
   */
  onBeforeAgentStart(): void {
    this.closePromptStages(); // a new run is starting: the previous prompt's stages can no longer arrive
    this.consumedGeneration = this.promptGeneration;
  }

  /**
   * Mark the start of a run that has no user input of its own. From Pi 1.2.0,
   * `before_agent_start` also fires for a run started by
   * `pi.sendMessage(..., { triggerTurn: true })`, with `messageType: "custom"`. Such a run
   * was not preceded by `input`, so nothing observed there belongs to it: it starts with no
   * skill in force, no refused choice and no trace.
   *
   * Deliberately does NOT touch {@link consumedGeneration}: an input that was observed but
   * never ran (see {@link onBeforeAgentStart}) stays unconfirmed, so this run does not
   * adopt it at {@link onAgentStart}.
   */
  onInputlessRunStart(): void {
    this.inputlessRunPending = true;
    this.closePromptStages(); // a new run is starting: the previous prompt's stages can no longer arrive
    this.activeSkill = undefined;
    this.refusedChoice = undefined;
    this.tracedUnits = undefined;
    this.traceUnreadable = undefined;
    this.gateFailed = undefined;
  }

  /**
   * Mark the outermost start of a Pi run (`agent_start`) — NOT every `agent_start`: Pi
   * re-emits it for each in-prompt retry/`continue()` too (no new `input` in between), and
   * those must not re-enter this method (guarded by {@link runActive}).
   *
   * Closes a leak (#71 follow-up): if `prompt()` throws after `input` but before a run
   * ever starts (model/auth validation, or `handled`), `agent_settled` never fires for it
   * either, so {@link endPrompt} never runs — whatever {@link observeInput} set (or left
   * over from before it) is still sitting there. A later run started with no `input` at
   * all (e.g. `sendCustomMessage({ triggerTurn: true })`, which skips `input` and, before
   * Pi 1.2.0, `before_agent_start` too; see {@link onInputlessRunStart} for Pi >= 1.2.0)
   * would otherwise silently inherit it. Fix: clear unless {@link onBeforeAgentStart} actually ran for the
   * CURRENT {@link promptGeneration} — a run that starts without that confirmation has
   * nothing of its own to inherit.
   *
   * (A handler that throws during `before_agent_start` does not abort the prompt or skip
   * this confirmation: `emitBeforeAgentStart` try/catches each handler individually —
   * runner.js:797-824 — so `before_agent_start` firing is a reliable signal that Pi has
   * committed to starting a run, regardless of what any single handler does with it.)
   *
   * Second, independent guard: {@link runStartGeneration} matching the current
   * {@link promptGeneration} means some earlier run already claimed this exact generation
   * (and has since settled — {@link endPrompt} cleared then). A run starting again with
   * that same generation has had no `input` of its own since, however
   * {@link consumedGeneration} looks (it does not get invalidated by a settle, only ever
   * advanced by the next confirmed `before_agent_start`) — so this also clears.
   *
   * Overlap (#71 follow-up, reproduced live): two runs overlapping on the SAME
   * `GovernedLoop` — a newer run's `agent_start` landing before an older run's own
   * `agent_settled`/`endPrompt` has executed, reachable whenever an earlier extension's
   * `agent_settled` handler `await`s a nested `pi.sendUserMessage()` (the natural
   * pattern, since Pi's own run flag is already false at that point). Without a fix, the
   * nested run's `onAgentStart` no-ops (`runActive` still set from the older run) and
   * never claims its own generation, so its OWN `endPrompt` later finds a stale
   * `runStartGeneration` mismatch and never clears either — permanently leaking into
   * whatever runs next. `src/index.ts`'s `agent_settled` handler now skips `endPrompt`
   * entirely while `!ctx.isIdle()` (a newer run has already set Pi's flag), so the older
   * run's settle usually never reaches here until the newer run has genuinely finished —
   * but the two can still interleave when a handler fire-and-forgets the nested prompt
   * instead of awaiting it, so this guard below still matters on its own. See the
   * `runActive` branch.
   */
  onAgentStart(): void {
    if (this.runActive) {
      // This run's `before_agent_start` confirmed a generation the currently-claimed run
      // (`runStartGeneration`) never saw — a newer run starting while an older one is
      // still marked active. Claim it now, WITHOUT clearing (this run's own `input`
      // already set the right activeSkill/tracedUnits): that makes THIS run's own
      // eventual `endPrompt` recognize itself as current and clear correctly, instead of
      // the stale older claim leaving a mismatch nothing ever resolves. A plain
      // continue()/retry (same generation this run already claimed) does not match and
      // falls through unchanged.
      if (this.consumedGeneration === this.promptGeneration && this.runStartGeneration !== this.promptGeneration) {
        this.runStartGeneration = this.promptGeneration;
      }
      return;
    }
    // A custom-message run: it cleared the previous prompt's state at its `before_agent_start`, and its plan stage has
    // installed its own verdicts since. Those verdicts (the trace, or the note that it was unreadable) belong to this
    // run and stay. A skill selection is still not this run's own (it has no input), so that is cleared as ever.
    const inputlessRun = this.inputlessRunPending;
    this.inputlessRunPending = false;
    const noConfirmedInput = this.consumedGeneration !== this.promptGeneration;
    const alreadyClaimed = this.runStartGeneration === this.promptGeneration;
    if (inputlessRun) {
      this.activeSkill = undefined;
      this.refusedChoice = undefined;
    } else if (noConfirmedInput || alreadyClaimed) {
      this.activeSkill = undefined;
      this.refusedChoice = undefined;
      this.tracedUnits = undefined;
      this.traceUnreadable = undefined;
    }
    this.runStartGeneration = this.promptGeneration;
    this.runActive = true;
  }

  /**
   * End the prompt: clear whatever {@link activeSkill} and {@link tracedUnits} carried
   * across this prompt's turns, forced or agent-driven. Pairs with Pi's `agent_settled`
   * (fired once the run has *fully* settled — no automatic retry, compaction, or queued
   * continuation will run; unlike `agent_end`, nothing after this reuses prompt state
   * without a new `input`, so this is the only correct place to clear it — see #71).
   *
   * Race guard (#71 follow-up): `_emitAgentSettled` drops Pi's own run flag BEFORE it
   * emits `agent_settled` to extensions, so an earlier-registered extension's handler for
   * THIS SAME event can start a brand-new prompt (`input` → {@link observeInput}, which
   * bumps {@link promptGeneration} and installs the new prompt's own skill) before our
   * handler gets to run. Only clear when {@link promptGeneration} still matches the
   * generation the ending run actually claimed at {@link onAgentStart} — a mismatch means
   * a newer prompt already superseded it, and wiping now would delete that prompt's state
   * instead of this one's. `undefined` (Pi's real order, or a caller driving the loop
   * directly without ever calling {@link onAgentStart}) means no generation was ever
   * claimed, so there is nothing to guard against — clear unconditionally, as before.
   *
   * Unchanged by the overlap fix (#71 follow-up): {@link onAgentStart}'s overlap branch
   * already reassigns `runStartGeneration` to whichever run is newest before its own
   * settle ever reaches here, so THIS method's existing comparison is sufficient — a
   * separate "whose settle is this" token is not needed.
   */
  endPrompt(): void {
    if (this.runStartGeneration === undefined || this.runStartGeneration === this.promptGeneration) {
      // The prompt is over. If its `agent_end` never came (a run that failed before it), `synthesize`/`ground` never will: the first round is judged now.
      // Under the same guard as the rest: a newer prompt that superseded this one closed this one's stages when it began ({@link observeInput}), and what is
      // open now would be its own.
      this.closePromptStages();
      this.activeSkill = undefined;
      this.refusedChoice = undefined;
      this.tracedUnits = undefined;
      this.traceUnreadable = undefined;
      this.gateFailed = undefined;
    }
    this.runActive = false;
  }

  /**
   * Evaluate a tool call at the governance boundary.
   *  - builds an {@link ObservedAction} against whatever skill is ALREADY in force,
   *    stamped with the turn correlation id + skill context,
   *  - runs the injected conformance checker against that action,
   *  - returns a block decision when the checker deems the action non-conformant,
   *  - only once the call is conformant does a detected agent skill load (read of
   *    SKILL.md) take effect (#70): the read is judged by the scope it was issued under,
   *    and a blocked read swaps nothing.
   *
   * `holdReason`, when given, is the caller's fail-closed refusal (the `block` gate-failure posture): a call that
   * passes conformance is then refused with it BEFORE it can take effect, so it selects no skill and settles no
   * purchase. A call conformance refuses keeps conformance's own reason and records.
   */
  async evaluateToolCall(
    toolName: string,
    input: Record<string, unknown>,
    ctx: ConformanceContext,
    commands: readonly SlashCommandInfo[] = [],
    holdReason?: string,
  ): Promise<GovernanceDecision> {
    const skillLoad = detectAgentSkillLoad(toolName, input, commands);

    // The skill the user chose was refused by the planner and nothing else is in force: hold everything for the rest
    // of the prompt (the choice is not silently replaced by "no skill", nor by one the agent picks next).
    if (this.refusedChoice && !this.activeSkill) {
      const reason = `the skill "${this.refusedChoice.skill.skillName}" you selected was refused (${this.refusedChoice.reason}) — fail-closed; action "${toolName}" is held until a new prompt`;
      const held: ObservedAction = { toolName, input, correlationId: this.currentCorrelationId() };
      this.hooks.onBlocked?.(held, reason);
      return { block: true, reason };
    }

    // A direct buy is a tool call carrying `{vendor, amount, currency}`. Attaching the
    // purchase facet makes the (purchase-aware) conformance checker adjudicate it against the
    // active skill's `spend` envelope (#139).
    const purchase = detectPurchase(input);

    const action: ObservedAction = {
      toolName,
      input,
      correlationId: this.currentCorrelationId(),
      ...(this.activeSkill ? { skillContext: this.activeSkill } : {}),
      ...(purchase ? { purchase } : {}),
    };

    const verdict = await this.checker.check(action, ctx);
    if (!verdict.conformant) {
      // A deny-hit is refused finally (RFC-0030): remember the prohibited input so no
      // approval can ever record for it, and raise the notify-only event.
      if (verdict.prohibited) {
        this.prohibitedDigests.add(digest(input));
        this.hooks.onProhibitedAttempt?.(action, verdict.prohibited);
      }
      // A non-conformant purchase is blocked here — the wallet is never reached. A
      // non-conformant SKILL.md read is blocked here too, and never becomes a selection.
      this.hooks.onBlocked?.(action, verdict.reason);
      return { block: true, reason: verdict.reason, ...(verdict.prohibited ? { prohibited: verdict.prohibited } : {}) };
    }

    if (holdReason !== undefined) {
      this.hooks.onBlocked?.(action, holdReason);
      return { block: true, reason: holdReason };
    }

    // The read was conformant under whatever skill was already active — now it can take
    // effect as a selection (subject to precedence + planner admission in noteSkillSelected).
    if (skillLoad) {
      // Only the SKILL.md of a registered skill unit selects a skill; any other read is just a read.
      const registered = this.checker.resolveSkillRead ? await this.checker.resolveSkillRead(skillLoad, ctx) : skillLoad;
      if (registered) this.noteSkillSelected(registered);
    }

    // Conformant buy → authorize with the wallet and settle via the executor, then emit the
    // signed receipt + `onSettled`. Non-purchase actions just pass.
    if (purchase) {
      await this.settlePurchase(action, purchase);
    }
    return { block: false };
  }

  /**
   * Drive the x402 two-request handshake for a request that returned (or will return) a `402`,
   * with conformance running as the governance hook *between* the challenge and the signed
   * retry. On a conformant, settled buy the signed receipt is emitted and `onSettled` fires; on
   * a non-conformant buy the executor aborts before signing and `onBlocked` fires.
   */
  async pay(
    requestFn: PaymentRequestFn,
    ctx: ConformanceContext,
    toolName = "fetch",
  ): Promise<{ response: Response; receipt: PaymentReceipt; settlement?: SettlementResult }> {
    let purchaseAction: ObservedAction | undefined;
    let purchase: PurchaseIntent | undefined;

    const govern = async (req: PaymentRequirements) => {
      purchase = purchaseFromRequirements(req);
      purchaseAction = {
        toolName,
        input: { ...req },
        correlationId: this.currentCorrelationId(),
        ...(this.activeSkill ? { skillContext: this.activeSkill } : {}),
        purchase,
      };
      const verdict = await this.checker.check(purchaseAction, ctx);
      if (!verdict.conformant) {
        // Same finality as the tool boundary: a denied buy raises the prohibited-attempt
        // event, and no grant against it settles the payment (RFC-0030).
        if (verdict.prohibited) this.hooks.onProhibitedAttempt?.(purchaseAction, verdict.prohibited);
        this.hooks.onBlocked?.(purchaseAction, verdict.reason);
      }
      return { approved: verdict.conformant, reason: verdict.reason };
    };

    const { response, receipt } = await this.executor.pay(requestFn, govern);
    const settlement =
      purchaseAction && purchase ? await this.emitSettlement(purchaseAction, purchase, receipt) : undefined;
    return { response, receipt, ...(settlement ? { settlement } : {}) };
  }

  /** Direct-buy settlement: authorize via the wallet, settle via the executor, emit the receipt. */
  private async settlePurchase(action: ObservedAction, purchase: PurchaseIntent): Promise<SettlementResult> {
    const req = requirementsFromPurchase(purchase, action.correlationId);
    const signed = await this.wallet.authorize(req);
    const settlement = await this.executor.settle(signed, req);
    return this.emitSettlement(action, purchase, settlement);
  }

  /**
   * Turn a settled payment into a signed, non-repudiable purchase receipt: build the canonical
   * {@link PurchaseReceiptPayload}, sign it with the harness (`signPurchaseReceipt`, demo key by
   * default), shape it as a `purchase_settled` audit event correlated to the buy, and fire
   * `onSettled`.
   */
  private async emitSettlement(
    action: ObservedAction,
    purchase: PurchaseIntent,
    settlement: PaymentReceipt,
  ): Promise<SettlementResult> {
    const receipt: PurchaseReceiptPayload = {
      id: settlement.txHash ?? `kcp-rcpt-${this.sequence + 1}`,
      vendor: purchase.vendor,
      amount: purchase.amount,
      currency: purchase.currency,
      wallet: await this.wallet.address(),
      timestamp: settlement.settledAt,
    };
    const signature = await signPurchaseReceipt(this.signingKeyPem, receipt, this.signingKeyId);
    const event = buildPurchaseEvent(this.sessionId, ++this.sequence, receipt, signature, action.correlationId);
    this.hooks.onSettled?.(action, event);
    return { settlement, receipt, signature, event };
  }

  /**
   * Compose recall → plan → emit events → publish for one governed intent, threading a
   * per-action correlation id derived from the current turn. This is the scaffolding the
   * Wave 3 conformance API and richer governance will build on; it deliberately keeps the
   * existing recall/plan implementations injectable.
   */
  async orchestrate(deps: OrchestrationDeps, input: OrchestrationInput): Promise<OrchestrationOutcome> {
    const action = childContext(this.turn);
    const correlationId = action.correlationId;
    const outcome: OrchestrationOutcome = { correlationId };
    if (this.activeSkill) outcome.skill = this.activeSkill;

    if (input.recallQuery) {
      const block = await deps.recall(input.recallQuery, correlationId);
      if (block) {
        outcome.recallBlock = block;
        deps.publish("KCP recall", block, correlationId);
      }
    }

    const plan = await deps.runPlan(input.intent, correlationId);
    outcome.plan = plan;
    this.hooks.onPlanProduced?.({ intent: input.intent, plan, correlationId });
    deps.publish("KCP plan", plan, correlationId);

    return outcome;
  }
}
