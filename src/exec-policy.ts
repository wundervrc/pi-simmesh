import path from "node:path";
import { SIMMESH_TOOL_CATALOG } from "./catalog.js";
import type { DevicePlatform, ExecRequest } from "./types.js";

export const PLATFORM_VALUES: readonly DevicePlatform[] = [
  "ios",
  "android",
  "android-tv",
  "tvos",
  "macos",
  "windows",
  "linux"
];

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

/** Absolute/relative paths and artifact filenames, but not URLs or plain text. */
function isPathLikeArg(value: string): boolean {
  if (value.includes("://")) return false;
  if (
    value.startsWith("/") ||
    value.startsWith("~") ||
    value.startsWith("./") ||
    value.startsWith("../") ||
    value.startsWith("\\\\") ||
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
function isBareArtifactName(value: string): boolean {
  if (value.includes("://") || /[\\/]/.test(value)) return false;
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
  }

  for (const field of ["device", "session"] as const) {
    const value = request[field];
    if (value === undefined) continue;
    if (typeof value !== "string") return { status: 400, message: `${field} must be a string` };
    if (value.startsWith("-")) return { status: 400, message: `${field} must not start with "-"` };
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
