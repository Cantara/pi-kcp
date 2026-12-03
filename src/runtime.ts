/**
 * The stage machine for the governed runtime (#26, #27).
 *
 * Pi swallows extension-handler exceptions — every dispatch site in the extension runner
 * wraps handlers in try/catch, collects the error, and continues the turn. A gate that
 * throws therefore does not stop anything; it produces a turn that completes *ungoverned
 * and silent*.
 *
 * So this ledger catches its own errors in order to record them, and treats a stage that
 * never reached it as a defect rather than an absence. Refusal travels as a value
 * (`status: "blocked"`), never as an exception.
 *
 * See docs/decisions/0003-governed-runtime.md.
 */

/** The seven stages of the governed cycle, in cycle order. */
export const ALL_STAGES = [
  "plan",
  "load",
  "synthesize",
  "ground",
  "assess",
  "approve",
  "act",
] as const;

export type Stage = (typeof ALL_STAGES)[number];

/**
 * Stages that exist only when the turn used a tool. A turn that answered a question
 * without acting never reaches them, and that is not a governance failure — so they are
 * closed out as `skipped` rather than counted missing. Getting this wrong makes the
 * liveness warning fire on ordinary turns, and a warning that cries wolf is worse than
 * no warning at all.
 */
export const TOOL_STAGES = ["approve", "act"] as const satisfies readonly Stage[];

/**
 * How much of the cycle runs.
 *
 * - `full` — all seven stages. The plan stage invokes the planner each turn, which gates
 *   skill selection (#28) and requires kcp-agent to be installed.
 * - `tool` — the governance boundary only: conformance at `tool_call`, integrity at
 *   `tool_result`, recorded and asserted. No planner invocation, no dependency on
 *   kcp-agent, no per-turn subprocess. The enforcement without the cost.
 * - `off` — no cycle and no records. Conformance at `tool_call` still runs, because that
 *   predates the cycle and turning it off is not what "no cycle" means.
 */
export type GovernanceMode = "full" | "tool" | "off";

/** Stages that happen once per PROMPT, not once per round: `plan` at before_agent_start, `synthesize`/`ground` at agent_end. They are recorded on the prompt's first round. */
export const PROMPT_STAGES: readonly Stage[] = ["plan", "synthesize", "ground"];

/**
 * The prompt stages recorded when the run ends (`agent_end`). Pi fires `agent_end` after the `turn_end` of every round, so when the prompt's first round closes
 * these have not been recorded yet and may still arrive. A stage is judged when it can no longer arrive: these at `agent_end`, or when the prompt ends if
 * `agent_end` never came (see {@link GovernedLoop.closePromptStages}); every other stage when its round closes.
 */
export const PROMPT_END_STAGES: readonly Stage[] = ["synthesize", "ground"];

/**
 * The stages a given mode is accountable for. A `continuation` round (a later round of a prompt whose first round already closed: the model's follow-up after a tool
 * call, blocked or allowed) owes only the stages that belong to a round; the per-prompt stages are judged on the first round, where they are recorded. Without this a
 * prompt with two rounds could never read governed: its second round was always "missing plan, synthesize, ground".
 */
export function expectedStagesFor(mode: GovernanceMode, continuation = false): readonly Stage[] {
  if (mode === "full") return continuation ? ALL_STAGES.filter((s) => !PROMPT_STAGES.includes(s)) : ALL_STAGES;
  if (mode === "tool") return TOOL_STAGES;
  return [];
}

/**
 * What the runtime does when its own gate breaks.
 *
 * `announce` keeps the host usable and reports that the guarantee lapsed. `block` fails
 * closed — if the runtime cannot establish what is authorized, it authorizes nothing: from
 * the first stage that errored, or approval that was not honoured, every later tool call of
 * that PROMPT is refused, across rounds, until the next prompt.
 * Refusal is a returned value either way: Pi swallows thrown exceptions, so throwing
 * would be indistinguishable from not refusing at all.
 */
export type GateFailurePosture = "announce" | "block";

/**
 * `ok` ran and passed · `skipped` deliberately not applicable this turn · `blocked`
 * governance refused (the gate working, not failing) · `errored` the gate itself broke ·
 * `violated` the gate decided and was not honoured — what ran is not what was approved.
 */
export type StageStatus = "ok" | "skipped" | "blocked" | "errored" | "violated";

export interface StageDecision {
  readonly stage: Stage;
  readonly status: StageStatus;
  readonly correlationId: string;
  readonly reason?: string;
  readonly detail?: Record<string, unknown>;
}

export interface TurnRecord {
  readonly turnIndex: number;
  readonly correlationId: string;
  readonly decisions: readonly StageDecision[];
  /**
   * The stages this turn was accountable for. A turn is judged against what its mode
   * promised, not against the full cycle — otherwise `tool` mode would report every turn
   * as ungoverned for stages it never claimed to run.
   */
  readonly expectedStages: readonly Stage[];
}

/**
 * What a stage body reports. `errored` is deliberately absent: a stage cannot declare
 * itself broken, that verdict belongs to the ledger's catch.
 */
export interface StageOutcome {
  status?: Exclude<StageStatus, "errored">;
  reason?: string;
  detail?: Record<string, unknown>;
}

export interface TurnLedgerOptions {
  turnIndex: number;
  correlationId: string;
  /** Defaults to the whole cycle. */
  expectedStages?: readonly Stage[];
}

/**
 * Run one stage body and produce its decision. Never rethrows: an error that escapes to Pi
 * is an error that vanishes, so it is captured as an `errored` decision instead — the same
 * reasoning {@link TurnLedger.run} documents, factored out so a decision can be produced for
 * a turn whose ledger has already closed (see {@link GovernedLoop.recordLateStage}) without
 * duplicating the try/catch.
 */
export async function runStageBody(
  stage: Stage,
  correlationId: string,
  body: () => Promise<StageOutcome | void>,
): Promise<StageDecision> {
  try {
    const outcome = (await body()) ?? {};
    return {
      stage,
      status: outcome.status ?? "ok",
      correlationId,
      ...(outcome.reason ? { reason: outcome.reason } : {}),
      ...(outcome.detail ? { detail: outcome.detail } : {}),
    };
  } catch (error) {
    return {
      stage,
      status: "errored",
      correlationId,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Accumulates one turn's stage decisions. One ledger per turn. */
export class TurnLedger {
  private turnIndex: number;
  private readonly correlationId: string;
  private readonly expectedStages: readonly Stage[];
  private readonly decisions: StageDecision[] = [];

  constructor(options: TurnLedgerOptions) {
    this.turnIndex = options.turnIndex;
    this.correlationId = options.correlationId;
    this.expectedStages = options.expectedStages ?? ALL_STAGES;
  }

  /**
   * Correct the turn index after the fact — for the one real case where it's discovered
   * late: `before_agent_start` opens a round with no index of its own (it carries none),
   * and `turn_start`'s real one arrives moments later. See governed-loop.ts's
   * {@link GovernedLoop.openRoundFromTurnStart} for the full mechanism. Never changes
   * `correlationId` or `decisions` — those are already correct regardless of which event
   * opened the round.
   */
  setTurnIndex(turnIndex: number): void {
    this.turnIndex = turnIndex;
  }

  /**
   * Run one stage and record its outcome. Never rethrows — see {@link runStageBody}. Later
   * stages still run — a broken stage degrades the turn, it does not abandon it.
   */
  async run(stage: Stage, body: () => Promise<StageOutcome | void>): Promise<void> {
    this.decisions.push(await runStageBody(stage, this.correlationId, body));
  }

  record(): TurnRecord {
    return {
      turnIndex: this.turnIndex,
      correlationId: this.correlationId,
      decisions: [...this.decisions],
      expectedStages: this.expectedStages,
    };
  }
}

/** Stages that produced no decision at all — the runtime's blind spots for this turn. */
export function missingStages(record: TurnRecord): Stage[] {
  return record.expectedStages.filter(
    (stage) => !record.decisions.some((d) => d.stage === stage),
  );
}

/** Stages whose gate broke. */
export function erroredStages(record: TurnRecord): Stage[] {
  return record.decisions.filter((d) => d.status === "errored").map((d) => d.stage);
}

/** Stages where the gate's decision was not honoured. */
export function violatedStages(record: TurnRecord): Stage[] {
  return record.decisions.filter((d) => d.status === "violated").map((d) => d.stage);
}

/**
 * The plan stage of a turn that owes one, when it reported `skipped`: the planner produced
 * no trace (no kcp-agent, or one without `plan --trace`), so no skill was checked against
 * its gates. `full` mode promises that check, so such a turn is not governed. Only a turn
 * whose expected stages include `plan` is judged: `tool` and `off` never promised it, and
 * neither does a continuation round.
 */
export function planNotGated(record: TurnRecord): StageDecision | undefined {
  if (!record.expectedStages.includes("plan")) return undefined;
  return record.decisions.find((d) => d.stage === "plan" && d.status === "skipped");
}

/**
 * A turn is governed when every stage reported, none of them broke, every decision was
 * honoured, and a plan stage it owed actually gated. A `blocked` stage is governance
 * succeeding, so it counts as governed.
 */
export function isGoverned(record: TurnRecord): boolean {
  return (
    violatedStages(record).length === 0 &&
    erroredStages(record).length === 0 &&
    missingStages(record).length === 0 &&
    planNotGated(record) === undefined
  );
}

/**
 * The record as it can be judged while `pending` stages may still arrive: those stages are not owed yet, so their absence is not a finding. With nothing pending
 * it is the record itself. For a reader that looks before the prompt's run has ended; {@link isGoverned} and {@link ungovernedReason} on the record itself keep
 * judging it against everything it owes.
 */
export function withoutPending(record: TurnRecord, pending: readonly Stage[]): TurnRecord {
  if (pending.length === 0) return record;
  return { ...record, expectedStages: record.expectedStages.filter((stage) => !pending.includes(stage)) };
}

/** Why a turn was not governed, for the liveness assertion. `undefined` when it was. */
export function ungovernedReason(record: TurnRecord): string | undefined {
  // A violation outranks a gap: the gate ran, decided, and was overridden anyway. That is
  // worse news than a stage that never reported.
  const violated = violatedStages(record);
  if (violated.length > 0) return `approval was not honoured at: ${violated.join(", ")}`;

  const errored = erroredStages(record);
  if (errored.length > 0) return `stage gate errored: ${errored.join(", ")}`;

  // A plan stage that did not gate is a settled fact about the turn, and the one the user
  // can act on. When a stage is missing as well, both are reported, the settled one first.
  const reasons: string[] = [];
  const notGated = planNotGated(record);
  if (notGated) reasons.push(`plan stage did not gate: ${notGated.reason ?? "the planner produced no trace, so no skill was checked against its gates"}`);

  const missing = missingStages(record);
  if (missing.length > 0) reasons.push(`stage never reached the ledger: ${missing.join(", ")}`);

  return reasons.length > 0 ? reasons.join("; ") : undefined;
}
