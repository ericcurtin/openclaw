import { describe, expect, it } from "vitest";
import {
  LiveModelCatalogHttpError,
  runLiveProviderCatalog,
} from "./provider-catalog-live-outcome.internal.js";

const PATH = "models.providers.fixture.request.auth";
const run = (error: unknown, profileId?: string) =>
  runLiveProviderCatalog({
    providerId: "fixture",
    profileId,
    run: async () => {
      throw error;
    },
  });

describe("runLiveProviderCatalog request credential evidence", () => {
  it.each([401, 403])("sets the path on an HTTP %s rejection", async (status) => {
    await expect(
      run(new LiveModelCatalogHttpError("fixture", status, { requestCredentialPath: PATH })),
    ).resolves.toEqual({
      providers: {},
      outcomes: [
        {
          provider: "fixture",
          status: "auth-rejected",
          rejectionScope: "catalog",
          requestCredentialPath: PATH,
        },
      ],
    });
  });

  it("keeps the saved profile identity next to the path", async () => {
    await expect(
      run(
        new LiveModelCatalogHttpError("fixture", 401, { requestCredentialPath: PATH }),
        "fixture:saved",
      ),
    ).resolves.toMatchObject({
      outcomes: [
        { profileId: "fixture:saved", status: "auth-rejected", requestCredentialPath: PATH },
      ],
    });
  });

  it("sets nothing on a rejection that reports no path", async () => {
    const result = await run(new LiveModelCatalogHttpError("fixture", 401));
    expect(result).toEqual({
      providers: {},
      outcomes: [{ provider: "fixture", status: "auth-rejected", rejectionScope: "catalog" }],
    });
    expect(result && "outcomes" in result && result.outcomes?.[0]).not.toHaveProperty(
      "requestCredentialPath",
    );
  });

  it.each([404, 500, 503])(
    "sets nothing on an HTTP %s failure that carries a path",
    async (status) => {
      await expect(
        run(new LiveModelCatalogHttpError("fixture", status, { requestCredentialPath: PATH })),
      ).resolves.toEqual({
        providers: {},
        outcomes: [{ provider: "fixture", status: "unavailable" }],
      });
    },
  );

  it("sets nothing on a failure that is not an HTTP error", async () => {
    await expect(run(new Error("connection refused"))).resolves.toEqual({
      providers: {},
      outcomes: [{ provider: "fixture", status: "unavailable" }],
    });
  });

  it("sets the evidence the listing reported on rejected and ready outcomes", async () => {
    const evidence = () => ({ requestCredentialEnv: "FIXTURE_API_KEY" });
    await expect(
      runLiveProviderCatalog({
        providerId: "fixture",
        evidence,
        run: async () => {
          throw new LiveModelCatalogHttpError("fixture", 401);
        },
      }),
    ).resolves.toMatchObject({
      outcomes: [{ status: "auth-rejected", requestCredentialEnv: "FIXTURE_API_KEY" }],
    });
    await expect(
      runLiveProviderCatalog({
        providerId: "fixture",
        evidence,
        run: async () => ({ providers: {} }),
      }),
    ).resolves.toMatchObject({
      outcomes: [{ status: "ready", requestCredentialEnv: "FIXTURE_API_KEY" }],
    });
  });

  it("sets nothing on a ready listing", async () => {
    await expect(
      runLiveProviderCatalog({
        providerId: "fixture",
        run: async () => ({ providers: {} }),
      }),
    ).resolves.toEqual({ providers: {}, outcomes: [{ provider: "fixture", status: "ready" }] });
  });
});
