// @effect-diagnostics nodeBuiltinImport:off -- bin entrypoint dispatches grace CLI commands and loads heavy runtime modules on demand.
import { CLI_USAGE } from "./cli/usage.ts";
import { DEFAULT_VERSION } from "./version.ts";

const internalSubcommand = process.argv[2];
if (internalSubcommand === "_acquisition") {
  void import("./acquisition/AcquisitionServer.ts").then((mod) => {
    mod.startAcquisitionServer();
  });
} else if (internalSubcommand === "_importer") {
  void import("./acquisition/LibraryImporter.ts").then((mod) => {
    mod.startLibraryImporter();
  });
} else if (internalSubcommand === "_align-worker") {
  void import("@grace/lyrics-alignment/worker").then((mod) => {
    mod.startAlignmentWorker();
  });
} else if (
  internalSubcommand === "--version" ||
  internalSubcommand === "-v" ||
  internalSubcommand === "version"
) {
  process.stdout.write(`grace ${process.env.GRACE_VERSION ?? DEFAULT_VERSION}\n`);
} else if (
  internalSubcommand === "help" ||
  internalSubcommand === "--help" ||
  internalSubcommand === "-h"
) {
  process.stdout.write(`${CLI_USAGE}\n`);
} else {
  void runMainCli().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}

async function runMainCli(): Promise<void> {
  const args = await import("./cli/args.ts");
  let cliCommand: import("./cli/args.ts").CliCommand;
  try {
    cliCommand = args.parseCliArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n\n${CLI_USAGE}\n`,
    );
    process.exit(2);
  }

  if (cliCommand._tag === "Help") {
    process.stdout.write(`${CLI_USAGE}\n`);
  } else if (cliCommand._tag === "Version") {
    process.stdout.write(`grace ${process.env.GRACE_VERSION ?? DEFAULT_VERSION}\n`);
  } else if (cliCommand._tag === "Serve") {
    const { runServe } = await import("./cli/ServeRunner.ts");
    runServe(cliCommand);
  } else if (cliCommand._tag === "Relay") {
    const { runRelay } = await import("./cli/ServeRunner.ts");
    runRelay(cliCommand);
  } else if (cliCommand._tag === "Service") {
    const { runServiceCommand } = await import("./cli/ServiceCommand.ts");
    runServiceCommand(cliCommand);
  } else if (cliCommand._tag === "Up") {
    const { runUp } = await import("./cli/NodeCommands.ts");
    runUp(cliCommand);
  } else if (cliCommand._tag === "Connect") {
    const { runConnect } = await import("./cli/NodeCommands.ts");
    runConnect(cliCommand);
  } else if (cliCommand._tag === "ConnectStatus") {
    const { runConnectStatus } = await import("./cli/NodeCommands.ts");
    runConnectStatus(cliCommand);
  } else if (cliCommand._tag === "ConnectUnlink") {
    const { runConnectUnlink } = await import("./cli/NodeCommands.ts");
    runConnectUnlink(cliCommand);
  } else if (cliCommand._tag === "Status") {
    const { runStatus } = await import("./cli/NodeCommands.ts");
    runStatus(cliCommand);
  } else {
    const { runAdminCommand } = await import("./cli/AdminCommand.ts");
    runAdminCommand(cliCommand);
  }
}
