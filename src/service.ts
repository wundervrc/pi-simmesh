import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getAndroidSdkRoot } from "./device-driver.js";

export const SERVICE_NAME = "pi-simmesh";
export const LAUNCH_AGENT_LABEL = "io.wundervrc.pi-simmesh";

export interface ServiceManifestOptions {
  execPath?: string;
  cliPath?: string;
  homeDir?: string;
  envPath?: string;
  androidSdkRoot?: string | null;
  logPath?: string;
}

export interface ServiceStatus {
  platform: NodeJS.Platform;
  supported: boolean;
  installed: boolean;
  running: boolean;
  name: string;
  manifestPath?: string;
  detail: string;
}

interface NormalizedOptions {
  execPath: string;
  cliPath: string;
  homeDir: string;
  envPath: string;
  androidSdkRoot: string | null;
  logPath: string;
}

interface CommandOutcome {
  ok: boolean;
  stdout: string;
  stderr: string;
}

/** Resolve the built CLI entry next to the running module or in dist/. */
export function getCliEntryPath(explicit?: string): string {
  if (explicit) return path.resolve(explicit);
  const sibling = fileURLToPath(new URL("./cli.js", import.meta.url));
  if (existsSync(sibling)) return sibling;
  const dist = path.resolve(path.dirname(sibling), "..", "dist", "cli.js");
  if (existsSync(dist)) return dist;
  return sibling;
}

function normalizeOptions(options: ServiceManifestOptions = {}): NormalizedOptions {
  const homeDir = path.resolve(options.homeDir ?? homedir());
  return {
    execPath: path.resolve(options.execPath ?? process.execPath),
    cliPath: path.resolve(options.cliPath ?? getCliEntryPath()),
    homeDir,
    envPath: options.envPath ?? process.env.PATH ?? "",
    androidSdkRoot:
      options.androidSdkRoot === undefined ? getAndroidSdkRoot() : options.androidSdkRoot,
    logPath: path.resolve(options.logPath ?? path.join(homeDir, ".simmesh", "daemon.log"))
  };
}

function commandError(outcome: CommandOutcome): string {
  return outcome.stderr.trim() || outcome.stdout.trim() || "command failed";
}

function runCommand(file: string, args: string[]): Promise<CommandOutcome> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { encoding: "utf8", timeout: 30_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        resolve({
          ok: !error,
          stdout: stdout ?? "",
          stderr: stderr ?? (error ? error.message : "")
        });
      }
    );
  });
}

function currentUid(): string {
  const uid = process.getuid?.();
  return uid === undefined ? "501" : String(uid);
}

function quoteIfNeeded(value: string): string {
  return /\s/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value;
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** Build the PATH used by the installed service, including Node and Android tools. */
export function buildServicePath(
  options: ServiceManifestOptions = {},
  platform: NodeJS.Platform = process.platform
): string {
  const normalized = normalizeOptions(options);
  const entries: string[] = [path.dirname(normalized.execPath)];
  if (normalized.androidSdkRoot) {
    entries.push(path.join(normalized.androidSdkRoot, "platform-tools"));
    entries.push(path.join(normalized.androidSdkRoot, "emulator"));
  }
  if (platform === "darwin") entries.push("/opt/homebrew/bin", "/usr/local/bin");
  if (platform === "linux") entries.push("/usr/local/bin", "/usr/bin", "/bin");
  if (normalized.envPath) {
    entries.push(...normalized.envPath.split(path.delimiter).filter(Boolean));
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of entries) {
    if (!entry || seen.has(entry)) continue;
    seen.add(entry);
    result.push(entry);
  }
  return result.join(path.delimiter);
}

export function systemdUnitPath(homeDir: string = homedir()): string {
  return path.join(path.resolve(homeDir), ".config", "systemd", "user", `${SERVICE_NAME}.service`);
}

export function launchAgentPlistPath(homeDir: string = homedir()): string {
  return path.join(
    path.resolve(homeDir),
    "Library",
    "LaunchAgents",
    `${LAUNCH_AGENT_LABEL}.plist`
  );
}

export function buildSystemdUnit(options: ServiceManifestOptions = {}): string {
  const normalized = normalizeOptions(options);
  const envPath = buildServicePath(options, "linux");
  return [
    "[Unit]",
    `Description=${SERVICE_NAME} simulator and emulator mesh daemon`,
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${quoteIfNeeded(normalized.execPath)} ${quoteIfNeeded(normalized.cliPath)} daemon`,
    "Restart=on-failure",
    "RestartSec=3",
    `Environment=PATH=${envPath}`,
    `WorkingDirectory=${quoteIfNeeded(normalized.homeDir)}`,
    "",
    "[Install]",
    "WantedBy=default.target",
    ""
  ].join("\n");
}

export function buildLaunchAgentPlist(options: ServiceManifestOptions = {}): string {
  const normalized = normalizeOptions(options);
  const envPath = buildServicePath(options, "darwin");
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${LAUNCH_AGENT_LABEL}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    `    <string>${xmlEscape(normalized.execPath)}</string>`,
    `    <string>${xmlEscape(normalized.cliPath)}</string>`,
    "    <string>daemon</string>",
    "  </array>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <true/>",
    "  <key>WorkingDirectory</key>",
    `  <string>${xmlEscape(normalized.homeDir)}</string>`,
    "  <key>StandardOutPath</key>",
    `  <string>${xmlEscape(normalized.logPath)}</string>`,
    "  <key>StandardErrorPath</key>",
    `  <string>${xmlEscape(normalized.logPath)}</string>`,
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    "    <key>PATH</key>",
    `    <string>${xmlEscape(envPath)}</string>`,
    "  </dict>",
    "</dict>",
    "</plist>",
    ""
  ].join("\n");
}

export function buildWindowsTaskCommand(options: ServiceManifestOptions = {}): string {
  const normalized = normalizeOptions(options);
  return `"${normalized.execPath}" "${normalized.cliPath}" daemon`;
}

export function buildWindowsTaskCreateArgs(options: ServiceManifestOptions = {}): string[] {
  return [
    "/Create",
    "/TN",
    SERVICE_NAME,
    "/SC",
    "ONLOGON",
    "/RL",
    "LIMITED",
    "/F",
    "/TR",
    buildWindowsTaskCommand(options)
  ];
}

function unsupportedStatus(platform: NodeJS.Platform): ServiceStatus {
  return {
    platform,
    supported: false,
    installed: false,
    running: false,
    name: SERVICE_NAME,
    detail: `Background services are not supported on ${platform}`
  };
}

export async function getServiceStatus(): Promise<ServiceStatus> {
  const platform = process.platform;
  if (platform === "linux") {
    const manifestPath = systemdUnitPath();
    const installed = existsSync(manifestPath);
    let running = false;
    if (installed) {
      const active = await runCommand("systemctl", [
        "--user",
        "is-active",
        `${SERVICE_NAME}.service`
      ]);
      running = active.stdout.trim() === "active";
    }
    return {
      platform,
      supported: true,
      installed,
      running,
      name: SERVICE_NAME,
      manifestPath,
      detail: installed
        ? running
          ? "Systemd user service is enabled and running"
          : "Systemd user service is installed but not running"
        : "Systemd user service is not installed"
    };
  }
  if (platform === "darwin") {
    const manifestPath = launchAgentPlistPath();
    const installed = existsSync(manifestPath);
    let running = false;
    if (installed) {
      const printed = await runCommand("launchctl", [
        "print",
        `gui/${currentUid()}/${LAUNCH_AGENT_LABEL}`
      ]);
      running = printed.ok;
    }
    return {
      platform,
      supported: true,
      installed,
      running,
      name: SERVICE_NAME,
      manifestPath,
      detail: installed
        ? running
          ? "LaunchAgent is loaded for the current user"
          : "LaunchAgent is installed but not loaded"
        : "LaunchAgent is not installed"
    };
  }
  if (platform === "win32") {
    const query = await runCommand("schtasks", [
      "/Query",
      "/TN",
      SERVICE_NAME,
      "/FO",
      "LIST",
      "/V"
    ]);
    const installed = query.ok;
    const running = installed && /Status:\s+Running/i.test(query.stdout);
    return {
      platform,
      supported: true,
      installed,
      running,
      name: SERVICE_NAME,
      detail: installed
        ? running
          ? "Scheduled task is registered and running"
          : "Scheduled task is registered but not running"
        : "Scheduled task is not registered"
    };
  }
  return unsupportedStatus(platform);
}

async function installLinux(): Promise<ServiceStatus> {
  const options = normalizeOptions();
  const manifestPath = systemdUnitPath(options.homeDir);
  await mkdir(path.dirname(manifestPath), { recursive: true });
  await writeFile(manifestPath, buildSystemdUnit(options), { mode: 0o644 });
  const reload = await runCommand("systemctl", ["--user", "daemon-reload"]);
  if (!reload.ok) {
    throw new Error(`systemctl --user daemon-reload failed: ${commandError(reload)}`);
  }
  const enable = await runCommand("systemctl", [
    "--user",
    "enable",
    "--now",
    `${SERVICE_NAME}.service`
  ]);
  if (!enable.ok) {
    throw new Error(`systemctl --user enable failed: ${commandError(enable)}`);
  }
  return getServiceStatus();
}

async function installMac(): Promise<ServiceStatus> {
  const options = normalizeOptions();
  const manifestPath = launchAgentPlistPath(options.homeDir);
  await mkdir(path.dirname(manifestPath), { recursive: true });
  await mkdir(path.dirname(options.logPath), { recursive: true });
  await writeFile(manifestPath, buildLaunchAgentPlist(options), { mode: 0o644 });
  const domain = `gui/${currentUid()}`;
  await runCommand("launchctl", ["bootout", domain, manifestPath]);
  const bootstrap = await runCommand("launchctl", ["bootstrap", domain, manifestPath]);
  if (!bootstrap.ok) {
    const legacy = await runCommand("launchctl", ["load", "-w", manifestPath]);
    if (!legacy.ok) {
      throw new Error(`launchctl could not load the service: ${commandError(legacy)}`);
    }
  }
  return getServiceStatus();
}

async function installWindows(): Promise<ServiceStatus> {
  const options = normalizeOptions();
  const create = await runCommand("schtasks", buildWindowsTaskCreateArgs(options));
  if (!create.ok) {
    throw new Error(`schtasks could not create the task: ${commandError(create)}`);
  }
  await runCommand("schtasks", ["/Run", "/TN", SERVICE_NAME]);
  return getServiceStatus();
}

export async function installService(): Promise<ServiceStatus> {
  if (process.platform === "linux") return installLinux();
  if (process.platform === "darwin") return installMac();
  if (process.platform === "win32") return installWindows();
  return unsupportedStatus(process.platform);
}

export async function uninstallService(): Promise<ServiceStatus> {
  const platform = process.platform;
  if (platform === "linux") {
    const options = normalizeOptions();
    const manifestPath = systemdUnitPath(options.homeDir);
    await runCommand("systemctl", [
      "--user",
      "disable",
      "--now",
      `${SERVICE_NAME}.service`
    ]);
    await rm(manifestPath, { force: true });
    await runCommand("systemctl", ["--user", "daemon-reload"]);
    return getServiceStatus();
  }
  if (platform === "darwin") {
    const options = normalizeOptions();
    const manifestPath = launchAgentPlistPath(options.homeDir);
    const domain = `gui/${currentUid()}`;
    const bootout = await runCommand("launchctl", ["bootout", domain, manifestPath]);
    if (!bootout.ok) await runCommand("launchctl", ["unload", "-w", manifestPath]);
    await rm(manifestPath, { force: true });
    return getServiceStatus();
  }
  if (platform === "win32") {
    await runCommand("schtasks", ["/Delete", "/TN", SERVICE_NAME, "/F"]);
    return getServiceStatus();
  }
  return unsupportedStatus(platform);
}

