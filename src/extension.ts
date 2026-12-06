import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { SIMMESH_TOOL_CATALOG } from "./catalog.js";
import { SimmeshClient } from "./client.js";
import type { AllDevicesResult, PeerListResult } from "./client.js";
import { getConfigDir, loadConfig } from "./config.js";
import { ensureLocalDaemon, readDaemonState, stopLocalDaemon } from "./daemon.js";
import { listLocalDevices } from "./device-driver.js";
import { formatDoctorReport, runDoctor } from "./doctor.js";
import { getLocalTailscaleIp } from "./network.js";
import { getServiceStatus, installService, uninstallService } from "./service.js";
import type { ServiceStatus } from "./service.js";
import type { DevicePlatform, ExecRequest, ExecResponse, NodeInfo, SecuritySettings } from "./types.js";

const client = new SimmeshClient();

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatPeers(result: PeerListResult): string {
  const lines = [`Local host: ${result.local.name} (${result.local.online ? "daemon online" : "daemon offline"})`];
  if (result.peers.length === 0) {
    lines.push("No paired peers yet. Run /simmesh-pair to add one.");
  } else {
    for (const peer of result.peers) {
      const state = peer.online ? "online" : "offline";
      lines.push(`${peer.name} (${peer.address}:${peer.port}) ${state}`);
    }
  }
  return lines.join("\n");
}

function formatDevices(result: AllDevicesResult): string {
  const lines: string[] = [];
  const localLine = result.local.length === 0 ? "Local: no devices" : `Local: ${String(result.local.length)}`;
  lines.push(localLine);
  for (const group of result.peers) {
    lines.push(`${group.peer}: ${group.online ? `${String(group.devices.length)} device(s)` : "offline"}`);
  }
  if (result.all.length === 0) return `${lines.join("\n")}\nNo simulators or emulators found.`;
  lines.push("");
  for (const device of result.all) {
    lines.push(`${device.hostPeer ?? "local"}  ${device.platform}  ${device.state}  ${device.name}  ${device.id}`);
  }
  return lines.join("\n");
}

function summarizeExec(response: ExecResponse): string {
  const lines = [`${response.command}: ${response.ok ? "ok" : "failed"}`];
  if (response.result !== undefined) lines.push(`result: ${JSON.stringify(response.result)}`);
  if (response.stdout.trim()) lines.push(`stdout:\n${response.stdout.trim()}`);
  if (response.stderr.trim()) lines.push(`stderr:\n${response.stderr.trim()}`);
  if (response.error) lines.push(`error: ${response.error}`);
  return lines.join("\n");
}

function formatServiceStatus(status: ServiceStatus): string {
  const lines = [
    `Background service: ${status.installed ? "installed" : "not installed"}`,
    `Running: ${status.running ? "yes" : "no"}`,
    `Platform: ${status.platform}`
  ];
  if (status.manifestPath) lines.push(`Manifest: ${status.manifestPath}`);
  lines.push(status.detail);
  return lines.join("\n");
}

async function runServiceAction(
  ctx: ExtensionCommandContext,
  action: "install" | "uninstall" | "status"
): Promise<void> {
  try {
    if (action === "install") {
      ctx.ui.setStatus("simmesh", "Installing background service...");
      const status = await installService();
      ctx.ui.notify(formatServiceStatus(status), status.installed ? "info" : "warning");
      return;
    }
    if (action === "uninstall") {
      const status = await uninstallService();
      ctx.ui.notify(formatServiceStatus(status), "info");
      return;
    }
    ctx.ui.notify(formatServiceStatus(await getServiceStatus()), "info");
  } catch (error) {
    ctx.ui.notify(`Background service ${action} failed: ${message(error)}`, "error");
  } finally {
    ctx.ui.setStatus("simmesh", undefined);
  }
}

async function serviceInteractive(
  ctx: ExtensionCommandContext,
  requested?: string
): Promise<void> {
  const action = requested?.trim().toLowerCase();
  if (action === "install" || action === "enable") {
    await runServiceAction(ctx, "install");
    return;
  }
  if (action === "uninstall" || action === "remove") {
    await runServiceAction(ctx, "uninstall");
    return;
  }
  if (action === "status") {
    await runServiceAction(ctx, "status");
    return;
  }
  const choice = await ctx.ui.select("pi-simmesh background service", [
    "Install/Enable background service",
    "Uninstall background service",
    "View service status"
  ]);
  if (!choice) return;
  if (choice.startsWith("Install")) {
    await runServiceAction(ctx, "install");
    return;
  }
  if (choice.startsWith("Uninstall")) {
    await runServiceAction(ctx, "uninstall");
    return;
  }
  await runServiceAction(ctx, "status");
}

function buildExecRequest(params: {
  command?: string;
  device?: string;
  platform?: string;
  session?: string;
  args?: string[];
  appPath?: string;
  artifactPath?: string;
  timeoutMs?: number;
}): ExecRequest {
  const command = params.command?.trim();
  if (!command) throw new Error("simmesh run needs a command. Call action tools first to list commands.");
  const request: ExecRequest = { command };
  if (params.device) request.device = params.device;
  if (params.platform) request.platform = params.platform as DevicePlatform;
  if (params.session) request.session = params.session;
  if (params.args) request.args = params.args;
  if (params.appPath) request.appPath = params.appPath;
  if (params.artifactPath) request.artifactPath = params.artifactPath;
  if (params.timeoutMs) request.timeoutMs = params.timeoutMs;
  return request;
}

function splitHeadPort(value: string): { address: string; port?: number } {
  const trimmed = value.trim();
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(trimmed);
  if (bracketed?.[1]) {
    return { address: bracketed[1], port: bracketed[2] ? Number(bracketed[2]) : undefined };
  }
  const first = trimmed.indexOf(":");
  const last = trimmed.lastIndexOf(":");
  if (first > 0 && first === last) {
    const port = Number(trimmed.slice(last + 1));
    if (Number.isInteger(port) && port > 0 && port <= 65535) {
      return { address: trimmed.slice(0, last), port };
    }
  }
  return { address: trimmed };
}

async function formatStatus(): Promise<string> {
  const config = await loadConfig();
  const [peers, tailscaleIp, state] = await Promise.all([
    client.listPeers(),
    getLocalTailscaleIp(),
    readDaemonState()
  ]);
  return [
    `pi-simmesh node: ${config.nodeName}`,
    `config: ${getConfigDir()}`,
    `daemon: ${peers.local.online ? "online" : "offline"}` + (state ? ` (pid ${String(state.pid)}, port ${String(state.port)})` : ""),
    `tailscale ip: ${tailscaleIp ?? "not detected"}`,
    `tailscale-only: ${config.settings.tailscaleOnly ? "ON" : "OFF"}`,
    `paired peers: ${String(config.peers.length)}`,
    `local devices: ${String((await listLocalDevices()).length)}`
  ].join("\n");
}

async function pairInteractive(ctx: ExtensionCommandContext): Promise<void> {
  try {
    const config = await loadConfig();
    ctx.ui.setStatus("simmesh", "Probing Tailscale peers...");
    const probed = await client.probeTailscalePeers(config.settings.port);
    ctx.ui.setStatus("simmesh", undefined);

    const options = probed.map((entry) => {
      const marker = entry.simmeshOnline ? "[simmesh online]" : "[no daemon]";
      return `${entry.peer.hostName} (${entry.address}) ${marker}`;
    });
    options.push("+ Enter address manually (Tailscale name, Tailscale IP, LAN IP or external IP)");

    const selection = await ctx.ui.select("Pair with which host?", options);
    if (!selection) return;

    let address: string;
    let port = config.settings.port;
    let suggestedName: string | undefined;
    if (selection.startsWith("+ Enter address manually")) {
      const input = await ctx.ui.input("Peer address (Tailscale name, Tailscale IP, LAN IP or external IP):");
      if (!input?.trim()) return;
      const parsed = splitHeadPort(input);
      address = parsed.address;
      if (parsed.port) port = parsed.port;
    } else {
      const index = options.indexOf(selection);
      const entry = probed[index];
      if (!entry) return;
      address = entry.address;
      port = entry.port;
      suggestedName = entry.peer.hostName;
    }

    ctx.ui.setStatus("simmesh", `Probing ${address}...`);
    let info: NodeInfo;
    try {
      info = await client.getPeerInfo(address, port);
    } finally {
      ctx.ui.setStatus("simmesh", undefined);
    }

    let code: string | undefined;
    if (info.requirePin) {
      const entered = await ctx.ui.input(
        `Enter 6-digit pairing code from ${info.nodeName} (run /simmesh-code there):`
      );
      code = entered?.trim();
      if (!code || !/^\d{6}$/.test(code)) {
        ctx.ui.notify("Pairing cancelled: a 6-digit code is required.", "warning");
        return;
      }
    }

    const result = await client.pairWithPeer({ address, port, name: suggestedName, code });
    ctx.ui.notify(
      `Paired with ${result.peer.name} (${address}:${port}). Found ${String(result.devices.length)} simulator(s).`,
      "info"
    );
  } catch (error) {
    ctx.ui.setStatus("simmesh", undefined);
    ctx.ui.notify(`Pairing failed: ${message(error)}`, "error");
  }
}

async function showCode(ctx: ExtensionCommandContext): Promise<void> {
  try {
    const config = await loadConfig();
    const [code, tailscaleIp] = await Promise.all([client.generateLocalCode(), getLocalTailscaleIp()]);
    const seconds = Math.max(0, Math.round((code.expiresAt - Date.now()) / 1000));
    ctx.ui.notify(
      [
        `Pairing code: ${code.code}`,
        `Tailscale IP: ${tailscaleIp ?? "not detected"}`,
        `Port: ${String(config.settings.port)}`,
        `Expires in ${String(Math.floor(seconds / 60))}m ${String(seconds % 60)}s`
      ].join("\n"),
      "info"
    );
  } catch (error) {
    ctx.ui.notify(`Cannot create a pairing code: ${message(error)}`, "error");
  }
}

async function applySettings(
  ctx: ExtensionCommandContext,
  patch: Partial<SecuritySettings>
): Promise<void> {
  try {
    const result = await client.updateLocalSettings(patch);
    if (patch.tailscaleOnly === false && result.settings.tailscaleOnly === false) {
      ctx.ui.notify(
        "Warning: Tailscale-only mode is OFF. The daemon now accepts cleartext HTTP connections from LAN and external hosts. Keep pairing PINs enabled and restart the daemon to apply the new binding.",
        "warning"
      );
    }
    const suffix = result.restartRequired ? " Restart the daemon to apply." : "";
    ctx.ui.notify(`Settings updated.${suffix}`, "info");
  } catch (error) {
    ctx.ui.notify(`Cannot update settings: ${message(error)}`, "error");
  }
}

async function showStatus(ctx: ExtensionCommandContext): Promise<void> {
  try {
    ctx.ui.notify(await formatStatus(), "info");
  } catch (error) {
    ctx.ui.notify(`Cannot read status: ${message(error)}`, "error");
  }
}

async function settingsInteractive(ctx: ExtensionCommandContext): Promise<void> {
  for (;;) {
    const config = await loadConfig();
    const settings = config.settings;
    const options = [
      `Tailscale-only mode (block LAN/external): ${settings.tailscaleOnly ? "ON" : "OFF"}`,
      `Require pairing PIN on Tailscale: ${settings.requirePinTailscale ? "ON" : "OFF"}`,
      `Require pairing PIN on non-Tailscale (LAN/external): ${settings.requirePinOther ? "ON" : "OFF"}`,
      `Auto-start daemon with Pi: ${settings.autoStartDaemon ? "ON" : "OFF"}`,
      "Background service",
      "Change port",
      "Restart daemon now",
      "Done"
    ];
    const choice = await ctx.ui.select("pi-simmesh settings", options);
    if (!choice || choice === "Done") return;

    if (choice.startsWith("Tailscale-only mode")) {
      await applySettings(ctx, { tailscaleOnly: !settings.tailscaleOnly });
      continue;
    }
    if (choice.startsWith("Require pairing PIN on Tailscale")) {
      await applySettings(ctx, { requirePinTailscale: !settings.requirePinTailscale });
      continue;
    }
    if (choice.startsWith("Require pairing PIN on non-Tailscale")) {
      await applySettings(ctx, { requirePinOther: !settings.requirePinOther });
      continue;
    }
    if (choice.startsWith("Auto-start daemon")) {
      await applySettings(ctx, { autoStartDaemon: !settings.autoStartDaemon });
      continue;
    }
    if (choice === "Background service") {
      await serviceInteractive(ctx);
      continue;
    }
    if (choice === "Change port") {
      const entered = await ctx.ui.input("Daemon port (1-65535):", String(settings.port));
      if (!entered?.trim()) continue;
      const port = Number(entered.trim());
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        ctx.ui.notify("Port must be an integer between 1 and 65535.", "warning");
        continue;
      }
      await applySettings(ctx, { port });
      continue;
    }
    if (choice === "Restart daemon now") {
      try {
        const result = await client.restartLocalDaemon();
        ctx.ui.notify(result.running ? "Daemon restarted." : `Daemon did not start: ${result.error ?? "unknown error"}`, result.running ? "info" : "error");
      } catch (error) {
        ctx.ui.notify(`Cannot restart daemon: ${message(error)}`, "error");
      }
    }
  }
}

async function showDevices(ctx: ExtensionCommandContext, peerFilter?: string): Promise<void> {
  try {
    const result = await client.listAllDevices(peerFilter);
    ctx.ui.notify(formatDevices(result), "info");
  } catch (error) {
    ctx.ui.notify(`Cannot list devices: ${message(error)}`, "error");
  }
}

async function unpairInteractive(ctx: ExtensionCommandContext, requested?: string): Promise<void> {
  try {
    let name = requested?.trim();
    if (!name) {
      const config = await loadConfig();
      if (config.peers.length === 0) {
        ctx.ui.notify("No paired peers.", "info");
        return;
      }
      const labels = config.peers.map((peer) => `${peer.name} (${peer.address})`);
      const selection = await ctx.ui.select("Unpair which peer?", labels);
      if (!selection) return;
      const index = labels.indexOf(selection);
      const peer = index >= 0 ? config.peers[index] : undefined;
      if (!peer) return;
      // Names are display labels and may collide or be renamed; remove by id.
      name = peer.id;
    }
    const removed = await client.unpairPeer(name);
    ctx.ui.notify(`Unpaired ${removed.name}.`, "info");
  } catch (error) {
    ctx.ui.notify(`Cannot unpair: ${message(error)}`, "error");
  }
}

async function daemonCommand(ctx: ExtensionCommandContext, args: string): Promise<void> {
  try {
    const config = await loadConfig();
    if (args.trim().toLowerCase() === "stop") {
      const result = await stopLocalDaemon();
      ctx.ui.notify(result.stopped ? "Daemon stopped." : "No running daemon found.", "info");
      return;
    }
    const result = await ensureLocalDaemon({ port: config.settings.port });
    ctx.ui.notify(result.running ? "Daemon is running." : `Daemon not running: ${result.error ?? "unknown error"}`, result.running ? "info" : "error");
  } catch (error) {
    ctx.ui.notify(`Daemon command failed: ${message(error)}`, "error");
  }
}

async function showDoctor(ctx: ExtensionCommandContext): Promise<void> {
  try {
    ctx.ui.setStatus("simmesh", "Running doctor...");
    ctx.ui.notify(formatDoctorReport(await runDoctor()), "info");
  } catch (error) {
    ctx.ui.notify(`Doctor failed: ${message(error)}`, "error");
  } finally {
    ctx.ui.setStatus("simmesh", undefined);
  }
}

async function dispatch(ctx: ExtensionCommandContext, args: string): Promise<void> {
  const parts = args.trim().split(/\s+/).filter(Boolean);
  const subcommand = (parts[0] ?? "status").toLowerCase();
  const rest = parts.slice(1);
  switch (subcommand) {
    case "pair":
      return pairInteractive(ctx);
    case "code":
      return showCode(ctx);
    case "devices":
      return showDevices(ctx, rest[0]);
    case "settings":
      return settingsInteractive(ctx);
    case "unpair":
      return unpairInteractive(ctx, rest.join(" ") || undefined);
    case "daemon":
      return daemonCommand(ctx, rest.join(" "));
    case "service":
      return serviceInteractive(ctx, rest.join(" "));
    case "status":
      return showStatus(ctx);
    case "doctor":
      return showDoctor(ctx);
    default:
      ctx.ui.notify(
        [
          "pi-simmesh commands:",
          "/simmesh status",
          "/simmesh pair",
          "/simmesh code",
          "/simmesh devices [peer]",
          "/simmesh settings",
          "/simmesh unpair [name]",
          "/simmesh daemon [stop]",
          "/simmesh service [install|uninstall|status]",
          "/simmesh doctor"
        ].join("\n"),
        "info"
      );
  }
}

export default function simmeshExtension(pi: ExtensionAPI): void {
  pi.on("session_start", () => {
    void (async () => {
      try {
        const config = await loadConfig();
        if (!config.settings.autoStartDaemon) return;
        await ensureLocalDaemon({ port: config.settings.port });
      } catch {
        // Startup must never block or crash Pi because of simmesh.
      }
    })();
  });

  pi.registerTool({
    name: "simmesh",
    label: "Simmesh",
    description:
      "Control iOS simulators and Android emulators on this machine and paired peers. Actions: peers (list hosts), devices (list devices), tools (discover commands), run (run a command), pair_status (pairing state). Call tools first, then run.",
    promptSnippet: "simmesh: control local and paired simulators over Tailscale",
    promptGuidelines: [
      "Call simmesh with action tools before run so command arguments are known.",
      "Use simmesh action run with command screenshot to see the device screen as an image."
    ],
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("peers"),
        Type.Literal("devices"),
        Type.Literal("tools"),
        Type.Literal("run"),
        Type.Literal("pair_status")
      ], { description: "peers, devices, tools, run or pair_status" }),
      peer: Type.Optional(Type.String({ description: "Peer name or id. Defaults to local." })),
      command: Type.Optional(Type.String({ description: "agent-device command for run, such as open, snapshot, press, fill, screenshot or install." })),
      device: Type.Optional(Type.String({ description: "Device id, simulator UDID or AVD name." })),
      session: Type.Optional(Type.String({ description: "Session id returned by open." })),
      platform: Type.Optional(Type.String({ description: "ios, android, android-tv, tvos, macos, windows or linux." })),
      args: Type.Optional(Type.Array(Type.String(), { description: "Extra positional command arguments." })),
      appPath: Type.Optional(Type.String({ description: "Local .apk, .ipa or .app.zip to install. Remote upload is automatic." })),
      artifactPath: Type.Optional(Type.String({ description: "Artifact path already present on the peer." })),
      timeoutMs: Type.Optional(Type.Number({ description: "Command timeout in milliseconds." }))
    }),
    async execute(_toolCallId, params, signal) {
      try {
        if (params.action === "peers") {
          return { content: [{ type: "text" as const, text: formatPeers(await client.listPeers()) }], details: {} };
        }
        if (params.action === "devices") {
          return {
            content: [{ type: "text" as const, text: formatDevices(await client.listAllDevices(params.peer)) }],
            details: {}
          };
        }
        if (params.action === "tools") {
          return { content: [{ type: "text" as const, text: JSON.stringify(SIMMESH_TOOL_CATALOG, null, 2) }], details: {} };
        }
        if (params.action === "pair_status") {
          const [config, peers] = await Promise.all([loadConfig(), client.listPeers()]);
          const summary = {
            nodeName: config.nodeName,
            pairedPeers: config.peers.map((item) => item.name),
            tailscaleOnly: config.settings.tailscaleOnly,
            requirePinTailscale: config.settings.requirePinTailscale,
            requirePinOther: config.settings.requirePinOther,
            localDaemonOnline: peers.local.online,
            peers: peers.peers
          };
          return { content: [{ type: "text" as const, text: JSON.stringify(summary, null, 2) }], details: {} };
        }

        const response = await client.execOnPeer(params.peer ?? "local", buildExecRequest(params), {
          signal
        });
        const content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[] = [
          { type: "text", text: summarizeExec(response) }
        ];
        if (params.command?.trim().toLowerCase() === "screenshot" && response.artifactBase64) {
          content.push({ type: "image", data: response.artifactBase64, mimeType: "image/png" });
        }
        return { content, details: {}, isError: !response.ok };
      } catch (error) {
        return {
          content: [{ type: "text" as const, text: `simmesh: ${message(error)}` }],
          details: {},
          isError: true
        };
      }
    }
  });

  pi.registerCommand("simmesh", {
    description: "pi-simmesh status, pair, code, devices, settings, unpair or daemon",
    handler: (args, ctx) => dispatch(ctx, args)
  });
  pi.registerCommand("simmesh-pair", {
    description: "Pair this Pi host with a simulator host over Tailscale",
    handler: (_args, ctx) => pairInteractive(ctx)
  });
  pi.registerCommand("simmesh-code", {
    description: "Create a short-lived 6-digit pairing code for this host",
    handler: (_args, ctx) => showCode(ctx)
  });
  pi.registerCommand("simmesh-status", {
    description: "Show pi-simmesh daemon, peer and pairing status",
    handler: async (_args, ctx) => {
      await showStatus(ctx);
    }
  });
  pi.registerCommand("simmesh-devices", {
    description: "List simulators and emulators on this host and paired peers",
    handler: (args, ctx) => showDevices(ctx, args.trim() || undefined)
  });
  pi.registerCommand("simmesh-settings", {
    description: "Open the pi-simmesh security and daemon settings",
    handler: (_args, ctx) => settingsInteractive(ctx)
  });
  pi.registerCommand("simmesh-doctor", {
    description: "Check Node, Tailscale, daemon, Xcode, Android SDK and service health",
    handler: (_args, ctx) => showDoctor(ctx)
  });
  pi.registerCommand("simmesh-service", {
    description: "Install, uninstall or inspect the background daemon service",
    handler: (args, ctx) => serviceInteractive(ctx, args.trim() || undefined)
  });
  pi.registerCommand("simmesh-unpair", {
    description: "Remove a paired simulator host",
    handler: (args, ctx) => unpairInteractive(ctx, args.trim() || undefined)
  });
}
