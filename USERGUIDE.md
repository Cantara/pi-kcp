# pi-kcp user guide

`pi-kcp` makes a Pi coding agent **defendable**. It gives the agent KCP memory and
deterministic knowledge plans through a small `/kcp` command surface, and — new in
the runtime-depth milestone — it governs what the agent actually does: it learns
which skill an action is being taken under and blocks any native tool call that falls
outside that skill's declared authority, using the same deterministic decision the
`kcp-harness` proxy makes. Every governed turn carries one correlation id, so you can
reconstruct exactly why the agent read what it read.

This guide is task-oriented. Copy-paste the commands and YAML and adjust paths.

## Prerequisites

- **Pi** (`@earendil-works/pi-coding-agent`, `>= 0.87.0`) and **Node `>= 20`** (Bun
  for local dev). From 0.87.0 Pi defers a run requested from an `agent_settled`
  handler until that settle has finished, and from 1.2.0 `before_agent_start` marks
  every run start; skill scoping relies on the first and uses the second when present.
- The KCP tools this extension talks to, as needed:
  - **kcp-agent** CLI (`0.22.1`) — for `/kcp plan`, `/kcp validate`, `/kcp init`.
  - **kcp-memory** HTTP daemon (`0.34.0`) — for episodic recall.
  - **kcp-harness** (`0.11.0`) — a dependency; provides the conformance decision
    function and the compliance export/audit tooling.
- A project **`knowledge.yaml`** manifest (create one with `/kcp init`).

Stock Pi ships without an MCP client, and `pi-kcp` does **not** require one: the
`/kcp` commands, automatic recall, and runtime governance all work on stock Pi. MCP
is only needed for optional model-facing KCP / code-intelligence queries.

## Install (development)

```bash
bun install
bun run build
bun run smoke          # verifies /kcp registers on both source and built extension
pi -e ./dist/src/index.js
```

For a fast source reload while iterating:

```bash
pi -e ./src/index.ts
```

## Quick start: the `/kcp` commands

```text
/kcp help                 Show the command list
/kcp health               Check configuration, kcp-memory, and kcp-agent discovery
/kcp recall <query>       Add episodic memory to the next turn
/kcp plan <intent>        Add a deterministic knowledge plan to the next turn
/kcp validate             Validate the project's knowledge.yaml
/kcp init                 Create knowledge.yaml (won't overwrite an existing file)
/kcp agent digest         Print the kcp-agent's file and tree digests, for pinning it
/kcp govern <full|tool|off|status>  Set how much of the governed cycle runs
/kcp evidence [n]         Show the stage record for the last n governed turns
```

Start with:

```text
/kcp health
```

It reports whether your `.pi/kcp.json` is valid, whether the kcp-memory daemon is
reachable, and where (if anywhere) the kcp-agent CLI was found. `/kcp recall` and
`/kcp plan` don't answer inline — they place their result into the **next** Pi turn as
a context message, so the model sees it. Plans are requested from kcp-agent with
`--json` and rejected if the response isn't structured JSON.

## Declaring governed knowledge and skills

Governance is driven entirely by your `knowledge.yaml`. A **skill** is a unit with
`kind: skill` and an `action_scope` — the tools, paths, and capabilities that skill is
permitted to touch. That scope is exactly what the runtime enforces.

```yaml
kcp_version: "0.32"
project: my-app
version: 1.0.0
language: en

units:
  # A normal knowledge unit (documentation the planner may load).
  - id: architecture
    path: docs/architecture.md
    intent: "How the service is structured and deployed."
    scope: project
    audience: [agent, developer]
    triggers: [architecture, deploy, layout]

  # A governed skill: kind: skill + action_scope defines its authority.
  - id: deploy
    path: .pi/skills/deploy/SKILL.md
    intent: "Deploy the service to staging."
    scope: project
    audience: [agent]
    triggers: [deploy, release, ship]
    kind: skill
    action_scope:
      tools: [read, bash]                 # only these tools are authorized
      paths: [src/deploy, scripts/deploy.sh]  # only these paths/prefixes
      capabilities: [deploy]              # optional capability allowlist
```

Notes on `action_scope`:

- Each declared dimension is an **allowlist**. If `tools` is declared, the action's
  tool must be a member. If `paths` is declared, every path (or URL prefix) the action
  reaches must sit under an authorized prefix. If `capabilities` is declared and the
  action asserts one, it must be listed.
- A dimension you **don't** declare does not constrain that facet.
- A scope that declares **nothing** authorizes nothing — every action under that skill
  is held (fail-closed).

Authoring conventions for skill units — what a *good* `kind: skill` + `action_scope`
looks like, an SK001–SK008 linter, conformance vectors with expected verdicts, and a
curated library of governed playbooks — live in
[Cantara/kcp-skill](https://github.com/Cantara/kcp-skill). Lint your manifest's skill
units with `npx kcp-skill-lint knowledge.yaml`; the `vectors/` there are the canonical
fixtures for testing any producer or consumer of skill units, including this
extension's conformance seam.

Validate it before relying on it:

```text
/kcp validate
```

## How governance works, turn by turn

For each turn, the extension runs this loop:

1. **`turn_start` — correlate.** A fresh W3C `traceparent` correlation id is minted for
   the turn.
2. **`input` — recall + forced skill.** If the prompt uses clearly temporal/retrospective
   language (e.g. *"what did we decide last week?"*) and the kcp-memory daemon is
   reachable, an **Episodic Memory** block is prepended to the prompt. Recall is
   **fail-open**: if memory is down or slow, the prompt is sent unchanged. A
   `/skill:<name>` line here forces that skill for the **prompt** — every round of it, not
   just the one it was typed in. This is skipped for a mid-run steer/follow-up (an input
   delivered into a live run, not a new prompt) so it cannot end an in-force selection
   mid-prompt.
3. **Skill gating and precedence.** When the agent loads a skill by reading its
   `SKILL.md`, that read is recognized and the skill becomes *active* for the rest of the
   **prompt**, not just the round it was read in: Pi fires a fresh `turn_start` on every
   tool round (and again after a retry/compaction/queued continuation with no new
   `input`), and the selection survives all of that, so a skill's `action_scope` keeps
   constraining every later round of the same prompt (ref #67, #71). A user-forced
   `/skill:` selection takes precedence: it holds until a planner revocation or the prompt
   ends, and an agent-driven `SKILL.md` read can only fill the slot when no user force is
   already in effect — it never silently displaces one (ref #70). A `SKILL.md` read is
   itself checked against whatever skill is *already* in force before any swap happens, so
   a blocked read never takes effect as a selection. The slot is cleared once the prompt
   truly ends — Pi's `agent_settled`, not `agent_end` (Pi may retry or continue after
   `agent_end` with no new `input`) — including a prompt driven by an extension-sourced
   `sendUserMessage` (ref #71).
4. **Conformance block.** Every native `tool_call` is checked before it runs. When a
   skill is active, the call is mapped to a harness action (its tool name, plus `path`
   / `file_path` / `url` targets), the active skill's `action_scope` is resolved from
   `knowledge.yaml`, and kcp-harness's deterministic `checkConformance` adjudicates.
   Out of scope → the call is **blocked** with the harness's written reason. **No
   active skill → conformance is not applicable and the call passes through** to the
   other gates + approval (conformance bounds a *skill's* actions; it does not govern
   general, unscoped ones). Strict mode (`requireActiveSkill`) instead fail-closes a
   no-skill call — see Configuration.
5. **Approval / evidence.** The correlation id is stamped on recall lookups and every
   published message (including the plan result), so the turn's recall → plan → skill →
   decision chain shares one id.

A blocked call looks like this to the agent:

```text
target "/etc/passwd" is outside the skill's authorized paths [src/deploy, scripts/deploy.sh]
```

> **Scoped by default, not blanket-blocking.** Enforcement is on by default but bounds
> a *skill's* actions — it does **not** block general tool calls when no skill is
> active; those pass conformance and defer to the other gates + approval. Once a skill
> is active, calls outside its `action_scope` are held (fail-closed). For agents that
> should only ever act within a declared skill, set `requireActiveSkill: true` to
> fail-close no-skill calls too (see Configuration).

## Models and providers

pi-kcp never talks to a model. Pi owns the model call; pi-kcp only sees Pi's lifecycle events. Three labels are used below: **Designed** (read from the code), **Tested** (repo tests, no model, no key in CI) and **Verified live** (a person ran it against a real provider; the version and date are given).

### Independent of the model

- **Designed, Tested.** The allow/block decision at `tool_call` is deterministic: the same tool name, input, active skill and `knowledge.yaml` give the same verdict, and a deny is final. The stage record, the governed or not governed verdict, the approved-versus-executed digest check and the signed ledger are computed from Pi events and contain no model output.
- Skill admission is decided by `kcp-agent plan --trace`, a CLI. The model writes no planner output.
- The ledger record does not name the model. Only the wrapper's stdout envelope does.
- Wrapper exit codes 0, 1, 2 and 4 do not depend on the model. Exit 3 does (the model turn failed, or under `--reply-schema` its reply was refused).

### Depends on the model or on Pi

- **Whether a skill is in force.** A skill becomes active only when the model calls Pi's `read` tool on a file named `SKILL.md`, or the user types `/skill:<name>`. A model that never reads it, or reads it through `bash`, has no active skill. By default its calls then pass conformance and the turn still reads governed; set `requireActiveSkill: true` to refuse them.
- **What the gate can see.** Targets come from the `path`, `file_path`, `filePath` and `url` input keys and from sniffing `bash` commands, which is heuristic.
- **Tool calls at all.** pi-kcp sees a call only if Pi dispatches `tool_call`. A model that makes no tool calls yields a turn with no tool stages, which reads governed because nothing acted. A weak model is therefore not reliably reported as held or not governed.
- **Answer quality, context size, truncation.** Not judged. `synthesize` and `ground` record a message count only, and the wrapper exits 0 on `stopReason: "length"`.
- **`--reply-schema`.** The JSON parse includes a repair for a quirk observed on one Sonnet model; other models may be refused (exit 3) more often.

### Credentials

- **Inside Pi:** Pi's own model selection and authentication. pi-kcp adds and checks nothing.
- **The wrapper (`persona-turn`):** by default a static API key from `--api-key-env`, which it requires: an unset or empty variable is exit 2, before Pi is built. With `--auth ambient`, Pi's own environment sources (an AWS profile or access keys for Bedrock, the provider's conventional variable such as `ANTHROPIC_API_KEY`) may stand in, and the verdict records which one ran; a turn with no credential from either route is still exit 2 before any model call. It resolves `--model` against Pi's built-in catalogue with an empty `models.json`. OAuth or subscription logins and keyless local endpoints are **not supported by the wrapper today** (see issues #99 and #104). Under the bridge, which passes the child only the token variable, ambient sources are not visible to it.

### What has been run

| Path | Mode | Model | Status |
|---|---|---|---|
| Repo tests, real Pi SDK | tool, full | scripted faux provider, no network | Tested |
| Wrapper | tool, no tools granted | `anthropic/claude-sonnet-4-5` | Verified live once, 2026-09-27, commits first released in v0.11.0, Pi 0.80.6 |
| Interactive Pi session | full, real tool use | "Claude Sonnet 5" (release note; model id not recorded) | Verified live once, 2026-09-28, same era |
| Demo 16 (`pi --mode rpc`) | tool | `gpt-4o-mini` or `claude-haiku-4-5-20251001`, whichever key is set | One captured run; provider and date not recorded |
| Wrapper in full mode; `--reply-schema` with a real model | | | Not run |
| Any other provider, cloud ambient auth, local model | | | Expected to work inside Pi; not verified |

No live run is recorded against the current release (0.17.0) or Pi 1.8.0, and CI holds no model key. The wrapper's own verification table is in the README.

## Configuration

### `.pi/kcp.json` (optional)

All fields are optional; conservative defaults apply. Invalid configuration disables
automatic behavior and is reported by `/kcp health`.

```json
{
  "enabled": true,
  "autoRecall": true,
  "memoryUrl": "http://localhost:7735",
  "maxResults": 3,
  "timeoutMs": 400,
  "manifest": "knowledge.yaml",
  "requireActiveSkill": false,
  "governance": "tool",
  "gateFailurePosture": "announce",
  "agentCli": "/path/to/kcp-agent/dist/cli.js"
}
```

- `memoryUrl` — the kcp-memory HTTP daemon (default `http://localhost:7735`).
- `maxResults` — recall result cap (1–10, default 3).
- `timeoutMs` — recall network timeout (50–5000 ms, default 400).
- `manifest` — manifest filename (default `knowledge.yaml`).
- `requireActiveSkill` — strict conformance mode (default `false`). When `true`, tool
  calls taken with **no active skill** are fail-closed instead of passing through to
  the other gates. Use it for high-assurance autonomous agents that should only ever
  act within a declared skill's `action_scope`. The one exception is a bootstrap
  `SKILL.md` read with no skill yet active: that read is the action which *establishes*
  a skill, not one taken under it, so it is admitted (not fail-closed) and judged by
  planner admission instead of conformance. **Under `governance: "tool"` (the default —
  no per-turn planner trace) that admission is unconditional**: the read's resolved
  skill name is admitted for any manifest unit it matches, including one derived from a
  path that does not exist on disk, so the agent can effectively pick any skill declared
  in the manifest by naming its `SKILL.md` path. This is not unbounded, though — the
  matched skill's own `action_scope` still bounds every action taken under it exactly as
  before; only the *selection* is unchecked. Set `governance: "full"` to gate the
  selection itself against the planner's trace.
- `governance` — how much of the governed cycle runs (default `"tool"`).

  | Mode | What runs | Cost |
  |---|---|---|
  | `"full"` | all seven stages, including the per-turn planner trace that gates skill selection | one `kcp-agent` invocation per turn (~57ms); **requires kcp-agent** |
  | `"tool"` | the governance boundary: conformance at `tool_call`, integrity at `tool_result` | no subprocess, no kcp-agent dependency |
  | `"off"` | no cycle, no records | — |

  In `"full"` mode a turn is governed only when the planner returned a trace: with no
  kcp-agent found, or one without `plan --trace`, the plan stage is recorded `skipped` and
  the turn is reported ungoverned with that cause, so install or point to kcp-agent, or
  choose `"tool"`.

  `"off"` is not "no enforcement": conformance at `tool_call` predates the cycle and
  still runs in every mode. `"off"` means pi-kcp keeps no turn record and makes no
  liveness claim.

  A turn is judged against what its mode promised. `"tool"` mode is never reported as
  ungoverned for stages it never claimed to run.
- `gateFailurePosture` — what the runtime does when **its own gate breaks**, i.e. a
  stage errored, or a tool call ran with an input other than the one that was approved,
  and it can no longer establish what is authorized.
  - `"announce"` (default) — report the lapse prominently and keep the host usable.
  - `"block"` — fail closed: refuse tool calls for the rest of the prompt. Use it where a
    prompt that cannot be governed must not act. From the failure on, every tool call of
    that prompt is refused, in every later round too (Pi starts a new round after each
    tool call); calls made before the failure are not affected, and a steer or follow-up
    sent while the run is under way belongs to the same prompt. The next prompt starts
    clean. A refused call has no effect: it selects no skill and settles no purchase.
    This holds in every `governance` mode; the modes differ only in which stages there
    are to fail (`"full"`: all of them, the planner included; `"tool"`: the conformance
    check and the executed-input check; `"off"`: the conformance check, which still runs
    on every tool call).
- `agentCli` — explicit kcp-agent CLI path or command. Discovery also checks
  `KCP_AGENT_CLI`, known Homebrew/npm install locations, and `kcp-agent` on `PATH`.

### Your settings, and a repository's

`~/.pi/kcp.json` (your own file; a repository cannot write it) may set `enabled`, `governance` and `memoryUrl`.
These are the baseline, and a repository's `.pi/kcp.json` is applied on top of them:

- **Trusted project** (`KCP_TRUST_LOCAL_AGENT=1`, `"trustLocalAgent": true`, or the project's real path in
  `"trustedProjects"`): the repository's file is applied in full.
- **Any other project:** the repository can ask for more governance than your baseline but not less, and its
  `memoryUrl` is ignored, because recall sends the text of your prompt there. Each ignored value is reported once
  when the session starts, with how to trust the project.
- A `.pi/kcp.json` that is invalid, unreadable, not a regular file or larger than 64 KiB is reported and leaves
  your baseline in force; it does not turn governance off.

### Pinning the kcp-agent

Two pins, both optional, both read only from your own `~/.pi/kcp.json` or your environment. A pin in a repository's
`.pi/kcp.json` is ignored.

| Pin | Environment | Covers |
|---|---|---|
| `"agentSha256"` | `KCP_AGENT_SHA256` | The one file that is run: for a `.js` agent, the entry file (`dist/cli.js`). |
| `"agentTreeSha256"` | `KCP_AGENT_TREE_SHA256` | The agent's package directory and the packages it depends on: every file and symlink in them. |

The environment variable wins over the file. Each value is 64 hexadecimal digits; case and surrounding whitespace are
ignored.

```json
{
  "agentCli": "/home/me/.npm-global/lib/node_modules/kcp-harness/node_modules/kcp-agent/dist/cli.js",
  "agentSha256": "2be694cf3335067d52fc72214d79d7b7d95ba31dafe49ecb28e22a52de4e4aa1",
  "agentTreeSha256": "7b45dd2de9fa7af472950fba424d526734e3f086ea405db0648c978065d6eb31"
}
```

**Getting the values.** `/kcp agent digest` prints both for the agent that would be chosen with the pins ignored:

```text
kcp-agent 0.22.1 at /home/me/.npm-global/lib/node_modules/kcp-harness/node_modules/kcp-agent/dist/cli.js
agentSha256:     2be694cf3335067d52fc72214d79d7b7d95ba31dafe49ecb28e22a52de4e4aa1   (matches your pin)
agentTreeSha256: 7b45dd2de9fa7af472950fba424d526734e3f086ea405db0648c978065d6eb31   (differs from your pin)
  2132 files, 1 symlink, 8979443 bytes in 8 packages; hashed from /home/me/.npm-global/lib/node_modules/kcp-harness/node_modules/kcp-agent: . ../js-yaml ../argparse ../json-schema-to-ts ../zod ../@babel/runtime ../ts-algebra
These values describe what is on disk now. Pin them in ~/.pi/kcp.json only if you trust this install.
```

pi-kcp never writes a pin itself. Copy a value only for an install you trust: the command reports what is on disk, it
does not judge it.

**How the pins are checked.** When a pin is set, each candidate agent is hashed where it is used, on every lookup,
in full and with no cache, and is used only while it matches. If both pins are set, both must match. A candidate
that does not match is skipped with a notice naming its path and the digest it has, and the next candidate is tried.
A pin that is not 64 hexadecimal digits refuses every agent until it is fixed. The tree pin applies to a `.js`,
`.mjs` or `.cjs` agent (or a link to one) with a `package.json` in a directory above it; any other candidate is
refused while a tree pin is set.

**After an upgrade.** Installing or upgrading kcp-agent, or any package it depends on, changes the tree digest, and
the agent is refused until you pin the new value: run `/kcp agent digest` and copy it. The tree digest also depends
on how the packages are laid out on disk, so it cannot be copied from another machine.

**The environment.** A `.js` agent, and any agent you have pinned, is started with `NODE_OPTIONS`, `NODE_PATH` and
`NODE_COMPILE_CACHE` removed from its environment (`/usr/bin/env -u NODE_OPTIONS -u NODE_PATH -u NODE_COMPILE_CACHE
<absolute node> cli.js`), because each of them makes Node load code that no pin covers: preload modules, extra module
paths, and (Node 22 and later) compiled code taken from a cache directory instead of from the file whose hash was checked. pi-kcp says so once per session when `NODE_OPTIONS` is set. An unpinned agent
that is not a `.js` file is started as before.

**What the pins do not cover.**

- The `node` binary that runs the agent. It is chosen by absolute path outside the project, but it is not hashed.
- The time between hashing and running. The agent is hashed, then started by path, and Node reads each module later
  still. Someone who can write those files with your permissions and times a change into that gap is not caught.
- Files outside the hashed packages, and what the agent reads while it runs (your `knowledge.yaml`, for example).
- A pinned agent that is not run by `node` (a native executable) loads whatever it loads; only its one file is hashed.

**The tree digest, `kcp-agent-tree-v1`.**

1. Take the real path of the agent's entry file. The package directory is the nearest directory at or above it that
   contains `package.json`.
2. Package set: start with that directory. For each package in the set, take every name under `dependencies`,
   `optionalDependencies` and `peerDependencies` in its `package.json`, and look for `node_modules/<name>` (with a
   `package.json`) in the package's own directory, then in each parent directory up to the filesystem root, skipping
   directories that are themselves named `node_modules`. The first hit joins the set, by its real path. A name found
   nowhere is skipped. Repeat until nothing new is added.
3. Roots: the package set, minus any package that lies inside another one.
4. Walk each root without following symlinks. A regular file gives the lower-case hex sha-256 of its bytes; a symlink
   gives `symlink:` and its target exactly as stored. Anything else (a FIFO, a device) is an error.
5. Each entry is one line: its path relative to the package directory, with `/` separators (`dist/cli.js`,
   `../js-yaml/package.json`), a TAB, the value, a line feed. A control character in a path or in a symlink target is
   an error, as is a file name that is not valid UTF-8.
6. Sort the lines by bytes. The digest is the sha-256 of the line `kcp-agent-tree-v1` followed by the sorted lines.
   File modes, owners and timestamps are not included.

More than 20,000 entries or 256 MB is an error. The same thing in shell, using the directory and the roots that
`/kcp agent digest` prints after "hashed from". It needs `bash` (not `sh`) and GNU `sha256sum`, and takes a few
seconds:

```bash
cd /path/to/node_modules/kcp-agent
set -- . ../js-yaml ../argparse ../json-schema-to-ts ../zod ../@babel/runtime ../ts-algebra
{ printf 'kcp-agent-tree-v1\n'
  find "$@" \( -type f -o -type l \) -print0 |
  while IFS= read -r -d '' p; do l=${p#./}
    if [ -L "$p" ]; then printf '%s\tsymlink:%s\n' "$l" "$(readlink "$p")"
    else printf '%s\t%s\n' "$l" "$(sha256sum < "$p" | cut -d' ' -f1)"; fi
  done | LC_ALL=C sort
} | sha256sum | cut -d' ' -f1
```

### Changing mode mid-session

`/kcp govern <full|tool|off>` changes the mode for the session without editing
`.pi/kcp.json`; `/kcp govern status` reports which mode is in force and where it came
from.

**Lowering** the mode is announced in the session — weakening a guarantee is a
governance decision, so it leaves the same trace a lapse does rather than happening
quietly. Raising it is not announced; strengthening needs no alibi.

### The governed cycle

With `governance: "full"`, the seven stages run as one sequence over eight of Pi's
lifecycle events, each recording a decision against the turn's correlation id. With
`"tool"`, only the two tool-boundary stages run — and the turn is judged on those alone.

| Stage | Pi event | What it records |
|---|---|---|
| plan | `before_agent_start` | the prompt and what Pi had already assembled |
| load | `context` | the assembled context |
| approve | `tool_call` | the conformance verdict — `blocked` carries the reason |
| act | `tool_result` | what the tool actually did, including errors |
| synthesize | `agent_end` | that the turn ended (records the message count; the output is not judged) |
| ground | `agent_end` | the message count (nothing is checked against the output) |
| assess | `turn_end` | the turn's tool results |

`approve` and `act` are **conditional**: a turn that answered without using a tool never
reaches them, so they are closed out as `skipped` with a reason rather than counted
missing. Ordinary question-and-answer turns are governed turns, and the liveness warning
stays meaningful because it never fires on them.

At `turn_end` the record is emitted via the `onTurnRecorded` hook. If any stage's gate
broke, or any stage never reported at all, `onUngoverned` fires with the reason.

### Skills are gated before they shape a prompt

*(`governance: "full"` only.)* The plan stage runs once per prompt, at `before_agent_start`
(`kcp-agent plan --trace --json`), which adjudicates every declared unit against the
planner's 14 gates. The resulting trace is prompt-scoped — it is not re-run or cleared per
`turn_start` round, and it gates every skill selection made anywhere in the prompt, not
just the round the plan stage itself ran in. A skill whose unit failed a gate never
becomes active:

```text
## KCP — skill deploy was not loaded

skill "deploy" refused by the planner — temporal: valid_until 2026-01-01 has passed

It did not shape this turn.
```

The refusal carries the planner's own words rather than a paraphrase, because the detail is
the evidence.

Two deliberate non-refusals:

- **A skill with no declared unit is admitted**, and recorded as ungoverned. Ordinary editor
  skills keep working; the record just never claims they were checked.
- **A missing trace means "not gated", not "gate broken".** If kcp-agent is absent or
  predates `--trace`, the stage records `gated: false` and the turn proceeds, so an absent
  tool does not stop the agent. In `tool` and `off` mode that is all that happens. In `full`
  mode the turn promised a plan gate it did not get, so it is recorded as not governed
  (`planNotGated`, `src/runtime.ts`).

Output that is not a trace is a different case. If kcp-agent is present and answers
`plan --trace --json` with something that cannot be read as a trace (not a JSON object, no
`units` array, or a unit entry that cannot be read), the plan stage is recorded `errored`
with the cause, the turn is reported ungoverned, and `gateFailurePosture` applies. No verdict
is taken from such output. A trace with `units: []` is readable and stays gated.

A skill forced with `/skill:<name>` is selected before the plan stage runs, so its verdict
arrives after the selection — and revokes it if the gates refuse.

### What the record actually claims

Each stage records a digest of what it saw, not a restatement of what was intended:

- **plan** — a digest of the system prompt Pi assembled
- **load** — a digest of the context as assembled
- **approve** — Pi's `toolCallId` and a digest of the tool input *at the moment the gate
  decided*
- **act** — the same `toolCallId`, and a digest of the input *as executed*

Pi hands `beforeToolCall` and `afterToolCall` the same arguments object, and tells
extensions to modify a call by mutating `event.input` in place. So an extension ordered
after pi-kcp can change a call the gate already approved. When that happens the two
digests disagree, the `act` stage is recorded as `violated`, and the turn is **not
governed** — however healthy every gate looked:

```text
turn 4 — UNGOVERNED: approval was not honoured at: act
  correlation: 00-41da8731…-aec29dcd…-01
  plan        ok        promptBytes=14 systemPromptDigest=b8760641…
  load        ok        messages=2 contextDigest=002e5ea1…
  approve     ok        tool=bash toolCallId=call_a1 inputDigest=1df8bcca…
  act         violated  toolCallId=call_a1 approvedDigest=1df8bcca… executedDigest=2911155a…
                        — input for call_a1 differs from what was approved
```

A tool call that reaches `act` with **no recorded approval** is a violation too: something
executed without passing the gate at all.

`/kcp evidence [n]` prints the last n turns. The window is bounded (20 turns) — it is for
inspection, not storage; durable evidence belongs in the harness audit log.

When a turn was not governed, pi-kcp says so in the session — you do not have to go
looking for it:

```text
## KCP — turn 4 completed ungoverned

stage never reached the ledger: load, synthesize, ground

Stages that did report: plan: ok, approve: ok, act: ok, assess: ok.

Actions this turn were not covered by the governance guarantee.
```

That announcement is the point. Pi swallows exceptions thrown by extension handlers — a
crashing gate does not stop a turn, it produces one that completes *ungoverned and
silent*. So refusal always travels as a value (`block`), never as an exception, and the
absence of a stage decision is recorded as a fact rather than left to be inferred.

### `.pi/settings.json`

Enable skill commands so `/skill:<name>` and skill-name resolution work:

```json
{
  "enableSkillCommands": true
}
```

### Injecting or disabling the conformance checker

The default checker is the `HarnessConformanceChecker` — scoped to skills, fail-closed
once a skill is active. When you embed the extension programmatically you can tune or
swap it:

```ts
import register, { passThroughChecker } from "@cantara/pi-kcp";

// Strict mode: fail-close tool calls taken with no active skill too.
// (Equivalent to "requireActiveSkill": true in .pi/kcp.json; the option here pins it.)
register(pi, { requireActiveSkill: true });

// Disable enforcement (allow-all):
register(pi, { conformanceChecker: passThroughChecker });

// Or wire a custom ConformanceChecker implementation:
register(pi, { conformanceChecker: myChecker });
```

`requireActiveSkill` passed to `register` takes precedence and is fixed for the
session; when omitted, the built-in checker reads `requireActiveSkill` from
`.pi/kcp.json` at each turn. It has no effect when a custom `conformanceChecker` is
injected.

### Optional MCP providers

If you want model-facing KCP or code-intelligence tools, configure them as lazy Pi MCP
servers in `.pi/mcp.json` (requires an MCP client extension such as
`pi install npm:pi-mcp-adapter`). See `docs/mcp-providers.md`.

## Reading the evidence

**In-session.** Recall, plan, and validation results are published as Pi messages, and
governed messages carry the turn's correlation id in `details.correlationId`. A blocked
tool call surfaces the harness's specific reason (which target/tool/capability failed),
so you can see *why* an action was held.

**The correlation chain.** One `traceparent` per turn is threaded to kcp-memory
(`?traceparent=`), onto published messages, and — since 0.4.0 — into the kcp-agent plan
invocation itself, so the plan artifact carries the same id as the turn's recall lookup and
its conformance decisions.

The flag is passed only when the installed agent documents it. kcp-agent's parser
fail-closes on unknown options, so passing it blind killed the whole turn against every
release before 0.22.0 (pi-kcp#36). `pi-kcp` probes `kcp-agent plan --help` rather than
comparing version strings — version inference breaks on forks, prereleases and
locally-built agents, while the help text is the binary's own answer about itself — and
fails closed: an agent it cannot ask is an agent it does not pass the flag to.

**Joining the chain.** The stages do not all record the id in the same form. `pi-kcp` and
kcp-agent record the full traceparent (`00-<trace>-<span>-01`); kcp-harness records the
trace-id alone. That is correct rather than a bug — W3C Trace Context defines the span-id as
identifying the individual operation, so the traceparent string necessarily changes per hop,
and `childContext()` here changes it deliberately.

So the join key is the **trace-id**. `traceIdOf(value)` normalises whatever a component
recorded:

```ts
import { traceIdOf } from "@cantara/pi-kcp";

traceIdOf("00-4bf92f35…4736-00f067aa0ba902b7-01")  // "4bf92f35…4736"
traceIdOf("4bf92f35…4736")                          // "4bf92f35…4736"  (the harness form)
traceIdOf("not-an-id")                              // undefined
```

It returns `undefined` rather than guessing, and rejects the all-zero trace-id: a wrong key
silently merges unrelated tasks, and an audit with the wrong contents is worse than one with
a visible hole. kcp-harness exposes the equivalent reduction as `correlationKey`, and a test
here pins the two to agree.

**Compliance artifacts.** Formal export is produced by the `kcp-harness` proxy over its
append-only audit log. `pi-kcp` shares the harness's decision function and correlation
scheme, so runtime-depth decisions line up with proxy-depth audit. To export:

```bash
# SOC 2 Type II, ISO 27001, ISO/IEC 42001, EU AI Act, or all:
kcp-harness export --format soc2      --out evidence
kcp-harness export --format iso27001  --out evidence
kcp-harness export --format iso42001  --out evidence
kcp-harness export --format euaiact   --out evidence
kcp-harness export --format both      --out evidence   # SOC 2 + ISO 27001

# Live decision dashboard over the audit log:
kcp-harness dashboard --port 3847
```

> Runtime-depth audit emission from `pi-kcp` itself is on the roadmap; today the
> compliance export reads the harness proxy's audit trail.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Every tool call is blocked / "no active skill … held (requireActiveSkill)" | Strict mode is on (`requireActiveSkill: true`). This only happens in strict mode — the default lets no-skill calls through. Load or force a skill whose `action_scope` covers the work, set `requireActiveSkill: false`, or inject `passThroughChecker`. |
| "outside the skill's authorized paths/tools/capabilities" | The action left the active skill's `action_scope`. Widen the scope in `knowledge.yaml` (and `/kcp validate`) or take a different action. |
| `/kcp plan` returns "invalid --json output" or a schema error | kcp-agent version mismatch. Update `pi-kcp` or pin a compatible `kcp-agent`; this extension understands plan `schemaVersion` 1. |
| `/kcp health` shows `kcp-agent: unavailable` | Set `agentCli` in `.pi/kcp.json`, set `KCP_AGENT_CLI`, or install the `kcp-agent` executable on `PATH`. |
| `/kcp health` shows `kcp-memory: unavailable` | The recall daemon isn't reachable at `memoryUrl`. Recall is fail-open, so prompts still work; start the daemon to enable episodic recall. |
| Automatic recall never fires | It only triggers on clearly temporal/retrospective wording, and only with `autoRecall: true` and a reachable daemon. Use `/kcp recall <query>` to force it. |
| "Invalid .pi/kcp.json" | Run `/kcp health` for the specific validation error; invalid config fails closed for automatic recall. |
| `/skill:<name>` not recognized | Set `enableSkillCommands: true` in `.pi/settings.json`. |
| `/kcp init` refuses to run | It won't overwrite an existing `knowledge.yaml`, and only creates the default filename. |

## Where to go next

- `README.md` — project overview and design lanes.
- `docs/architecture.md` — how Pi, kcp-memory, kcp-agent, MCP, and code-intelligence
  providers are separated.
- `RELEASE.md` — the runtime-depth governance milestone in detail.
- `AGENTS.md` — invariants and development workflow.
