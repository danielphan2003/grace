// @effect-diagnostics nodeBuiltinImport:off -- manages user-scoped systemd (Linux) and launchd (macOS) background services for the grace CLI.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const SYSTEMD_SERVICE_NAME = "grace.service";
const LAUNCHD_LABEL = "me.c137.grace";

export type ServicePlatform = "linux" | "darwin";

export interface ExecResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type ServiceCommandRunner = (command: string, args: ReadonlyArray<string>) => ExecResult;

export interface ServiceManagerOptions {
  readonly dataDir: string;
  readonly platform: NodeJS.Platform;
  readonly binPath?: string;
  readonly homeDir?: string;
  readonly xdgConfigHome?: string;
  readonly uid?: number;
  readonly run?: ServiceCommandRunner;
}

export interface ServiceStatus {
  readonly supported: boolean;
  readonly platform: string;
  readonly serviceName: string;
  readonly unitPath: string;
  readonly installed: boolean;
  readonly active: boolean;
  readonly enabled: boolean;
  readonly detail: string;
}

const defaultRunner: ServiceCommandRunner = (command, args) => {
  const res = NodeChildProcess.spawnSync(command, [...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    status: res.status ?? 1,
    stdout: typeof res.stdout === "string" ? res.stdout : "",
    stderr:
      typeof res.stderr === "string"
        ? res.stderr
        : res.error instanceof Error
          ? res.error.message
          : "",
  };
};

const quoteSystemdArg = (value: string): string => {
  const escaped = value.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"').replace(/%/gu, "%%");
  return `"${escaped}"`;
};

const escapeXml = (value: string): string =>
  value
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&apos;");

const resolveGraceBinaryPath = (
  argv0 = process.execPath,
  argv1 = process.argv[1],
): ReadonlyArray<string> => {
  const base = NodePath.basename(argv0);
  if (base === "bun" && typeof argv1 === "string" && argv1.length > 0 && NodeFS.existsSync(argv1)) {
    return [NodePath.resolve(argv0), NodePath.resolve(argv1)];
  }
  return [NodePath.resolve(argv0)];
};

const resolveUnitPath = (options: ServiceManagerOptions): string => {
  const platform = options.platform;
  const homeDir = options.homeDir ?? NodeOS.homedir();
  if (platform === "darwin") {
    return NodePath.join(homeDir, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
  }
  const configRoot =
    options.xdgConfigHome && options.xdgConfigHome.trim().length > 0
      ? options.xdgConfigHome.trim()
      : NodePath.join(homeDir, ".config");
  return NodePath.join(configRoot, "systemd", "user", SYSTEMD_SERVICE_NAME);
};

const renderSystemdUnit = (input: {
  readonly execArgs: ReadonlyArray<string>;
  readonly dataDir: string;
}): string => {
  const fullArgs = [...input.execArgs, "serve", "--data-dir", input.dataDir];
  const execStart = fullArgs.map(quoteSystemdArg).join(" ");
  return [
    "[Unit]",
    "Description=Grace music server",
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${execStart}`,
    "Restart=on-failure",
    "RestartSec=3",
    "NoNewPrivileges=true",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
};

const renderLaunchdPlist = (input: {
  readonly execArgs: ReadonlyArray<string>;
  readonly dataDir: string;
  readonly logPath: string;
}): string => {
  const fullArgs = [...input.execArgs, "serve", "--data-dir", input.dataDir];
  const programArgsXml = fullArgs.map((arg) => `    <string>${escapeXml(arg)}</string>`).join("\n");
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${LAUNCHD_LABEL}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    programArgsXml,
    "  </array>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <true/>",
    "  <key>StandardOutPath</key>",
    `  <string>${escapeXml(input.logPath)}</string>`,
    "  <key>StandardErrorPath</key>",
    `  <string>${escapeXml(input.logPath)}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
};

const assertPlatform = (platform: NodeJS.Platform): ServicePlatform => {
  if (platform === "linux" || platform === "darwin") return platform;
  throw new Error(
    `Background service management is supported on Linux (systemd) and macOS (launchd); current platform is "${platform}".`,
  );
};

const runChecked = (
  runner: ServiceCommandRunner,
  command: string,
  args: ReadonlyArray<string>,
): ExecResult => {
  const result = runner(command, args);
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout).trim();
    throw new Error(
      `Command failed (${command} ${args.join(" ")})${detail.length > 0 ? `: ${detail}` : ""}`,
    );
  }
  return result;
};

const resolveExecArgs = (options: ServiceManagerOptions): ReadonlyArray<string> =>
  options.binPath && options.binPath.trim().length > 0
    ? [NodePath.resolve(options.binPath.trim())]
    : resolveGraceBinaryPath();

const resolveLaunchdDomain = (options: ServiceManagerOptions): string => {
  if (options.uid !== undefined) return `gui/${options.uid}`;
  if (typeof process.getuid !== "function") {
    throw new Error("Cannot resolve launchd domain: current user ID is unavailable.");
  }
  return `gui/${process.getuid()}`;
};

const runLifecycleCommand = (
  options: ServiceManagerOptions,
  linuxAction: "start" | "stop" | "restart",
  darwinCommand: (domain: string, unitPath: string) => readonly [string, ReadonlyArray<string>],
  missingMessage: (unitPath: string) => string,
): ServiceStatus => {
  const platform = assertPlatform(options.platform);
  const runner = options.run ?? defaultRunner;
  const unitPath = resolveUnitPath(options);
  if (!NodeFS.existsSync(unitPath)) {
    throw new Error(missingMessage(unitPath));
  }
  if (platform === "linux") {
    runChecked(runner, "systemctl", ["--user", linuxAction, SYSTEMD_SERVICE_NAME]);
  } else {
    const domain = resolveLaunchdDomain(options);
    const [command, args] = darwinCommand(domain, unitPath);
    runChecked(runner, command, args);
  }
  return getServiceStatus(options);
};

export const installService = (options: ServiceManagerOptions): ServiceStatus => {
  const platform = assertPlatform(options.platform);
  const runner = options.run ?? defaultRunner;
  const unitPath = resolveUnitPath(options);
  const execArgs = resolveExecArgs(options);

  NodeFS.mkdirSync(NodePath.dirname(unitPath), { recursive: true });
  NodeFS.mkdirSync(options.dataDir, { recursive: true, mode: 0o700 });

  if (platform === "linux") {
    NodeFS.writeFileSync(
      unitPath,
      renderSystemdUnit({ execArgs, dataDir: options.dataDir }),
      "utf8",
    );
    runChecked(runner, "systemctl", ["--user", "daemon-reload"]);
    runChecked(runner, "systemctl", ["--user", "enable", SYSTEMD_SERVICE_NAME]);
    runChecked(runner, "systemctl", ["--user", "restart", SYSTEMD_SERVICE_NAME]);
  } else {
    const logPath = NodePath.join(options.dataDir, "grace.log");
    NodeFS.writeFileSync(
      unitPath,
      renderLaunchdPlist({ execArgs, dataDir: options.dataDir, logPath }),
      "utf8",
    );
    const domain = resolveLaunchdDomain(options);
    runner("launchctl", ["bootout", domain, unitPath]);
    runChecked(runner, "launchctl", ["bootstrap", domain, unitPath]);
    runChecked(runner, "launchctl", ["kickstart", "-k", `${domain}/${LAUNCHD_LABEL}`]);
  }

  return getServiceStatus(options);
};

export const uninstallService = (options: ServiceManagerOptions): ServiceStatus => {
  const platform = assertPlatform(options.platform);
  const runner = options.run ?? defaultRunner;
  const unitPath = resolveUnitPath(options);

  if (platform === "linux") {
    runner("systemctl", ["--user", "disable", "--now", SYSTEMD_SERVICE_NAME]);
    if (NodeFS.existsSync(unitPath)) {
      NodeFS.rmSync(unitPath, { force: true });
    }
    runner("systemctl", ["--user", "daemon-reload"]);
  } else {
    const domain = resolveLaunchdDomain(options);
    runner("launchctl", ["bootout", domain, unitPath]);
    if (NodeFS.existsSync(unitPath)) {
      NodeFS.rmSync(unitPath, { force: true });
    }
  }

  return getServiceStatus(options);
};

export const startService = (options: ServiceManagerOptions): ServiceStatus =>
  runLifecycleCommand(
    options,
    "start",
    (domain) => ["launchctl", ["kickstart", `${domain}/${LAUNCHD_LABEL}`]],
    (unitPath) => `Grace service is not installed (${unitPath}). Run "grace service install".`,
  );

export const stopService = (options: ServiceManagerOptions): ServiceStatus =>
  runLifecycleCommand(
    options,
    "stop",
    (domain, unitPath) => ["launchctl", ["bootout", domain, unitPath]],
    (unitPath) => `Grace service is not installed (${unitPath}).`,
  );

export const restartService = (options: ServiceManagerOptions): ServiceStatus =>
  runLifecycleCommand(
    options,
    "restart",
    (domain) => ["launchctl", ["kickstart", "-k", `${domain}/${LAUNCHD_LABEL}`]],
    (unitPath) => `Grace service is not installed (${unitPath}). Run "grace service install".`,
  );

export const getServiceStatus = (options: ServiceManagerOptions): ServiceStatus => {
  const platform = options.platform;
  const unitPath = resolveUnitPath(options);
  const serviceName = platform === "darwin" ? LAUNCHD_LABEL : SYSTEMD_SERVICE_NAME;
  const installed = NodeFS.existsSync(unitPath);
  if (platform !== "linux" && platform !== "darwin") {
    return {
      supported: false,
      platform,
      serviceName,
      unitPath,
      installed: false,
      active: false,
      enabled: false,
      detail: `unsupported platform (${platform})`,
    };
  }
  if (!installed) {
    return {
      supported: true,
      platform,
      serviceName,
      unitPath,
      installed: false,
      active: false,
      enabled: false,
      detail: "not installed",
    };
  }
  const runner = options.run ?? defaultRunner;
  if (platform === "linux") {
    const activeRes = runner("systemctl", ["--user", "is-active", SYSTEMD_SERVICE_NAME]);
    const enabledRes = runner("systemctl", ["--user", "is-enabled", SYSTEMD_SERVICE_NAME]);
    const activeState = activeRes.stdout.trim() || (activeRes.status === 0 ? "active" : "inactive");
    const enabledState =
      enabledRes.stdout.trim() || (enabledRes.status === 0 ? "enabled" : "disabled");
    return {
      supported: true,
      platform,
      serviceName,
      unitPath,
      installed: true,
      active: activeRes.status === 0 && activeState === "active",
      enabled: enabledRes.status === 0 && enabledState === "enabled",
      detail: `${activeState} (${enabledState})`,
    };
  }
  const domain = resolveLaunchdDomain(options);
  const printRes = runner("launchctl", ["print", `${domain}/${LAUNCHD_LABEL}`]);
  const active = printRes.status === 0 && printRes.stdout.includes("state = running");
  return {
    supported: true,
    platform,
    serviceName,
    unitPath,
    installed: true,
    active,
    enabled: true,
    detail: active ? "running" : printRes.status === 0 ? "loaded (stopped)" : "not loaded",
  };
};
