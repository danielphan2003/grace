import { describe, expect, it } from "@effect/vitest";

import { buildChangePlan, resolveAffectedPackages } from "./check-changed.ts";

describe("scripts/check-changed", () => {
  it("propagates reverse dependents when shared contracts change", () => {
    const affected = resolveAffectedPackages(new Set(["@grace/contracts"]));
    expect(affected).toEqual([
      "@grace/client-runtime",
      "@grace/contracts",
      "@grace/domain",
      "@grace/mobile",
      "@grace/server",
      "@grace/web",
    ]);
  });

  it("narrows typecheck and test targets for isolated server edits", () => {
    const plan = buildChangePlan(["apps/server/src/library/LibraryStore.ts"]);
    expect(plan.fullRun).toBe(false);
    expect(plan.fmtFiles).toEqual(["apps/server/src/library/LibraryStore.ts"]);
    expect(plan.lintFiles).toEqual(["apps/server/src/library/LibraryStore.ts"]);
    expect(plan.typecheckPackages).toEqual(["@grace/server"]);
    expect(plan.testTargets).toEqual(["apps/server/src"]);
  });

  it("checks providers and their server consumer together", () => {
    const plan = buildChangePlan(["packages/providers/src/YoutubeProvider.ts"]);
    expect(plan.typecheckPackages).toEqual(["@grace/providers", "@grace/server"]);
    expect(plan.testTargets).toEqual(["apps/server/src", "packages/providers/src"]);
  });

  it("falls back to full check when shared lint rules or root config change", () => {
    expect(buildChangePlan(["vite.config.ts"]).fullRun).toBe(true);
    expect(buildChangePlan(["oxlint-plugin-grace/rules/no-em-dash-copy.ts"]).fullRun).toBe(true);
  });
});
