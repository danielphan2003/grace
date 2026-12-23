// @effect-diagnostics nodeBuiltinImport:off -- tests CLI config persistence, systemd/launchd service rendering, and relay status probing.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as Cli from "../cli.ts";
import * as RelayNodeClient from "../relay/RelayNodeClient.ts";
import * as NodeConfig from "./NodeConfig.ts";
import * as ServiceManager from "./ServiceManager.ts";

describe("grace CLI, NodeConfig, and ServiceManager", () => {
  it.effect("parses grace serve, up, service, connect, status, and auth commands", () =>
    Effect.sync(() => {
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
    }),
  );

  it.effect("persists NodeConfig with 0700 dir and 0600 file permissions", () =>
    Effect.sync(() => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "grace-node-cfg-"));
      try {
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
      } finally {
        NodeFS.rmSync(tmpDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("manages Linux systemd user unit lifecycle cleanly", () =>
    Effect.sync(() => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "grace-svc-linux-"));
      try {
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
      } finally {
        NodeFS.rmSync(tmpDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("manages macOS launchd plist lifecycle cleanly", () =>
    Effect.sync(() => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "grace-svc-darwin-"));
      try {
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
      } finally {
        NodeFS.rmSync(tmpDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("probes relay node reachability using clientAuthProof", () =>
    Effect.gen(function* () {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "grace-probe-"));
      try {
        const identity = RelayNodeClient.loadOrCreateRelayIdentity(tmpDir, "Desk");
        let seenAuth: string | null = null;
        const online = yield* Effect.promise(() =>
          Cli.probeRelayNodeStatus("https://grace.c-137.me", identity, async (_input, init) => {
            seenAuth = new Headers(init?.headers).get("X-Grace-Relay-Client-Auth");
            return new Response(JSON.stringify({ connected: true }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }),
        );
        expect(seenAuth).toBe(identity.keys.clientAuthProof);
        expect(online.state).toBe("online");

        const offline = yield* Effect.promise(() =>
          Cli.probeRelayNodeStatus(
            "https://grace.c-137.me",
            identity,
            async () =>
              new Response(JSON.stringify({ connected: false }), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
          ),
        );
        expect(offline.state).toBe("offline");
      } finally {
        NodeFS.rmSync(tmpDir, { recursive: true, force: true });
      }
    }),
  );
});
