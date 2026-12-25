import { decodeProviderSettingsResponse } from "@grace/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HttpRouter from "effect/http/HttpRouter";

import * as ServerConfig from "../config/ServerConfig.ts";
import { makeTestHttpLayer, makeTestServicesLayer } from "../testing/app.testkit.ts";
import { describe, expect, it } from "../testing/effectTest.ts";
import * as LibraryStore from "./LibraryStore.ts";
import * as ProviderSettings from "./ProviderSettings.ts";

describe("@grace/server/library/ProviderSettings", () => {
  it.effect(
    "stores provider environment variables, encrypts secrets, and reflects ready health",
    () =>
      Effect.gen(function* () {
        const layer = makeTestServicesLayer();
        yield* Effect.gen(function* () {
          const config = yield* ServerConfig.ServerConfig;
          const store = yield* LibraryStore.LibraryStore;

          const initial = yield* ProviderSettings.listProviderSettings(config, store, ":memory:");
          const acrcloud = initial.providers.find((provider) => provider.id === "acrcloud");
          expect(acrcloud?.health.state).toBe("disabled");

          const updated = yield* ProviderSettings.updateProviderEnvironment(
            "acrcloud",
            {
              environment: [
                { name: "GRACE_ACRCLOUD_HOST", value: "identify-ap-southeast-1.acrcloud.com" },
                { name: "GRACE_ACRCLOUD_ACCESS_KEY", value: "test-access-key" },
                { name: "GRACE_ACRCLOUD_ACCESS_SECRET", value: "test-access-secret" },
              ],
            },
            config,
            store,
            ":memory:",
          );
          const saved = updated.providers.find((provider) => provider.id === "acrcloud");
          expect(saved?.health.state).toBe("ready");
          expect(
            saved?.environment.map((variable) => [
              variable.name,
              variable.configured,
              variable.source,
            ]),
          ).toEqual([
            ["GRACE_ACRCLOUD_HOST", true, "stored"],
            ["GRACE_ACRCLOUD_ACCESS_KEY", true, "stored"],
            ["GRACE_ACRCLOUD_ACCESS_SECRET", true, "stored"],
          ]);
          expect(saved?.environment[0]?.value).toBe("identify-ap-southeast-1.acrcloud.com");
          expect(saved?.environment[1]?.value).toBe("");
          expect(saved?.environment[2]?.value).toBe("");

          const rows = yield* store.listProviderEnvironment();
          expect(rows.map((row) => row.providerId)).toEqual(["acrcloud", "acrcloud", "acrcloud"]);
          expect(rows.some((row) => row.value === "test-access-secret")).toBe(false);
          expect(rows.some((row) => row.value.startsWith("v1."))).toBe(true);

          const preserved = yield* ProviderSettings.updateProviderEnvironment(
            "acrcloud",
            {
              environment: [
                { name: "GRACE_ACRCLOUD_HOST", value: "identify-us-west-2.acrcloud.com" },
              ],
            },
            config,
            store,
            ":memory:",
          );
          const preservedProvider = preserved.providers.find(
            (provider) => provider.id === "acrcloud",
          );
          expect(preservedProvider?.health.state).toBe("ready");
          expect(preservedProvider?.environment[0]?.value).toBe("identify-us-west-2.acrcloud.com");
          expect(preservedProvider?.environment[1]?.configured).toBe(true);

          const removed = yield* ProviderSettings.updateProviderEnvironment(
            "acrcloud",
            {
              environment: [],
              remove: ["GRACE_ACRCLOUD_ACCESS_SECRET"],
            },
            config,
            store,
            ":memory:",
          );
          expect(
            removed.providers.find((provider) => provider.id === "acrcloud")?.health.state,
          ).toBe("disabled");
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("gates provider settings API to admins and redacts secrets over HTTP", () =>
    Effect.acquireUseRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(
          makeTestHttpLayer({ trustProxyAuth: true, devUser: Option.none() }),
        ),
      ),
      (webHandler) =>
        Effect.gen(function* () {
          const anon = yield* Effect.promise(() =>
            webHandler.handler(new Request("http://grace.local/api/providers")),
          );
          expect(anon.status).toBe(401);

          const member = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://grace.local/api/providers", {
                headers: { "remote-user": "katt", "remote-groups": "music" },
              }),
            ),
          );
          expect(member.status).toBe(403);

          const adminHeaders = {
            "remote-user": "danie",
            "remote-groups": "admins",
            "content-type": "application/json",
          };
          const updated = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://grace.local/api/providers/acrcloud/environment", {
                method: "PUT",
                headers: adminHeaders,
                body: JSON.stringify({
                  environment: [
                    { name: "GRACE_ACRCLOUD_HOST", value: "identify-ap-southeast-1.acrcloud.com" },
                    { name: "GRACE_ACRCLOUD_ACCESS_KEY", value: "http-key" },
                    { name: "GRACE_ACRCLOUD_ACCESS_SECRET", value: "http-secret" },
                  ],
                }),
              }),
            ),
          );
          expect(updated.status).toBe(200);
          const payload = yield* decodeProviderSettingsResponse(
            yield* Effect.promise(() => updated.json()),
          );
          const acrcloud = payload.providers.find((provider) => provider.id === "acrcloud");
          expect(acrcloud?.health.state).toBe("ready");
          expect(acrcloud?.environment[1]?.configured).toBe(true);
          expect(acrcloud?.environment[1]?.value).toBe("");
          expect(JSON.stringify(payload)).not.toContain("http-secret");

          const listed = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://grace.local/api/providers", { headers: adminHeaders }),
            ),
          );
          expect(listed.status).toBe(200);
        }),
      (webHandler) => Effect.promise(() => webHandler.dispose()),
    ),
  );
});
