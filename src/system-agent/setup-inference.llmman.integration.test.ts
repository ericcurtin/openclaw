import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadAuthProfileStoreWithoutExternalProfilesAsync } from "../agents/auth-profiles/store-runtime.js";
import { loadPreparedModelCatalogSnapshot } from "../agents/prepared-model-catalog.js";
import { resetPreparedModelRuntimeSnapshotsForTest } from "../agents/prepared-model-runtime.test-support.js";
import { captureRuntimeConfigAsyncReader } from "../config/io.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resetPluginLoaderTestStateForTest } from "../plugins/loader.test-fixtures.js";
import { clearPluginMetadataLifecycleCaches } from "../plugins/plugin-metadata-lifecycle.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { activateSetupInference } from "./setup-inference-activate.js";
import { toSavedAuthSetupKind } from "./setup-inference-core.js";
import { createSystemAgentTestRuntime } from "./system-agent.runtime.test-support.js";

const PROFILE_ID = "llmman:setup-saved";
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

async function startServer(models: readonly string[], accepted: readonly string[]) {
  const requests: Array<{
    path: string;
    bearer: string | undefined;
    headers: http.IncomingHttpHeaders;
  }> = [];
  const server = http.createServer((req, res) => {
    void (async () => {
      const bearer = req.headers.authorization;
      requests.push({ path: req.url ?? "", bearer, headers: req.headers });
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
        res.end(
          JSON.stringify({ object: "list", data: models.map((id) => ({ id, object: "model" })) }),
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
  return { baseUrl: `http://127.0.0.1:${port}/v1`, requests, server };
}

async function runLlmmanSetup(options: {
  models: readonly string[];
  accepted: readonly string[];
  stopped?: boolean;
  providerKey?: string;
  provider?: Record<string, unknown>;
  environmentKey?: string;
  beforeSetup?: (state: { config: OpenClawConfig; agentDir: string }) => Promise<void>;
}) {
  const fake = await startServer(options.models, options.accepted);
  if (options.stopped) {
    fake.server.closeAllConnections();
    await new Promise((resolve) => {
      fake.server.close(resolve);
    });
  }
  return await withOpenClawTestState(
    {
      label: "setup-llmman-saved-key",
      env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1", LLMMAN_API_KEY: options.environmentKey },
    },
    async (state) => {
      const config: OpenClawConfig = {
        gateway: { mode: "local" },
        agents: {
          entries: { main: {} },
          defaults: { workspace: state.workspaceDir, models: { "llmman/*": {} } },
        },
        models: {
          providers: {
            [options.providerKey ?? "llmman"]: {
              baseUrl: fake.baseUrl,
              api: "openai-completions",
              models: [],
              ...options.provider,
            },
          },
        },
        plugins: {
          allow: ["llmman"],
          load: { paths: [path.join(process.cwd(), "extensions", "llmman")] },
          entries: { llmman: { enabled: true } },
          slots: { memory: "none" },
        },
      };
      await state.writeConfig(config);
      await state.writeAuthProfiles({
        version: 1,
        profiles: { [PROFILE_ID]: { type: "api_key", provider: "llmman", key: SAVED_KEY } },
      });
      await captureRuntimeConfigAsyncReader()();
      const { runtime } = createSystemAgentTestRuntime();
      try {
        await options.beforeSetup?.({ config, agentDir: state.agentDir() });
        const result = await activateSetupInference({
          kind: toSavedAuthSetupKind(PROFILE_ID),
          surface: "cli",
          runtime,
          activationConfirmed: true,
          nativeSessionCatalogsEnabled: false,
        });
        const store = await loadAuthProfileStoreWithoutExternalProfilesAsync(state.agentDir());
        return {
          result,
          requests: fake.requests,
          savedKey: (store.profiles[PROFILE_ID] as { key?: string } | undefined)?.key,
        };
      } finally {
        await resetPreparedModelRuntimeSnapshotsForTest();
        clearPluginMetadataLifecycleCaches();
        resetPluginLoaderTestStateForTest();
      }
    },
  );
}

const bearers = (requests: Array<{ bearer: string | undefined }>) =>
  new Set(requests.map((request) => request.bearer));

it("ends Ready on the one listed chat model with the saved key as the only bearer", async () => {
  const { result, requests } = await runLlmmanSetup({
    models: [MODEL_ID],
    accepted: [SAVED_KEY],
  });

  expect(result).toMatchObject({ ok: true, modelRef: "llmman/docker.io/ai/qwen4:latest" });
  expect(bearers(requests)).toEqual(new Set([`Bearer ${SAVED_KEY}`]));
  expect(requests.some((request) => request.path.endsWith("/chat/completions"))).toBe(true);
});

it("reports a rejected key as rejected and keeps it", async () => {
  const { result, requests, savedKey } = await runLlmmanSetup({ models: [MODEL_ID], accepted: [] });

  expect(result).toMatchObject({ ok: false, status: "auth" });
  expect(result.ok ? "" : result.error).toContain("did not accept this key");
  expect(bearers(requests)).toEqual(new Set([`Bearer ${SAVED_KEY}`]));
  expect(savedKey).toBe(SAVED_KEY);
});

it("says no model is available, with the llmman docs link, when the listing is empty", async () => {
  const { result, requests, savedKey } = await runLlmmanSetup({
    models: [],
    accepted: [SAVED_KEY],
  });

  expect(result).toMatchObject({ ok: false, status: "unavailable" });
  expect(result.ok ? "" : result.error).toMatch(
    /no model available yet.*https:\/\/docs\.openclaw\.ai\/providers\/llmman/u,
  );
  expect(requests.some((request) => request.path.endsWith("/chat/completions"))).toBe(false);
  expect(savedKey).toBe(SAVED_KEY);
});

it("says it could not list models when the server is stopped", async () => {
  const { result, savedKey } = await runLlmmanSetup({
    models: [MODEL_ID],
    accepted: [SAVED_KEY],
    stopped: true,
  });

  expect(result).toMatchObject({ ok: false, status: "unavailable" });
  expect(result.ok ? "" : result.error).toContain("could not list models");
  expect(savedKey).toBe(SAVED_KEY);
});

describe("a configured request credential on the llmman entry", () => {
  const CONFIGURED = "configured-token";
  const sentKeys = (requests: Array<{ bearer: string | undefined }>) =>
    requests.map((request) => request.bearer);
  const namesPath = (error: string, configPath: string) =>
    expect(error).toBe(
      `OpenClaw listed llmman server models with the request authentication configured at ${configPath}, and the provider did not accept it. Your saved key was not tried and is still saved. Fix that setting and try again.`,
    );

  it.each([
    [
      "request.auth in bearer mode",
      "models.providers.llmman.request.auth",
      { request: { auth: { mode: "authorization-bearer", token: CONFIGURED } } },
    ],
    [
      "an Authorization entry in headers",
      "models.providers.llmman.headers",
      { headers: { Authorization: `Bearer ${CONFIGURED}` } },
    ],
  ])("names the config path when %s is rejected", async (_label, configPath, provider) => {
    const { result, requests, savedKey } = await runLlmmanSetup({
      models: [MODEL_ID],
      accepted: [],
      provider,
    });

    expect(result.ok).toBe(false);
    namesPath(result.ok ? "" : result.error, configPath);
    expect(sentKeys(requests)).toEqual([`Bearer ${CONFIGURED}`]);
    expect(requests.some((request) => request.path.endsWith("/chat/completions"))).toBe(false);
    expect(savedKey).toBe(SAVED_KEY);
  });

  it("names request.auth in header mode and shows the saved key was not sent either", async () => {
    const { result, requests, savedKey } = await runLlmmanSetup({
      models: [MODEL_ID],
      accepted: [],
      provider: {
        request: { auth: { mode: "header", headerName: "X-Llmman-Key", value: CONFIGURED } },
      },
    });

    expect(requests.length).toBeGreaterThan(0);
    for (const request of requests) {
      expect(request.headers["x-llmman-key"]).toBe(CONFIGURED);
      expect(request.headers.authorization).toBeUndefined();
    }
    namesPath(result.ok ? "" : result.error, "models.providers.llmman.request.auth");
    expect(savedKey).toBe(SAVED_KEY);
  });

  it("sends the saved key and blames it when the config key differs in case", async () => {
    const { result, requests, savedKey } = await runLlmmanSetup({
      models: [MODEL_ID],
      accepted: [],
      providerKey: "LLMMAN",
      provider: { request: { auth: { mode: "authorization-bearer", token: CONFIGURED } } },
    });

    expect(requests.length).toBeGreaterThan(0);
    expect(bearers(requests)).toEqual(new Set([`Bearer ${SAVED_KEY}`]));
    expect(result).toMatchObject({ ok: false, status: "auth" });
    expect(result.ok ? "" : result.error).toContain("did not accept this key");
    expect(result.ok ? "" : result.error).not.toContain("was not tried");
    expect(savedKey).toBe(SAVED_KEY);
  });

  it("sends the saved key and blames it when the Authorization header is blank", async () => {
    const { result, requests, savedKey } = await runLlmmanSetup({
      models: [MODEL_ID],
      accepted: [],
      provider: { headers: { Authorization: "" } },
    });

    expect(requests.length).toBeGreaterThan(0);
    expect(bearers(requests)).toEqual(new Set([`Bearer ${SAVED_KEY}`]));
    expect(result).toMatchObject({ ok: false, status: "auth" });
    expect(result.ok ? "" : result.error).toContain("did not accept this key");
    expect(savedKey).toBe(SAVED_KEY);
  });

  it.each([
    ["no config", undefined, undefined],
    [
      "a config key that differs in case",
      "LLMMan",
      { request: { auth: { mode: "authorization-bearer", token: CONFIGURED } } },
    ],
  ])("publishes the environment variable for %s", async (_label, providerKey, provider) => {
    let published: Awaited<ReturnType<typeof loadPreparedModelCatalogSnapshot>> | undefined;
    await runLlmmanSetup({
      models: [MODEL_ID],
      accepted: [],
      environmentKey: "environment-key-e2",
      ...(providerKey ? { providerKey } : {}),
      ...(provider ? { provider } : {}),
      beforeSetup: async ({ config, agentDir }) => {
        published = await loadPreparedModelCatalogSnapshot({
          config,
          agentDir,
          refreshFullCatalog: "wait",
          readOnly: false,
        });
      },
    });

    expect(published?.providerOutcomes).toEqual([
      {
        provider: "llmman",
        status: "auth-rejected",
        rejectionScope: "catalog",
        requestCredentialEnv: "LLMMAN_API_KEY",
      },
    ]);
  });

  it("publishes the path with the provider-wide listing the environment key was rejected on", async () => {
    let published: Awaited<ReturnType<typeof loadPreparedModelCatalogSnapshot>> | undefined;
    await runLlmmanSetup({
      models: [MODEL_ID],
      accepted: [],
      environmentKey: "environment-key-e2",
      provider: { request: { auth: { mode: "authorization-bearer", token: CONFIGURED } } },
      beforeSetup: async ({ config, agentDir }) => {
        published = await loadPreparedModelCatalogSnapshot({
          config,
          agentDir,
          refreshFullCatalog: "wait",
          readOnly: false,
        });
      },
    });

    expect(published?.providerOutcomes).toEqual([
      {
        provider: "llmman",
        status: "auth-rejected",
        rejectionScope: "catalog",
        requestCredentialPath: "models.providers.llmman.request.auth",
      },
    ]);
  });
});
