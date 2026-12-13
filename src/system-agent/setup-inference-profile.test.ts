import { expect, it } from "vitest";
import type { SystemAgentConfiguredRoute } from "./inference-route.js";
import { resolveSetupInferenceListingCredentialError } from "./setup-inference-profile.js";

const ready = [{ provider: "fixture", status: "ready" as const }];
const rejected = [{ provider: "fixture", status: "auth-rejected" as const }];
const env = { requestCredentialEnv: "FIXTURE_API_KEY" };
const configuredPath = "models.providers.fixture.request.auth";
const route = {
  runner: "embedded",
  sourceConfig: {},
  runConfig: {},
  modelLabel: "fixture/m",
  provider: "fixture",
  model: "m",
  agentDir: "/fixture/agent",
  agentId: "main",
  authProfileId: "fixture:saved",
} satisfies SystemAgentConfiguredRoute;

it("names the environment key the listing reports", () => {
  expect(resolveSetupInferenceListingCredentialError(route, [{ ...ready[0], ...env }])).toContain(
    "FIXTURE_API_KEY",
  );
  expect(
    resolveSetupInferenceListingCredentialError(route, [{ ...rejected[0], ...env }]),
  ).toContain("FIXTURE_API_KEY");
});

it("names the configured request credential when the listing reports it as rejected", () => {
  expect(
    resolveSetupInferenceListingCredentialError(route, [
      { ...rejected[0], requestCredentialPath: configuredPath },
    ]),
  ).toBe(
    `OpenClaw listed fixture models with the request authentication configured at ${configuredPath}, and the provider did not accept it. Fix that setting and try again.`,
  );
});

it("blames nothing without listing evidence, whatever the configuration holds", () => {
  const configured: SystemAgentConfiguredRoute = {
    ...route,
    runConfig: {
      models: {
        providers: {
          Fixture: {
            baseUrl: "http://127.0.0.1:1/v1",
            models: [],
            request: { auth: { mode: "authorization-bearer", token: "configured" } },
          },
        },
      },
    },
  };
  expect(resolveSetupInferenceListingCredentialError(configured, ready)).toBeUndefined();
  expect(resolveSetupInferenceListingCredentialError(configured, rejected)).toBeUndefined();
});

it("blames no credential when the provider-wide listing never completed", () => {
  expect(
    resolveSetupInferenceListingCredentialError(route, [
      { provider: "fixture", status: "unavailable", ...env },
    ]),
  ).toBeUndefined();
});

it("ignores evidence from an account-scoped outcome", () => {
  expect(
    resolveSetupInferenceListingCredentialError(route, [
      { ...ready[0], profileId: "fixture:saved", ...env },
    ]),
  ).toBeUndefined();
});
