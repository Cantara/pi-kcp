# Release notes

## 0.18.0 — the wrapper can authenticate through Pi's own credential sources, and the docs say what has actually been run — 2026-12-05

**Upgrade notes**

None. The default is unchanged: `persona-turn` still requires the `--api-key-env` variable and still exits 2 before Pi is built when it is unset. Nothing changes for an existing bridge config.

**New**

- **`persona-turn --auth key|ambient`** (#99, #103). With `--auth ambient`, a turn whose `--api-key-env` variable is unset or blank asks Pi (`modelRuntime.checkAuth`) whether it has a credential for the model's provider from its own environment sources: an AWS profile or access keys for `amazon-bedrock/...`, the provider's conventional variable (for example `ANTHROPIC_API_KEY`) for the others. If it has none, the wrapper exits 2 before any model call, with an empty stdout and no ledger line. A key from `--api-key-env` always wins. Under `--auth ambient` the stdout envelope gains `auth: {mode, type, source}`, naming the route (an env var or profile name, never a secret); without the flag the envelope is byte-identical to before. `createPersonaSession` gains `requireAuth` and returns `auth`.
- **README and USERGUIDE: "Models and providers"** (#101, #102): what is independent of the model, what depends on the model or Pi, which credentials the wrapper accepts, and what has been run, labelled Designed, Tested or Verified live.

**Fixed (documentation)**

- **The wrapper verification status is a dated table** (#100, #102). The 2026-09-27 runs are marked as history (before the driver rewrite for Pi 0.81, the Pi floor change to 0.87 and the user-level `~/.pi/kcp.json` merge). Wrong statements were corrected: "in-memory auth" (it is file-backed in a throwaway dir), "the ONLY env var read", the missing note that the key is mandatory and `models.json` entries do not resolve, the `env -i` note, what `synthesize` and `ground` record (a message count), and that a missing trace in `full` mode is not governed.

**Not covered**

- **Keyless local models** (Ollama, llama.cpp) still cannot resolve: the throwaway `models.json` is empty (#104).
- **Stored logins** (OAuth, subscriptions) are out of reach on purpose; the agent dir is a throwaway.
- **The bridge** passes the child only the token variable, so ambient sources are not visible under the bridge until it passes them.
- **No live run.** `--auth ambient` was tested through Pi's real credential check (Bedrock by `AWS_PROFILE`, Anthropic by `ANTHROPIC_API_KEY`, no credential) and through the real CLI's exit 2, never against a provider. `checkAuth` sees only that a variable or file exists; bad credentials still surface as exit 3. No wrapper run is recorded on 0.18.0 or Pi 1.8.0; the README table lists what a human with a key would run.

## 0.17.0 — a gate failure holds for the whole prompt, unreadable planner output no longer admits skills, and healthy prompts are no longer called ungoverned — 2026-12-03

**Upgrade notes (behaviour changes)**

- **`gateFailurePosture: "block"` now refuses tool calls for the rest of the prompt.** Before, the refusal lasted one
  round: Pi starts a new round after every tool call, so after a stage had errored (for example the plan stage in
  `governance: "full"` when the planner failed) the first round's calls were refused and the next round's were allowed
  again. Now every tool call from the failure to the end of that prompt is refused, in every round; calls made before the
  failure are not affected, a steer or follow-up sent while the run is under way is the same prompt, and the next prompt
  (or a run started by a custom message) starts clean. With it: a tool call that ran with an input other than the one that
  was approved (`violated`) now counts as a gate failure too, a call refused this way has no effect (before, a refused
  `SKILL.md` read still selected the skill and a refused purchase was still settled), and it is recorded `blocked` at the
  approve stage. The reason reads "governance could not be established for this prompt (...)" and names the stage. Who is
  affected: only those who set `"block"`; the default, `"announce"`, never refuses. The rule is the same in `"full"`,
  `"tool"` and `"off"`. What to do: if fail-closed is what you want, nothing. Expect a prompt whose gate breaks to stop
  acting until you send the next prompt; fix the cause the refusal names and prompt again, or use `"announce"`.
- **Planner output that cannot be read as a trace now errors the plan stage.** In `governance: "full"`, output of
  `kcp-agent plan --trace --json` that is empty, not JSON, not a JSON object, without a `units` array, or with a unit
  entry that is not an object with a string `id`, a string `path` and a `gates` array of `{ gate: string, passed:
  boolean }`, used to be read as a trace with no units: the plan stage was recorded `ok`, `gated: true, units: 0`, and
  every skill was admitted as if checked. It is now recorded `errored` ("the planner's output could not be read as a
  trace: <cause>"), the turn reads ungoverned, and `gateFailurePosture` applies. A skill in force then has the same
  standing as on a prompt whose planner did not run: neither refused nor recorded as passed. A trace with `units: []` is
  readable and unchanged. Who is affected: a kcp-agent that prints anything but one JSON trace on stdout for
  `plan --trace --json` (a wrapper that writes a banner or warning first, or another trace shape). kcp-agent 0.22.1 and
  0.28.0 are not affected. Callers of `parseTrace` now get `TraceUnreadableError` where they got `[]`. What to do: check
  that stdout of `kcp-agent plan "x" --trace --json --manifest knowledge.yaml` is the JSON and nothing else, or choose
  `"tool"` mode (`/kcp govern tool`).

**Fixed**

- A healthy `full`-mode prompt is no longer announced as ungoverned for "synthesize, ground". Pi fires `agent_end`, where
  those two stages are recorded, after the first round's `turn_end`, and the round was judged for them at `turn_end`. A
  stage is now judged when it can no longer arrive: a round's own stages (and `plan`) when the round closes;
  `synthesize` and `ground` at `agent_end`. A prompt in which one of them breaks or never reports is still announced,
  once, with the same reason; a run whose `agent_end` never comes is reported when the prompt ends or the next prompt
  begins. `/kcp evidence` during a prompt shows the first round as `PENDING` for the stages not recorded yet.
- `NODE_COMPILE_CACHE` no longer reaches the agent, pinned or not. On Node 22 and later that variable lets Node run
  compiled code from a cache directory instead of from the file whose hash was checked, so a cache directory someone else
  could write was a way to run other code under a matching pin (found by an independent review; released 0.16.0 starts the
  agent with only `NODE_OPTIONS` and `NODE_PATH` removed). If you point `NODE_COMPILE_CACHE` at a shared directory for the
  agent's start-up speed, that no longer applies to it.
- A run started by a custom message (Pi 1.2.0 and later) in `full` mode kept its planner verdicts only until `agent_start`,
  which then cleared them: a skill the planner had refused was admitted as "no planner trace". Its verdicts now stay.
- The Pi floor is declared in `package.json` as an optional peer range (`>=0.87.0`); a consumer install does not install
  Pi for it.

**Not covered**

- The `node` binary that runs the agent, and a change made between hashing and running the agent: someone who can write
  those files with your permissions and times it is not caught. A pinned agent that is not run by `node` is covered for
  its one file only.
- A skill with no planner verdict (the planner did not run, or its output was unreadable) stays in force, unchecked; under
  `requireActiveSkill` it still unlocks the actions in its declared scope.
- A turn is announced at most once: a first round announced for something else is not announced again if `synthesize` or
  `ground` then fail to report; `/kcp evidence` shows them. A run that Pi restarts after a provider error begins again
  without `before_agent_start` and is still announced for "plan, synthesize, ground".
- `onTurnRecorded`, and so the signed ledger and `pi-kcp persona-turn`, still receive a first round's record as it stands
  at `turn_end`, without `synthesize` and `ground`. From the code, `persona-turn` would still report a `full`-mode turn on
  a real Pi as not governed for those two stages; this has not been run end to end with the wrapper.
- A `.git` that exists before the first lookup still counts as the project root.

## 0.16.0 — the pin covers what the agent loads, and a run with no planner is no longer called governed — 2026-12-03

**Upgrade notes (behaviour changes)**

- Pi `>= 0.87.0` is required (it was `>= 0.80.6`); pi-kcp is built and tested against Pi 1.8.0. From 0.87.0 Pi defers a
  run requested from an `agent_settled` handler until that settle has finished, which skill scoping relies on; from 1.2.0
  `before_agent_start` marks every run start and pi-kcp uses that. What to do: upgrade Pi
  (`@earendil-works/pi-coding-agent`) to 0.87.0 or later; 1.2.0 or later is recommended.
- A `governance: "full"` turn whose planner produced no trace is now reported as ungoverned; it used to read as
  governed, with `gated: false` on the plan stage as the only sign. This covers both causes: no kcp-agent was found, and
  the installed kcp-agent does not support `plan --trace`. In either case no skill was checked against the planner's
  gates, which is what `full` mode promises. The plan stage is recorded `skipped` with the cause, and the announcement
  and `/kcp evidence` name it. Nothing new is blocked: tool-call conformance runs as before. Who is affected: anyone who
  set `governance: "full"` without a working kcp-agent, and callers of `isGoverned`/`ungovernedReason` on such turns,
  including `pi-kcp-persona-turn`, which exits "ungoverned" for a `full` workspace with no planner. The default mode,
  `"tool"`, and `"off"` are unchanged. What to do: install kcp-agent (or upgrade one that lacks `plan --trace`) and point
  to it with `agentCli` in `~/.pi/kcp.json` or `KCP_AGENT_CLI`; or choose `"tool"` mode (`/kcp govern tool`).
- In `governance: "full"`, a run started with `pi.sendMessage(..., { triggerTurn: true })` on Pi `>= 1.2.0` has a plan
  stage of its own: the planner is asked about the message's text when it is a non-empty string. A message with no text
  has its plan stage recorded `skipped` with the reason "this run has no prompt text", so that turn reads as ungoverned.
- `NODE_OPTIONS` and `NODE_PATH` no longer reach the agent. A `.js` agent, and any agent you have pinned, is started as
  `/usr/bin/env -u NODE_OPTIONS -u NODE_PATH <agent>`; before, either variable made Node load code that no pin covers.
  pi-kcp says so once per session when `NODE_OPTIONS` is set. If you relied on `NODE_OPTIONS` to configure the agent's
  Node (memory limits, certificates), that no longer applies to it. An unpinned agent that is not a `.js` file is started
  as before.

**New**

- `agentTreeSha256` in `~/.pi/kcp.json`, or `KCP_AGENT_TREE_SHA256`: a pin for the kcp-agent's package directory and the
  packages it depends on, every file and symlink (digest `kcp-agent-tree-v1`, specified in USERGUIDE.md). It is computed
  in full on every lookup, with no cache, and the agent is used only while it matches. `agentSha256` keeps its meaning; if
  both are set, both must match. A pin in the repository's own `.pi/kcp.json` is ignored. Installing or upgrading
  kcp-agent or one of its dependencies changes the digest, and the agent is refused until you pin the new value.
- `/kcp agent digest` prints the installed agent's path, its file sha-256 and its tree digest, ready to copy into
  `~/.pi/kcp.json`. USERGUIDE.md has the same computation in shell.

**Fixed**

- On Pi `>= 1.2.0`, a run started with `pi.sendMessage(..., { triggerTurn: true })` was handled as if a prompt had
  started it. Pi announces such a run with `before_agent_start` and `messageType: "custom"`; pi-kcp now starts it with no
  skill in force, no refused choice and no planner trace, and does not count it as the start of the last observed prompt.
  Before, a custom run that followed a prompt which never started a run kept that prompt's `/skill:` selection, and in
  `full` mode its plan stage errored because a custom run has no `prompt`. A run with `messageType: "user"`, or with none
  (Pi before 1.2.0), is handled as before.
- #80 (a run started from inside an `agent_settled` handler kept the previous prompt's skill) is resolved on Pi
  `>= 0.87.0`: Pi defers such a run until the settle has finished. No run id from Pi is needed.

**Not covered**

- The `node` binary that runs the agent, and a change made between hashing and running (the agent is hashed, then started
  by path, and Node reads each module later still): someone who can write those files with your permissions and times it
  is not caught. A pinned agent that is not run by `node` is covered for its one file only.
- A trace that parses to no units (malformed output, or a manifest with no units) is recorded as gated and admits every
  skill; it is not yet told apart from a genuinely empty manifest.
- Every `full`-mode prompt is announced ungoverned at the close of its first round for "synthesize, ground", because
  `agent_end` arrives after the round closes. The announcement is noisy, not wrong.
- A `.git` that exists before the first lookup still counts as the project root.

## 0.15.0 — a repository can no longer lower your governance or choose where your prompts go — 2026-12-03

A minor release: two kinds of behaviour change, listed first, then what is new and what is fixed.

**Upgrade notes (behaviour changes)**

- A repository's `.pi/kcp.json` is applied on top of your own `~/.pi/kcp.json`. For a project you have not trusted
  (`KCP_TRUST_LOCAL_AGENT=1`, `trustLocalAgent`, or its path in `trustedProjects`), its `memoryUrl` is ignored and a
  governance mode below yours is ignored, each with a notice. A trusted project is applied in full, as before.
- An invalid or unreadable `.pi/kcp.json` leaves your settings in force; it no longer turns governance off.
- An agent's read selects a skill only when the file is the `SKILL.md` of a unit registered in the manifest. Without a
  matching `knowledge.yaml`, the agent's own skill reads no longer scope the prompt; `/skill:<name>` still does.
- A skill you chose that the planner refuses now holds every action until the next prompt; it used to be dropped.
- An `action_scope` with only `capabilities` and/or `spend`, or with an empty `tools` or `paths` list, refuses every
  non-purchase tool call. List the tools it needs under `tools`.

**New**

- `~/.pi/kcp.json` accepts `enabled`, `governance` and `memoryUrl`: your baseline for every project.
- `agentSha256` in `~/.pi/kcp.json`, or `KCP_AGENT_SHA256`: the kcp-agent file is hashed on every lookup and used only
  while it matches. It covers the file that is run, not what it loads. Compute it with `sha256sum`.

**Fixed**

- The `which kcp-agent` / `PATH` fallback is inside the trust gate (#90, #91), and containment of a hit in the project
  is judged by path segment, against the session's working directory, with the project root fixed at first use.
- `which` and `node` are run by absolute path, so a file of that name in a project directory on `PATH` is not run.
- Path scopes apply to `bash` under either spelling of its name and are judged on real paths, so a symlink cannot lead
  out of an allowed directory.
- A malformed `deny` refuses the action instead of being dropped.
- `.pi/kcp.json` is read as a bounded regular file (64 KiB); a FIFO or a device behind a symlink no longer blocks the
  session.
- The memory server's redirects are not followed.
- Stale compiled tests under `dist/` no longer run, `build` removes `dist` first, and the config-pin defaults test no
  longer depends on a kcp-memory daemon on port 7735 (#92).

**Not covered**

- A run started inside `agent_settled` inherits the previous prompt's skill for its whole run (#80); it needs a run id
  from Pi.
- A full-mode turn in which the planner never ran is still reported as governed.
- No integrity check of what a pinned agent loads, and a `.git` that exists before the first lookup still counts as
  the project root.

## 0.14.0 — a skill holds for the whole prompt, and a repository can no longer choose the governance agent — 2026-11-21

Three changes land together; two of them change behaviour you may rely on. Upgrade notes are at the end.

**A selected skill now governs the whole prompt (#67, #69, #70, #71; fix in #68).**
`beginTurn()` cleared the active skill on every `turn_start`, and Pi fires `turn_start` on every tool round, so a
skill the agent selected by reading its `SKILL.md` only constrained the round it was read in. Found live: a skill
declaring `action_scope: {tools: [read, bash]}` was read in one round and the file was written in the next. Both
user-forced (`/skill:<name>`) and agent-driven selections now live for the prompt:

- The prompt ends at Pi's `agent_settled`, not `agent_end`. Pi may retry, compact or continue after `agent_end` with no
  new `input`, and the selection survives all of that. A mid-run steer or follow-up does not end it.
- A user-forced skill takes precedence. An agent `SKILL.md` read fills the slot only when no user force is in effect,
  and the read is checked against the skill already in force before any swap, so a blocked read never takes effect. A
  refused swap is reported rather than silent.
- The planner trace is scoped to the prompt too. It was wiped before the first `turn_start`, so planner admission in
  `full` mode never gated any round of a real prompt.

**The local `kcp-agent` lookup is bounded to the project root (#83).** 0.12.1 walked up to the filesystem root, so a
`node_modules/.bin/kcp-agent` planted in a parent directory above a cloned repo was a candidate. The walk now stops at
the project root (the nearest ancestor with `.git`, or `cwd` when there is none), and each candidate's real path must
stay inside the project root's real path, so a symlink pointing out of the repo is rejected.

**A repo-local `kcp-agent` needs explicit trust (#84).** `kcp-agent` makes the governance decisions, so a repository must
not be able to choose it. A binary at `node_modules/.bin/kcp-agent` inside the project, and an `agentCli` set in the
repo's own `.pi/kcp.json`, are now used only when you trust them from a source the repository cannot write:
`KCP_TRUST_LOCAL_AGENT=1`, or `~/.pi/kcp.json` with `"trustLocalAgent": true` or the project's real path in
`"trustedProjects"`. A `trustLocalAgent` key in the repo's own `.pi/kcp.json` is ignored. `KCP_AGENT_CLI` and a
user-level `agentCli` need no trust. An untrusted candidate is skipped with one notice per session, naming the path and
how to trust it, and the "kcp-agent CLI was not found" error carries the same hint. 8 new tests in
`tests/agent-trust.test.ts`.

**Behaviour changes to expect**

- A skill with no `action_scope` used to be ungoverned after the round that selected it. Once selected it now blocks
  every later call in the prompt, because no scope means nothing is in scope.
- Under `requireActiveSkill`, a `SKILL.md` read with no skill in force is the one action admitted to start a skill.
  Anything else with no skill in force is held, as before.
- Anyone relying on a repo-local `kcp-agent` must trust it as above. That includes this repo's own `kcp-harness`
  devDependency and anything that resolves `kcp-agent` from a project's `node_modules`. A repo-config `agentCli` has to
  move to `KCP_AGENT_CLI` or `~/.pi/kcp.json`, or be trusted.

**Not covered**

- A `triggerTurn` run started inside `agent_settled` inherits the previous prompt's skill for its whole run. Tracked in
  #80; it needs a run id from Pi.
- The `which kcp-agent` / `PATH` fallback is still trusted. A `./node_modules/.bin` on `PATH` (npm and `bunx` scripts
  prepend one) would still win. The fix is small and reuses the same trust predicate, but it is not in this release.
- No integrity check (hash or signature) of a trusted binary.

## 0.13.0 — `.pi/kcp.json` is pinned at session start — 2026-10-15

pi-kcp used to re-read `.pi/kcp.json` on every turn boundary, every input and every `/kcp` command. An agent that can write that file in its working directory could switch
governance off (`{"enabled": false}`), repoint `memoryUrl` or stop recall mid-session, and the very next turn obeyed it. The file is now read once per session and working
directory, and every later read in that session returns the same configuration (mode, `memoryUrl`, `autoRecall`, `status`). A rewrite, a deletion, invalid JSON, or a file
created after the session started is ignored until the next session; a file that was absent at session start keeps the defaults it pinned.

The pin holds within one extension runtime. Pi's `/reload` rebuilds the runtime (`register()` runs again with a fresh map), so a `/reload` re-reads the file even with the same session id; that is user-triggered and an agent cannot trigger it, so it starts a new pin by design.

A new session is recognised by its Pi session id: `session_start` with a different id (new, resume, fork) reads the file again, while a `session_start` with the same id, also
one that arrives after the first `turn_start`, keeps the pin. If `session_start` never fires, the first read per working directory pins lazily. Two working directories in one
process pin independently.

Behaviour change to expect: a developer who toggles governance by editing `.pi/kcp.json` must now start a new session for it to take effect (`/kcp govern <mode>` still
changes the mode inside a session). Nothing else about what the configuration means has changed. `resolveTurnMode` takes an optional loader parameter (default unchanged).

12 new tests in `tests/config-pin.test.ts`; mutation-checked (read the file directly at each read site, clear the pin on `turn_start` or on every `session_start`).

## 0.12.3 — a follow-up round is no longer "ungoverned" for stages it never owed — 2026-10-13

A prompt that takes two rounds (the model calls a tool, the call is blocked or runs, the model answers) was reported `ungoverned (stage never reached the ledger: plan,
synthesize, ground)`, even when every decision was recorded and the blocked call was exactly the governance working. Found on a real box running a pi-kcp agent as a systemd
service: a reviewer role may not read files; asked to read one, turn 0 recorded all seven stages with `approve` blocked, and the follow-up answer in turn 1 made the task
read ungoverned. It repeated every time.

`plan` (before_agent_start) and `synthesize`/`ground` (agent_end) happen once per PROMPT and are recorded on the prompt's first round (0.12.2 made that work). But every
round was judged against all seven stages, so a continuation round could never be governed. A continuation round now owes the stages that belong to a round: `load`,
`assess`, `approve`, `act`. The first round is unchanged and still owes everything; a continuation that never loaded its context is still reported, naming `load`.

Fixed alongside: a continuation round left the round opener set for good (real Pi never fires `before_agent_start` for it), so the next PROMPT's `before_agent_start` reused
that closed turn and lost its own `plan`. It now reuses a round `turn_start` opened only while that round is still open.

7 new tests in `tests/continuation-round.test.ts` (blocked and allowed tool calls, a second prompt in the same session); each half of the fix is mutation-checked.
Verdicts for multi-round prompts change from ungoverned to governed where the cycle did run: that is the point, but a consumer that treated "ungoverned" on a follow-up round as a signal will see it stop.

## 0.12.2 — the plan/synthesize/ground stages actually record now — 2026-09-28

`/kcp evidence` on a from-scratch full-mode governed turn reported `UNGOVERNED: plan,
synthesize, ground` on every single real turn against Pi 0.80.6 — not a config problem,
an event-ordering one. Traced with real timestamps: `before_agent_start` (plan) fires
BEFORE `turn_start` has run (they're dispatched on genuinely different paths inside Pi),
so plan's mode check always saw the stale default; `agent_end` (synthesize, ground)
fires AFTER `turn_end` has already snapshotted and pushed the turn's record, so those
two stages recorded into a ledger already gone.

Fixed with two coordination mechanisms in `GovernedLoop` (`openRoundFromTurnStart`/
`openRoundFromBeforeAgentStart`, `recordLateStage`) that work regardless of which order
a given Pi version fires these in — this repo's own existing tests use the OTHER order,
and still pass unchanged. Verified live (`turn 0 — governed`, all seven stages, real
Claude Sonnet 5, real tool use) and by 5 new deterministic tests covering exactly the
single-round edge case live verification alone would have missed.

## 0.12.1 — resolve kcp-agent from local node_modules/.bin — 2026-09-28

`findAgentInvocation` only checked two hardcoded global install paths (Homebrew,
`~/.npm-global`) plus a bare `which kcp-agent`. A project that installs kcp-agent as
an ordinary dependency — the way this repo's own devDependency on kcp-harness does —
had no local candidate that could ever match, and silently fell back to
tool-boundary-only governance even with a real, working install two directories away.
Found live, running a governed session against a project with only a local install:
`/kcp evidence` came back empty after a real turn, full mode unable to find the
planner it needs.

Fixed: walk from `cwd` up to the filesystem root checking
`<dir>/node_modules/.bin/kcp-agent` at each level, the same resolution order
`npm run`/`bunx` use. An explicit `agentCli`/`KCP_AGENT_CLI` override still wins.
4 new tests — `findAgentInvocation` had none before this.

## 0.12.0 — federation, navigation, CLI-primary — 2026-09-28

Four small, docs/config-only changes, made locally on 2026-08-25 and only now
merged (this entry and the version bump were missing too — `package.json` and
this file had stopped tracking real tags after 0.8.0, even though v0.9.0
through v0.11.0 shipped in between; restoring the lockstep here rather than
letting it drift further).

- **`knowledge.yaml` gains a `federation.manifest` block.** pi-kcp implements
  the spec's federation clause but had never declared its own manifest
  entries — unreferenceable without an `id` per §3.6, now fixed with a
  `kcp-spec` foundation entry.
- **`CLAUDE.md`** — a thin navigation hub pointing at `knowledge.yaml` (the
  canonical agent-navigable index) and `kcp-skill` (shared governed-skill
  authoring conventions), plus a pass over local skills against current repo
  state.
- **README** — kcp-agent's CLI made explicit as the primary interface for
  both humans and agents; `/kcp` and friends are an ergonomics wrapper, not
  the primary way in.
- `knowledge.yaml.sig` — re-signed automatically by this push (sign-kcp.yml),
  superseding the stale manual update these commits originally shipped with.

## 0.8.0 — the playbook's deny, and the deny that is final — 2026-07-31

KCP v0.32 (RFC-0030, §4.3b) in the runtime, in two halves.

**A playbook's `action_scope.deny` is normative for enactment.** The playbook walk now
folds the playbook's own `deny` into every step's adjudication as a **union** with the
used skill's deny: a token matching either source is refused, overriding any allow,
deny-first, with the matching source named as the binding source in the trace (both,
when both match). Inline (`action`) steps — previously unbounded on every axis — are
covered too: the playbook `deny` is the first hard edge they have ever had. The rest of
the playbook `action_scope` envelope stays declarative, exactly as §4.3b says it must.

**A deny is never grantable.** A deny-hit is refused *finally* and raises a notify-only
**prohibited-attempt** event (`onProhibitedAttempt`, plus a distinct record in the
approve stage's trace). Structurally: the loop refuses to record an approval for a
prohibited input, so an execution of it is a recorded *violation*, never an enactment —
no grant, approval, or escalation outcome can convert the block. The only way past a
`deny` is a new, reviewed, signed manifest version that no longer declares it.

New seams: `evaluateEffectiveDeny` / `DenySource` / `ProhibitedAttempt` (deny),
`GatedStep.denySources` and `adjudicateStepAction` — a prohibited / held / conformant
admission whose `prohibited` arm carries `escalatable: false` as a literal type.

## 0.5.0 — the loop closes, and it runs by default — 2026-07-29

`0.4.x` could govern. `0.5.0` does.

The seven stages of the governed cycle — plan, load, synthesize, ground, assess,
approve, act — now run as **one sequence** across eight of Pi's lifecycle events, each
recording a decision against the turn's correlation id. What was a set of ergonomic
entry points is a runtime.

### The constraint that shaped it

Pi swallows extension-handler exceptions: every dispatch site in its extension runner
wraps handlers in `try`/`catch` and continues. **A gate that throws does not stop a
turn** — it produces one that completes ungoverned and silent, which is precisely the
failure this release exists to prevent.

So refusal always travels as a returned value, never an exception; the ledger catches
its own errors in order to *record* them; and a stage that never reported is a recorded
fact rather than an inference. When a turn is not governed, pi-kcp says so.

### Three modes

| Mode | What runs | Cost |
|---|---|---|
| `full` | all seven stages, incl. the per-turn planner trace that gates skill selection | one `kcp-agent` invocation/turn (~57ms); **requires kcp-agent** |
| **`tool`** (default) | conformance at `tool_call`, integrity at `tool_result` | **no subprocess, no kcp-agent dependency** |
| `off` | no cycle, no records | — |

`off` is not "no enforcement": `tool_call` conformance predates the cycle and runs in
every mode. A turn is judged against what its mode promised — `tool` is never reported
ungoverned for stages it never claimed to run.

Set it with `governance` in `.pi/kcp.json`, or `/kcp govern <full|tool|off|status>` for
the session. Lowering the mode mid-session is announced; raising it is not.

### Evidence that describes what happened

Pi hands `beforeToolCall` and `afterToolCall` the same arguments object and invites
extensions to modify a call by mutating it in place. So a call can change *after* the
gate approved it, and nothing noticed.

`approve` now digests the input the gate decided on, keyed by Pi's `toolCallId`; `act`
digests what actually ran and compares. Divergence — or a call reaching `act` with no
recorded approval — is `violated`, and a violated turn is not a governed turn.

`/kcp evidence [n]` prints the spine:

```text
turn 4 — UNGOVERNED: approval was not honoured at: act
  approve     ok        tool=bash toolCallId=call_a1 inputDigest=1df8bcca…
  act         violated  toolCallId=call_a1 approvedDigest=1df8bcca… executedDigest=2911155a…
```

### Skills are gated before they shape a turn

In `full` mode the plan stage runs `kcp-agent plan --trace --json`, adjudicating every
declared unit against the planner's 14 gates. A skill whose unit failed one never
becomes active, and the refusal carries the planner's own words — `temporal:
valid_until 2026-01-01 has passed`, not "skill not allowed". A skill forced with
`/skill:` is selected before the plan stage runs, so the verdict can revoke it.

Dogfooding this found a real gap: pi-kcp shipped `pr-evaluation` as a skill that was not
a declared unit — an ungoverned procedure in the repo that defines the plane. Now
declared.

### Migration

`governedLoop` never shipped; `governance` replaces it. Existing `.pi/kcp.json` files
remain valid and pick up `governance: "tool"`.

### Corrections to earlier notes

- `action_scope` does **not** reach `plan --json` (measured against kcp-agent 0.22.1).
  The conformance `ScopeResolver` still reads the manifest.
- The planner reports **14** gates, not 13.

## Runtime-depth governance — 2026-07-22

This milestone turns `pi-kcp` from an ergonomics-and-recall adapter into the
**reference KCP runtime**: the layer that makes a KCP agent *defendable* by closing
the governance loop where the agent actually acts — inside the Pi turn, at the
`tool_call` boundary — not only in front of an MCP tool server.

Shipped on top of `0.2.0` as `#30` (issues `#26`–`#29`). No breaking changes to the
existing `/kcp` command surface; the new behavior is additive and on by default, but
scoped to skills — it never blocks a general tool call out of the box.

### What pi-kcp now is

Until now, KCP governance lived at **proxy-depth**: `kcp-harness` sits in front of an
agent's MCP tools, routes knowledge calls through the `kcp-agent` deterministic
planner, and emits compliance artifacts. That is airtight for anything the agent
reaches *through the proxy* — but a coding agent also reads files, runs shell, and
fetches URLs through its harness's own native tools, which never touch the MCP proxy.

`pi-kcp` closes that gap at **runtime-depth**. It observes Pi's own tool lifecycle,
learns which skill an action is being taken under, and adjudicates each native tool
call against that skill's declared authority using *the same deterministic decision
function the proxy uses*. The result: the agent can't read what its active skill was
never authorized to read, and every governed turn carries one correlation id that
ties recall, plan, messages, and conformance decisions together.

### New capabilities

- **Pi-native runtime observation.** New `turn_start` / `input` / `tool_call`
  subscriptions (`src/index.ts`). The extension mints a per-turn correlation id at
  `turn_start`, watches `input` for user-forced skills, and inspects every
  `tool_call` before it executes.
- **Skill-selection detection** (`src/skill-detection.ts`). Two entry points are
  recognized: the agent self-loading a skill (a `read` whose path ends in
  `SKILL.md`) and a user forcing one (`/skill:<name>`). Detected selections resolve
  to a real registered skill command name when one exists, otherwise to the
  path-derived name.
- **In-loop conformance enforcement** (`src/conformance.ts`,
  `src/harness-conformance.ts`). A typed `ConformanceChecker` seam is gated at the
  `tool_call` boundary. The default `HarnessConformanceChecker` resolves the active
  skill's `action_scope` and adjudicates the call with kcp-harness's pure, no-LLM
  `checkConformance` — the identical verdict the harness proxy produces, with the
  harness's own written reason (e.g. `target "/etc/passwd" is outside the skill's
  authorized paths [...]`). A non-conformant call is **blocked before it runs**.
- **Scoped by default, fail-closed under a skill.** Conformance bounds a *skill's*
  actions, so the default checker engages only when a skill is active. With **no
  skill active** an action is unscoped/general and **passes conformance** — it is
  still governed by the other gates + approval, which conformance does not replace.
  Once a **skill is active**, enforcement is fail-closed and consistent with the
  harness: an unresolvable scope or a scope that declares nothing → nothing is
  authorized and the action is held for review.
- **Strict opt-in (`requireActiveSkill`).** High-assurance autonomous agents that
  should only ever act within a declared skill can flip a single option to fail-close
  no-skill actions too. Off by default; settable per-embedder via
  `register(pi, { requireActiveSkill: true })` or per-project via
  `requireActiveSkill: true` in `.pi/kcp.json`. Enforcement can also be disabled
  entirely by injecting the exported `passThroughChecker`, or replaced with a custom
  checker via `register(pi, { conformanceChecker })`.
- **One correlation chain** (`src/correlation.ts`). Every governed turn is stamped
  with a W3C `traceparent` (version `00`, sampled). The same id is threaded onto
  kcp-memory recall (`?traceparent=`), kcp-agent plan invocations
  (`--correlation-id`), and published Pi messages (`details.correlationId`), so a
  reviewer can reconstruct a turn end to end.
- **The governed loop** (`src/governed-loop.ts`). A small, fully injectable
  orchestration unit that holds the turn's correlation context, remembers the active
  skill, runs the conformance check, and composes recall → plan → publish. All
  side-effecting dependencies are injected, so the loop is exercised in tests without
  live KCP services.

New pure/unit surfaces are covered by `tests/skill-detection.test.ts`,
`tests/correlation.test.ts`, `tests/conformance.test.ts`,
`tests/harness-conformance.test.ts`, and `tests/register-wiring.test.ts` (including an
end-to-end `register()` path that fail-closes an out-of-scope read against a real
`knowledge.yaml`).

### Proxy-depth and runtime-depth, together

| | Proxy-depth (`kcp-harness`) | Runtime-depth (`pi-kcp`) |
|---|---|---|
| Where it sits | In front of the agent's MCP tools | Inside the Pi turn, at `tool_call` |
| What it governs | Knowledge calls made *through the proxy* | The agent's *native* read / bash / fetch |
| Decision function | `checkConformance` (planner's 14 gates behind it: the 13-gate knowledge cascade **plus** the `skill_eligibility` gate) | The **same** `checkConformance` |
| Compliance output | Audit log, decision traces, exports | Correlated block reasons, same `traceparent` |
| Trust posture | Fail-closed | Fail-closed once a skill is active; strict `requireActiveSkill` fail-closes with no skill |

The two are complementary, not redundant: the proxy governs the MCP surface, the
runtime governs everything the agent does without the proxy, and one correlation
scheme spans both.

### KCP family versions

| Component | Version | Role in this milestone |
|---|---|---|
| `pi-kcp` | this release (on `0.2.0`) | Runtime-depth governance for Pi |
| `kcp-harness` | `0.8.0` (dependency) | `checkConformance`, `ActionScope`, `extractTargets`; proxy-depth audit + SOC 2 / ISO 27001 / ISO 42001 / EU AI Act export |
| `kcp-agent` | `0.16.0` (CLI) | Deterministic planner — gate cascade incl. `skill_eligibility`, grounding, confidence gate (`assess`) |
| `kcp-memory` | `0.33.0` (HTTP) | Episodic recall + memory governance |
| Pi | `@earendil-works/pi-coding-agent` `^0.80.6` | Host harness (tool lifecycle, skill commands) |
| KCP spec | procedural plane / runtime contract | The `kind: skill` + `action_scope` contract this runtime enforces |

### Known limitations

- **`action_scope` is read from `knowledge.yaml` directly.** kcp-agent `0.16.0`
  does not yet surface a planned unit's `action_scope` in its `plan --json` output
  (neither `PlannedUnit` nor `UnitTrace` carries it), so `ManifestScopeResolver`
  reads the field straight from the project manifest — the same field the harness
  governor reads. When kcp-agent begins emitting `action_scope` in plan JSON
  (tracked upstream as **kcp-agent#102**), a CLI-backed resolver can replace the
  direct read behind the unchanged `ScopeResolver` interface.
- **Skill selection is heuristic (read-sniff).** Agent skill loads are inferred from
  a `read` of a `SKILL.md` path; forced skills from a `/skill:<name>` input line.
  There is no first-class "skill activated" event from Pi yet, so a skill loaded by
  means other than these two paths is not observed.
- **No runtime audit emission yet.** `pi-kcp` enforces and correlates in-loop, but
  does not itself write to the harness append-only audit log; full compliance
  artifacts are still produced by the `kcp-harness` proxy over its own audit trail.
  Runtime-depth audit emission, fleet-wide correlation, and deeper kcp-memory
  governance integration are the next roadmap items.

### Upgrade notes

- Enforcement is **on by default, but scoped to skills**. It does **not** block
  general tool calls out of the box: in a session where no skill is active, native
  tool calls pass conformance and defer to the other gates + approval. Once a skill
  is active, calls outside its `action_scope` are held (fail-closed) — load or force
  a skill whose scope authorizes the work, or inject `passThroughChecker` to opt out.
- For high-assurance autonomous agents that should only ever act within a declared
  skill, set `requireActiveSkill: true` (via `register(pi, { requireActiveSkill:
  true })` or `.pi/kcp.json`) to restore fail-closed-when-no-skill behavior.
- Ensure `.pi/settings.json` has `enableSkillCommands: true` so `/skill:<name>` and
  skill command resolution work.
- No configuration migration is required. `.pi/kcp.json` gains one optional field,
  `requireActiveSkill` (boolean, default `false`); existing files remain valid.
