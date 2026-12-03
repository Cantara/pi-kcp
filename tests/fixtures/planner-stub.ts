// A stand-in for an installed kcp-agent, for fixtures that drive `full`-mode turns through a
// FakePi's `exec`. `full` mode gates skills through the planner, so a turn is governed only
// when the plan stage got a trace back; a fixture that means to exercise a governed
// `full`-mode turn therefore needs a planner that answers. This one answers the three calls
// the plan stage makes: the lookup (`which kcp-agent`), the capability probe (`plan --help`)
// and the trace itself (`plan … --trace --json`).
import type { ExecResult } from "@earendil-works/pi-coding-agent";

export interface PlannerStubOptions {
  /** What `plan --trace --json` prints. Defaults to a valid trace with no units. */
  trace?: string;
  /** Whether `plan --help` lists `--trace`. Defaults to true. */
  traceFlag?: boolean;
}

export type PlannerExec = (command: string, args?: string[]) => Promise<ExecResult>;

const HELP_HEAD = `Usage: kcp-agent plan "<task>" --manifest <path>\n\nOptions:\n  --json              Emit JSON\n`;
const HELP_TRACE = "  --trace             Emit per-unit gate verdicts\n";
const HELP_TAIL = "  --correlation-id    Thread a correlation id";

/** A trace as `kcp-agent plan --trace --json` prints it. */
export function traceJson(units: Array<{ id: string; path: string; outcome?: string; gates: Array<{ gate: string; passed: boolean; detail?: string }> }> = []): string {
  return JSON.stringify({
    schemaVersion: 1,
    kind: "trace",
    gateSummary: [],
    units: units.map((u) => ({ outcome: "selected", ...u })),
  });
}

let instances = 0;

/**
 * An `exec` that behaves like a host with kcp-agent installed. Each stub reports its own
 * install path, so the per-binary capability cache (agent-capability.ts) never carries one
 * stub's `--help` answer over to another.
 */
export function plannerExec(options: PlannerStubOptions = {}): PlannerExec {
  const path = `/opt/planner-stub-${++instances}/bin/kcp-agent`;
  const ok = (stdout: string): ExecResult => ({ stdout, stderr: "", code: 0, killed: false, truncated: false });
  return async (command, args = []) => {
    if (command.split("/").pop() === "which") return ok(path); // `which` is run by its absolute system path
    if (args.includes("--help")) return ok(HELP_HEAD + (options.traceFlag === false ? "" : HELP_TRACE) + HELP_TAIL);
    if (args.includes("--trace")) return ok(options.trace ?? traceJson());
    return ok("{}");
  };
}

/** An `exec` that behaves like a host with no kcp-agent anywhere: every lookup comes back empty. */
export const noPlannerExec: PlannerExec = async () => ({ stdout: "", stderr: "not found", code: 1, killed: false, truncated: false });
