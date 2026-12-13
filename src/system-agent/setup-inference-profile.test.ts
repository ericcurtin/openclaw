import { afterEach, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { SystemAgentConfiguredRoute } from "./inference-route.js";
import { resolveSetupInferenceListingCredentialError } from "./setup-inference-profile.js";

vi.mock("../agents/auth-profiles/store-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/auth-profiles/store-runtime.js")>()),
  loadAuthProfileStoreForRuntimeAsync: vi.fn(async () => ({ version: 1, profiles: {} })),
}));
vi.mock("../agents/models-config.providers.secrets.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/models-config.providers.secrets.js")>()),
  createProviderApiKeyResolver: () => () => ({ apiKey: "FIXTURE_API_KEY", mode: "api_key" }),
}));

const ready = [{ provider: "fixture", status: "ready" as const }];
const rejected = [{ provider: "fixture", status: "auth-rejected" as const }];
const rejectedConfigured = [
  {
    provider: "fixture",
    status: "auth-rejected" as const,
    requestCredentialPath: "models.providers.fixture.request.auth",
  },
];
const route = (runConfig: OpenClawConfig) =>
  ({
    runner: "embedded",
    sourceConfig: runConfig,
    runConfig,
    modelLabel: "fixture/m",
    provider: "fixture",
    model: "m",
    agentDir: "/fixture/agent",
    agentId: "main",
    authProfileId: "fixture:saved",
  }) satisfies SystemAgentConfiguredRoute;

const configuredAuth: OpenClawConfig = {
  models: {
    providers: {
      fixture: {
        baseUrl: "http://127.0.0.1:1/v1",
        models: [],
        request: { auth: { mode: "authorization-bearer", token: "configured" } },
      },
    },
  },
};

afterEach(() => {
  vi.unstubAllEnvs();
});

it("names the environment key that listed the provider", async () => {
  vi.stubEnv("FIXTURE_API_KEY", "env-key");
  await expect(
    resolveSetupInferenceListingCredentialError(route({}), "/fixture/ws", ready),
  ).resolves.toContain("FIXTURE_API_KEY");
});

it("keeps the model error when a configured request credential replaces the environment key", async () => {
  vi.stubEnv("FIXTURE_API_KEY", "env-key");
  await expect(
    resolveSetupInferenceListingCredentialError(route(configuredAuth), "/fixture/ws", ready),
  ).resolves.toBeUndefined();
});

it("names the configured request credential when the listing reports it as rejected", async () => {
  vi.stubEnv("FIXTURE_API_KEY", "env-key");
  const message = await resolveSetupInferenceListingCredentialError(
    route(configuredAuth),
    "/fixture/ws",
    rejectedConfigured,
  );
  expect(message).toBe(
    "OpenClaw listed fixture models with the request authentication configured at models.providers.fixture.request.auth, and the provider did not accept it. Fix that setting and try again.",
  );
});

it("takes the path from the listing, not from the configuration", async () => {
  vi.stubEnv("FIXTURE_API_KEY", "env-key");
  const message = await resolveSetupInferenceListingCredentialError(
    route({}),
    "/fixture/ws",
    rejectedConfigured,
  );
  expect(message).toContain("models.providers.fixture.request.auth");
  expect(message).not.toContain("FIXTURE_API_KEY");
});

it("blames nothing when a rejection reports no credential but the configuration has one", async () => {
  vi.stubEnv("FIXTURE_API_KEY", "env-key");
  await expect(
    resolveSetupInferenceListingCredentialError(route(configuredAuth), "/fixture/ws", rejected),
  ).resolves.toBeUndefined();
});

it("names the environment key when a rejection reports no credential and none is configured", async () => {
  vi.stubEnv("FIXTURE_API_KEY", "env-key");
  await expect(
    resolveSetupInferenceListingCredentialError(route({}), "/fixture/ws", rejected),
  ).resolves.toContain("FIXTURE_API_KEY");
});

it("blames no credential when the provider-wide listing never completed", async () => {
  vi.stubEnv("FIXTURE_API_KEY", "env-key");
  await expect(
    resolveSetupInferenceListingCredentialError(route({}), "/fixture/ws", [
      { provider: "fixture", status: "unavailable" },
    ]),
  ).resolves.toBeUndefined();
});
