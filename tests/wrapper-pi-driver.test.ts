// The REAL embedding path — Pi's SDK in-process with pi-kcp as an inline extension — up to
// the model call. No credential is given, so nothing can be prompted and nothing is spent;
// what this proves is that createAgentSession + DefaultResourceLoader.extensionFactories +
// the real register() compose, in isolation from ~/.pi, and that Pi refuses the prompt
// before any network call when no key is present. The live turn itself needs a key: see
// README "Persona-turn wrapper" for the by-hand smoke test.
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createPersonaSession } from "../src/wrapper-pi-driver.js";
import { WrapperUsageError } from "../src/wrapper-cli.js";
import register from "../src/index.js";
import { GovernedLoop } from "../src/governed-loop.js";
import type { TurnRecord } from "../src/runtime.js";

/**
 * Pi's AuthStorage falls back to these process env vars for the anthropic provider even when
 * the storage itself is in-memory (auth-storage.js `getApiKey` → pi-ai `getEnvApiKey`). A
 * developer's shell may well have one set — found the hard way: the first run of this file
 * let `session.prompt` reach Pi's request path with the ambient key instead of being refused.
 * Under the bridge the child env is `{[token_env]: value}` only, so this leak cannot happen
 * there; in this test process it is removed for the duration and restored afterwards.
 */
const ANTHROPIC_ENV_FALLBACKS = ["ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_API_KEY"] as const;
const savedEnv = new Map<string, string | undefined>();

let workspace = "";
beforeAll(() => {
  for (const name of ANTHROPIC_ENV_FALLBACKS) {
    savedEnv.set(name, process.env[name]);
    delete process.env[name];
  }
  workspace = mkdtempSync(join(tmpdir(), "pi-kcp-driver-"));
  mkdirSync(join(workspace, ".pi"), { recursive: true });
  writeFileSync(join(workspace, ".pi", "kcp.json"), JSON.stringify({ enabled: true, autoRecall: false, governance: "tool" }));
});
afterAll(() => {
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(workspace, { recursive: true, force: true });
});

describe("createPersonaSession — Pi SDK embedding with pi-kcp as the only extension", () => {
  it("builds an isolated session with /kcp registered, no tools, and no session file", async () => {
    const records: TurnRecord[] = [];
    const loop = new GovernedLoop({ hooks: { onTurnRecorded: (r) => records.push(r) } });
    const persona = await createPersonaSession({
      cwd: workspace,
      model: "anthropic/claude-sonnet-4-5",
      tools: [],
      extension: (pi) => register(pi, { loop }),
    });
    try {
      expect(persona.model).toBe("anthropic/claude-sonnet-4-5");
      expect(persona.commands).toContain("kcp");
      expect(persona.session.getActiveToolNames()).toEqual([]);
      expect(persona.session.sessionFile).toBeUndefined();
      expect(persona.session.model?.provider).toBe("anthropic");

      // No credential: Pi refuses before any request leaves the process — and, because the
      // refusal is Pi's preflight, no turn_start fires and nothing reaches the ledger.
      await expect(persona.session.prompt("hello")).rejects.toThrow(/No API key found for anthropic/);
      expect(records).toEqual([]);
    } finally {
      persona.dispose();
    }
  });

  it("honours a tool allowlist and a persona system prompt", async () => {
    const persona = await createPersonaSession({
      cwd: workspace,
      model: "anthropic/claude-sonnet-4-5",
      tools: ["read"],
      systemPrompt: "You are the release manager persona.",
      appendSystemPrompt: "Grounding: freeze at 17:00.",
      extension: (pi) => register(pi),
    });
    try {
      expect(persona.session.getActiveToolNames()).toEqual(["read"]);
      expect(persona.session.systemPrompt).toContain("You are the release manager persona.");
      expect(persona.session.systemPrompt).toContain("Grounding: freeze at 17:00.");
    } finally {
      persona.dispose();
    }
  });

  it("maps an unknown model to a usage error (exit 2 territory), not a model failure", async () => {
    await expect(
      createPersonaSession({ cwd: workspace, model: "nonesuch/definitely-not-a-model", tools: [], extension: (pi) => register(pi) }),
    ).rejects.toBeInstanceOf(WrapperUsageError);
  });
});

// ── #99: requireAuth (the driver half of `--auth ambient`). No model call is made: the check is
// Pi's own `modelRuntime.checkAuth`, which only looks at env vars and files, never the network.
const AMBIENT_ENV = ["AWS_PROFILE", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_BEARER_TOKEN_BEDROCK", "AWS_WEB_IDENTITY_TOKEN_FILE", ...ANTHROPIC_ENV_FALLBACKS] as const;

describe("createPersonaSession — requireAuth (ambient credentials)", () => {
  const saved = new Map<string, string | undefined>();
  beforeAll(() => {
    for (const name of AMBIENT_ENV) {
      saved.set(name, process.env[name]);
      delete process.env[name];
    }
  });
  afterAll(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  const base = () => ({ cwd: workspace, tools: [] as string[], extension: (pi: Parameters<typeof register>[0]) => register(pi) });

  it("accepts a Bedrock model when AWS_PROFILE is set and reports the source, with no key supplied", async () => {
    process.env.AWS_PROFILE = "dev";
    try {
      const persona = await createPersonaSession({ ...base(), model: "amazon-bedrock/amazon.nova-lite-v1:0", requireAuth: true });
      try {
        expect(persona.model).toBe("amazon-bedrock/amazon.nova-lite-v1:0");
        expect(persona.auth).toEqual({ type: "api_key", source: "AWS_PROFILE" });
      } finally {
        persona.dispose();
      }
    } finally {
      delete process.env.AWS_PROFILE;
    }
  });

  it("accepts an Anthropic model from Pi's own ANTHROPIC_API_KEY environment source", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-test-not-real";
    try {
      const persona = await createPersonaSession({ ...base(), model: "anthropic/claude-sonnet-4-5", requireAuth: true });
      try {
        expect(persona.auth).toEqual({ type: "api_key", source: "ANTHROPIC_API_KEY" });
      } finally {
        persona.dispose();
      }
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
    }
  });

  it("refuses with a usage error when the provider has no credential anywhere", async () => {
    await expect(createPersonaSession({ ...base(), model: "amazon-bedrock/amazon.nova-lite-v1:0", requireAuth: true })).rejects.toBeInstanceOf(WrapperUsageError);
    await expect(createPersonaSession({ ...base(), model: "anthropic/claude-sonnet-4-5", requireAuth: true })).rejects.toThrow(/no credential for provider anthropic/);
  });

  it("a supplied key satisfies requireAuth without consulting the environment", async () => {
    const persona = await createPersonaSession({ ...base(), model: "anthropic/claude-sonnet-4-5", apiKey: "sk-test-not-real", requireAuth: true });
    try {
      expect(persona.auth).toBeUndefined();
    } finally {
      persona.dispose();
    }
  });

  it("does not change the no-requireAuth smoke mode: still builds with no credential at all", async () => {
    const persona = await createPersonaSession({ ...base(), model: "anthropic/claude-sonnet-4-5" });
    try {
      expect(persona.auth).toBeUndefined();
    } finally {
      persona.dispose();
    }
  });
});
