// @effect-diagnostics nodeBuiltinImport:off -- tests CLI config persistence, systemd/launchd service rendering, and relay status probing.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import * as Cli from "../cli.ts";
import * as RelayNodeClient from "../relay/RelayNodeClient.ts";
import * as NodeConfig from "./NodeConfig.ts";
import * as ServiceManager from "./ServiceManager.ts";

const withTempDir = <A>(prefix: string, fn: (tmpDir: string) => A): A => {
  const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  try {
    return fn(tmpDir);
  } finally {
    NodeFS.rmSync(tmpDir, { recursive: true, force: true });
  }
};

describe("grace CLI, NodeConfig, and ServiceManager", () => {
  it("parses grace serve, up, service, connect, status, and auth commands", () => {
    expect(Cli.parseCliArgs([])).toEqual({ _tag: "Serve", hasExplicitOptions: false });
    expect(Cli.parseCliArgs(["serve"])).toEqual({ _tag: "Serve", hasExplicitOptions: false });
    expect(Cli.parseCliArgs(["--version"])).toEqual({ _tag: "Version" });
    expect(Cli.parseCliArgs(["-h"])).toEqual({ _tag: "Help" });

    const up = Cli.parseCliArgs([
      "up",
      "--music-dir",
      "/music",
      "--data-dir",
      "/var/grace",
      "--name",
      "Studio",
      "--lan",
      "--port",
      "3990",
      "--connect",
    ]);
    expect(up).toEqual({
      _tag: "Up",
      musicDir: "/music",
      dataDir: "/var/grace",
      name: "Studio",
      lan: true,
      port: 3990,
      connect: true,
    });

    if (up._tag !== "Up") throw new Error("Expected Up");
    const merged = Cli.mergeNodeConfig(undefined, up);
    expect(merged.host).toBe("0.0.0.0");
    expect(merged.port).toBe(3990);
    expect(merged.relayUrl).toBe(NodeConfig.DEFAULT_RELAY_URL);
    expect(merged.environmentKind).toBe("desktop");

    expect(Cli.parseCliArgs(["service", "install", "--data-dir", "/var/grace"])).toEqual({
      _tag: "Service",
      action: "install",
      dataDir: "/var/grace",
    });
    expect(Cli.parseCliArgs(["service", "restart"])).toEqual({
      _tag: "Service",
      action: "restart",
      dataDir: undefined,
    });
    expect(Cli.parseCliArgs(["service", "uninstall"])).toEqual({
      _tag: "Service",
      action: "uninstall",
      dataDir: undefined,
    });
    expect(Cli.parseCliArgs(["service", "status"])).toEqual({
      _tag: "Service",
      action: "status",
      dataDir: undefined,
    });

    expect(Cli.parseCliArgs(["connect"])).toEqual({
      _tag: "Connect",
      relayUrl: NodeConfig.DEFAULT_RELAY_URL,
      dataDir: undefined,
      webOrigin: undefined,
      username: undefined,
      role: undefined,
    });
    expect(
      Cli.parseCliArgs(["connect", "https://relay.example.com/", "--data-dir", "/var/grace"]),
    ).toEqual({
      _tag: "Connect",
      relayUrl: "https://relay.example.com",
      dataDir: "/var/grace",
      webOrigin: undefined,
      username: undefined,
      role: undefined,
    });
    expect(Cli.parseCliArgs(["connect", "status"])).toEqual({
      _tag: "ConnectStatus",
      dataDir: undefined,
    });
    expect(Cli.parseCliArgs(["connect", "unlink", "--data-dir", "/var/grace"])).toEqual({
      _tag: "ConnectUnlink",
      dataDir: "/var/grace",
    });
    expect(Cli.parseCliArgs(["status", "--data-dir", "/var/grace"])).toEqual({
      _tag: "Status",
      dataDir: "/var/grace",
    });
    expect(Cli.parseCliArgs(["approve", "ABC123"])).toMatchObject({
      _tag: "Approve",
      code: "ABC123",
    });
    expect(() => Cli.parseCliArgs(["service", "bogus"])).toThrow(/Unknown service subcommand/u);
    expect(() => Cli.parseCliArgs(["approve"])).toThrow(/Usage: grace approve <CODE>/u);
  });

  test("parses version, help, token, pair, and relay variants and rejects invalid input", () => {
    expect(Cli.parseCliArgs(["version"])).toEqual({ _tag: "Version" });
    expect(Cli.parseCliArgs(["-v"])).toEqual({ _tag: "Version" });
    expect(Cli.parseCliArgs(["help"])).toEqual({ _tag: "Help" });
    expect(Cli.parseCliArgs(["--help"])).toEqual({ _tag: "Help" });
    expect(Cli.parseCliArgs(["serve", "-h"])).toEqual({ _tag: "Help" });
    expect(Cli.parseCliArgs(["token", "create", "--help"])).toEqual({ _tag: "Help" });

    expect(
      Cli.parseCliArgs([
        "token",
        "create",
        "--data-dir",
        "/var/grace",
        "--user",
        "alice",
        "--name",
        "Alice",
        "--role",
        "member",
        "--label",
        "Laptop",
      ]),
    ).toEqual({
      _tag: "TokenCreate",
      dataDir: "/var/grace",
      username: "alice",
      displayName: "Alice",
      role: "member",
      label: "Laptop",
    });

    expect(
      Cli.parseCliArgs([
        "pair",
        "--data-dir",
        "/var/grace",
        "--user",
        "alice",
        "--origin",
        "https://grace.example.com/",
      ]),
    ).toEqual({
      _tag: "Pair",
      dataDir: "/var/grace",
      username: "alice",
      displayName: "alice",
      role: "admin",
      origin: "https://grace.example.com",
    });

    expect(Cli.parseCliArgs(["relay", "--host", "0.0.0.0", "--port", "4000"])).toEqual({
      _tag: "Relay",
      host: "0.0.0.0",
      port: 4000,
    });

    expect(() => Cli.parseCliArgs(["bogus"])).toThrow(/Unknown command: bogus/u);
    expect(() => Cli.parseCliArgs(["--nope"])).toThrow(/Unknown option for serve: --nope/u);
    expect(() => Cli.parseCliArgs(["serve", "--port"])).toThrow(/Missing value for --port/u);
    expect(() => Cli.parseCliArgs(["serve", "--port", "70000"])).toThrow(/Invalid --port/u);
    expect(() => Cli.parseCliArgs(["serve", "--role", "owner"])).toThrow(/Invalid --role/u);
    expect(() => Cli.parseCliArgs(["serve", "--relay", "ftp://bad"])).toThrow(/Invalid --relay/u);
    expect(() => Cli.parseCliArgs(["connect", "--bogus"])).toThrow(
      /Unknown option for connect: --bogus/u,
    );
    expect(() => Cli.parseCliArgs(["token", "delete"])).toThrow(/Unknown token subcommand/u);
  });

  it("persists NodeConfig with 0700 dir and 0600 file permissions", () => {
    withTempDir("grace-node-cfg-", (tmpDir) => {
      const dataDir = NodePath.join(tmpDir, "state");
      const cfg = NodeConfig.defaultNodeConfig({
        musicDir: "/music/lossless",
        name: "Desk",
        host: "0.0.0.0",
        port: 3910,
        relayUrl: "https://grace.c-137.me/",
      });
      const savedPath = NodeConfig.saveNodeConfig(dataDir, cfg);
      expect(NodeFS.statSync(dataDir).mode & 0o777).toBe(0o700);
      expect(NodeFS.statSync(savedPath).mode & 0o777).toBe(0o600);

      const loaded = NodeConfig.loadNodeConfig(dataDir);
      expect(loaded).toEqual({
        ...cfg,
        relayUrl: "https://grace.c-137.me",
      });
    });
  });

  it("manages Linux systemd user unit lifecycle cleanly", () => {
    withTempDir("grace-svc-linux-", (tmpDir) => {
      const dataDir = NodePath.join(tmpDir, "data dir 100%");
      const xdgConfigHome = NodePath.join(tmpDir, "xdg");
      const calls: Array<string> = [];
      let active = false;
      let enabled = false;

      const run: ServiceManager.ServiceCommandRunner = (command, args) => {
        calls.push(`${command} ${args.join(" ")}`);
        if (args.includes("enable")) enabled = true;
        if (args.includes("restart") || args.includes("start")) active = true;
        if (args.includes("stop")) active = false;
        if (args.includes("disable")) {
          active = false;
          enabled = false;
        }
        if (args.includes("is-active")) {
          return {
            status: active ? 0 : 3,
            stdout: active ? "active\n" : "inactive\n",
            stderr: "",
          };
        }
        if (args.includes("is-enabled")) {
          return {
            status: enabled ? 0 : 1,
            stdout: enabled ? "enabled\n" : "disabled\n",
            stderr: "",
          };
        }
        return { status: 0, stdout: "", stderr: "" };
      };

      const opts: ServiceManager.ServiceManagerOptions = {
        dataDir,
        binPath: "/usr/local/bin/grace",
        platform: "linux",
        xdgConfigHome,
        run,
      };

      expect(ServiceManager.getServiceStatus(opts).installed).toBe(false);

      const installed = ServiceManager.installService(opts);
      expect(installed.installed).toBe(true);
      expect(installed.active).toBe(true);
      expect(installed.enabled).toBe(true);
      expect(installed.detail).toBe("active (enabled)");

      const unitText = NodeFS.readFileSync(installed.unitPath, "utf8");
      expect(unitText).toContain('ExecStart="/usr/local/bin/grace" "serve" "--data-dir"');
      expect(unitText).toContain("100%%");
      expect(calls).toContain("systemctl --user daemon-reload");
      expect(calls).toContain("systemctl --user enable grace.service");
      expect(calls).toContain("systemctl --user restart grace.service");

      const stopped = ServiceManager.stopService(opts);
      expect(stopped.active).toBe(false);

      const started = ServiceManager.startService(opts);
      expect(started.active).toBe(true);

      const uninstalled = ServiceManager.uninstallService(opts);
      expect(uninstalled.installed).toBe(false);
      expect(NodeFS.existsSync(installed.unitPath)).toBe(false);
    });
  });

  it("manages macOS launchd plist lifecycle cleanly", () => {
    withTempDir("grace-svc-darwin-", (tmpDir) => {
      const homeDir = NodePath.join(tmpDir, "home");
      const dataDir = NodePath.join(tmpDir, "data");
      const calls: Array<string> = [];
      let running = false;

      const run: ServiceManager.ServiceCommandRunner = (command, args) => {
        calls.push(`${command} ${args.join(" ")}`);
        if (args[0] === "kickstart") running = true;
        if (args[0] === "bootout") running = false;
        if (args[0] === "print") {
          return {
            status: 0,
            stdout: running ? "state = running\n" : "state = not running\n",
            stderr: "",
          };
        }
        return { status: 0, stdout: "", stderr: "" };
      };

      const opts: ServiceManager.ServiceManagerOptions = {
        dataDir,
        binPath: "/opt/homebrew/bin/grace",
        platform: "darwin",
        homeDir,
        uid: 501,
        run,
      };

      const installed = ServiceManager.installService(opts);
      expect(installed.installed).toBe(true);
      expect(installed.active).toBe(true);
      expect(installed.unitPath).toBe(
        NodePath.join(homeDir, "Library", "LaunchAgents", "me.c137.grace.plist"),
      );

      const plist = NodeFS.readFileSync(installed.unitPath, "utf8");
      expect(plist).toContain("<string>me.c137.grace</string>");
      expect(plist).toContain("<string>/opt/homebrew/bin/grace</string>");
      expect(plist).toContain("<string>serve</string>");
      expect(calls).toContain(`launchctl bootstrap gui/501 ${installed.unitPath}`);

      const uninstalled = ServiceManager.uninstallService(opts);
      expect(uninstalled.installed).toBe(false);
    });
  });

  it("probes relay node reachability using clientAuthProof", async () => {
    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "grace-probe-"));
    try {
      const identity = RelayNodeClient.loadOrCreateRelayIdentity(tmpDir, "Desk");
      let seenAuth: string | null = null;
      const online = await Cli.probeRelayNodeStatus(
        "https://grace.c-137.me",
        identity,
        async (_input, init) => {
          seenAuth = new Headers(init?.headers).get("X-Grace-Relay-Client-Auth");
          return new Response(JSON.stringify({ connected: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      );
      expect(seenAuth).toBe(identity.keys.clientAuthProof);
      expect(online.state).toBe("online");

      const offline = await Cli.probeRelayNodeStatus(
        "https://grace.c-137.me",
        identity,
        async () =>
          new Response(JSON.stringify({ connected: false }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      );
      expect(offline.state).toBe("offline");
    } finally {
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
