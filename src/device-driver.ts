import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { DeviceInfo, ExecRequest, ExecResponse } from "./types.js";

const DEFAULT_TIMEOUT_MS = 60_000;
const INSTALL_TIMEOUT_MS = 10 * 60_000;
const MAX_TIMEOUT_MS = 10 * 60_000;
const MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const ARTIFACT_EXTENSIONS = new Set([".apk", ".ipa", ".app", ".app.zip"]);
const require = createRequire(import.meta.url);

function artifactExtension(file: string): string {
  const name = path.basename(file).toLowerCase();
  return name.endsWith(".app.zip") ? ".app.zip" : path.extname(name);
}

interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  error?: string;
}

interface RunOptions {
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
}

export interface AgentDeviceCommandOptions {
  /**
   * Run this JavaScript entry instead of the installed agent-device package.
   * Tests use it to point at a temporary fake without touching node_modules.
   */
  agentDeviceEntry?: string;
}

function runFile(file: string, args: string[], options: RunOptions): Promise<CommandResult> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        encoding: "utf8",
        timeout: options.timeoutMs,
        maxBuffer: MAX_BUFFER_BYTES,
        windowsHide: true,
        env: options.env ?? process.env
      },
      (error, stdout, stderr) => {
        const detail = error as (NodeJS.ErrnoException & { killed?: boolean; signal?: string }) | null;
        const bufferOverflow = detail?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
        resolve({
          stdout: stdout ?? "",
          stderr: stderr ?? "",
          exitCode: error ? (typeof error.code === "number" ? error.code : null) : 0,
          timedOut: !bufferOverflow && detail?.killed === true && detail?.signal === "SIGTERM",
          error: bufferOverflow
            ? "Command output exceeded the 32 MB buffer limit"
            : error?.message
        });
      }
    );
  });
}

function clampTimeout(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(1000, Math.min(MAX_TIMEOUT_MS, Math.trunc(value)));
}

function timeoutFor(request: ExecRequest): number {
  const fallback = request.command.toLowerCase() === "install" ? INSTALL_TIMEOUT_MS : DEFAULT_TIMEOUT_MS;
  return clampTimeout(request.timeoutMs, fallback);
}

export function getAndroidSdkRoot(): string | null {
  const localAppData = process.env.LOCALAPPDATA;
  const candidates = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    path.join(homedir(), "Android", "Sdk"),
    path.join(homedir(), "Library", "Android", "sdk"),
    localAppData ? path.join(localAppData, "Android", "Sdk") : undefined
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const resolved = path.resolve(candidate);
    if (!existsSync(resolved)) continue;
    // A stale ANDROID_HOME must not shadow a real SDK. Only accept directories that
    // actually contain the tools we use.
    if (
      existsSync(path.join(resolved, "platform-tools")) ||
      existsSync(path.join(resolved, "emulator"))
    ) {
      return resolved;
    }
  }
  return null;
}

const RESOLVE_CACHE_TTL_MS = 30_000;
let enrichedEnv: { value: NodeJS.ProcessEnv; expiresAt: number } | null = null;

/** Cached, PATH-enriched environment for adb/emulator child processes. */
export function buildEnrichedEnv(): NodeJS.ProcessEnv {
  if (enrichedEnv && enrichedEnv.expiresAt > Date.now()) return { ...enrichedEnv.value };
  const value = computeAndroidEnv();
  enrichedEnv = { value, expiresAt: Date.now() + RESOLVE_CACHE_TTL_MS };
  return { ...value };
}

function computeAndroidEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  const sdkRoot = getAndroidSdkRoot();
  if (!sdkRoot) return env;

  env.ANDROID_HOME = sdkRoot;
  env.ANDROID_SDK_ROOT = sdkRoot;
  const tools = [path.join(sdkRoot, "platform-tools"), path.join(sdkRoot, "emulator")];
  const currentPath = env.PATH ?? env.Path ?? "";
  env.PATH = [...tools, currentPath].filter(Boolean).join(path.delimiter);
  if (process.platform === "win32") env.Path = env.PATH;
  return env;
}

function androidToolPath(tool: "adb" | "emulator"): string {
  const root = getAndroidSdkRoot();
  if (root) {
    const executable = process.platform === "win32" ? `${tool}.exe` : tool;
    const directory = tool === "adb" ? "platform-tools" : "emulator";
    const candidate = path.join(root, directory, executable);
    if (existsSync(candidate)) return candidate;
  }
  return process.platform === "win32" ? `${tool}.exe` : tool;
}

let agentDeviceEntry: { value: Promise<string>; expiresAt: number } | null = null;

async function walkUpForPackageJson(start: string): Promise<string | null> {
  let directory = start;
  for (;;) {
    const candidate = path.join(directory, "package.json");
    try {
      const parsed: unknown = JSON.parse(await readFile(candidate, "utf8"));
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        (parsed as { name?: unknown }).name === "agent-device"
      ) {
        return candidate;
      }
    } catch {
      // Keep walking.
    }
    const parent = path.dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
}

async function locateAgentDevicePackageJson(): Promise<string> {
  try {
    return require.resolve("agent-device/package.json");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ERR_PACKAGE_PATH_NOT_EXPORTED") throw error;
  }
  // Some releases hide package.json (and the CJS entry) behind an import-only
  // exports map. Walk the module search paths to the package root instead.
  const moduleDirectory = path.dirname(fileURLToPath(import.meta.url));
  let directory = moduleDirectory;
  for (;;) {
    const candidate = path.join(directory, "node_modules", "agent-device", "package.json");
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  for (const searchPath of require.resolve.paths("agent-device") ?? []) {
    const candidate = path.join(searchPath, "agent-device", "package.json");
    if (existsSync(candidate)) return candidate;
  }
  const found = await walkUpForPackageJson(moduleDirectory);
  if (found) return found;
  throw new Error("Cannot locate the agent-device package");
}

/**
 * Resolve the JavaScript entry file declared by agent-device and run it with the
 * current Node binary. This avoids .cmd shims and shell: true, so it behaves the
 * same on Linux, macOS and Windows.
 */
export function resolveAgentDeviceEntry(): Promise<string> {
  if (agentDeviceEntry && agentDeviceEntry.expiresAt > Date.now()) return agentDeviceEntry.value;
  const value = (async (): Promise<string> => {
    const packageJsonPath = await locateAgentDevicePackageJson();
    const contents = await readFile(packageJsonPath, "utf8");
    const parsed: unknown = JSON.parse(contents);
    if (typeof parsed !== "object" || parsed === null) {
      throw new Error("agent-device package.json is not an object");
    }
    const binField = (parsed as { bin?: unknown }).bin;
    let bin: string | undefined;
    if (typeof binField === "string") {
      bin = binField;
    } else if (typeof binField === "object" && binField !== null) {
      const entries = binField as Record<string, unknown>;
      const preferred = entries["agent-device"];
      const first = Object.values(entries).find((value): value is string => typeof value === "string");
      bin = typeof preferred === "string" ? preferred : first;
    }
    if (!bin) throw new Error("agent-device does not declare a bin entry");
    return path.resolve(path.dirname(packageJsonPath), bin);
  })();
  // A short TTL means an npm upgrade is picked up without a restart while a
  // burst of commands still avoids repeated package.json lookups.
  agentDeviceEntry = { value, expiresAt: Date.now() + RESOLVE_CACHE_TTL_MS };
  value.catch(() => {
    if (agentDeviceEntry?.value === value) agentDeviceEntry = null;
  });
  return value;
}

interface AgentDeviceError {
  code?: string;
  message: string;
  hint?: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function extractAgentDeviceError(parsed: unknown): AgentDeviceError | undefined {
  const envelope = asRecord(parsed);
  if (!envelope) return undefined;
  const error = asRecord(envelope.error) ?? envelope;
  const nested = asRecord(error.error);
  const detail = nested ?? error;
  const message = typeof detail.message === "string" ? detail.message.trim() : "";
  if (!message) return undefined;
  const code = typeof detail.code === "string" ? detail.code : undefined;
  const hint = typeof detail.hint === "string" && detail.hint.trim() ? detail.hint.trim() : undefined;
  const result: AgentDeviceError = { message };
  if (code) result.code = code;
  if (hint) result.hint = hint;
  return result;
}

function formatAgentDeviceError(error: AgentDeviceError): string {
  return error.hint ? `${error.message} (${error.hint})` : error.message;
}

function parseJsonOutput(stdout: string): unknown | undefined {
  const text = stdout.trim();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    const objectStart = text.indexOf("{");
    const arrayStart = text.indexOf("[");
    const starts = [objectStart, arrayStart].filter((value) => value >= 0);
    if (starts.length === 0) return undefined;
    const start = Math.min(...starts);
    const end = Math.max(text.lastIndexOf("}"), text.lastIndexOf("]"));
    if (end <= start) return undefined;
    try {
      return JSON.parse(text.slice(start, end + 1));
    } catch {
      return undefined;
    }
  }
}

function buildResponse(command: string, result: CommandResult, effectiveTimeoutMs?: number): ExecResponse {
  const response: ExecResponse = {
    ok: result.exitCode === 0 && !result.timedOut && !result.error,
    command,
    stdout: result.stdout,
    stderr: result.stderr,
    exitCode: result.exitCode,
    timedOut: result.timedOut
  };
  const parsed = parseJsonOutput(result.stdout);
  if (parsed !== undefined) response.result = parsed;
  if (!response.ok) {
    const detail = extractAgentDeviceError(parsed);
    response.error = result.timedOut
      ? `Command timed out after ${effectiveTimeoutMs ?? timeoutFor({ command })}ms`
      : detail
        ? formatAgentDeviceError(detail)
        : result.error || result.stderr.trim() || `Command exited with code ${String(result.exitCode)}`;
  }
  return response;
}

function buildFailure(command: string, error: string): ExecResponse {
  return { ok: false, command, stdout: "", stderr: "", exitCode: null, error };
}

function safeArgs(request: ExecRequest): string[] | null {
  if (request.args === undefined) return [];
  if (!Array.isArray(request.args) || request.args.some((arg) => typeof arg !== "string")) return null;
  return [...request.args];
}

const IOS_UDID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isIosUdid(value: string): boolean {
  return IOS_UDID_PATTERN.test(value.trim());
}

const ANDROID_EMULATOR_SERIAL = /^emulator-\d+$/;
const ANDROID_HOST_PORT = /^(?:[A-Za-z0-9.-]+|\[[0-9a-fA-F:]+\]):\d+$/;

/** Registry ids look like "avd:Pixel_10_Pro"; agent-device wants the bare name. */
export function stripAvdPrefix(value: string): string {
  return value.trim().replace(/^avd:/i, "").trim();
}

function isAndroidSerial(value: string): boolean {
  return ANDROID_EMULATOR_SERIAL.test(value) || ANDROID_HOST_PORT.test(value);
}

/** adb itself still addresses physical serials (e.g. R58M123ABC) with -s. */
function isAdbSerial(value: string): boolean {
  const target = stripAvdPrefix(value);
  return target.length > 0 && !/\s/.test(target);
}

/**
 * agent-device selects Apple simulators by UDID and Android devices by ADB
 * serial (emulator-5554 or host:port). AVD names such as Pixel_10_Pro are not
 * serials and must use the generic --device selector.
 */
export function buildDeviceSelectorArgs(
  platform: string | undefined,
  device: string | undefined
): string[] {
  const target = device?.trim();
  if (!target) return [];
  const normalized = platform?.toLowerCase();
  if (normalized === "ios" || normalized === "tvos") {
    return isIosUdid(target) ? ["--udid", target] : ["--device", target];
  }
  if (normalized === "android" || normalized === "android-tv") {
    const serial = stripAvdPrefix(target);
    if (!serial) return [];
    return isAndroidSerial(serial) ? ["--serial", serial] : ["--device", serial];
  }
  return ["--device", stripAvdPrefix(target)];
}

async function invokeAgentDevice(
  request: ExecRequest,
  leading: string[],
  command = request.command,
  options: AgentDeviceCommandOptions = {}
): Promise<ExecResponse> {
  const args = [...leading];
  if (request.platform) args.push("--platform", request.platform);
  args.push(...buildDeviceSelectorArgs(request.platform, request.device));
  if (request.session) args.push("--session", request.session);
  args.push("--json");

  let entry: string;
  try {
    entry = options.agentDeviceEntry ?? (await resolveAgentDeviceEntry());
  } catch (error) {
    return buildFailure(request.command, `Cannot resolve agent-device: ${(error as Error).message}`);
  }
  const timeoutMs = timeoutFor(request);
  const result = await runFile(process.execPath, [entry, ...args], {
    timeoutMs,
    env: buildEnrichedEnv()
  });
  return buildResponse(command, result, timeoutMs);
}

function normalizeAvdName(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, "_");
}

function isTvName(value: string): boolean {
  return /(^|[_\-\s])(tv|television)([_\-\s]|$)/i.test(value);
}

function runtimeVersion(runtime: string): string | undefined {
  const match = runtime.match(/(?:iOS|tvOS)[-_ ](\d+(?:[-_.]\d+)*)/i);
  return match?.[1]?.replace(/[-_]/g, ".");
}

async function listIosSimulators(): Promise<DeviceInfo[]> {
  if (process.platform !== "darwin") return [];
  const result = await runFile("xcrun", ["simctl", "list", "devices", "available", "-j"], {
    timeoutMs: 15_000
  });
  if (result.exitCode !== 0 || !result.stdout.trim()) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null) return [];
  const devices = (parsed as { devices?: unknown }).devices;
  if (typeof devices !== "object" || devices === null || Array.isArray(devices)) return [];

  const output: DeviceInfo[] = [];
  for (const [runtime, rawDevices] of Object.entries(devices as Record<string, unknown>)) {
    if (!/(iOS|tvOS)/i.test(runtime) || /watchOS/i.test(runtime)) continue;
    if (!Array.isArray(rawDevices)) continue;
    const platform = /tvOS/i.test(runtime) ? "tvos" : "ios";
    const osVersion = runtimeVersion(runtime);
    for (const rawDevice of rawDevices) {
      if (typeof rawDevice !== "object" || rawDevice === null) continue;
      const device = rawDevice as Record<string, unknown>;
      if (device.isAvailable === false) continue;
      const id = typeof device.udid === "string" ? device.udid : "";
      const name = typeof device.name === "string" ? device.name : "";
      if (!id || !name) continue;
      const rawState = typeof device.state === "string" ? device.state.toLowerCase() : "";
      const state = rawState === "booted" ? "booted" : rawState === "shutdown" ? "shutdown" : "unknown";
      const info: DeviceInfo = { id, name, platform, state, isEmulator: true };
      if (osVersion) info.osVersion = osVersion;
      output.push(info);
    }
  }
  return output;
}

function listAndroidDevices(adbResult: CommandResult, avdResult: CommandResult): DeviceInfo[] {
  const output: DeviceInfo[] = [];
  const running = new Set<string>();
  if (adbResult.stdout.trim()) {
    for (const line of adbResult.stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("List of devices")) continue;
      const match = /^(\S+)\s+(\S+)(?:\s+(.*))?$/.exec(trimmed);
      if (!match) continue;
      const serial = match[1] ?? "";
      const state = match[2] ?? "";
      if (!serial || state !== "device") continue;

      const fields = new Map<string, string>();
      const fieldPattern = /([A-Za-z0-9_.-]+):([^\s]+)/g;
      const fieldText = match[3] ?? "";
      let fieldMatch: RegExpExecArray | null;
      while ((fieldMatch = fieldPattern.exec(fieldText)) !== null) {
        if (fieldMatch[1] && fieldMatch[2]) fields.set(fieldMatch[1], fieldMatch[2]);
      }

      const avdName = fields.get("avd");
      const model = fields.get("model");
      const isEmulator = serial.startsWith("emulator-") || Boolean(avdName);
      const name = avdName ?? model?.replace(/_/g, " ") ?? serial;
      const tv = isTvName(avdName ?? name);
      const info: DeviceInfo = {
        id: serial,
        name,
        platform: tv ? "android-tv" : "android",
        state: "booted",
        isEmulator
      };
      if (avdName) info.avdName = avdName;
      output.push(info);
      running.add(normalizeAvdName(avdName ?? name));
      if (model) running.add(normalizeAvdName(model.replace(/_/g, " ")));
    }
  }

  if (avdResult.stdout.trim()) {
    for (const line of avdResult.stdout.split(/\r?\n/)) {
      const avdName = line.trim();
      if (!avdName || /^(INFO|WARNING|ERROR)\b/i.test(avdName)) continue;
      if (running.has(normalizeAvdName(avdName))) continue;
      const tv = isTvName(avdName);
      output.push({
        id: `avd:${avdName}`,
        name: avdName,
        platform: tv ? "android-tv" : "android",
        state: "available",
        isEmulator: true,
        avdName
      });
      running.add(normalizeAvdName(avdName));
    }
  }
  return output;
}

export async function listLocalDevices(): Promise<DeviceInfo[]> {
  // simctl, adb and emulator are independent; run them together so a cold
  // discovery costs one command's latency instead of three.
  const [iosDevices, adbResult, avdResult] = await Promise.all([
    listIosSimulators(),
    runFile(androidToolPath("adb"), ["devices", "-l"], { timeoutMs: 15_000, env: buildEnrichedEnv() }),
    runFile(androidToolPath("emulator"), ["-list-avds"], { timeoutMs: 15_000, env: buildEnrichedEnv() })
  ]);
  const androidDevices = listAndroidDevices(adbResult, avdResult);
  const merged = new Map<string, DeviceInfo>();
  for (const device of [...iosDevices, ...androidDevices]) {
    merged.set(`${device.platform}:${device.id}`, device);
  }
  return [...merged.values()];
}

function resolveScreenshotPlatform(request: ExecRequest): string {
  if (request.platform) return request.platform;
  const device = request.device?.trim() ?? "";
  if (device && isIosUdid(device)) return "ios";
  if (device.startsWith("emulator-") || device.includes(":")) return "android";
  return process.platform === "darwin" ? "ios" : "android";
}

function isSessionNotFound(response: ExecResponse): boolean {
  const parsed = parseJsonOutput(response.stdout);
  const detail = extractAgentDeviceError(parsed);
  if (detail?.code === "SESSION_NOT_FOUND") return true;
  return /\bSESSION_NOT_FOUND\b/.test(response.stdout) || /\bSESSION_NOT_FOUND\b/.test(response.stderr);
}

interface BufferCommandResult {
  data: Buffer;
  stderr: string;
  error?: string;
}

function runFileBuffer(file: string, args: string[], timeoutMs: number): Promise<BufferCommandResult> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        encoding: "buffer",
        timeout: timeoutMs,
        maxBuffer: MAX_BUFFER_BYTES,
        windowsHide: true,
        env: buildEnrichedEnv()
      },
      (error, stdout, stderr) => {
        resolve({
          data: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? ""),
          stderr: Buffer.isBuffer(stderr) ? stderr.toString("utf8") : String(stderr ?? ""),
          error: error?.message
        });
      }
    );
  });
}

/**
 * Standalone screenshots still work when no agent-device session is open by
 * falling back to the native simulator tooling.
 */
const SCREENSHOT_RESIZE_THRESHOLD_BYTES = 400 * 1024;
const SCREENSHOT_MAX_EDGE_PX = 1280;

/**
 * Retina screenshots are several megabytes but vision models only need about
 * 1280px. sips ships with macOS, so this costs no extra dependency and shrinks
 * a Tailscale transfer by roughly 10x. Pass --raw to keep the original.
 */
async function optimizeScreenshot(file: string, request: ExecRequest): Promise<void> {
  if (process.platform !== "darwin") return;
  if (request.args?.includes("--raw")) return;
  if (!existsSync("/usr/bin/sips")) return;
  try {
    const info = await stat(file);
    if (info.size <= SCREENSHOT_RESIZE_THRESHOLD_BYTES) return;
    const resized = await runFile("/usr/bin/sips", ["-Z", String(SCREENSHOT_MAX_EDGE_PX), file], {
      timeoutMs: 15_000
    });
    if (resized.exitCode !== 0) return;
  } catch {
    // A resize failure must never lose the screenshot.
  }
}

function scrubScreenshotPath(value: unknown, tempFile: string): unknown {
  if (typeof value === "string") return value.split(tempFile).join("[screenshot]");
  if (Array.isArray(value)) return value.map((item) => scrubScreenshotPath(item, tempFile));
  if (value && typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      output[key] = scrubScreenshotPath(item, tempFile);
    }
    return output;
  }
  return value;
}

/** The temp PNG is deleted, so never tell a model to open it. */
function forgetScreenshotPath(response: ExecResponse, tempFile: string): ExecResponse {
  response.stdout = String(scrubScreenshotPath(response.stdout, tempFile));
  response.stderr = String(scrubScreenshotPath(response.stderr, tempFile));
  if (response.error) response.error = String(scrubScreenshotPath(response.error, tempFile));
  if (response.result !== undefined) response.result = scrubScreenshotPath(response.result, tempFile);
  return response;
}

async function nativeScreenshotFallback(
  request: ExecRequest,
  tempFile: string
): Promise<ExecResponse> {
  const platform = resolveScreenshotPlatform(request);
  const timeoutMs = timeoutFor(request);
  if (platform === "ios" || platform === "tvos") {
    if (process.platform !== "darwin") {
      return buildFailure(request.command, "Native iOS screenshots require macOS");
    }
    const target = request.device && isIosUdid(request.device) ? request.device : "booted";
    const result = await runFile("xcrun", ["simctl", "io", target, "screenshot", tempFile], {
      timeoutMs
    });
    if (result.exitCode !== 0) return buildResponse(request.command, result, timeoutMs);
  } else if (platform === "android" || platform === "android-tv") {
    const args =
      request.device && isAdbSerial(request.device)
        ? ["-s", stripAvdPrefix(request.device), "exec-out", "screencap", "-p"]
        : ["exec-out", "screencap", "-p"];
    const captured = await runFileBuffer(androidToolPath("adb"), args, timeoutMs);
    if (captured.error) return buildFailure(request.command, captured.error);
    if (captured.data.length === 0) {
      const detail = captured.stderr.trim();
      return buildFailure(
        request.command,
        detail ? `adb screencap produced no data: ${detail}` : "adb screencap produced no data"
      );
    }
    try {
      await writeFile(tempFile, captured.data);
    } catch (error) {
      return buildFailure(request.command, `Cannot write screenshot: ${(error as Error).message}`);
    }
  } else {
    return buildFailure(request.command, `No native screenshot fallback for ${platform}`);
  }

  try {
    await optimizeScreenshot(tempFile, request);
    const data = await readFile(tempFile);
    return {
      ok: true,
      command: request.command,
      artifactBase64: data.toString("base64"),
      artifactMime: "image/png",
      stdout: "Captured screenshot via native simulator fallback",
      stderr: "",
      exitCode: 0
    };
  } catch (error) {
    return buildFailure(
      request.command,
      `Native screenshot did not write a PNG: ${(error as Error).message}`
    );
  }
}

/**
 * --raw is a pi-simmesh switch that controls sips downscaling. agent-device
 * does not define it, so keep it in request.args for optimizeScreenshot and
 * remove it before the child process runs.
 */
export function stripAgentDeviceArgs(args: readonly string[]): string[] {
  return args.filter((arg) => arg !== "--raw");
}

async function handleScreenshot(
  request: ExecRequest,
  options: AgentDeviceCommandOptions = {}
): Promise<ExecResponse> {
  const tempFile = path.join(tmpdir(), `pi-simmesh-${randomUUID()}.png`);
  try {
    const parsed = safeArgs(request);
    if (!parsed) return buildFailure(request.command, "args must be an array of strings");
    const extra = stripAgentDeviceArgs(parsed);
    const response = await invokeAgentDevice(
      request,
      ["screenshot", tempFile, ...extra],
      request.command,
      options
    );
    if (!response.ok) {
      if (!isSessionNotFound(response)) return forgetScreenshotPath(response, tempFile);
      const fallback = await nativeScreenshotFallback(request, tempFile);
      if (fallback.ok) return forgetScreenshotPath(fallback, tempFile);
      response.error = `${response.error ?? "Screenshot failed"}; native fallback failed: ${fallback.error ?? "unknown error"}`;
      return forgetScreenshotPath(response, tempFile);
    }
    try {
      await optimizeScreenshot(tempFile, request);
      const data = await readFile(tempFile);
      response.artifactBase64 = data.toString("base64");
      response.artifactMime = "image/png";
      return forgetScreenshotPath(response, tempFile);
    } catch (error) {
      response.ok = false;
      response.error = `Screenshot command succeeded but no PNG was written: ${(error as Error).message}`;
      return forgetScreenshotPath(response, tempFile);
    }
  } finally {
    await rm(tempFile, { force: true }).catch(() => undefined);
  }
}

interface MaterializedArtifact {
  file: string;
  temporary: boolean;
}

async function materializeArtifact(request: ExecRequest): Promise<MaterializedArtifact> {
  if (request.artifactPath) {
    const file = path.resolve(request.artifactPath);
    const extension = artifactExtension(file);
    if (!ARTIFACT_EXTENSIONS.has(extension)) {
      throw new Error("artifactPath must point to an .apk, .ipa, .app or .app.zip artifact");
    }
    if (!existsSync(file)) throw new Error(`Artifact does not exist: ${file}`);
    return { file, temporary: false };
  }

  if (!request.artifactBase64) throw new Error("install requires artifactPath or artifactBase64");
  let extension = artifactExtension(request.artifactName ?? "");
  if (!ARTIFACT_EXTENSIONS.has(extension)) {
    extension = request.platform?.startsWith("android") ? ".apk" : ".ipa";
  }
  if (extension === ".app") {
    throw new Error("artifactBase64 cannot represent an .app directory; upload an .ipa or .app.zip");
  }

  const file = path.join(tmpdir(), `pi-simmesh-${randomUUID()}${extension}`);
  await writeFile(file, Buffer.from(request.artifactBase64, "base64"), { mode: 0o600 });
  return { file, temporary: true };
}

async function findAppBundle(directory: string): Promise<string | null> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  const direct = entries.find((entry) => entry.isDirectory() && entry.name.endsWith(".app"));
  if (direct) return path.join(directory, direct.name);
  const nested = entries.find((entry) => entry.isDirectory() && entry.name !== "__MACOSX");
  if (!nested) return null;
  const nestedEntries = await readdir(path.join(directory, nested.name), { withFileTypes: true }).catch(() => []);
  const app = nestedEntries.find((entry) => entry.isDirectory() && entry.name.endsWith(".app"));
  return app ? path.join(directory, nested.name, app.name) : null;
}

/**
 * Return the first zip entry that would extract outside the destination or is
 * absolute, or null when every entry is a safe relative path.
 */
export function unsafeZipEntry(entries: string[]): string | null {
  for (const raw of entries) {
    const entry = raw.trim();
    if (!entry) continue;
    const normalized = entry.replace(/\\/g, "/");
    if (normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized)) return entry;
    if (normalized.split("/").some((segment) => segment === "..")) return entry;
  }
  return null;
}

async function assertSafeAppZip(file: string, timeoutMs: number): Promise<void> {
  const listing = await runFile("zipinfo", ["-1", file], { timeoutMs });
  if (listing.exitCode !== 0) {
    throw new Error(
      `Cannot inspect .app.zip archive: ${listing.stderr.trim() || listing.error || "zipinfo failed"}`
    );
  }
  const unsafe = unsafeZipEntry(listing.stdout.split(/\r?\n/));
  if (unsafe) throw new Error(`Refusing to extract unsafe .app.zip entry: ${unsafe}`);
}

async function fallbackInstall(
  request: ExecRequest,
  file: string,
  extension: string
): Promise<ExecResponse> {
  const platform = request.platform ?? (extension === ".apk" ? "android" : "ios");
  const timeoutMs = timeoutFor(request);
  if (extension === ".apk" || platform.startsWith("android")) {
    const target = request.device ? stripAvdPrefix(request.device) : "";
    const args = target && isAdbSerial(target)
      ? ["-s", target, "install", "-r", file]
      : ["install", "-r", file];
    const result = await runFile(androidToolPath("adb"), args, {
      timeoutMs,
      env: buildEnrichedEnv()
    });
    return buildResponse(request.command, result, timeoutMs);
  }

  if (extension === ".app" && (platform === "ios" || platform === "tvos")) {
    const target = request.device ?? "booted";
    const result = await runFile("xcrun", ["simctl", "install", target, file], {
      timeoutMs
    });
    return buildResponse(request.command, result, timeoutMs);
  }

  if (extension === ".app.zip" && (platform === "ios" || platform === "tvos")) {
    const target = request.device ?? "booted";
    const directory = path.join(tmpdir(), `pi-simmesh-unzip-${randomUUID()}`);
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      try {
        await assertSafeAppZip(file, timeoutFor(request));
      } catch (error) {
        return buildFailure(request.command, (error as Error).message);
      }
      const unzip = await runFile("ditto", ["-x", "-k", file, directory], {
        timeoutMs
      });
      if (unzip.exitCode !== 0) return buildResponse(request.command, unzip, timeoutMs);
      const app = await findAppBundle(directory);
      if (!app) return buildFailure(request.command, "The .app.zip archive did not contain an .app bundle");
      const result = await runFile("xcrun", ["simctl", "install", target, app], {
        timeoutMs
      });
      return buildResponse(request.command, result, timeoutMs);
    } finally {
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  return buildFailure(request.command, `No local install fallback is available for ${extension} on ${platform}`);
}

async function handleInstall(
  request: ExecRequest,
  options: AgentDeviceCommandOptions = {}
): Promise<ExecResponse> {
  let artifact: MaterializedArtifact;
  try {
    artifact = await materializeArtifact(request);
  } catch (error) {
    return buildFailure(request.command, (error as Error).message);
  }

  try {
    const extra = safeArgs(request);
    if (!extra) return buildFailure(request.command, "args must be an array of strings");
    const extension = artifactExtension(artifact.file);
    const agent = await invokeAgentDevice(
      request,
      ["install", artifact.file, ...extra],
      request.command,
      options
    );
    if (agent.ok) return agent;
    return await fallbackInstall(request, artifact.file, extension);
  } finally {
    if (artifact.temporary) await rm(artifact.file, { force: true }).catch(() => undefined);
  }
}

interface LaunchedProcess {
  pid?: number;
  error?: string;
}

function launchDetached(
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  detached: boolean
): Promise<LaunchedProcess> {
  return new Promise((resolve) => {
    const child = spawn(file, args, { detached, stdio: "ignore", windowsHide: true, env });
    let settled = false;
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      resolve({ error: error.message });
    });
    child.once("spawn", () => {
      if (settled) return;
      settled = true;
      child.unref();
      resolve({ pid: child.pid });
    });
  });
}

async function handleBoot(request: ExecRequest): Promise<ExecResponse> {
  const target = request.device ?? request.args?.[0];
  if (!target || typeof target !== "string") {
    return buildFailure(request.command, "boot requires a device or AVD name");
  }

  const platform =
    request.platform ??
    (target.startsWith("emulator-") || target.startsWith("avd:")
      ? "android"
      : process.platform === "darwin"
        ? "ios"
        : "android");

  if (platform.startsWith("android")) {
    if (target.startsWith("emulator-")) {
      return {
        ok: true,
        command: request.command,
        stdout: "",
        stderr: "",
        exitCode: 0,
        result: { alreadyRunning: true, device: target }
      };
    }
    const avdName = target.replace(/^avd:/, "").trim();
    if (!avdName) return buildFailure(request.command, "boot requires a non-empty AVD name");
    const launched = await launchDetached(
      androidToolPath("emulator"),
      ["-avd", avdName],
      buildEnrichedEnv(),
      request.detached !== false
    );
    if (launched.error) return buildFailure(request.command, launched.error);
    return {
      ok: true,
      command: request.command,
      stdout: "",
      stderr: "",
      exitCode: 0,
      result: { avdName, pid: launched.pid, detached: request.detached !== false }
    };
  }

  if (platform === "ios" || platform === "tvos") {
    const result = await runFile("xcrun", ["simctl", "boot", target], { timeoutMs: timeoutFor(request) });
    if (result.exitCode !== 0 && /current state:\s*Booted/i.test(result.stderr)) {
      return {
        ok: true,
        command: request.command,
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: 0,
        result: { alreadyRunning: true, device: target }
      };
    }
    return buildResponse(request.command, result);
  }

  return buildFailure(request.command, `Unsupported boot platform: ${platform}`);
}

export async function runAgentDeviceCommand(
  request: ExecRequest,
  options: AgentDeviceCommandOptions = {}
): Promise<ExecResponse> {
  const command = typeof request.command === "string" ? request.command.trim() : "";
  if (!command || !/^[a-z][a-z0-9-]*$/i.test(command)) {
    return buildFailure(command, "command must be a single agent-device command name");
  }
  const normalized = command.toLowerCase();
  if (normalized === "boot") return handleBoot(request);
  if (normalized === "screenshot") return handleScreenshot(request, options);
  if (normalized === "install") return handleInstall(request, options);

  const args = safeArgs(request);
  if (!args) return buildFailure(command, "args must be an array of strings");
  return invokeAgentDevice(request, [command, ...args], command, options);
}
