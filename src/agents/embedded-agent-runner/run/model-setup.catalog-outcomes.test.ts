import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { createPluginMetadataSnapshotFixture } from "../../../plugins/plugin-metadata.test-support.js";
import type { ProviderCatalogOutcome } from "../../../plugins/provider-catalog-outcome.js";
import { createEmptyPluginRegistry } from "../../../plugins/registry-empty.js";
import { withPluginRuntimeGenerationScope } from "../../../plugins/runtime/generation-scope.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { FailoverError } from "../../failover/error.js";
import type { PreparedModelRuntimeSnapshot } from "../../prepared-model-runtime.js";
import { createEmptyPreparedModelRuntimeFixture } from "../model.fixture.test-support.js";
import { createEmptyAgentDiscoveryStores } from "../model.js";
import type { RunEmbeddedAgentInternalParams } from "./internal-params.js";
import { resolveEmbeddedRunModelSetup } from "./model-setup.js";
import { resolveInitialEmbeddedRunModel } from "./runtime-resolution.js";

const PATH = "models.providers.fixture.request.auth";

async function failWithOutcomes(providerOutcomes: ProviderCatalogOutcome[]) {
  return await withOpenClawTestState(
    { label: "model-setup-catalog-outcomes", env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
    async (state) => {
      const config: OpenClawConfig = {
        agents: { defaults: { workspace: state.workspaceDir, model: "fixture/not-listed" } },
      };
      const metadataSnapshot = createPluginMetadataSnapshotFixture({
        plugins: [{ id: "fixture", providers: ["fixture"] }],
      });
      const snapshot: PreparedModelRuntimeSnapshot = {
        ...createEmptyPreparedModelRuntimeFixture({
          agentDir: state.agentDir(),
          config,
          metadataSnapshot,
          createStores: () => createEmptyAgentDiscoveryStores(),
        }),
        agentId: "main",
        workspaceDir: state.workspaceDir,
        pluginRegistry: createEmptyPluginRegistry(),
        readFullModelCatalog: () =>
          ({
            entries: [],
            routeVariants: [],
            staticEntries: [],
            providerOutcomes,
          }) as never,
      };
      return await withPluginRuntimeGenerationScope(snapshot, async () => {
        const runParams: RunEmbeddedAgentInternalParams = {
          config,
          agentId: "main",
          sessionId: "catalog-outcomes",
          runId: "catalog-outcomes",
          workspaceDir: state.workspaceDir,
          prompt: "Synthetic",
          timeoutMs: 1000,
          agentHarnessId: "openclaw",
        };
        return await resolveEmbeddedRunModelSetup({
          assertCurrent: () => {},
          runParams,
          ...resolveInitialEmbeddedRunModel({ ...runParams, config: runParams.config }),
          agentDir: snapshot.agentDir,
          workspaceDir: state.workspaceDir,
          globalLane: "test",
          hookRunner: undefined,
          hookContext: { sessionId: runParams.sessionId, workspaceDir: state.workspaceDir },
          onHooksResolved: () => {},
          preparedModelRuntime: snapshot,
        }).then(
          () => undefined,
          (error: unknown) => error,
        );
      });
    },
  );
}

describe("model_not_found catalog outcomes", () => {
  it("carries the configured credential path of a rejected listing and nothing else extra", async () => {
    const error = await failWithOutcomes([
      { provider: "fixture", status: "auth-rejected", requestCredentialPath: PATH },
      { provider: "fixture", profileId: "fixture:saved", status: "ready", listedModelIds: ["a"] },
      { provider: "other", status: "auth-rejected", requestCredentialPath: PATH },
    ]);

    expect(error).toBeInstanceOf(FailoverError);
    expect((error as FailoverError).reason).toBe("model_not_found");
    expect((error as FailoverError).catalogOutcomes).toEqual([
      {
        provider: "fixture",
        profileId: undefined,
        status: "auth-rejected",
        requestCredentialPath: PATH,
      },
      { provider: "fixture", profileId: "fixture:saved", status: "ready" },
    ]);
  });

  it("carries the environment variable of a ready listing", async () => {
    const error = await failWithOutcomes([
      { provider: "fixture", status: "ready", requestCredentialEnv: "FIXTURE_API_KEY" },
    ]);

    expect((error as FailoverError).catalogOutcomes).toEqual([
      {
        provider: "fixture",
        profileId: undefined,
        status: "ready",
        requestCredentialEnv: "FIXTURE_API_KEY",
      },
    ]);
  });
});
