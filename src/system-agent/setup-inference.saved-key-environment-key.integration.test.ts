import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { runEmbeddedAgent } from "../agents/embedded-agent.js";
import { describeFailoverError } from "../agents/failover-error.js";
import { loadPreparedModelCatalogSnapshot } from "../agents/prepared-model-catalog.js";
import { resetPreparedModelRuntimeSnapshotsForTest } from "../agents/prepared-model-runtime.test-support.js";
import { SessionManager } from "../agents/sessions/index.js";
import { captureRuntimeConfigAsyncReader } from "../config/io.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resetPluginLoaderTestStateForTest } from "../plugins/loader.test-fixtures.js";
import { clearPluginMetadataLifecycleCaches } from "../plugins/plugin-metadata-lifecycle.js";
import { createColdPluginFixture } from "../plugins/test-helpers/cold-plugin-fixtures.js";
import {
  type OpenClawTestState,
  withOpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { activateSetupInference } from "./setup-inference-activate.js";
import { toSavedAuthSetupKind } from "./setup-inference-core.js";
import { createSystemAgentTestRuntime } from "./system-agent.runtime.test-support.js";

const PROVIDER = "fixture-local";
const ENV_VAR = "FIXTURE_LOCAL_API_KEY";
const PROFILE_ID = `${PROVIDER}:setup-saved`;
const SAVED_KEY = "saved-key-s";
const MODEL_ID = "docker.io/ai/qwen4:latest";

const servers: http.Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => {
      server.close(resolve);
    });
  }
});

async function resetRuntimeState() {
  await resetPreparedModelRuntimeSnapshotsForTest();
  clearPluginMetadataLifecycleCaches();
  resetPluginLoaderTestStateForTest();
}

async function startServer(
  accepted: readonly string[],
  chatModelMissing = false,
  modelsByKey: Readonly<Record<string, readonly string[]>> = {},
) {
  const requests: Array<{ path: string; bearer: string | undefined }> = [];
  const server = http.createServer((req, res) => {
    void (async () => {
      const bearer = req.headers.authorization;
      requests.push({ path: req.url ?? "", bearer });
      const drained = once(req, "end");
      req.resume();
      await drained;
      if (!accepted.some((key) => bearer === `Bearer ${key}`)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        const ids = modelsByKey[bearer?.slice("Bearer ".length) ?? ""] ?? [MODEL_ID];
        res.end(JSON.stringify({ data: ids.map((id) => ({ id, object: "model" })) }));
        return;
      }
      if (chatModelMissing) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: { code: "model_not_found", message: `The model ${MODEL_ID} does not exist` },
          }),
        );
        return;
      }
      const chunk = {
        id: "chunk",
        object: "chat.completion.chunk",
        created: 0,
        model: MODEL_ID,
        choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: null }],
      };
      const stop = { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        [
          `data: ${JSON.stringify(chunk)}`,
          `data: ${JSON.stringify(stop)}`,
          "data: [DONE]",
          "",
        ].join("\n\n"),
      );
    })().catch((error: unknown) => {
      res.destroy(error instanceof Error ? error : new Error(String(error)));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, requests };
}

type SetupState = {
  config: OpenClawConfig;
  agentDir: string;
  requests: Array<{ path: string; bearer: string | undefined }>;
};

type FixtureOptions = {
  accepted: string[];
  environmentKey?: string;
  chatModelMissing?: boolean;
  catalogThrows?: boolean;
  modelsByKey?: Readonly<Record<string, readonly string[]>>;
  beforeSetup?: (state: SetupState) => Promise<void>;
};

async function withSavedKeyFixture<T>(
  options: FixtureOptions,
  run: (fixture: {
    state: OpenClawTestState;
    config: OpenClawConfig;
    requests: SetupState["requests"];
  }) => Promise<T>,
): Promise<T> {
  const server = await startServer(options.accepted, options.chatModelMissing, options.modelsByKey);
  return await withOpenClawTestState(
    {
      label: "setup-saved-key-environment-key",
      env: {
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
        [ENV_VAR]: options.environmentKey,
      },
    },
    async (state) => {
      const pluginDir = state.path("provider");
      await fs.mkdir(pluginDir);
      const fixture = createColdPluginFixture({
        rootDir: pluginDir,
        pluginId: PROVIDER,
        providerId: PROVIDER,
        authChoiceId: `${PROVIDER}-api-key`,
        manifest: {
          setup: { providers: [{ id: PROVIDER, envVars: [ENV_VAR] }] },
          modelCatalog: { discovery: { [PROVIDER]: "refreshable" } },
          providerAuthChoices: [
            {
              provider: PROVIDER,
              method: "api-key",
              choiceId: `${PROVIDER}-api-key`,
              choiceLabel: "Fixture local",
              appGuidedSecret: true,
              onboardingScopes: ["text-inference"],
            },
          ],
        },
      });
      await fs.writeFile(
        fixture.runtimeSource,
        [
          `module.exports = { id: ${JSON.stringify(PROVIDER)}, register(api) {`,
          `api.registerProvider({ id: ${JSON.stringify(PROVIDER)}, label: "Fixture local",`,
          'auth: [{ id: "api-key", label: "API key", kind: "api_key",',
          '  wizard: { onboardingScopes: ["text-inference"] },',
          "  run: async () => ({ profiles: [] }) }],",
          'catalog: { order: "late", run: async (ctx) => {',
          ...(options.catalogThrows ? ['throw new Error("discovery timed out");'] : []),
          `const auth = ctx.resolveProviderApiKey(${JSON.stringify(PROVIDER)});`,
          `const response = await fetch(${JSON.stringify(`${server.baseUrl}/models`)}, {`,
          '  headers: { Authorization: "Bearer " + (auth.discoveryApiKey ?? auth.apiKey) },',
          "  signal: ctx.signal });",
          `const outcome = (status) => ({ provider: ${JSON.stringify(PROVIDER)}, status, profileId: auth.profileId,`,
          `  ...(!auth.profileId && auth.apiKey === ${JSON.stringify(ENV_VAR)} ? { requestCredentialEnv: auth.apiKey } : {}) });`,
          'if (response.status === 401) return { providers: {}, outcomes: [outcome("auth-rejected")] };',
          'if (!response.ok) return { providers: {}, outcomes: [outcome("unavailable")] };',
          "const rows = (await response.json()).data;",
          `return { provider: { api: "openai-completions", baseUrl: ${JSON.stringify(server.baseUrl)},`,
          '  models: rows.map((row) => ({ id: row.id, name: row.id, reasoning: false, input: ["text"],',
          "    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32768, maxTokens: 4096 })) },",
          '  outcomes: [outcome("ready")] };',
          "} } }); } };",
        ].join("\n"),
      );
      const config: OpenClawConfig = {
        gateway: { mode: "local" },
        agents: { entries: { main: {} }, defaults: { workspace: state.workspaceDir } },
        plugins: {
          allow: [PROVIDER],
          load: { paths: [pluginDir] },
          entries: { [PROVIDER]: { enabled: true } },
          slots: { memory: "none" },
        },
      };
      await state.writeConfig(config);
      await state.writeAuthProfiles({
        version: 1,
        profiles: {
          [PROFILE_ID]: { type: "api_key", provider: PROVIDER, key: SAVED_KEY },
        },
      });
      await captureRuntimeConfigAsyncReader()();
      try {
        await options.beforeSetup?.({
          config,
          agentDir: state.agentDir(),
          requests: server.requests,
        });
        return await run({ state, config, requests: server.requests });
      } finally {
        await resetRuntimeState();
      }
    },
  );
}

async function runSavedKeySetup(options: FixtureOptions & { modelRef?: string }) {
  return await withSavedKeyFixture(options, async ({ state, requests }) => {
    const { runtime } = createSystemAgentTestRuntime();
    const result = await activateSetupInference({
      kind: toSavedAuthSetupKind(PROFILE_ID),
      surface: "cli",
      runtime,
      activationConfirmed: true,
      nativeSessionCatalogsEnabled: false,
      ...(options.modelRef ? { modelRef: options.modelRef } : {}),
    });
    const after = JSON.parse(await fs.readFile(state.configPath, "utf8")) as OpenClawConfig;
    return { result, requests, config: after };
  });
}

const bearers = (requests: Array<{ bearer: string | undefined }>) =>
  requests.map((request) => request.bearer);

it("ends Ready with the saved key when no environment key is set", async () => {
  const { result, requests } = await runSavedKeySetup({ accepted: [SAVED_KEY] });

  expect(result).toMatchObject({ ok: true, modelRef: `${PROVIDER}/${MODEL_ID}` });
  expect(new Set(bearers(requests))).toEqual(new Set([`Bearer ${SAVED_KEY}`]));
});

it("ends Ready when the environment key is accepted too", async () => {
  const { result } = await runSavedKeySetup({
    accepted: [SAVED_KEY, "environment-key-e2"],
    environmentKey: "environment-key-e2",
  });

  expect(result).toMatchObject({ ok: true, modelRef: `${PROVIDER}/${MODEL_ID}` });
});

it("explains a rejected environment key instead of reporting an unknown model", async () => {
  const { result, requests, config } = await runSavedKeySetup({
    accepted: [SAVED_KEY],
    environmentKey: "environment-key-x",
  });

  expect(result).toMatchObject({ ok: false, status: "format" });
  expect(result.ok ? "" : result.error).toBe(
    `Your sign-in is saved. OpenClaw lists ${PROVIDER} models with the key from ${ENV_VAR} before any saved key, and that key could not list ${PROVIDER}/${MODEL_ID}. Remove or fix ${ENV_VAR} in the Gateway's environment and restart the Gateway.`,
  );
  expect(new Set(bearers(requests))).toEqual(
    new Set([`Bearer ${SAVED_KEY}`, "Bearer environment-key-x"]),
  );
  expect(requests.some((request) => request.path.endsWith("/chat/completions"))).toBe(false);
  expect(config.agents?.defaults?.model).toBeUndefined();
});

it("keeps the model error when a listed model is refused by the chat request", async () => {
  const { result, requests, config } = await runSavedKeySetup({
    accepted: [SAVED_KEY, "environment-key-e2"],
    environmentKey: "environment-key-e2",
    modelRef: `${PROVIDER}/${MODEL_ID}`,
    chatModelMissing: true,
  });

  expect(result).toMatchObject({ ok: false });
  const error = result.ok ? "" : result.error;
  expect(error).toContain("This model was not found");
  expect(error).not.toContain(ENV_VAR);
  expect(requests.some((request) => request.path.endsWith("/chat/completions"))).toBe(true);
  expect(config.agents?.defaults?.model).toBeUndefined();
});

it("names the environment key when its listing lacks the chosen model", async () => {
  const { result } = await runSavedKeySetup({
    accepted: [SAVED_KEY, "environment-key-e2"],
    environmentKey: "environment-key-e2",
    modelRef: `${PROVIDER}/not-listed`,
  });

  expect(result).toMatchObject({ ok: false });
  expect(result.ok ? "" : result.error).toContain(
    `that key could not list ${PROVIDER}/not-listed. Remove or fix ${ENV_VAR}`,
  );
});

it("says the listing failed, not that discovery is off, when discovery errors", async () => {
  const { result } = await runSavedKeySetup({ accepted: [SAVED_KEY], catalogThrows: true });

  expect(result).toMatchObject({ ok: false, status: "unavailable" });
  expect(result.ok ? "" : result.error).toContain("could not list models");
  expect(result.ok ? "" : result.error).not.toContain("discovery is off");
});

describe("with completed inventory already published for the provider", () => {
  const STALE_KEY = "environment-key-stale";
  const STALE_MODEL = "stale-model";

  async function publishInventory(state: SetupState, options: { dropEnvironmentKey: boolean }) {
    const params = { config: state.config, agentDir: state.agentDir };
    const full = await loadPreparedModelCatalogSnapshot({
      ...params,
      refreshFullCatalog: "wait",
      readOnly: false,
    });
    const before = state.requests.length;
    const scoped = await loadPreparedModelCatalogSnapshot({
      ...params,
      providerDiscoveryProviderIds: [PROVIDER],
      readOnly: true,
    });
    expect(state.requests).toHaveLength(before);
    if (options.dropEnvironmentKey) {
      delete process.env[ENV_VAR];
    }
    return { full, scoped };
  }

  it("lists with the saved key and ignores the published rows of another credential", async () => {
    let published: Awaited<ReturnType<typeof publishInventory>> | undefined;
    let publishedRequests = 0;
    const { result, requests } = await runSavedKeySetup({
      accepted: [SAVED_KEY, STALE_KEY],
      environmentKey: STALE_KEY,
      modelsByKey: { [STALE_KEY]: [STALE_MODEL] },
      beforeSetup: async (state) => {
        published = await publishInventory(state, { dropEnvironmentKey: true });
        publishedRequests = state.requests.length;
      },
    });

    expect(published?.full.providerOutcomes).toEqual([
      expect.objectContaining({ provider: PROVIDER, status: "ready" }),
    ]);
    expect(published?.scoped.entries.map(({ id }) => id)).toEqual([STALE_MODEL]);
    expect(result).toMatchObject({ ok: true, modelRef: `${PROVIDER}/${MODEL_ID}` });
    const afterPublish = requests.slice(publishedRequests);
    expect(afterPublish.length).toBeGreaterThan(0);
    expect(new Set(bearers(afterPublish))).toEqual(new Set([`Bearer ${SAVED_KEY}`]));
  });

  it("lists with the saved key after a rejected published read of another credential", async () => {
    let published: Awaited<ReturnType<typeof publishInventory>> | undefined;
    let publishedRequests = 0;
    const { result, requests } = await runSavedKeySetup({
      accepted: [SAVED_KEY],
      environmentKey: STALE_KEY,
      beforeSetup: async (state) => {
        published = await publishInventory(state, { dropEnvironmentKey: true });
        publishedRequests = state.requests.length;
      },
    });

    expect(published?.scoped.entries).toEqual([]);
    expect(published?.full.providerOutcomes).toEqual([
      expect.objectContaining({ provider: PROVIDER, status: "auth-rejected" }),
    ]);
    expect(result).toMatchObject({ ok: true, modelRef: `${PROVIDER}/${MODEL_ID}` });
    expect(new Set(bearers(requests.slice(publishedRequests)))).toEqual(
      new Set([`Bearer ${SAVED_KEY}`]),
    );
  });
});

describe("a normal chat run pinned to the saved profile", () => {
  const ENV_KEY = "environment-key-e2";

  async function chatOnce(options: FixtureOptions) {
    return await withSavedKeyFixture(
      {
        ...options,
        beforeSetup: async (state) => {
          await loadPreparedModelCatalogSnapshot({
            config: state.config,
            agentDir: state.agentDir,
            refreshFullCatalog: "wait",
            readOnly: false,
          });
        },
      },
      async ({ state, config, requests }) => {
        const runId = "chat-after-case-e";
        const listingRequests = requests.length;
        const outcome = await runEmbeddedAgent({
          sessionId: runId,
          sessionKey: "agent:main:chat-after-case-e",
          sessionFile: `in-memory:${runId}`,
          sessionManager: SessionManager.inMemory(state.workspaceDir),
          sessionPersistence: "detached",
          agentId: "main",
          workspaceDir: state.workspaceDir,
          agentDir: state.agentDir(),
          config,
          prompt: "Reply exactly OK.",
          provider: PROVIDER,
          model: MODEL_ID,
          authProfileId: PROFILE_ID,
          authProfileIdSource: "user",
          timeoutMs: 30_000,
          runId,
          disableTools: true,
        }).then(
          (result) => ({ result, error: undefined }),
          (error: unknown) => ({ result: undefined, error }),
        );
        return { ...outcome, requests, listingRequests };
      },
    );
  }

  it("fails model resolution when the environment key cannot list the model", async () => {
    const { error, requests, listingRequests } = await chatOnce({
      accepted: [SAVED_KEY],
      environmentKey: ENV_KEY,
    });

    expect(describeFailoverError(error)).toMatchObject({
      reason: "model_not_found",
      provider: PROVIDER,
      model: MODEL_ID,
    });
    expect((error as Error).message).toContain(`Unknown model: ${PROVIDER}/${MODEL_ID}`);
    expect(listingRequests).toBeGreaterThan(0);
    expect(new Set(bearers(requests))).toEqual(new Set([`Bearer ${ENV_KEY}`]));
    expect(requests.some((request) => request.path.endsWith("/chat/completions"))).toBe(false);
  });

  it("resolves the model when the environment key lists it", async () => {
    const { error } = await chatOnce({
      accepted: [SAVED_KEY, ENV_KEY],
      environmentKey: ENV_KEY,
    });

    expect(describeFailoverError(error).reason).not.toBe("model_not_found");
    expect(String((error as Error | undefined)?.message)).not.toContain("Unknown model");
  });
});
