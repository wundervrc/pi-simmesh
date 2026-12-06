import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import path from "node:path";
import type {
  InboundTokenRecord,
  PeerRecord,
  SecuritySettings,
  SimmeshConfig,
  SourceClass
} from "./types.js";
import { DEFAULT_SECURITY_SETTINGS } from "./types.js";

const CONFIG_FILENAME = "config.json";
const POSIX_FILE_MODE = 0o600;
const POSIX_DIR_MODE = 0o700;

export function getConfigDir(): string {
  const override = process.env.SIMMESH_HOME?.trim();
  return override ? path.resolve(override) : path.join(homedir(), ".simmesh");
}

export function getConfigPath(): string {
  return path.join(getConfigDir(), CONFIG_FILENAME);
}

function cloneDefaultSettings(): SecuritySettings {
  return { ...DEFAULT_SECURITY_SETTINGS };
}

function nowIso(): string {
  return new Date().toISOString();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function booleanValue(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function portValue(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 65535
    ? value
    : fallback;
}

function isSourceClass(value: unknown): value is SourceClass {
  return value === "loopback" || value === "tailscale" || value === "lan" || value === "external";
}

function normalizeSettings(raw: unknown): SecuritySettings {
  const value = isRecord(raw) ? raw : {};
  return {
    tailscaleOnly: booleanValue(value.tailscaleOnly, DEFAULT_SECURITY_SETTINGS.tailscaleOnly),
    requirePinTailscale: booleanValue(
      value.requirePinTailscale,
      DEFAULT_SECURITY_SETTINGS.requirePinTailscale
    ),
    requirePinOther: booleanValue(value.requirePinOther, DEFAULT_SECURITY_SETTINGS.requirePinOther),
    port: portValue(value.port, DEFAULT_SECURITY_SETTINGS.port),
    autoStartDaemon: booleanValue(value.autoStartDaemon, DEFAULT_SECURITY_SETTINGS.autoStartDaemon)
  };
}

function normalizePeer(raw: unknown): PeerRecord | null {
  if (!isRecord(raw)) return null;
  const id = stringValue(raw.id).trim();
  const name = stringValue(raw.name).trim();
  const address = stringValue(raw.address).trim();
  const token = stringValue(raw.token).trim();
  if (!id || !name || !address || !token) return null;
  const peer: PeerRecord = {
    id,
    name,
    address,
    port: portValue(raw.port, DEFAULT_SECURITY_SETTINGS.port),
    token,
    pairedAt: stringValue(raw.pairedAt, nowIso())
  };
  const os = stringValue(raw.os).trim();
  const tailscaleIp = stringValue(raw.tailscaleIp).trim();
  const dnsName = stringValue(raw.dnsName).trim();
  if (os) peer.os = os;
  if (tailscaleIp) peer.tailscaleIp = tailscaleIp;
  if (dnsName) peer.dnsName = dnsName;
  return peer;
}

function normalizeInboundToken(raw: unknown): InboundTokenRecord | null {
  if (!isRecord(raw)) return null;
  const id = stringValue(raw.id).trim();
  const peerName = stringValue(raw.peerName).trim();
  let tokenHash = stringValue(raw.tokenHash).trim();
  const legacyToken = stringValue(raw.token).trim();
  if (!tokenHash && legacyToken) tokenHash = hashToken(legacyToken);
  if (!id || !peerName || !/^[a-f0-9]{64}$/i.test(tokenHash)) return null;
  const record: InboundTokenRecord = {
    id,
    peerName,
    tokenHash,
    sourceClass: isSourceClass(raw.sourceClass) ? raw.sourceClass : "tailscale",
    createdAt: stringValue(raw.createdAt, nowIso())
  };
  const peerNodeId = stringValue(raw.peerNodeId).trim();
  if (peerNodeId) record.peerNodeId = peerNodeId;
  return record;
}

function normalizeConfig(raw: Record<string, unknown>): SimmeshConfig {
  const peersRaw = Array.isArray(raw.peers) ? raw.peers : [];
  const inboundRaw = Array.isArray(raw.inboundTokens) ? raw.inboundTokens : [];
  return {
    version: 1,
    nodeId: stringValue(raw.nodeId).trim() || randomUUID(),
    nodeName: stringValue(raw.nodeName).trim() || hostname(),
    settings: normalizeSettings(raw.settings),
    peers: peersRaw.map(normalizePeer).filter((peer): peer is PeerRecord => peer !== null),
    inboundTokens: inboundRaw
      .map(normalizeInboundToken)
      .filter((record): record is InboundTokenRecord => record !== null)
  };
}

export function createDefaultConfig(): SimmeshConfig {
  return {
    version: 1,
    nodeId: randomUUID(),
    nodeName: hostname(),
    settings: cloneDefaultSettings(),
    peers: [],
    inboundTokens: []
  };
}

async function writePrivateFile(target: string, contents: string): Promise<void> {
  const directory = path.dirname(target);
  await mkdir(directory, { recursive: true, mode: POSIX_DIR_MODE });
  const temp = path.join(directory, `.${path.basename(target)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(temp, contents, { encoding: "utf8", mode: POSIX_FILE_MODE });
    if (process.platform !== "win32") await chmod(temp, POSIX_FILE_MODE);
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function loadConfig(): Promise<SimmeshConfig> {
  const file = getConfigPath();
  let contents: string;
  try {
    contents = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const config = createDefaultConfig();
    await saveConfig(config);
    return config;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch {
    throw new Error(`Invalid pi-simmesh config at ${file}: expected JSON`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`Invalid pi-simmesh config at ${file}: expected an object`);
  }
  return normalizeConfig(parsed);
}

export async function saveConfig(config: SimmeshConfig): Promise<void> {
  const normalized: SimmeshConfig = {
    ...config,
    version: 1,
    settings: normalizeSettings(config.settings),
    peers: config.peers.map((peer) => ({ ...peer })),
    inboundTokens: config.inboundTokens.map((token) => ({ ...token }))
  };
  await writePrivateFile(getConfigPath(), `${JSON.stringify(normalized, null, 2)}\n`);
}

export function generateToken(): string {
  return randomBytes(32).toString("hex");
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function verifyToken(token: string, hash: string): boolean {
  if (typeof token !== "string" || typeof hash !== "string") return false;
  if (!/^[a-f0-9]{64}$/i.test(hash)) return false;
  const actual = Buffer.from(hashToken(token), "hex");
  const expected = Buffer.from(hash, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export type PeerInput = Omit<PeerRecord, "pairedAt"> & { pairedAt?: string };

export async function addPeer(config: SimmeshConfig, input: PeerInput): Promise<SimmeshConfig> {
  const peer: PeerRecord = { ...input, pairedAt: input.pairedAt ?? nowIso() };
  const index = config.peers.findIndex((candidate) => candidate.id === peer.id);
  if (index >= 0) config.peers[index] = peer;
  else config.peers.push(peer);
  await saveConfig(config);
  return config;
}

export async function removePeer(config: SimmeshConfig, peerId: string): Promise<SimmeshConfig> {
  config.peers = config.peers.filter((peer) => peer.id !== peerId && peer.name !== peerId);
  await saveConfig(config);
  return config;
}

export interface AddInboundTokenInput {
  peerName: string;
  peerNodeId?: string;
  token: string;
  sourceClass: SourceClass;
}

export async function addInboundToken(
  config: SimmeshConfig,
  input: AddInboundTokenInput
): Promise<SimmeshConfig>;
export async function addInboundToken(
  config: SimmeshConfig,
  peerName: string,
  token: string,
  sourceClass: SourceClass
): Promise<SimmeshConfig>;
export async function addInboundToken(
  config: SimmeshConfig,
  inputOrPeerName: AddInboundTokenInput | string,
  tokenArg?: string,
  sourceClassArg?: SourceClass
): Promise<SimmeshConfig> {
  const input: AddInboundTokenInput =
    typeof inputOrPeerName === "string"
      ? {
          peerName: inputOrPeerName,
          token: tokenArg ?? "",
          sourceClass: sourceClassArg ?? "tailscale"
        }
      : inputOrPeerName;
  const record: InboundTokenRecord = {
    id: randomUUID(),
    peerName: input.peerName,
    tokenHash: hashToken(input.token),
    sourceClass: input.sourceClass,
    createdAt: nowIso()
  };
  const peerNodeId = input.peerNodeId?.trim();
  if (peerNodeId) record.peerNodeId = peerNodeId;
  config.inboundTokens.push(record);
  await saveConfig(config);
  return config;
}

/** Revoke inbound access by token id, peerNodeId or display name. Returns the number revoked. */
export async function revokeInboundToken(
  config: SimmeshConfig,
  key: string
): Promise<number> {
  const before = config.inboundTokens.length;
  config.inboundTokens = config.inboundTokens.filter(
    (token) => token.id !== key && token.peerName !== key && token.peerNodeId !== key
  );
  const removed = before - config.inboundTokens.length;
  if (removed > 0) await saveConfig(config);
  return removed;
}

export async function updateSettings(
  config: SimmeshConfig,
  patch: Partial<SecuritySettings>
): Promise<SimmeshConfig> {
  if (patch.port !== undefined && (!Number.isInteger(patch.port) || patch.port < 1 || patch.port > 65535)) {
    throw new RangeError("settings.port must be an integer between 1 and 65535");
  }
  config.settings = normalizeSettings({ ...config.settings, ...patch });
  await saveConfig(config);
  return config;
}
