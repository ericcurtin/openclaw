import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createProviderApiKeyResolver } from "./models-config.providers.secrets.js";

const emptyStore = { version: 1 as const, profiles: {} };
const withApiKey = (apiKey: string): OpenClawConfig => ({
  models: {
    providers: { llmman: { baseUrl: "http://127.0.0.1:8080/v1", apiKey, models: [] } },
  },
});

describe("provider api key environment variable", () => {
  it("names the variable the provider's environment key was read from", () => {
    const resolve = createProviderApiKeyResolver({ OPENAI_API_KEY: "env-key" }, emptyStore);

    expect(resolve("openai")).toMatchObject({
      discoveryApiKey: "env-key",
      apiKeyEnvVar: "OPENAI_API_KEY",
    });
  });

  it("does not name a variable for a literal key that only looks like one", () => {
    const resolve = createProviderApiKeyResolver(
      { LOCAL_PROXY_TOKEN: "other-value" },
      emptyStore,
      withApiKey("LOCAL_PROXY_TOKEN"),
    );

    const resolved = resolve("llmman");
    expect(resolved.discoveryApiKey).toBe("LOCAL_PROXY_TOKEN");
    expect(resolved.apiKeyEnvVar).toBeUndefined();
  });
});
