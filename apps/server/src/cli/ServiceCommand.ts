// @effect-diagnostics nodeBuiltinImport:off -- Service command manages the host user service without loading the server runtime.
import { formatServiceStatusOutput, type CliCommand } from "./args.ts";
import { hostPlatform } from "./hostPlatform.ts";
import * as NodeConfig from "./NodeConfig.ts";
import * as ServiceManager from "./ServiceManager.ts";

export const runServiceCommand = (
  cliCommand: Extract<CliCommand, { readonly _tag: "Service" }>,
): void => {
  const dataDir = cliCommand.dataDir ?? NodeConfig.defaultGraceDataDir();
  const serviceOptions: ServiceManager.ServiceManagerOptions = {
    dataDir,
    platform: hostPlatform,
  };
  try {
    let status: ServiceManager.ServiceStatus;
    switch (cliCommand.action) {
      case "install": {
        if (NodeConfig.loadNodeConfig(dataDir) === undefined) {
          NodeConfig.saveNodeConfig(dataDir, NodeConfig.defaultNodeConfig());
        }
        status = ServiceManager.installService(serviceOptions);
        break;
      }
      case "uninstall":
        status = ServiceManager.uninstallService(serviceOptions);
        break;
      case "start":
        status = ServiceManager.startService(serviceOptions);
        break;
      case "stop":
        status = ServiceManager.stopService(serviceOptions);
        break;
      case "restart":
        status = ServiceManager.restartService(serviceOptions);
        break;
      case "status":
        status = ServiceManager.getServiceStatus(serviceOptions);
        break;
    }
    process.stdout.write(`${formatServiceStatusOutput(status, dataDir)}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
};
