import { afterEach, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { SystemAgentConfiguredRoute } from "./inference-route.js";
import { resolveSetupInferenceListingCredentialError } from "./setup-inference-profile.js";

vi.mock("../agents/auth-profiles/store-runtime.js", () => ({
  loadAuthProfileStoreForRuntimeAsync: vi.fn(async () => ({ version: 1, profiles: {} })),
}));
vi.mock("../agents/models-config.providers.secrets.js", () => ({
  createProviderApiKeyResolver: () => () => ({ apiKey: "FIXTURE_API_KEY", mode: "api_key" }),
}));

const outcomes = [{ provider: "fixture", status: "ready" as const }];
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

afterEach(() => {
  vi.unstubAllEnvs();
});

it("names the environment key that listed the provider", async () => {
  vi.stubEnv("FIXTURE_API_KEY", "env-key");
  await expect(
    resolveSetupInferenceListingCredentialError(route({}), "/fixture/ws", outcomes),
  ).resolves.toContain("FIXTURE_API_KEY");
});

it("keeps the model error when a configured request credential replaces the environment key", async () => {
  vi.stubEnv("FIXTURE_API_KEY", "env-key");
  const config: OpenClawConfig = {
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
  await expect(
    resolveSetupInferenceListingCredentialError(route(config), "/fixture/ws", outcomes),
  ).resolves.toBeUndefined();
});
