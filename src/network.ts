import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import path from "node:path";
import type { SecuritySettings, SourceClass, TailscalePeer } from "./types.js";

const TAILSCALE_IPV6_PREFIX = [0xfd, 0x7a, 0x11, 0x5c, 0xa1, 0xe0];

function normalizeAddress(ip: string): string {
  let value = ip.trim();
  if (value.startsWith("[") && value.endsWith("]")) value = value.slice(1, -1);
  const zone = value.indexOf("%");
  if (zone >= 0) value = value.slice(0, zone);
  return value.toLowerCase();
}

function ipv4Bytes(value: string): Uint8Array | null {
  if (isIP(value) !== 4) return null;
  return Uint8Array.from(value.split(".").map((part) => Number(part)));
}

function expandIpv6(value: string): number[] | null {
  let address = value;
  if (address.includes(".")) {
    const separator = address.lastIndexOf(":");
    if (separator < 0) return null;
    const ipv4 = ipv4Bytes(address.slice(separator + 1));
    if (!ipv4) return null;
    const high = ((ipv4[0] ?? 0) << 8) | (ipv4[1] ?? 0);
    const low = ((ipv4[2] ?? 0) << 8) | (ipv4[3] ?? 0);
    address = `${address.slice(0, separator + 1)}${high.toString(16)}:${low.toString(16)}`;
  }

  const halves = address.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  let groups: string[];
  if (halves.length === 1) {
    if (left.length !== 8) return null;
    groups = left;
  } else {
    const right = halves[1] ? halves[1].split(":") : [];
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    groups = [...left, ...Array.from({ length: missing }, () => "0"), ...right];
  }

  if (groups.length !== 8) return null;
  const parsed: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(group)) return null;
    parsed.push(Number.parseInt(group, 16));
  }
  return parsed;
}

function ipv6Bytes(value: string): Uint8Array | null {
  if (isIP(value) !== 6) return null;
  const groups = expandIpv6(value);
  if (!groups) return null;
  const bytes = new Uint8Array(16);
  for (let index = 0; index < 8; index += 1) {
    const group = groups[index] ?? 0;
    bytes[index * 2] = (group >> 8) & 0xff;
    bytes[index * 2 + 1] = group & 0xff;
  }
  return bytes;
}

function classifyIpv4(bytes: Uint8Array): SourceClass {
  const first = bytes[0] ?? 0;
  const second = bytes[1] ?? 0;
  if (first === 127) return "loopback";
  if (first === 100 && second >= 64 && second <= 127) return "tailscale";
  if (first === 10) return "lan";
  if (first === 172 && second >= 16 && second <= 31) return "lan";
  if (first === 192 && second === 168) return "lan";
  return "external";
}

function classifyIpv6(bytes: Uint8Array): SourceClass {
  const mapped =
    bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff;
  if (mapped) return classifyIpv4(bytes.slice(12));

  if (bytes.every((byte, index) => (index === 15 ? byte === 1 : byte === 0))) return "loopback";

  if (TAILSCALE_IPV6_PREFIX.every((byte, index) => bytes[index] === byte)) return "tailscale";

  const first = bytes[0] ?? 0;
  const second = bytes[1] ?? 0;
  if (first === 0xfe && (second & 0xc0) === 0x80) return "lan";
  if ((first & 0xfe) === 0xfc) return "lan";
  return "external";
}

export function classifyIp(ip: string): SourceClass {
  if (typeof ip !== "string") return "external";
  const value = normalizeAddress(ip);
  const ipv4 = ipv4Bytes(value);
  if (ipv4) return classifyIpv4(ipv4);
  const ipv6 = ipv6Bytes(value);
  if (ipv6) return classifyIpv6(ipv6);
  return "external";
}

function runText(file: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { encoding: "utf8", timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(stdout);
      }
    );
  });
}

export function resolveTailscaleBinary(): string {
  const candidates: string[] = [];
  if (process.platform === "win32") {
    const programFiles = process.env.ProgramFiles ?? "C:\\Program Files";
    candidates.push(path.join(programFiles, "Tailscale", "tailscale.exe"));
    candidates.push("C:\\Program Files (x86)\\Tailscale\\tailscale.exe");
  } else {
    candidates.push("/opt/homebrew/bin/tailscale");
    candidates.push("/usr/local/bin/tailscale");
    candidates.push("/usr/bin/tailscale");
    if (process.platform === "darwin") {
      candidates.push("/Applications/Tailscale.app/Contents/MacOS/Tailscale");
    }
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return process.platform === "win32" ? "tailscale.exe" : "tailscale";
}

function isTailscaleInterface(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.startsWith("tailscale") || lower.startsWith("utun") || lower.includes("tailscale");
}

export async function getLocalTailscaleIp(): Promise<string | null> {
  try {
    const output = await runText(resolveTailscaleBinary(), ["ip", "-4"], 5000);
    const candidate = output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => classifyIp(line) === "tailscale");
    if (candidate) return candidate;
  } catch {
    // Fall through to interface inspection when the CLI is unavailable.
  }

  const interfaces = networkInterfaces();
  for (const [name, entries] of Object.entries(interfaces)) {
    if (!isTailscaleInterface(name)) continue;
    for (const entry of entries ?? []) {
      if (entry.family !== "IPv4" || entry.internal) continue;
      if (classifyIp(entry.address) === "tailscale") return entry.address;
    }
  }
  return null;
}

interface RawTailscaleNode {
  HostName?: unknown;
  DNSName?: unknown;
  TailscaleIPs?: unknown;
  OS?: unknown;
  Online?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseTailscaleNode(raw: unknown, self: boolean): TailscalePeer | null {
  if (!isRecord(raw)) return null;
  const node = raw as RawTailscaleNode;
  const hostName = typeof node.HostName === "string" ? node.HostName : "";
  const dnsName = typeof node.DNSName === "string" ? node.DNSName : "";
  const os = typeof node.OS === "string" ? node.OS : "unknown";
  const tailscaleIps = Array.isArray(node.TailscaleIPs)
    ? node.TailscaleIPs.filter((ip): ip is string => typeof ip === "string")
    : [];
  return {
    hostName: hostName || dnsName.split(".")[0] || "unknown",
    dnsName,
    tailscaleIps,
    os,
    online: self ? node.Online !== false : node.Online === true,
    self
  };
}

export async function discoverTailscalePeers(): Promise<TailscalePeer[]> {
  let output: string;
  try {
    output = await runText(resolveTailscaleBinary(), ["status", "--json"], 8000);
  } catch {
    return [];
  }

  let status: unknown;
  try {
    status = JSON.parse(output);
  } catch {
    return [];
  }
  if (!isRecord(status)) return [];

  const peers: TailscalePeer[] = [];
  const self = parseTailscaleNode(status.Self, true);
  if (self) peers.push(self);

  const peerMap = status.Peer;
  if (isRecord(peerMap)) {
    for (const rawPeer of Object.values(peerMap)) {
      const peer = parseTailscaleNode(rawPeer, false);
      if (peer) peers.push(peer);
    }
  }
  return peers;
}

export function isSourceAllowed(sourceClass: SourceClass, settings: SecuritySettings): boolean {
  if (sourceClass === "loopback" || sourceClass === "tailscale") return true;
  return !settings.tailscaleOnly;
}
