/**
 * Procedural governance at runtime (#28).
 *
 * pi-kcp ships the very skills the model selects, so it is the place where a skill can be
 * checked *before* it shapes a turn. `kcp-agent plan --trace --json` adjudicates every
 * declared unit against the planner's gates — audience, not_for, temporal, deprecated,
 * supersession, relevance, skill_eligibility, attestation, and the budget gates — and
 * reports a written verdict per gate.
 *
 * This module reads those verdicts. A skill whose unit failed a gate is refused with the
 * planner's own words rather than a paraphrase: "deprecated since 2026-01-01" is evidence,
 * "skill not allowed" is not.
 */
import { matchSkillUnit } from "./harness-conformance.js";
import type { SkillSelected } from "./skill-detection.js";

export interface GateVerdict {
  readonly gate: string;
  readonly passed: boolean;
  readonly detail?: string;
}

/** One unit as the planner traced it. */
export interface TracedUnit {
  readonly id: string;
  readonly path: string;
  readonly outcome: string;
  readonly gates: readonly GateVerdict[];
}

export interface SkillAdmission {
  /** Whether the skill may shape this turn. */
  readonly admitted: boolean;
  /**
   * Whether a declared procedure actually adjudicated this. `false` means the skill is not
   * a governed procedure at all — admitted, but never *checked*, and the record says so.
   */
  readonly governed: boolean;
  /** The planner's words, or why no adjudication happened. */
  readonly reason: string;
  readonly failedGates: readonly string[];
}

/** How every unreadable-trace reason starts; the cause follows after a colon. */
export const TRACE_UNREADABLE_REASON = "the planner's output could not be read as a trace";

/**
 * The planner answered, and what it printed is not a trace. Thrown by {@link parseTrace};
 * inside the plan stage the ledger's catch turns it into an `errored` decision, the same as
 * any other failure of an agent that is present.
 */
export class TraceUnreadableError extends Error {
  constructor(readonly why: string) {
    super(`${TRACE_UNREADABLE_REASON}: ${why}`);
    this.name = "TraceUnreadableError";
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** What a JSON value is, in words, for the reason. */
function jsonKind(value: unknown): string {
  if (value === null) return "JSON null";
  if (Array.isArray(value)) return "a JSON array";
  return `a JSON ${typeof value}`;
}

/**
 * Read the units out of `plan --trace --json`.
 *
 * Two outcomes are kept apart. A trace whose `units` is an empty array is a readable trace
 * of a manifest that declares no units: it returns `[]`. Output that is not a trace throws
 * {@link TraceUnreadableError}: not JSON, not a JSON object, `units` missing or not an
 * array, or a unit entry that cannot be read. No verdict can be taken from such output, so
 * it must not be mistaken for "no unit was refused".
 *
 * A unit entry is readable when it is an object with a string `id`, a string `path` and a
 * `gates` array whose entries each carry a string `gate` and a boolean `passed`. One
 * unreadable entry makes the whole trace unreadable: an entry that is dropped could be the
 * one that refused a skill. `id` and `path` may be empty strings, which is what kcp-agent
 * prints for a manifest unit that declares none; such a unit matches no skill.
 */
export function parseTrace(output: string): TracedUnit[] {
  if (output.trim().length === 0) throw new TraceUnreadableError("it is empty");

  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    throw new TraceUnreadableError(`it is not JSON (it starts with ${JSON.stringify(output.trim().slice(0, 40))})`);
  }
  if (!isRecord(parsed)) throw new TraceUnreadableError(`it is ${jsonKind(parsed)}, not a JSON object`);
  if (!("units" in parsed)) throw new TraceUnreadableError("it has no `units`");
  const units = parsed.units;
  if (!Array.isArray(units)) throw new TraceUnreadableError(`\`units\` is ${jsonKind(units)}, not an array`);

  return units.map((unit: unknown, index): TracedUnit => {
    const where = `units[${index}]`;
    if (!isRecord(unit)) throw new TraceUnreadableError(`${where} is ${jsonKind(unit)}, not an object`);
    if (typeof unit.id !== "string") throw new TraceUnreadableError(`${where} has no string \`id\``);
    if (typeof unit.path !== "string") throw new TraceUnreadableError(`${where} has no string \`path\``);
    if (!Array.isArray(unit.gates)) throw new TraceUnreadableError(`${where} has no \`gates\` array`);

    const gates = unit.gates.map((gate: unknown, g): GateVerdict => {
      if (!isRecord(gate) || typeof gate.gate !== "string" || typeof gate.passed !== "boolean") {
        throw new TraceUnreadableError(`${where}.gates[${g}] is not a verdict (a string \`gate\` and a boolean \`passed\`)`);
      }
      return {
        gate: gate.gate,
        passed: gate.passed,
        ...(typeof gate.detail === "string" ? { detail: gate.detail } : {}),
      };
    });

    return {
      id: unit.id,
      path: unit.path,
      outcome: typeof unit.outcome === "string" ? unit.outcome : "",
      gates,
    };
  });
}

/** Find the traced unit a skill selection refers to — same resolution the harness uses. */
export function findTracedUnit(
  units: readonly TracedUnit[],
  skill: SkillSelected,
): TracedUnit | undefined {
  return matchSkillUnit(units, skill);
}

/** Adjudicate a skill against its traced unit. */
export function admitSkill(unit: TracedUnit | undefined, skill: SkillSelected): SkillAdmission {
  if (!unit) {
    return {
      admitted: true,
      governed: false,
      reason: `no governed procedure declared for skill "${skill.skillName}" — admitted ungoverned`,
      failedGates: [],
    };
  }

  const failed = unit.gates.filter((g) => !g.passed);
  if (failed.length === 0) {
    return {
      admitted: true,
      governed: true,
      reason: `passed ${unit.gates.length} planner gate(s)`,
      failedGates: [],
    };
  }

  // The planner's detail is the evidence. Carry it verbatim.
  const written = failed.map((g) => `${g.gate}: ${g.detail ?? "failed"}`).join("; ");
  return {
    admitted: false,
    governed: true,
    reason: `skill "${skill.skillName}" refused by the planner — ${written}`,
    failedGates: failed.map((g) => g.gate),
  };
}
