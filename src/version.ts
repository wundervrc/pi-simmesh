import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const FALLBACK_VERSION = "0.0.0";

let cached: Promise<string> | null = null;

async function readVersion(): Promise<string> {
  try {
    const packagePath = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    const contents = await readFile(packagePath, "utf8");
    const parsed: unknown = JSON.parse(contents);
    if (typeof parsed === "object" && parsed !== null) {
      const version = (parsed as { version?: unknown }).version;
      if (typeof version === "string" && version.trim()) return version.trim();
    }
  } catch {
    // Fall through to a stable placeholder when the package metadata is unavailable.
  }
  return FALLBACK_VERSION;
}

export function getPackageVersion(): Promise<string> {
  cached ??= readVersion();
  return cached;
}
