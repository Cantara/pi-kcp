import { describe, expect, it } from "bun:test";
import { GovernedLoop } from "../src/governed-loop.js";
import { passThroughChecker } from "../src/index.js";
import { parseTrace } from "../src/skill-gate.js";
import type { SkillSelected } from "../src/skill-detection.js";

// A run started by a custom message (Pi >= 1.2.0) has no input of its own. Its plan stage runs at `before_agent_start`
// and installs the planner's verdicts; `agent_start` follows. The verdicts belong to that run and must survive it.
const refused = parseTrace(
  JSON.stringify({
    units: [
      { id: "reader", path: "skills/reader/SKILL.md", outcome: "rejected", gates: [{ gate: "temporal", passed: false, detail: "expired 2026-01-01" }] },
    ],
  }),
);
const reader: SkillSelected = { skillName: "reader", skillPath: "skills/reader/SKILL.md", source: "agent" } as SkillSelected;

/** A previous prompt that ran and settled, as it would before a custom-message run starts. */
function afterAPrompt(): GovernedLoop {
  const loop = new GovernedLoop({ checker: passThroughChecker });
  loop.observeInput("an ordinary prompt");
  loop.onBeforeAgentStart();
  loop.onAgentStart();
  loop.endPrompt();
  return loop;
}

describe("a run started by a custom message keeps its own planner verdicts", () => {
  it("a skill the planner refused is still refused after agent_start", () => {
    const loop = afterAPrompt();
    loop.onInputlessRunStart(); // before_agent_start, messageType "custom"
    loop.setTracedUnits(refused); // its plan stage
    loop.onAgentStart(); // agent_start
    const admission = loop.adjudicateSkill(reader);
    expect(admission.admitted).toBe(false);
    expect(admission.governed).toBe(true);
  });

  it("a skill the planner admitted is governed, not 'unchecked', after agent_start", () => {
    const loop = afterAPrompt();
    loop.onInputlessRunStart();
    loop.setTracedUnits(parseTrace(JSON.stringify({ units: [{ id: "reader", path: "skills/reader/SKILL.md", outcome: "admitted", gates: [] }] })));
    loop.onAgentStart();
    const admission = loop.adjudicateSkill(reader);
    expect(admission.admitted).toBe(true);
    expect(admission.governed).toBe(true);
  });

  it("an unreadable-trace marker set by the custom run's plan stage also survives agent_start", () => {
    const loop = afterAPrompt();
    loop.onInputlessRunStart();
    loop.setTraceUnreadable("the planner's output could not be read as a trace: it is empty");
    loop.onAgentStart();
    expect(loop.adjudicateSkill(reader).reason).toContain("could not be read as a trace");
  });

  it("the next ordinary prompt starts clean", () => {
    const loop = afterAPrompt();
    loop.onInputlessRunStart();
    loop.setTracedUnits(refused);
    loop.onAgentStart();
    loop.endPrompt();
    loop.observeInput("another ordinary prompt");
    expect(loop.adjudicateSkill(reader).governed).toBe(false); // no trace yet for this prompt
  });

  it("a retry of the custom run (agent_start again) keeps the verdicts", () => {
    const loop = afterAPrompt();
    loop.onInputlessRunStart();
    loop.setTracedUnits(refused);
    loop.onAgentStart();
    loop.onAgentStart(); // Pi re-emits agent_start for a retry or a compaction continue
    expect(loop.adjudicateSkill(reader).admitted).toBe(false);
  });
});
