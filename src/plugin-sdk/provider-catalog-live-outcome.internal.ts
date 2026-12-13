import type { ProviderCatalogOutcome, ProviderCatalogResult } from "../plugins/types.js";

type CredentialEvidence = Pick<
  ProviderCatalogOutcome,
  "requestCredentialPath" | "requestCredentialEnv"
>;

function pickCredentialEvidence(source?: CredentialEvidence): CredentialEvidence {
  return {
    ...(source?.requestCredentialPath
      ? { requestCredentialPath: source.requestCredentialPath }
      : {}),
    ...(source?.requestCredentialEnv ? { requestCredentialEnv: source.requestCredentialEnv } : {}),
  };
}

export class LiveModelCatalogHttpError extends Error {
  readonly status: number;
  readonly evidence: CredentialEvidence;

  constructor(providerId: string, status: number, evidence?: CredentialEvidence) {
    super(`${providerId} model discovery failed: HTTP ${status}`);
    this.name = "LiveModelCatalogHttpError";
    this.status = status;
    this.evidence = pickCredentialEvidence(evidence);
  }
}

export async function runLiveProviderCatalog(params: {
  providerId: string;
  profileId?: string;
  run: () => Promise<ProviderCatalogResult>;
  evidence?: () => CredentialEvidence;
}): Promise<ProviderCatalogResult> {
  const identity = {
    provider: params.providerId,
    ...(params.profileId ? { profileId: params.profileId } : {}),
  };
  try {
    const result = await params.run();
    if (
      !result ||
      result.outcomes?.some(
        (outcome) =>
          outcome.provider === identity.provider && outcome.profileId === params.profileId,
      )
    ) {
      return result;
    }
    return {
      ...result,
      outcomes: [
        ...(result.outcomes ?? []),
        { ...identity, status: "ready", ...pickCredentialEvidence(params.evidence?.()) },
      ],
    };
  } catch (error) {
    const rejected =
      error instanceof LiveModelCatalogHttpError && (error.status === 401 || error.status === 403);
    const outcome: ProviderCatalogOutcome = rejected
      ? {
          ...identity,
          status: "auth-rejected",
          rejectionScope: "catalog",
          ...pickCredentialEvidence({ ...error.evidence, ...params.evidence?.() }),
        }
      : { ...identity, status: "unavailable" };
    return { providers: {}, outcomes: [outcome] };
  }
}
