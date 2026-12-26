// @effect-diagnostics nodeBuiltinImport:off -- User and token administration loads the CLI layer on demand.
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as Effect from "effect/Effect";

import { runCliCommand } from "../cli.ts";
import type { CliCommand } from "./args.ts";
import { makeCliLayer } from "./NodeRuntime.ts";

export const runAdminCommand = (
  command: Extract<CliCommand, { readonly _tag: "Pair" | "Approve" | "TokenCreate" }>,
): void => {
  runCliCommand(command).pipe(
    Effect.tap((result) =>
      Effect.sync(() => {
        process.stdout.write(`${result.output}\n`);
      }),
    ),
    Effect.provide(makeCliLayer(command.dataDir)),
    BunRuntime.runMain,
  );
};
