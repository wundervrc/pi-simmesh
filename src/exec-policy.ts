import path from "node:path";
import { SIMMESH_TOOL_CATALOG } from "./catalog.js";
import { stripAvdPrefix } from "./device-driver.js";
import type { DeviceInfo, DevicePlatform, ExecRequest } from "./types.js";

export const PLATFORM_VALUES: readonly DevicePlatform[] = [
  "ios",
  "android",
  "android-tv",
  "tvos",
  "macos",
  "windows",
  "linux"
];

/**
 * Platforms a remote caller may target. macos, windows and linux drive the
 * host desktop itself, so they stay local-only.
 */
export const REMOTE_PLATFORM_VALUES: readonly DevicePlatform[] = ["ios", "tvos", "android", "android-tv"];

/** Commands listed in the agent-device catalog plus the native boot/install helpers. */
export const REMOTE_EXEC_COMMANDS: ReadonlySet<string> = new Set([
  ...SIMMESH_TOOL_CATALOG.map((entry) => entry.command.toLowerCase()),
  "boot",
  "install"
]);

/** Flags that are harmless to pass through to agent-device. */
export const SAFE_FLAGS: ReadonlySet<string> = new Set(["-i", "--settle", "--raw"]);

const ARTIFACT_EXTENSIONS = new Set([".apk", ".ipa", ".app", ".app.zip"]);

export interface ExecPolicyIssue {
  /** HTTP status the daemon and the HTTP MCP endpoint answer with. */
  status: 400 | 403;
  message: string;
}

function artifactExtension(file: string): string {
  const name = path.basename(file).toLowerCase();
  return name.endsWith(".app.zip") ? ".app.zip" : path.extname(name);
}

export function isArtifactPath(file: string): boolean {
  return ARTIFACT_EXTENSIONS.has(artifactExtension(file));
}

/**
 * Resolve a path and confine it to the daemon uploads directory. Returns the
 * absolute path when it is safe and throws otherwise.
 */
export function assertInsideUploads(value: string, uploadsDir: string): string {
  const root = path.resolve(uploadsDir);
  const resolved = path.resolve(value);
  const relative = path.relative(root, resolved);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("must resolve inside the private uploads directory");
  }
  return resolved;
}

/** Trim and drop control characters so " /etc/x" or "\u0000file:" cannot dodge the checks. */
function normalizeArg(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, "").trim();
}

/** The URL scheme of a normalized arg ("exp", "https", "file"), or null. Drive letters are not schemes. */
function urlScheme(value: string): string | null {
  if (/^[A-Za-z]:([\\/]|$)/.test(value)) return null;
  const match = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(value);
  return match?.[1] ? match[1].toLowerCase() : null;
}

/** A URL with an authority ("exp://host", "https://x"), not a path that merely contains "://". */
function isUrlArg(value: string): boolean {
  const scheme = urlScheme(value);
  return scheme !== null && scheme !== "file" && value.slice(scheme.length + 1).startsWith("//");
}

/** Absolute/relative paths and artifact filenames, but not URLs or plain text. */
function isPathLikeArg(raw: string): boolean {
  const value = normalizeArg(raw);
  if (isUrlArg(value)) return false;
  if (
    value.startsWith("/") ||
    value.startsWith("~") ||
    value.startsWith("./") ||
    value.startsWith("../") ||
    value.startsWith(".\\") ||
    value.startsWith("..\\") ||
    value.startsWith("\\") ||
    /^[A-Za-z]:[\\/]/.test(value)
  ) {
    return true;
  }
  // "com.example.app" is a bundle id, while "evil.apk" is a relative file.
  return isArtifactPath(value) && (/[\\/]/.test(value) || /\.(apk|ipa|app\.zip)$/i.test(value));
}

/**
 * A bare name that names an install artifact (evil.apk, Foo.app, App.ipa).
 * install would open it as a local file, so it must never pass remote policy.
 */
function isBareArtifactName(raw: string): boolean {
  const value = normalizeArg(raw);
  if (isUrlArg(value) || /[\\/]/.test(value)) return false;
  return /\.(apk|ipa|app|zip)$/i.test(value);
}

function isInsideUploads(value: string, uploadsDir: string): boolean {
  try {
    assertInsideUploads(value, uploadsDir);
    return true;
  } catch {
    return false;
  }
}

export const REMOTE_SESSION_PREFIX = "remote-";

/** Control characters and leading "-" would let a session name behave as an option. */
function isUnsafeField(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value) || value.trim().startsWith("-");
}

/**
 * agent-device session names are global on this host. Remote callers get
 * their own namespace so they cannot drive or close a session the local user
 * opened (including the unnamed default one). Idempotent, so a name echoed
 * back by open can be passed again unchanged.
 *
 * Call checkRemoteExecPolicy first: it rejects a session with control
 * characters or a leading "-" (400) before this trims and rewrites the name.
 * A non-string session is treated as absent rather than trusted.
 */
export function scopeRemoteSession(request: ExecRequest): void {
  // Trim once and rewrite the request, so the value runAgentDeviceCommand sees
  // is exactly the value validated here.
  const name = typeof request.session === "string" ? request.session.trim() : "";
  if (!name) request.session = "remote";
  else if (name === "remote" || name.startsWith(REMOTE_SESSION_PREFIX)) request.session = name;
  else request.session = `${REMOTE_SESSION_PREFIX}${name}`;
}

/**
 * Validate a request that arrives from a remote caller (tailnet, LAN or
 * external) or from the daemon HTTP MCP endpoint. The same policy covers
 * `/api/v1/exec` and `/mcp` so a remote caller can never widen its reach.
 */
export function enforceRemoteExecPolicy(request: ExecRequest, uploadsDir: string): void {
  const issue = checkRemoteExecPolicy(request, uploadsDir);
  if (issue) {
    const error = new Error(issue.message) as Error & { status?: number };
    error.status = issue.status;
    throw error;
  }
}

/** Non-throwing variant used by the synchronous MCP tool handler. */
export function checkRemoteExecPolicy(request: ExecRequest, uploadsDir: string): ExecPolicyIssue | null {
  const command = typeof request.command === "string" ? request.command.trim().toLowerCase() : "";
  if (!command) return { status: 400, message: "command is required" };
  if (!REMOTE_EXEC_COMMANDS.has(command)) {
    return { status: 403, message: `command ${request.command} is not allowed for remote callers` };
  }

  if (request.platform !== undefined) {
    if (typeof request.platform !== "string") return { status: 400, message: "platform must be a string" };
    if (!PLATFORM_VALUES.includes(request.platform)) {
      return { status: 400, message: `platform must be one of ${PLATFORM_VALUES.join(", ")}` };
    }
    if (!REMOTE_PLATFORM_VALUES.includes(request.platform)) {
      return {
        status: 403,
        message: `platform ${request.platform} is not allowed for remote callers; use ${REMOTE_PLATFORM_VALUES.join(", ")}`
      };
    }
  }

  for (const field of ["device", "session"] as const) {
    const value = request[field];
    if (value === undefined) continue;
    if (typeof value !== "string") return { status: 400, message: `${field} must be a string` };
    // Check the trimmed value, the one scopeRemoteSession and the driver use,
    // so leading whitespace cannot smuggle a flag or a control character past.
    if (isUnsafeField(value)) {
      return { status: 400, message: `${field} must not contain control characters or start with "-"` };
    }
  }

  if (request.args !== undefined) {
    if (!Array.isArray(request.args) || request.args.some((arg) => typeof arg !== "string")) {
      return { status: 400, message: "args must be an array of strings" };
    }
    for (const arg of request.args) {
      if (arg.startsWith("-")) {
        if (!SAFE_FLAGS.has(arg)) return { status: 400, message: `arg ${arg} is not allowed` };
        continue;
      }
      if (!arg.trim()) continue;
      // file: URLs (any spelling) would let open read host files.
      if (urlScheme(normalizeArg(arg)) === "file") {
        return { status: 403, message: `arg ${arg} is not allowed: file URLs are blocked for remote callers` };
      }
      // Plain values (URLs, refs, text, swipe directions) are fine. Only a
      // filesystem-looking argument must point at an uploaded artifact.
      if (isPathLikeArg(arg) && !isInsideUploads(arg, uploadsDir)) {
        return { status: 403, message: `arg ${arg} is not an uploaded artifact path` };
      }
      // install opens its first argument as a file, so a bare Foo.app or
      // Foo.apk must be an uploaded artifact too.
      if (command === "install" && isBareArtifactName(arg) && !isInsideUploads(arg, uploadsDir)) {
        return { status: 403, message: `arg ${arg} is not an uploaded artifact path` };
      }
    }
  }

  if (request.appPath !== undefined) {
    return { status: 400, message: "appPath is not allowed for remote callers; upload the artifact first" };
  }

  if (request.artifactPath !== undefined) {
    if (typeof request.artifactPath !== "string") return { status: 400, message: "artifactPath must be a string" };
    if (!isArtifactPath(request.artifactPath)) {
      return { status: 403, message: "artifactPath must point to an .apk, .ipa, .app or .app.zip artifact" };
    }
    if (!isInsideUploads(request.artifactPath, uploadsDir)) {
      return { status: 403, message: "artifactPath must resolve inside the private uploads directory" };
    }
  }

  return null;
}

function artifactPlatform(file: string): DevicePlatform | null {
  const extension = artifactExtension(file);
  if (extension === ".apk") return "android";
  if (extension === ".ipa" || extension === ".app" || extension === ".app.zip") return "ios";
  return null;
}

/** "Pixel_10_Pro" would boot this device; nothing hidden behind a flag may. */
function isBootTargetArg(arg: string): boolean {
  const value = arg.trim();
  if (!value || value.startsWith("-")) return false;
  // "avd:NAME" is an AVD reference, not a URL scheme; strip it before checking.
  const target = stripAvdPrefix(value);
  if (!target || target.startsWith("-")) return false;
  // A URL scheme is never an AVD or simulator name.
  return urlScheme(target) === null;
}

/**
 * The boot target: the device field, or, for `boot` without one, the first
 * positional argument (`boot Pixel_10_Pro` / `boot avd:TV_6_0`). Trimmed,
 * "avd:" stripped, control characters removed.
 */
function bootTarget(request: ExecRequest): string {
  const device = typeof request.device === "string" ? normalizeArg(request.device) : "";
  if (device) return stripAvdPrefix(device);
  const command = typeof request.command === "string" ? request.command.trim().toLowerCase() : "";
  if (command !== "boot" || !Array.isArray(request.args)) return "";
  const positional = request.args.find((arg) => typeof arg === "string" && isBootTargetArg(arg));
  return positional ? stripAvdPrefix(normalizeArg(positional)) : "";
}

/**
 * Remote callers must name a simulator or emulator platform. When the platform
 * is missing, fill it in from a listed simulator/emulator device (`device`,
 * or the first positional argument of `boot`) or from the uploaded install
 * artifact, so agent-device never falls back to the host desktop. Run after
 * checkRemoteExecPolicy; it sets request.platform on success.
 */
export function resolveRemotePlatform(request: ExecRequest, devices: readonly DeviceInfo[]): ExecPolicyIssue | null {
  if (request.platform !== undefined) return null;

  const target = bootTarget(request);
  if (target) {
    const match = devices.find(
      (device) =>
        device.isEmulator &&
        REMOTE_PLATFORM_VALUES.includes(device.platform) &&
        [device.id, stripAvdPrefix(device.id), device.name, device.avdName].includes(target)
    );
    if (match) {
      request.platform = match.platform;
      return null;
    }
  } else if (typeof request.command === "string" && request.command.trim().toLowerCase() === "install") {
    // A quoted flag is already rejected, so skip any flag when it is the first positional.
    const artifact = request.artifactPath ?? request.args?.find((arg) => !arg.startsWith("-"));
    const platform = typeof artifact === "string" ? artifactPlatform(artifact) : null;
    if (platform) {
      request.platform = platform;
      return null;
    }
  }

  return {
    status: 403,
    message: `platform is required for remote callers (${REMOTE_PLATFORM_VALUES.join(", ")}) unless device names a listed simulator or emulator`
  };
}
