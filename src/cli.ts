#!/usr/bin/env node
import process from "node:process";
import { SimmeshClient } from "./client.js";
import { getConfigDir, loadConfig } from "./config.js";
import { readDaemonState, SimmeshDaemon, stopLocalDaemon } from "./daemon.js";
import { formatDoctorReport, runDoctor } from "./doctor.js";
import { startStdioMcpServer } from "./mcp-server.js";
import { discoverTailscalePeers, getLocalTailscaleIp } from "./network.js";
import { getServiceStatus, installService, uninstallService } from "./service.js";
import type { SecuritySettings } from "./types.js";
import { getPackageVersion } from "./version.js";

interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string | boolean>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] ?? "";
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }
    const [name, inline] = token.slice(2).split("=", 2);
    if (!name) continue;
    if (inline !== undefined) {
      flags.set(name, inline);
      continue;
    }
    const next = argv[index + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags.set(name, next);
      index += 1;
    } else {
      flags.set(name, true);
    }
  }
  return { positionals, flags };
}

function flagText(flags: Map<string, string | boolean>, name: string): string | undefined {
  const value = flags.get(name);
  if (value === undefined || value === false) return undefined;
  if (value === true) return "true";
  return value;
}

function flagBoolean(flags: Map<string, string | boolean>, name: string): boolean | undefined {
  const value = flags.get(name);
  if (value === undefined) return undefined;
  if (typeof value === "boolean") return value;
  const normalized = value.trim().toLowerCase();
  if (["on", "true", "yes", "1"].includes(normalized)) return true;
  if (["off", "false", "no", "0"].includes(normalized)) return false;
  throw new Error(`--${name} expects on or off`);
}

function parsePort(value: string | undefined, fallback?: number): number | undefined {
  if (value === undefined) return fallback;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Invalid port: ${value}`);
  return port;
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function redactPeer<T extends { token: string }>(peer: T): Omit<T, "token"> {
  const { token: _token, ...rest } = peer;
  return rest;
}

/** The loopback secret authenticates the daemon; it must never reach stdout. */
function redactDaemonState<T extends { localSecret?: string }>(state: T | null): Omit<T, "localSecret"> | null {
  if (!state) return null;
  const { localSecret: _localSecret, ...rest } = state;
  return rest;
}

function printHelp(): void {
  process.stdout.write(
    [
      "pi-simmesh - Tailscale simulator and emulator mesh",
      "",
      "Usage: pi-simmesh <command> [options]",
      "",
      "Commands:",
      "  daemon [--port <p>]              Run the daemon in the foreground",
      "  daemon-stop [--port <p>]         Stop a running local daemon",
      "  mcp                              Run the standalone MCP server over stdio",
      "  service [install|uninstall|status]  Manage the background daemon service",
      "  status                           Show node, settings, daemon and peer status",
      "  devices [--peer <name>]          List simulators and emulators",
      "  doctor                           Check Node, Tailscale, daemon and device tooling",
      "  code                             Create a 6-digit pairing code",
      "  pair <address> [--port <p>] [--code <code>] [--name <name>]",
      "  unpair <name>                    Remove a paired peer",
      "  revoke <peer>                    Revoke inbound access for a paired peer",
      "  settings [--port <p>] [--tailscale-only on|off] [--pin-tailscale on|off]",
      "           [--pin-other on|off] [--auto-start on|off]",
      "  peers                            Discover and probe Tailscale peers",
      "  config                           Print the config directory",
      "  version                          Print the package version",
      "  help                             Show this help",
      ""
    ].join("\n")
  );
}

async function runDaemon(flags: Map<string, string | boolean>): Promise<void> {
  const port = parsePort(flagText(flags, "port"));
  const daemon = new SimmeshDaemon({ port, log: (message) => process.stdout.write(`${message}\n`) });
  const started = await daemon.start();
  printJson({ ok: true, pid: process.pid, ...started });

  let closing = false;
  const shutdown = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    await daemon.stop().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  await new Promise<void>(() => undefined);
}

async function runMcp(): Promise<void> {
  await startStdioMcpServer();
  await new Promise<void>(() => undefined);
}

async function main(): Promise<void> {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const command = (positionals[0] ?? "help").toLowerCase();
  const rest = positionals.slice(1);
  const client = new SimmeshClient();

  if (command === "help" || command === "--help" || command === "-h") {
    printHelp();
    return;
  }
  if (command === "version" || command === "--version" || command === "-v") {
    printJson({ version: await getPackageVersion() });
    return;
  }
  if (command === "config") {
    printJson({ configDir: getConfigDir() });
    return;
  }
  if (command === "daemon") {
    await runDaemon(flags);
    return;
  }
  if (command === "daemon-stop") {
    printJson(await stopLocalDaemon({ port: parsePort(flagText(flags, "port")) }));
    return;
  }
  if (command === "mcp") {
    await runMcp();
    return;
  }
  if (command === "service") {
    const action = (rest[0] ?? "status").toLowerCase();
    if (action === "install" || action === "enable") {
      printJson(await installService());
      return;
    }
    if (action === "uninstall" || action === "remove") {
      printJson(await uninstallService());
      return;
    }
    if (action === "status") {
      printJson(await getServiceStatus());
      return;
    }
    throw new Error("Usage: pi-simmesh service [install|uninstall|status]");
  }
  if (command === "status") {
    const config = await loadConfig();
    const [peers, tailscaleIp, state] = await Promise.all([
      client.listPeers(),
      getLocalTailscaleIp(),
      readDaemonState()
    ]);
    printJson({
      nodeId: config.nodeId,
      nodeName: config.nodeName,
      settings: config.settings,
      configDir: getConfigDir(),
      tailscaleIp,
      daemon: redactDaemonState(state),
      local: peers.local,
      peers: peers.peers,
      inboundTokenCount: config.inboundTokens.length
    });
    return;
  }
  if (command === "doctor") {
    process.stdout.write(`${formatDoctorReport(await runDoctor())}\n`);
    return;
  }
  if (command === "devices") {
    printJson(await client.listAllDevices(flagText(flags, "peer")));
    return;
  }
  if (command === "peers") {
    printJson({
      tailscale: await discoverTailscalePeers(),
      probed: await client.probeTailscalePeers(parsePort(flagText(flags, "port")))
    });
    return;
  }
  if (command === "code") {
    const config = await loadConfig();
    const code = await client.generateLocalCode();
    printJson({
      ...code,
      expiresInSeconds: Math.max(0, Math.round((code.expiresAt - Date.now()) / 1000)),
      tailscaleIp: await getLocalTailscaleIp(),
      port: config.settings.port
    });
    return;
  }
  if (command === "pair") {
    const address = rest[0];
    if (!address) throw new Error("Usage: pi-simmesh pair <address> [--port <p>] [--code <code>]");
    const result = await client.pairWithPeer({
      address,
      port: parsePort(flagText(flags, "port")),
      code: flagText(flags, "code"),
      name: flagText(flags, "name")
    });
    printJson({
      peer: redactPeer(result.peer),
      deviceCount: result.devices.length,
      devices: result.devices
    });
    return;
  }
  if (command === "unpair") {
    const name = rest.join(" ").trim();
    if (!name) throw new Error("Usage: pi-simmesh unpair <name>");
    printJson({ removed: redactPeer(await client.unpairPeer(name)) });
    return;
  }
  if (command === "revoke") {
    const peer = rest.join(" ").trim();
    if (!peer) throw new Error("Usage: pi-simmesh revoke <peer>");
    printJson(await client.revokeLocalInboundToken(peer));
    return;
  }
  if (command === "settings") {
    const patch: Partial<SecuritySettings> = {};
    const port = parsePort(flagText(flags, "port"));
    if (port !== undefined) patch.port = port;
    const tailscaleOnly = flagBoolean(flags, "tailscale-only");
    if (tailscaleOnly !== undefined) patch.tailscaleOnly = tailscaleOnly;
    const pinTailscale = flagBoolean(flags, "pin-tailscale");
    if (pinTailscale !== undefined) patch.requirePinTailscale = pinTailscale;
    const pinOther = flagBoolean(flags, "pin-other");
    if (pinOther !== undefined) patch.requirePinOther = pinOther;
    const autoStart = flagBoolean(flags, "auto-start");
    if (autoStart !== undefined) patch.autoStartDaemon = autoStart;

    if (Object.keys(patch).length === 0) {
      const config = await loadConfig();
      printJson({ settings: config.settings });
      return;
    }
    printJson(await client.updateLocalSettings(patch));
    return;
  }

  process.stderr.write(`Unknown command: ${command}\n\n`);
  printHelp();
  process.exitCode = 1;
}

main().catch((error: unknown) => {
  process.stderr.write(`pi-simmesh: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
