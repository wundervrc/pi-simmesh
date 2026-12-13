import { execFile, spawn } from "node:child_process";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { closeSync, createWriteStream, existsSync, openSync, readFileSync } from "node:fs";
import { chmod, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  addInboundToken,
  generateToken,
  getConfigDir,
  loadConfig,
  revokeInboundToken,
  updateSettings,
  verifyToken
} from "./config.js";
import { listLocalDevices, runAgentDeviceCommand } from "./device-driver.js";
import { enforceRemoteExecPolicy, resolveRemotePlatform, scopeRemoteSession } from "./exec-policy.js";
import type { HttpMcpHandler } from "./mcp-server.js";
import { classifyIp, getLocalTailscaleIp, isSourceAllowed } from "./network.js";
import { PairingManager } from "./pairing.js";
import type {
  DaemonState,
  DeviceInfo,
  ExecRequest,
  NodeInfo,
  SecuritySettings,
  SimmeshConfig,
  SourceClass,
  UploadResponse
} from "./types.js";
import { getPackageVersion } from "./version.js";

const MAX_UPLOAD_BYTES = 250 * 1024 * 1024;
/** Legacy JSON (base64) uploads are buffered in memory; larger files must stream as octet-stream. */
const JSON_UPLOAD_BODY_LIMIT = 16 * 1024 * 1024;
const EXEC_BODY_LIMIT = 2 * 1024 * 1024;
const SMALL_BODY_LIMIT = 1024 * 1024;
const MCP_BODY_LIMIT = 2 * 1024 * 1024;
const DEFAULT_PAIR_PORT_TIMEOUT_MS = 1500;
const UPLOAD_MAX_AGE_MS = 60 * 60_000;
const UPLOAD_DIR_MODE = 0o700;

const LOOPBACK_FORBIDDEN_HEADERS = new Set(["x-forwarded-for", "forwarded", "x-real-ip"]);

const UPLOAD_SWEEP_INTERVAL_MS = 15 * 60_000;
const DEVICE_CACHE_TTL_MS = 2000;
const TAILSCALE_RETRY_INITIAL_MS = 5_000;
const TAILSCALE_RETRY_MAX_MS = 60_000;

export function getUploadsDir(): string {
  return path.join(getConfigDir(), "uploads");
}

class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> { // probe
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new HttpError(400, "Expected a JSON object body");
  return value;
}

function stringValue(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function sanitizePeerName(value: unknown): string {
  const raw = stringValue(value, "peer")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, 80);
  return raw || "peer";
}

function sanitizeFilename(value: unknown): string {
  const raw = stringValue(value).replace(/\\/g, "/");
  const base = path.basename(raw).replace(/[\u0000-\u001f\u007f]/g, "").trim();
  const safe = base.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "");
  return safe || "upload.bin";
}

/**
 * The client sends X-Simmesh-Filename percent-encoded because HTTP headers
 * only carry Latin-1. A legacy or hand-written client may send plain text, so
 * a malformed escape falls back to the raw header instead of failing.
 */
function decodeUploadFilename(value: unknown): string {
  if (typeof value !== "string") return "";
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function decodeBase64(value: string): Buffer {
  const cleaned = value.replace(/\s+/g, "");
  if (cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) {
    throw new HttpError(400, "dataBase64 must be valid base64");
  }
  return Buffer.from(cleaned, "base64");
}

function readBearerToken(req: http.IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (typeof header !== "string") return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1] ?? null;
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store"
  });
  res.end(body);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface SimmeshDaemonOptions {
  /** Requested port. Use 0 in tests to bind an ephemeral port. */
  port?: number;
  config?: SimmeshConfig;
  settings?: Partial<SecuritySettings>;
  /** Test seam for source classification. Production uses the socket address. */
  sourceClassOverride?: SourceClass | ((req: http.IncomingMessage) => SourceClass);
  /** Test seam that receives the decoded filename and bytes of every streamed upload. */
  uploadSink?: (filename: string, content: Buffer) => void;
  /** Test seam for Tailscale IP detection. Production asks the tailscale CLI. */
  detectTailscaleIp?: () => Promise<string | null>;
  /** First delay before re-trying the Tailscale bind; doubles up to 60 s. */
  tailscaleRetryMs?: number;
  log?: (message: string) => void;
}

export interface DaemonStartResult {
  port: number;
  tailscaleIp: string | null;
  addresses: string[];
}

export interface EnsureDaemonResult {
  running: boolean;
  started: boolean;
  info?: NodeInfo;
  error?: string;
}

export function getDaemonStatePath(): string {
  return path.join(getConfigDir(), "daemon.json");
}

function parseDaemonState(value: unknown): DaemonState | null {
  if (!isRecord(value)) return null;
  const pid = value.pid;
  const port = value.port;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return null;
  if (typeof port !== "number" || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
  let tailscaleIp: string | null = null;
  if (typeof value.tailscaleIp === "string" && value.tailscaleIp.trim()) tailscaleIp = value.tailscaleIp.trim();
  const localSecret =
    typeof value.localSecret === "string" && /^[a-f0-9]{64}$/i.test(value.localSecret)
      ? value.localSecret
      : undefined;
  const parsed: DaemonState = {
    pid,
    port,
    startedAt: typeof value.startedAt === "string" ? value.startedAt : new Date().toISOString(),
    tailscaleIp
  };
  if (localSecret) parsed.localSecret = localSecret;
  return parsed;
}

export async function readDaemonState(): Promise<DaemonState | null> {
  let contents: string;
  try {
    contents = await readFile(getDaemonStatePath(), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    return parseDaemonState(JSON.parse(contents));
  } catch {
    return null;
  }
}

export async function writeDaemonState(state: DaemonState): Promise<void> {
  const directory = getConfigDir();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = getDaemonStatePath();
  await writeFile(file, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  if (process.platform !== "win32") await chmod(file, 0o600).catch(() => undefined);
}

async function sweepUploads(maxAgeMs = UPLOAD_MAX_AGE_MS): Promise<void> {
  const directory = getUploadsDir();
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return;
  }
  const cutoff = Date.now() - maxAgeMs;
  await Promise.all(
    entries
      .filter((entry) => entry.isFile())
      .map(async (entry) => {
        const file = path.join(directory, entry.name);
        try {
          const info = await stat(file);
          if (info.mtimeMs < cutoff) await rm(file, { force: true });
        } catch {
          // Best-effort cleanup; a file may disappear while we sweep.
        }
      })
  );
}

let deviceCache: { expiresAt: number; devices: DeviceInfo[] } | null = null;

/** Test seam: discovery in a sandbox reports the host's own simulators and emulators. */
let deviceDiscoveryOverride: (() => Promise<DeviceInfo[]>) | null = null;

/** Use a fixed device list instead of running simctl, adb and emulator. Pass null to restore. */
export function setDeviceDiscovery(discovery: (() => Promise<DeviceInfo[]>) | null): void {
  deviceDiscoveryOverride = discovery;
  deviceCache = null;
}

/**
 * Discovery shells out to simctl, adb and emulator. A short cache keeps the
 * peer list responsive when devices are listed several times in a row.
 */
export async function listCachedDevices(options: { fresh?: boolean } = {}): Promise<DeviceInfo[]> {
  if (!options.fresh && deviceCache && deviceCache.expiresAt > Date.now()) return deviceCache.devices;
  const devices = await (deviceDiscoveryOverride ?? listLocalDevices)();
  deviceCache = { expiresAt: Date.now() + DEVICE_CACHE_TTL_MS, devices };
  return devices;
}

export async function clearDaemonState(): Promise<void> {
  await rm(getDaemonStatePath(), { force: true }).catch(() => undefined);
}

export type DaemonProbe =
  | { kind: "ok"; info: NodeInfo }
  | { kind: "refused" }
  | { kind: "timeout" }
  | { kind: "other" };

function connectionRefused(error: unknown): boolean {
  const cause = isRecord(error) ? error.cause : undefined;
  return isRecord(cause) && cause.code === "ECONNREFUSED";
}

function timedOut(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
}

/** Like probeDaemonInfo, but tells a refused port apart from a hung one. */
export async function probeDaemon(port: number, timeoutMs = 800): Promise<DaemonProbe> {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return { kind: "other" };
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/v1/info`, {
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!response.ok) return { kind: "other" };
    const value: unknown = await response.json();
    if (!isRecord(value) || typeof value.nodeId !== "string" || typeof value.nodeName !== "string") {
      return { kind: "other" };
    }
    return { kind: "ok", info: value as unknown as NodeInfo };
  } catch (error) {
    if (connectionRefused(error)) return { kind: "refused" };
    if (timedOut(error)) return { kind: "timeout" };
    return { kind: "other" };
  }
}

export async function probeDaemonInfo(port: number, timeoutMs = 800): Promise<NodeInfo | null> {
  const probe = await probeDaemon(port, timeoutMs);
  return probe.kind === "ok" ? probe.info : null;
}
/**
 * Split a Windows command line into argv the way CommandLineToArgvW handles
 * the ordinary shapes: double quotes group a path with spaces, backslashes stay
 * literal (no POSIX escaping), and single quotes are accepted as a convenience.
 */
export function parseWindowsCommandLine(commandLine: string): string[] {
  const tokens: string[] = [];
  const text = typeof commandLine === "string" ? commandLine : "";
  let index = 0;
  while (index < text.length) {
    if (/\s/.test(text[index] as string)) {
      index += 1;
      continue;
    }
    let token = "";
    let quoted = false;
    while (index < text.length) {
      const char = text[index] as string;
      index += 1;
      if (char === '"') {
        quoted = !quoted;
        continue;
      }
      if (!quoted && /\s/.test(char)) break;
      token += char;
    }
    tokens.push(token);
  }
  return tokens;
}

/** Last segment of a POSIX or Windows path ("C:\\a\\node.exe" -> "node.exe"). */
function executableBasename(value: string): string {
  return value.slice(Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\")) + 1).toLowerCase();
}

function isNodeExecutableToken(token: string): boolean {
  return /^node(js)?(\.exe)?$/.test(executableBasename(token));
}


const NON_SPACE_RUN = /^\S+/;
const SPACE_RUN = /^\s+/;

function isOurCliPath(candidate: string): boolean {
  const base = path.basename(candidate);
  if (base !== "cli.js" && base !== "cli.ts") return false;
  try {
    const pkgPath = path.join(path.dirname(path.dirname(path.resolve(candidate))), "package.json");
    const pkg: unknown = JSON.parse(readFileSync(pkgPath, "utf8"));
    return isRecord(pkg) && pkg.name === "pi-simmesh";
  } catch {
    return false;
  }
}

/**
 * True when the argv runs this package's CLI with a `daemon` argument: argv[0]
 * is node (the running `execPath` or a path/token ending in node/nodejs), a
 * later argv token is a CLI path by `isCliPath`, and `daemon` follows it.
 */
export function argvLooksLikeSimmeshDaemon(
  argv: readonly string[],
  options: { isCliPath?: (p: string) => boolean; execPath?: string } = {}
): boolean {
  const optionMap = isRecord(options) ? options : {};
  const isCliPath = typeof optionMap.isCliPath === "function" ? (optionMap.isCliPath as (p: string) => boolean) : isOurCliPath;
  const execPath = typeof optionMap.execPath === "string" ? optionMap.execPath : process.execPath;
  const executable = argv[0] ?? "";
  if (executable !== execPath && !isNodeExecutableToken(executable)) return false;
  const cliIndex = argv.findIndex((arg, index) => index > 0 && isCliPath(arg));
  return cliIndex > 0 && argv.slice(cliIndex + 1).includes("daemon");
}

/**
 * Match argv on a Unix `ps -o command=` line, which joins argv with spaces and
 * has already lost those boundaries. Both argv[0] and the CLI path may contain
 * spaces, so try every split of argv[0]: a node executable followed by
 * whitespace, then, after at least one more argv token, a `cli.js`/`cli.ts`
 * path accepted by `isCliPath`, followed by whitespace and `daemon`.
 */
function psCommandLineMatches(commandLine: string, isCliPath: (p: string) => boolean, execPath: string): boolean {
  const line = commandLine.trim();
  // argv[0] may itself contain spaces, so every whitespace-joined prefix is a
  // candidate; only a real node executable can match with the rest of the argv.
  for (let executableEnd = 1; executableEnd < line.length; executableEnd += 1) {
    if (line[executableEnd] !== " ") continue;
    const executable = line.slice(0, executableEnd);
    if (executable !== execPath && !isNodeExecutableToken(executable)) continue;
    const argvStart = executableEnd + (line.slice(executableEnd).match(SPACE_RUN)?.[0].length ?? 0);
    const afterExecutable = line.slice(argvStart);
    const cliFile = /cli\.(?:js|ts)(?=\s)/g;
    for (let match = cliFile.exec(afterExecutable); match; match = cliFile.exec(afterExecutable)) {
      const relativeCliEnd = match.index + match[0].length;
      // `daemon` is the argv token right after the CLI path.
      const rest = afterExecutable.slice(relativeCliEnd);
      const spaces = rest.match(SPACE_RUN)?.[0].length ?? 0;
      if (rest.slice(spaces).match(NON_SPACE_RUN)?.[0] !== "daemon") continue;
      for (let start = 0; start <= match.index; start += 1) {
        if (afterExecutable[start] !== "/") continue;
        if (!(start === 0 || afterExecutable[start - 1] === " ")) continue;
        if (isCliPath(afterExecutable.slice(start, relativeCliEnd))) return true;
      }
    }
  }
  return false;
}
/**
 * Pure decision for the command line of a process, so it can be unit-tested on
 * every OS. Pass the exact argv (Linux `/proc/<pid>/cmdline`, Windows CIM
 * `CommandLine`), or a Unix `ps` line where argv was joined with spaces.
 *
 * - Windows: the line is parsed with `parseWindowsCommandLine` around quotes,
 *   then checked as exact argv.
 * - Unix: an NUL-delimited line is exact argv; anything else is treated as
 *   `ps` output and matched with `psCommandLineMatches`.
 */
export function matchesSimmeshDaemonCommandLine(
  commandLine: string,
  options: { isCliPath?: (p: string) => boolean; execPath?: string; platform?: NodeJS.Platform } = {}
): boolean {
  if (typeof commandLine !== "string" || !commandLine.trim()) return false;
  const optionMap = isRecord(options) ? options : {};
  const isCliPath = typeof optionMap.isCliPath === "function" ? (optionMap.isCliPath as (p: string) => boolean) : isOurCliPath;
  const execPath = typeof optionMap.execPath === "string" ? optionMap.execPath : process.execPath;
  const platform = typeof optionMap.platform === "string" ? (optionMap.platform as NodeJS.Platform) : process.platform;
  const exact = commandLine.split("\0").filter((token) => token.length > 0);
  if (platform === "win32") {
    // CIM quotes paths with spaces; the exact argv form is NUL-delimited.
    const argv = exact.length >= 3 ? exact : parseWindowsCommandLine(commandLine);
    return argvLooksLikeSimmeshDaemon(argv, { isCliPath, execPath });
  }
  if (exact.length >= 3 && argvLooksLikeSimmeshDaemon(exact, { isCliPath, execPath })) return true;
  return psCommandLineMatches(commandLine, isCliPath, execPath);
}

/** Run `file` with `args` and return its trimmed output, or null when it fails or prints nothing. */
function execFileLine(file: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      execFile(file, args, { timeout: 2000, windowsHide: true }, (error, stdout) => {
        const line = String(stdout ?? "").trim();
        resolve(error || !line ? null : line);
      });
    } catch {
      resolve(null);
    }
  });
}

/**
 * Read the command line of `pid` for `matchesSimmeshDaemonCommandLine`, or
 * null when it cannot be read.
 *
 * - Linux: `/proc/<pid>/cmdline`, a NUL-delimited argv (handles spaces).
 * - macOS and other Unix: `ps -p <pid> -o command=`, which joins argv with spaces.
 * - Windows: `Win32_Process.CommandLine` through PowerShell and CIM.
 */
async function readProcessCommandLine(pid: number): Promise<string | null> {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return null;
  if (process.platform === "linux") {
    try {
      const raw = await readFile(`/proc/${pid}/cmdline`, "utf8");
      const argv = raw.split("\0").filter((part) => part.length > 0);
      return argv.length > 0 ? argv.join("\0") : null;
    } catch {
      return null;
    }
  }
  if (process.platform === "win32") {
    const script = "(Get-CimInstance Win32_Process -Filter 'ProcessId=" + pid + "').CommandLine";
    return execFileLine("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]);
  }
  return execFileLine("ps", ["-p", String(pid), "-o", "command="]);
}

/**
 * True when `pid` is a node process running this package's CLI as `daemon`.
 * Used before signalling a PID from daemon.json when the daemon cannot be asked.
 *
 * Fails closed: an invalid or own PID, a missing process, an unreadable command
 * line, or, on Windows, a PowerShell/CIM failure or empty output all return
 * false, so a caller never signals a process it could not identify.
 */
export async function looksLikeSimmeshDaemon(pid: number): Promise<boolean> {
  const commandLine = await readProcessCommandLine(pid);
  if (!commandLine) return false;
  return matchesSimmeshDaemonCommandLine(commandLine);
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export class SimmeshDaemon {
  private readonly options: SimmeshDaemonOptions;
  private readonly pairing = new PairingManager();
  private config: SimmeshConfig | null = null;
  private servers: http.Server[] = [];
  private tailscaleIp: string | null = null;
  private port = 0;
  /** Port this process actually bound, used to report restartRequired accurately. */
  private boundPort = 0;
  private boundTailscaleOnly = true;
  private stateWritten = false;
  private localSecret: string | null = null;
  private mcpHandler: HttpMcpHandler | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;
  private tailscaleBound = false;
  private tailscaleTimer: NodeJS.Timeout | null = null;

  constructor(options: SimmeshDaemonOptions = {}) {
    this.options = options;
  }

  get isRunning(): boolean {
    return this.servers.length > 0;
  }

  get listeningPort(): number {
    return this.port;
  }

  get localTailscaleIp(): string | null {
    return this.tailscaleIp;
  }

  private log(message: string): void {
    this.options.log?.(`[pi-simmesh] ${message}`);
  }

  async start(): Promise<DaemonStartResult> {
    if (this.servers.length > 0) throw new Error("Simmesh daemon is already running");

    const config = this.options.config ?? (await loadConfig());
    this.config = this.options.settings
      ? await updateSettings(config, { ...config.settings, ...this.options.settings })
      : config;

    const requestedPort = this.options.port ?? this.config.settings.port;
    if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
      throw new RangeError("port must be an integer between 0 and 65535");
    }

    this.localSecret = randomBytes(32).toString("hex");
    this.boundTailscaleOnly = this.config.settings.tailscaleOnly;
    await sweepUploads().catch(() => undefined);
    this.startUploadSweep();
    this.tailscaleIp = await this.detectTailscaleIp();
    let retryTailscale = false;
    try {
      if (this.config.settings.tailscaleOnly) {
        const loopback = await this.listen("127.0.0.1", requestedPort);
        this.servers.push(loopback);
        this.port = (loopback.address() as AddressInfo).port;
        if (this.tailscaleIp && this.tailscaleIp !== "127.0.0.1") {
          try {
            this.servers.push(await this.listen(this.tailscaleIp, this.port));
            this.tailscaleBound = true;
          } catch (error) {
            this.log(`Could not bind ${this.tailscaleIp}: ${(error as Error).message}`);
            retryTailscale = true;
          }
        } else {
          this.log(`No Tailscale IP detected yet; listening on loopback only (port ${this.port}).`);
          retryTailscale = true;
        }
      } else {
        const all = await this.listen("0.0.0.0", requestedPort);
        this.servers.push(all);
        this.port = (all.address() as AddressInfo).port;
      }
    } catch (error) {
      await this.stop();
      throw error;
    }

    this.boundPort = this.port;
    const state: DaemonState = {
      pid: process.pid,
      port: this.port,
      startedAt: new Date().toISOString(),
      tailscaleIp: this.tailscaleIp,
      ...(this.localSecret ? { localSecret: this.localSecret } : {})
    };
    try {
      await writeDaemonState(state);
      this.stateWritten = true;
    } catch (error) {
      this.log(`Could not write daemon state: ${(error as Error).message}`);
    }
    // tailscaled often starts after a login service; keep trying to bind it.
    if (retryTailscale) this.scheduleTailscaleRetry(this.options.tailscaleRetryMs ?? TAILSCALE_RETRY_INITIAL_MS);

    const addresses = this.servers.map((server) => {
      const address = server.address() as AddressInfo;
      return `${address.address}:${address.port}`;
    });
    return { port: this.port, tailscaleIp: this.tailscaleIp, addresses };
  }

  async stop(): Promise<void> {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    if (this.tailscaleTimer) {
      clearTimeout(this.tailscaleTimer);
      this.tailscaleTimer = null;
    }
    this.tailscaleBound = false;
    const servers = this.servers;
    this.servers = [];
    await Promise.all(
      servers.map(
        (server) =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections();
          })
      )
    );
    if (this.stateWritten) {
      const state = await readDaemonState().catch(() => null);
      if (state?.pid === process.pid) await clearDaemonState();
      this.stateWritten = false;
    }
  }

  private detectTailscaleIp(): Promise<string | null> {
    return (this.options.detectTailscaleIp ?? getLocalTailscaleIp)().catch(() => null);
  }

  /** Retry the Tailscale bind with exponential backoff capped at TAILSCALE_RETRY_MAX_MS. */
  private scheduleTailscaleRetry(delayMs: number): void {
    if (this.tailscaleTimer || this.servers.length === 0 || this.tailscaleBound) return;
    const timer = setTimeout(() => {
      this.tailscaleTimer = null;
      void this.retryTailscaleBind(delayMs);
    }, delayMs);
    timer.unref();
    this.tailscaleTimer = timer;
  }

  private async retryTailscaleBind(lastDelayMs: number): Promise<void> {
    if (this.servers.length === 0 || this.tailscaleBound) return;
    const ip = await this.detectTailscaleIp();
    if (this.servers.length === 0) return;
    if (ip && ip !== "127.0.0.1") {
      try {
        const server = await this.listen(ip, this.port);
        if (this.servers.length === 0) {
          server.close();
          return;
        }
        this.servers.push(server);
        this.tailscaleBound = true;
        this.tailscaleIp = ip;
        this.log(`Tailscale is up; now also listening on ${ip}:${this.port}.`);
        if (this.stateWritten) {
          const state = await readDaemonState().catch(() => null);
          if (state?.pid === process.pid) await writeDaemonState({ ...state, tailscaleIp: ip }).catch(() => undefined);
        }
        return;
      } catch (error) {
        this.log(`Could not bind ${ip}: ${(error as Error).message}`);
      }
    }
    this.scheduleTailscaleRetry(Math.min(lastDelayMs * 2, TAILSCALE_RETRY_MAX_MS));
  }

  /** Periodic upload cleanup; unref() keeps it from holding the process open. */
  private startUploadSweep(): void {
    if (this.sweepTimer) return;
    const timer = setInterval(() => {
      void sweepUploads().catch(() => undefined);
    }, UPLOAD_SWEEP_INTERVAL_MS);
    timer.unref();
    this.sweepTimer = timer;
  }

  private listen(host: string, port: number): Promise<http.Server> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        void this.handle(req, res);
      });
      server.requestTimeout = 15 * 60_000;
      server.headersTimeout = 60_000;
      server.keepAliveTimeout = 5_000;
      server.once("error", reject);
      server.listen(port, host, () => {
        server.off("error", reject);
        server.on("error", (error) => this.log(`HTTP server error: ${error.message}`));
        resolve(server);
      });
    });
  }

  private resolveSourceClass(req: http.IncomingMessage): SourceClass {
    const override = this.options.sourceClassOverride;
    if (typeof override === "function") return override(req);
    if (override) return override;
    return classifyIp(req.socket.remoteAddress ?? "");
  }

  private hasValidLocalSecret(req: http.IncomingMessage): boolean {
    const header = req.headers["x-simmesh-local-secret"];
    if (typeof header !== "string" || !this.localSecret) return false;
    const provided = Buffer.from(header, "utf8");
    const expected = Buffer.from(this.localSecret, "utf8");
    return provided.length === expected.length && timingSafeEqual(provided, expected);
  }

  private hasValidBearer(req: http.IncomingMessage): boolean {
    const token = readBearerToken(req);
    if (!token || !this.config) return false;
    return this.config.inboundTokens.some((record) => verifyToken(token, record.tokenHash));
  }

  /**
   * Admin routes (settings, pairing codes, token revocation, shutdown) are only
   * reachable from loopback and only accept the per-process local secret. A
   * paired bearer token is deliberately not enough: it must never unlock the
   * host's own administration surface.
   */
  private authorizeLocalAdmin(req: http.IncomingMessage, sourceClass: SourceClass): void {
    this.requireLoopback(sourceClass);
    if (!this.hasValidLocalSecret(req)) {
      throw new HttpError(401, "X-Simmesh-Local-Secret is required");
    }
  }

  private authorizeLoopback(req: http.IncomingMessage): void {
    if (this.hasValidLocalSecret(req) || this.hasValidBearer(req)) return;
    throw new HttpError(401, "X-Simmesh-Local-Secret or a valid bearer token is required");
  }

  private authorizeProtected(req: http.IncomingMessage, sourceClass: SourceClass): void {
    if (sourceClass === "loopback") {
      this.authorizeLoopback(req);
      return;
    }
    if (!this.hasValidBearer(req)) {
      throw new HttpError(401, "A valid bearer token is required");
    }
  }

  private authorizeMcp(req: http.IncomingMessage, sourceClass: SourceClass): boolean {
    if (sourceClass === "loopback") return this.hasValidLocalSecret(req) || this.hasValidBearer(req);
    if (this.hasValidBearer(req)) return true;
    if (!this.config) return false;
    return !this.pairing.requiresPin(sourceClass, this.config.settings);
  }

  private rejectProxyHeaders(req: http.IncomingMessage, sourceClass: SourceClass): void {
    // Browsers always attach Origin to cross-origin requests. Rejecting it for
    // every source closes DNS rebinding regardless of the PIN settings.
    if (req.headers.origin !== undefined) {
      throw new HttpError(403, "Requests carrying an Origin header are rejected");
    }
    if (sourceClass !== "loopback") return;
    for (const rawName of Object.keys(req.headers)) {
      const name = rawName.toLowerCase();
      if (LOOPBACK_FORBIDDEN_HEADERS.has(name) || name.startsWith("tailscale-user-")) {
        throw new HttpError(403, `Loopback requests must not carry the ${name} header`);
      }
    }
  }

  private requireJsonContentType(req: http.IncomingMessage): void {
    const header = req.headers["content-type"];
    const mediaType = typeof header === "string" ? header.split(";")[0]?.trim().toLowerCase() : "";
    if (mediaType !== "application/json") {
      throw new HttpError(415, "Content-Type: application/json is required");
    }
  }

  /**
   * Read and parse a JSON request body.
   *
   * This deliberately uses explicit stream listeners instead of
   * `for await (const chunk of req)`. Throwing out of the async iterator calls
   * its `return()`, which destroys the IncomingMessage and the underlying TCP
   * socket; on Windows that sends a RST before the client can read the 413
   * response (write ECONNRESET). Draining with `req.resume()` keeps the socket
   * alive so the response flushes cleanly.
   */
  private readJson(req: http.IncomingMessage, limit: number): Promise<unknown> {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > limit) {
      // Nothing was read yet; handle() resumes the request so the unread bytes
      // drain without being buffered in RAM.
      return Promise.reject(new HttpError(413, "Request body is too large"));
    }
    return new Promise<unknown>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      let settled = false;

      const cleanup = (): void => {
        req.off("data", onData);
        req.off("end", onEnd);
        req.off("error", onError);
        req.off("aborted", onAborted);
      };
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };

      const onData = (chunk: Buffer | string): void => {
        if (settled) return;
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buffer.length;
        if (total > limit) {
          chunks.length = 0;
          settled = true;
          cleanup();
          // Discard the rest of the body without buffering or destroying the
          // socket, then let handle() write the 413 on the live connection.
          req.resume();
          reject(new HttpError(413, "Request body is too large"));
          return;
        }
        chunks.push(buffer);
      };

      const onEnd = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        if (chunks.length === 0) {
          resolve(undefined);
          return;
        }
        const text = Buffer.concat(chunks).toString("utf8").trim();
        chunks.length = 0;
        if (!text) {
          resolve(undefined);
          return;
        }
        try {
          resolve(JSON.parse(text));
        } catch {
          reject(new HttpError(400, "Request body is not valid JSON"));
        }
      };

      const onError = (error: Error): void => {
        fail(error);
      };

      const onAborted = (): void => {
        fail(new HttpError(400, "Request body was aborted"));
      };

      req.on("data", onData);
      req.on("end", onEnd);
      req.on("error", onError);
      req.on("aborted", onAborted);
    });
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    res.setHeader("X-Content-Type-Options", "nosniff");
    const method = (req.method ?? "GET").toUpperCase();
    let pathname = "/";
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      pathname = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, "") : url.pathname;
    } catch {
      sendJson(res, 400, { ok: false, error: "Invalid request URL" });
      return;
    }

    const sourceClass = this.resolveSourceClass(req);
    if (!this.config || !isSourceAllowed(sourceClass, this.config.settings)) {
      sendJson(res, 403, { ok: false, error: `Source ${sourceClass} is not allowed by current settings` });
      return;
    }

    try {
      this.rejectProxyHeaders(req, sourceClass);

      if (method === "GET" && pathname === "/api/v1/info") {
        sendJson(res, 200, await this.buildInfo(sourceClass));
        return;
      }
      if (method === "POST" && pathname === "/api/v1/pair") {
        // Loopback callers are the host's own CLI/extension and must prove they
        // read the per-process secret from daemon.json.
        if (sourceClass === "loopback") this.authorizeLocalAdmin(req, sourceClass);
        this.requireJsonContentType(req);
        await this.handlePair(req, res, sourceClass);
        return;
      }
      if (pathname === "/mcp") {
        if (!this.authorizeMcp(req, sourceClass)) {
          throw new HttpError(401, "A valid bearer token is required");
        }
        if (method !== "POST" && method !== "GET" && method !== "DELETE") {
          throw new HttpError(405, "Method not allowed");
        }
        if (method === "POST") this.requireJsonContentType(req);
        const body = method === "POST" ? await this.readJson(req, MCP_BODY_LIMIT) : undefined;
        if (method === "POST" && body === undefined) throw new HttpError(400, "Missing JSON-RPC body");
        await this.handleMcp(req, res, body);
        return;
      }

      if (pathname === "/api/v1/code/generate") {
        this.authorizeLocalAdmin(req, sourceClass);
        if (method !== "POST") throw new HttpError(405, "Method not allowed");
        const active = this.pairing.generateCode();
        sendJson(res, 200, active);
        return;
      }
      if (pathname === "/api/v1/settings") {
        this.authorizeLocalAdmin(req, sourceClass);
        if (method !== "POST") throw new HttpError(405, "Method not allowed");
        this.requireJsonContentType(req);
        await this.handleSettings(req, res);
        return;
      }
      if (pathname === "/api/v1/peers") {
        this.requireLoopback(sourceClass);
        this.authorizeLoopback(req);
        if (method !== "GET") throw new HttpError(405, "Method not allowed");
        sendJson(res, 200, {
          nodeId: this.config.nodeId,
          nodeName: this.config.nodeName,
          peers: this.config.peers.map(({ token: _token, ...peer }) => peer)
        });
        return;
      }
      if (pathname === "/api/v1/tokens/revoke") {
        this.authorizeLocalAdmin(req, sourceClass);
        if (method !== "POST") throw new HttpError(405, "Method not allowed");
        this.requireJsonContentType(req);
        await this.handleRevoke(req, res);
        return;
      }
      if (pathname === "/api/v1/shutdown") {
        this.authorizeLocalAdmin(req, sourceClass);
        if (method !== "POST") throw new HttpError(405, "Method not allowed");
        sendJson(res, 200, { ok: true });
        setTimeout(() => {
          void this.stop().catch(() => undefined);
        }, 25);
        return;
      }

      this.authorizeProtected(req, sourceClass);

      if (pathname === "/api/v1/devices" && method === "GET") {
        const fresh = new URL(req.url ?? "/", "http://localhost").searchParams.get("fresh") === "1";
        const devices = await listCachedDevices({ fresh });
        sendJson(res, 200, {
          ok: true,
          nodeId: this.config.nodeId,
          nodeName: this.config.nodeName,
          devices
        });
        return;
      }
      if (pathname === "/api/v1/exec" && method === "POST") {
        this.requireJsonContentType(req);
        const body = asRecord(await this.readJson(req, EXEC_BODY_LIMIT));
        if (typeof body.command !== "string" || !body.command.trim()) {
          throw new HttpError(400, "command is required");
        }
        const request = { ...body } as unknown as ExecRequest;
        const installing = request.command.trim().toLowerCase() === "install";
        if (installing && !request.artifactPath && typeof request.appPath === "string") {
          request.artifactPath = request.appPath;
        }
        const remote = sourceClass !== "loopback";
        let uploadedArtifact: string | null = null;
        if (remote) {
          this.enforceRemoteExecPolicy(request);
          scopeRemoteSession(request);
          if (request.platform === undefined) {
            const issue = resolveRemotePlatform(request, request.device ? await listCachedDevices() : []);
            if (issue) throw new HttpError(issue.status, issue.message);
          }
          if (installing && typeof request.artifactPath === "string") {
            uploadedArtifact = path.resolve(request.artifactPath);
          }
        }
        try {
          const result = await runAgentDeviceCommand(request);
          sendJson(res, 200, result);
        } finally {
          if (uploadedArtifact) await rm(uploadedArtifact, { force: true }).catch(() => undefined);
        }
        return;
      }
      if (pathname === "/api/v1/upload" && method === "POST") {
        await this.handleUpload(req, res);
        return;
      }

      throw new HttpError(404, "Not found");
    } catch (error) {
      if (error instanceof HttpError) {
        if (error.status === 401) {
          res.setHeader("WWW-Authenticate", 'Bearer realm="pi-simmesh"');
        }
        if (error.status === 413) {
          // Discard unread body bytes without buffering them in RAM. Do not set
          // "Connection: close": when !req.complete, Node's resOnFinish calls
          // socket.destroy(), which sends a TCP RST on Windows and throws away
          // the 413 response before the client reads it (write ECONNABORTED).
          // Letting Node keep the connection alive flushes the response cleanly.
          req.resume();
        }
        sendJson(res, error.status, { ok: false, error: error.message });
        return;
      }
      this.log(`Request failed: ${(error as Error).message}`);
      sendJson(res, 500, { ok: false, error: "Internal server error" });
    }
  }

  private requireLoopback(sourceClass: SourceClass): void {
    if (sourceClass !== "loopback") {
      throw new HttpError(403, "This route is available from loopback only");
    }
  }

  private async refreshConfig(): Promise<SimmeshConfig> {
    const config = await loadConfig();
    this.config = config;
    return config;
  }

  /** Same policy the daemon HTTP MCP endpoint applies to remote callers. */
  private enforceRemoteExecPolicy(request: ExecRequest): void {
    try {
      enforceRemoteExecPolicy(request, getUploadsDir());
    } catch (error) {
      const status = (error as { status?: unknown }).status;
      throw new HttpError(typeof status === "number" ? status : 400, (error as Error).message);
    }
  }

  private async buildInfo(sourceClass: SourceClass): Promise<NodeInfo> {
    const config = this.config;
    if (!config) throw new HttpError(500, "Daemon is not ready");
    return {
      nodeId: config.nodeId,
      nodeName: config.nodeName,
      os: process.platform,
      arch: process.arch,
      version: await getPackageVersion(),
      port: this.port,
      tailscaleIp: this.tailscaleIp,
      requirePin: this.pairing.requiresPin(sourceClass, config.settings),
      sourceClass,
      ...(sourceClass === "loopback" ? { pid: process.pid } : {})
    };
  }

  private async handlePair(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    sourceClass: SourceClass
  ): Promise<void> {
    const config = await this.refreshConfig();
    const body = asRecord(await this.readJson(req, SMALL_BODY_LIMIT));
    const peerName = sanitizePeerName(body.peerName);
    const peerNodeId = stringValue(body.peerNodeId).trim().slice(0, 128);
    const code = typeof body.code === "string" ? body.code.trim() : "";

    if (this.pairing.requiresPin(sourceClass, config.settings)) {
      if (!code) throw new HttpError(401, "A pairing code is required for this source");
      const verified = this.pairing.verifyAndConsumeCode(code);
      if (!verified.ok) throw new HttpError(401, verified.error ?? "Invalid pairing code");
    }

    const token = generateToken();
    // Deduplicate by stable node identity so two hosts with the same display
    // name never evict each other. Legacy callers without a node id fall back
    // to the display name.
    config.inboundTokens = config.inboundTokens.filter((record) =>
      peerNodeId ? record.peerNodeId !== peerNodeId : record.peerName !== peerName
    );
    await addInboundToken(config, {
      peerName,
      ...(peerNodeId ? { peerNodeId } : {}),
      token,
      sourceClass
    });
    sendJson(res, 200, {
      ok: true,
      token,
      nodeId: config.nodeId,
      peerNodeId: config.nodeId,
      nodeName: config.nodeName,
      os: process.platform
    });
  }

  private async handleSettings(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const config = await this.refreshConfig();
    const body = asRecord(await this.readJson(req, SMALL_BODY_LIMIT));
    const source = isRecord(body.settings) ? body.settings : body;
    const patch: Partial<SecuritySettings> = {};
    for (const key of ["tailscaleOnly", "requirePinTailscale", "requirePinOther", "autoStartDaemon"] as const) {
      if (source[key] !== undefined) {
        if (typeof source[key] !== "boolean") throw new HttpError(400, `${key} must be a boolean`);
        patch[key] = source[key] as boolean;
      }
    }
    if (source.port !== undefined) {
      if (typeof source.port !== "number" || !Number.isInteger(source.port) || source.port < 1 || source.port > 65535) {
        throw new HttpError(400, "port must be an integer between 1 and 65535");
      }
      patch.port = source.port;
    }

    const before = { ...config.settings };
    await updateSettings(config, patch);
    // Compare against the binding this process actually has, not the file it
    // just wrote. Otherwise changing port twice reports the wrong answer.
    const restartRequired =
      config.settings.port !== (this.boundPort || before.port) ||
      config.settings.tailscaleOnly !== this.boundTailscaleOnly;
    sendJson(res, 200, { settings: config.settings, restartRequired });
  }

  private async handleRevoke(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = asRecord(await this.readJson(req, SMALL_BODY_LIMIT));
    const key = stringValue(body.peerName).trim() || stringValue(body.id).trim();
    if (!key) throw new HttpError(400, "peerName or id is required");
    const config = await this.refreshConfig();
    const revoked = await revokeInboundToken(config, key);
    sendJson(res, 200, { ok: true, revoked });
  }

  private mediaType(req: http.IncomingMessage): string {
    const header = req.headers["content-type"];
    return typeof header === "string" ? (header.split(";")[0]?.trim().toLowerCase() ?? "") : "";
  }

  private async prepareUploadTarget(filename: string): Promise<{ uploadId: string; target: string }> {
    const uploadId = randomUUID();
    const directory = getUploadsDir();
    await mkdir(directory, { recursive: true, mode: UPLOAD_DIR_MODE });
    if (process.platform !== "win32") await chmod(directory, UPLOAD_DIR_MODE).catch(() => undefined);
    return { uploadId, target: path.join(directory, `${uploadId}-${filename}`) };
  }

  /**
   * Raw-body upload used for large .apk/.ipa files. The body is streamed to
   * disk with a byte counter so a multi-gigabyte artifact never sits in RAM.
   */
  private async streamUpload(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const requestedName = decodeUploadFilename(req.headers["x-simmesh-filename"]);
    const filename = sanitizeFilename(requestedName);
    const { uploadId, target } = await this.prepareUploadTarget(filename);
    const declared = Number(req.headers["content-length"] ?? Number.NaN);
    if (Number.isFinite(declared) && declared > MAX_UPLOAD_BYTES) {
      throw new HttpError(413, "Upload exceeds the 250 MB limit");
    }

    let received = 0;
    let tooLarge = false;
    let failure: string | null = null;
    const sinkChunks: Buffer[] = [];
    const out = createWriteStream(target, { mode: 0o600, flags: "wx" });
    // Keep a listener attached so an asynchronous disk error can never crash
    // the daemon as an unhandled "error" event.
    out.on("error", (error: Error) => {
      failure = failure ?? error.message;
    });
    try {
      for await (const chunk of req) {
        if (failure) break;
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
        if (this.options.uploadSink) sinkChunks.push(buffer);
        received += buffer.length;
        if (received > MAX_UPLOAD_BYTES) {
          tooLarge = true;
          break;
        }
        if (!out.write(buffer)) {
          await new Promise<void>((resolve, reject) => {
            const onDrain = (): void => {
              out.off("error", onError);
              resolve();
            };
            const onError = (error: Error): void => {
              out.off("drain", onDrain);
              reject(error);
            };
            out.once("drain", onDrain);
            out.once("error", onError);
          });
        }
      }
      if (!failure) {
        await new Promise<void>((resolve) => {
          out.end(() => resolve());
        });
      }
      if (out.errored && !failure) failure = out.errored.message;
    } catch (error) {
      failure = failure ?? (error as Error).message;
    } finally {
      out.destroy();
    }

    if (tooLarge || failure) {
      await rm(target, { force: true }).catch(() => undefined);
      if (tooLarge) throw new HttpError(413, "Upload exceeds the 250 MB limit");
      throw new HttpError(400, `Upload failed: ${failure ?? "stream closed early"}`);
    }
    if (received === 0) {
      await rm(target, { force: true }).catch(() => undefined);
      throw new HttpError(400, "Upload body is empty");
    }

    if (this.options.uploadSink) this.options.uploadSink(requestedName, Buffer.concat(sinkChunks));
    const payload: UploadResponse = { uploadId, path: target };
    sendJson(res, 200, payload);
  }

  private async handleUpload(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const mediaType = this.mediaType(req);
    if (mediaType === "application/octet-stream") {
      await this.streamUpload(req, res);
      return;
    }
    this.requireJsonContentType(req);
    const body = asRecord(await this.readJson(req, JSON_UPLOAD_BODY_LIMIT));
    if (typeof body.dataBase64 !== "string") {
      throw new HttpError(400, "dataBase64 is required");
    }
    const filename = sanitizeFilename(body.filename);
    const data = decodeBase64(body.dataBase64);
    if (data.length > MAX_UPLOAD_BYTES) {
      throw new HttpError(413, "Upload exceeds the 250 MB limit");
    }
    const { uploadId, target } = await this.prepareUploadTarget(filename);
    await writeFile(target, data, { mode: 0o600 });
    const payload: UploadResponse = { uploadId, path: target };
    sendJson(res, 200, payload);
  }

  private async handleMcp(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    body: unknown
  ): Promise<void> {
    this.mcpHandler ??= (await import("./mcp-server.js")).createHttpMcpHandler();
    await this.mcpHandler(req, res, body);
  }
}

const ensurePromises = new Map<number, Promise<EnsureDaemonResult>>();

export async function ensureLocalDaemon(options: { port?: number; waitMs?: number } = {}): Promise<EnsureDaemonResult> {
  const port = options.port ?? (await loadConfig()).settings.port;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return { running: false, started: false, error: `Invalid daemon port: ${String(port)}` };
  }
  const existing = await probeDaemonInfo(port, 600);
  if (existing) return { running: true, started: false, info: existing };

  const pending = ensurePromises.get(port);
  if (pending) return pending;

  const promise = (async (): Promise<EnsureDaemonResult> => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const compiled = path.join(here, "cli.js");
    const source = path.join(here, "cli.ts");
    const args = ["daemon", "--port", String(port)];
    let command: string;
    let commandArgs: string[];
    if (existsSync(compiled)) {
      command = process.execPath;
      commandArgs = [compiled, ...args];
    } else if (existsSync(source)) {
      command = process.execPath;
      commandArgs = ["--import", "tsx", source, ...args];
    } else {
      return { running: false, started: false, error: "Cannot locate the pi-simmesh CLI entry point" };
    }

    let spawnError: string | undefined;
    let logFd: number | undefined;
    try {
      try {
        await mkdir(getConfigDir(), { recursive: true, mode: 0o700 });
        logFd = openSync(path.join(getConfigDir(), "daemon.log"), "a", 0o600);
      } catch {
        logFd = undefined;
      }
      const child = spawn(command, commandArgs, {
        detached: true,
        stdio: ["ignore", "ignore", logFd ?? "ignore"],
        windowsHide: true,
        env: { ...process.env, SIMMESH_HOME: getConfigDir() }
      });
      child.once("error", (error) => {
        spawnError = error.message;
      });
      child.unref();
    } catch (error) {
      return { running: false, started: false, error: (error as Error).message };
    } finally {
      if (logFd !== undefined) closeSync(logFd);
    }

    const deadline = Date.now() + (options.waitMs ?? 6000);
    while (Date.now() < deadline) {
      const info = await probeDaemonInfo(port, 400);
      if (info) return { running: true, started: true, info };
      if (spawnError) return { running: false, started: false, error: spawnError };
      await delay(100);
    }
    return {
      running: false,
      started: true,
      error: `Daemon did not become healthy on port ${port}`
    };
  })();

  ensurePromises.set(port, promise);
  try {
    return await promise;
  } finally {
    ensurePromises.delete(port);
  }
}

export async function stopLocalDaemon(options: { port?: number } = {}): Promise<{ stopped: boolean; port: number }> {
  const state = await readDaemonState();
  const configured = await loadConfig().catch(() => null);
  const port = options.port ?? state?.port ?? configured?.settings.port ?? 0;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return { stopped: false, port };

  let stopped = false;
  let secretRejected = false;
  let refused = false;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/v1/shutdown`, {
      method: "POST",
      headers: state?.localSecret ? { "X-Simmesh-Local-Secret": state.localSecret } : {},
      signal: AbortSignal.timeout(DEFAULT_PAIR_PORT_TIMEOUT_MS)
    });
    stopped = response.ok;
    secretRejected = response.status === 401 || response.status === 403;
  } catch (error) {
    stopped = false;
    refused = connectionRefused(error);
  }

  const pid = state?.pid;
  let signalled = false;
  if (!stopped && !secretRejected && pid && pid !== process.pid) {
    // daemon.json can outlive its daemon (crash, reboot) and the PID may now
    // belong to an unrelated process. Signal it only when this node's daemon
    // answers on the recorded port and reports that PID, or, if the daemon is
    // hung, when the PID is still a node process running our daemon command.
    const probe = refused && port === state.port ? ({ kind: "refused" } as const) : await probeDaemon(state.port);
    let shouldSignal = false;
    if (probe.kind === "ok") {
      const sameNode = Boolean(configured && probe.info.nodeId === configured.nodeId);
      // Daemons from before /info reported a pid fall back to the command line check.
      shouldSignal =
        sameNode && (probe.info.pid === undefined ? await looksLikeSimmeshDaemon(pid) : probe.info.pid === pid);
    } else if (probe.kind === "timeout") {
      shouldSignal = await looksLikeSimmeshDaemon(pid);
    } else if (probe.kind === "refused") {
      // Nothing listens on the recorded port, so the recorded daemon is gone.
      await clearDaemonState();
    }
    if (shouldSignal) {
      try {
        process.kill(pid, "SIGTERM");
        stopped = true;
        signalled = true;
      } catch {
        stopped = false;
      }
    }
  }

  if (stopped) {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      if (signalled && pid && !processAlive(pid)) break;
      const probe = await probeDaemon(port, 200);
      if (probe.kind === "refused" || (!signalled && probe.kind !== "ok")) break;
      await delay(100);
    }
    await clearDaemonState();
  }
  return { stopped, port };
}