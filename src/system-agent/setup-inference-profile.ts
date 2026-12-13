import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { loadAuthProfileStoreForRuntimeAsync } from "../agents/auth-profiles/store-runtime.js";
import type { FailoverError } from "../agents/failover/error.js";
import { resolveProviderIdForAuth } from "../agents/provider-auth-aliases.js";
import { buildAgentRuntimeAuthPlan } from "../agents/runtime-plan/auth.js";
import type { SystemAgentConfiguredRoute } from "./inference-route.js";

export async function resolveSetupInferenceProfileError(
  route: SystemAgentConfiguredRoute,
  workspaceDir: string,
): Promise<string | undefined> {
  const profileId = route.authProfileId?.trim();
  if (!profileId) {
    return undefined;
  }
  const store = await loadAuthProfileStoreForRuntimeAsync(route.agentDir, {
    readOnly: true,
    allowKeychainPrompt: false,
    config: route.runConfig,
    externalCliProviderIds: [route.provider],
  });
  const credential = store.profiles[profileId];
  if (!credential) {
    return `No credentials found for the configured setup profile "${profileId}".`;
  }
  if (route.runner === "embedded") {
    const authPlan = buildAgentRuntimeAuthPlan({
      provider: route.provider,
      authProfileProvider: credential.provider,
      authProfileMode: credential.type,
      sessionAuthProfileId: profileId,
      config: route.runConfig,
      workspaceDir,
      harnessId: route.agentHarnessRuntimeOverride,
      harnessRuntime: route.agentHarnessRuntimeOverride,
      allowHarnessAuthProfileForwarding: true,
    });
    if (authPlan.forwardedAuthProfileId === profileId) {
      return undefined;
    }
  } else {
    const aliasContext = { config: route.runConfig, workspaceDir };
    try {
      if (
        resolveProviderIdForAuth(route.provider, aliasContext) ===
        resolveProviderIdForAuth(credential.provider, { ...aliasContext, storedCredential: true })
      ) {
        return undefined;
      }
    } catch {
      return `Could not verify that configured setup profile "${profileId}" belongs to the selected ${route.provider} inference route.`;
    }
  }
  return `Configured setup profile "${profileId}" belongs to ${credential.provider}, not the selected ${route.provider} inference route.`;
}

export function resolveSetupInferenceListingCredentialError(
  route: SystemAgentConfiguredRoute,
  outcomes: NonNullable<FailoverError["catalogOutcomes"]>,
): string | undefined {
  if (!route.authProfileId || route.runner !== "embedded") {
    return undefined;
  }
  const provider = normalizeProviderId(route.provider);
  const providerWide = outcomes.filter(
    (outcome) =>
      outcome.profileId === undefined &&
      normalizeProviderId(outcome.provider) === provider &&
      outcome.status !== "unavailable",
  );
  const path = providerWide.find(
    (outcome) => outcome.status === "auth-rejected" && outcome.requestCredentialPath,
  )?.requestCredentialPath;
  if (path) {
    return `OpenClaw listed ${route.provider} models with the request authentication configured at ${path}, and the provider did not accept it. Fix that setting and try again.`;
  }
  const envVar = providerWide.find((outcome) => outcome.requestCredentialEnv)?.requestCredentialEnv;
  if (!envVar) {
    return undefined;
  }
  return `OpenClaw lists ${route.provider} models with the key from ${envVar} before any saved key, and that key could not list ${route.provider}/${route.model}. Remove or fix ${envVar} in the Gateway's environment and restart the Gateway.`;
}
