import "vite-plus/test/config";
import { defineConfig } from "vite-plus";

const sharedIgnorePatterns = [
  "dist",
  "node_modules",
  "pnpm-lock.yaml",
  "*.tsbuildinfo",
  "fixtures",
  "patches",
  "apps/mobile/.nitro",
  "apps/mobile/android",
  "apps/mobile/Modules/*/nitrogen",
];

export default defineConfig({
  test: {
    environment: "node",
    server: {
      deps: {
        inline: ["nitro-ui-renderer"],
      },
    },
    exclude: ["packages/providers/src/**/*.test.ts", "packages/lyrics-alignment/src/**/*.test.ts"],
    include: [
      "packages/*/src/**/*.test.ts",
      "apps/mobile/src/**/*.test.ts",
      "apps/web/src/**/*.test.ts",
      "scripts/**/*.test.ts",
    ],
    // Flaky tests are fixed, not retried.
    retry: 0,
    allowOnly: !process.env.CI,
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
  fmt: {
    ignorePatterns: [...sharedIgnorePatterns],
    sortPackageJson: {},
  },
  lint: {
    ignorePatterns: [...sharedIgnorePatterns, "apps/web/public/sw.js"],
    plugins: ["eslint", "oxc", "unicorn", "typescript"],
    jsPlugins: ["./oxlint-plugin-grace/index.ts"],
    categories: {
      correctness: "warn",
      suspicious: "warn",
      perf: "warn",
    },
    rules: {
      "oxc/no-accumulating-spread": "error",
      "eslint/no-control-regex": "off",
      "eslint/no-empty-pattern": "error",
      "eslint/no-new": "error",
      "eslint/no-unneeded-ternary": "error",
      "eslint/no-unsafe-optional-chaining": "error",
      "eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
      "typescript/no-extraneous-class": "error",
      "typescript/no-this-alias": "off",
      "unicorn/no-useless-spread": "error",
      "unicorn/no-useless-fallback-in-spread": "error",
      "unicorn/require-module-specifiers": "error",
      "unicorn/no-array-sort": "off",
      "unicorn/consistent-function-scoping": "off",
      "unicorn/prefer-set-has": "off",
      "unicorn/prefer-array-find": "off",
      "unicorn/no-new-array": "off",
      "unicorn/no-array-reverse": "off",
      "unicorn/prefer-string-starts-ends-with": "off",
      "eslint/no-shadow": "off",
      "eslint/no-await-in-loop": "off",
      "eslint/no-underscore-dangle": "off",
      "typescript/consistent-return": "off",
      "typescript/no-base-to-string": "off",
      "typescript/no-duplicate-type-constituents": "off",
      "typescript/no-floating-promises": "off",
      "typescript/no-redundant-type-constituents": "off",
      "typescript/no-unnecessary-type-assertion": "off",
      "typescript/no-unsafe-type-assertion": "off",
      "typescript/await-thenable": "off",
      "typescript/restrict-template-expressions": "off",
      "typescript/unbound-method": "off",
      "grace/namespace-node-imports": "error",
      "grace/no-ad-hoc-errors": "error",
      "grace/no-duplicate-type-guards": "error",
      "grace/no-em-dash-copy": "error",
      "grace/no-global-process-runtime": "error",
      "grace/no-inline-schema-compile": "error",
      "grace/no-low-value-comments": "error",
      "grace/no-manual-effect-runtime-in-tests": "error",
      "grace/no-polling-loop-in-tests": "error",
      "grace/no-real-time-wait-in-tests": "error",
      "grace/no-test-in-loop": "error",
      "grace/no-test-timeout-or-unreasoned-skip": "error",
      "grace/no-unreasoned-state-sync": "error",
      "grace/no-unscoped-has": "error",
      "grace/no-wall-clock-in-tests": "error",
      "grace/prefer-catch-tags": "error",
      "grace/prefer-effect-fn": "error",
      "grace/require-suppression-reason": "error",
    },
    overrides: [
      {
        files: ["packages/contracts/src/**/*.ts", "packages/client-runtime/src/**/*.ts"],
        rules: {
          "grace/no-hermes-unsupported-apis": "error",
        },
      },
      {
        files: ["apps/web/src/**/*.{ts,tsx}"],
        rules: {
          "grace/no-manual-memo": "error",
          "grace/no-hookless-use-function": "error",
        },
      },
      {
        files: ["**/*.{test,spec,testkit}.{ts,tsx}", "**/{test,tests,testkit,testing,fixtures}/**"],
        rules: { "grace/prefer-effect-fn": "off" },
      },
      {
        files: ["packages/providers/src/**/*.ts"],
        rules: {
          "grace/no-ad-hoc-errors": "off",
          "grace/no-duplicate-type-guards": "off",
        },
      },
      {
        files: ["scripts/**/*.ts"],
        rules: {
          "grace/no-ad-hoc-errors": "off",
          "grace/no-global-process-runtime": "off",
          "grace/prefer-effect-fn": "off",
        },
      },
    ],
  },
});
