import { createReadStream, existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { isIP } from "node:net";
import path from "node:path";
import {
  addPeer,
  loadConfig,
  removePeer,
  revokeInboundToken,
  updateSettings
} from "./config.js";
import { ensureLocalDaemon, readDaemonState, stopLocalDaemon } from "./daemon.js";
import { listLocalDevices, runAgentDeviceCommand } from "./device-driver.js";
import { discoverTailscalePeers } from "./network.js";
import type {
  DeviceInfo,
  DeviceListResponse,
  ExecRequest,
  ExecResponse,
  NodeInfo,
  PairResponse,
  PeerRecord,
  PeerStatus,
  SecuritySettings,
  SettingsResponse,
  SimmeshConfig,
  TailscalePeer,
  UploadResponse
} from "./types.js";

const MAX_UPLOAD_BYTES = 250 * 1024 * 1024;
const PROBE_TIMEOUT_MS = 1500;

export interface ProbedTailscalePeer {
  peer: TailscalePeer;
  address: string;
  port: number;
  /** Whether Tailscale reports the node online. */
  online: boolean;
  /** Whether a pi-simmesh daemon answered on this node. */
  simmeshOnline: boolean;
  info?: NodeInfo;
  error?: string;
}

export interface PeerDeviceGroup {
  peer: string;
  peerId: string;
  address: string;
  port: number;
  online: boolean;
  devices: DeviceInfo[];
  error?: string;
}

export interface AllDevicesResult {
  local: DeviceInfo[];
  peers: PeerDeviceGroup[];
  all: DeviceInfo[];
}

export interface PeerListResult {
  local: PeerStatus;
  peers: PeerStatus[];
}

export interface PairResult {
  peer: PeerRecord;
  info: NodeInfo;
  devices: DeviceInfo[];
}

export interface PairRequest {
  address: string;
  port?: number;
  name?: string;
  code?: string;
}

export class SimmeshHttpError extends Error {
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = "SimmeshHttpError";
    this.status = status;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeAddress(value: string): string {
  let address = value.trim();
  address = address.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
  address = address.split("/")[0] ?? address;
  address = address.replace(/^\[|\]$/g, "");
  address = address.split("@")[0] ?? address;
  return address.trim();
}

function formatHost(address: string): string {
  return isIP(address) === 6 && !address.startsWith("[") ? `[${address}]` : address;
}

function baseUrl(address: string, port: number): string {
  return `http://${formatHost(address)}:${port}`;
}

function authHeaders(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

function isLoopbackHost(host: string): boolean {
  const value = host.trim().replace(/^\[|\]$/g, "").toLowerCase();
  if (value === "localhost" || value === "::1") return true;
  return value.startsWith("127.") || value.startsWith("::ffff:127.");
}

/**
 * The loopback secret in daemon.json only authenticates the daemon this host
 * runs on. Sending it to any other loopback port (an SSH tunnel, a proxy or a
 * different local daemon) would leak it, so the port must match exactly.
 */
async function localSecretHeaders(host: string, port?: number): Promise<Record<string, string>> {
  if (!isLoopbackHost(host)) return {};
  const state = await readDaemonState().catch(() => null);
  if (!state?.localSecret) return {};
  if (port !== undefined && state.port !== port) return {};
  return { "X-Simmesh-Local-Secret": state.localSecret };
}

/**
 * Keep one record per node id. Two distinct hosts may share a display name, so
 * the later one gets a stable numeric suffix instead of colliding in routing.
 */
function uniquePeers(peers: PeerRecord[]): PeerRecord[] {
  const seenIds = new Set<string>();
  const usedNames = new Set<string>();
  const result: PeerRecord[] = [];
  for (const peer of peers) {
    if (!peer.id || seenIds.has(peer.id)) continue;
    seenIds.add(peer.id);
    const baseName = peer.name.trim() || peer.id;
    let name = baseName;
    if (usedNames.has(name)) {
      let suffix = 2;
      while (usedNames.has(`${baseName}-${suffix}`)) suffix += 1;
      name = `${baseName}-${suffix}`;
    }
    usedNames.add(name);
    result.push(name === peer.name ? peer : { ...peer, name });
  }
  return result;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function requestJson<T>(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<T> {
  const timeout = AbortSignal.timeout(timeoutMs);
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout
    });
  } catch (error) {
    if (signal?.aborted) throw new SimmeshHttpError(`Request to ${url} was aborted`);
    throw new SimmeshHttpError(`Cannot reach ${url}: ${errorMessage(error)}`);
  }

  const text = await response.text();
  let payload: unknown = undefined;
  if (text.trim()) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = text;
    }
  }
  if (!response.ok) {
    const detail = isRecord(payload) && typeof payload.error === "string" ? payload.error : `HTTP ${response.status}`;
    throw new SimmeshHttpError(detail, response.status);
  }
  return payload as T;
}

function validateNodeInfo(value: unknown): NodeInfo {
  if (!isRecord(value) || typeof value.nodeId !== "string" || typeof value.nodeName !== "string") {
    throw new SimmeshHttpError("Peer did not return a pi-simmesh info document");
  }
  return value as unknown as NodeInfo;
}

function parseDevices(value: unknown): DeviceInfo[] {
  if (Array.isArray(value)) return value as DeviceInfo[];
  if (isRecord(value) && Array.isArray(value.devices)) return value.devices as DeviceInfo[];
  throw new SimmeshHttpError("Peer did not return a device list");
}

function singleArtifactArg(args: string[] | undefined): string | undefined {
  if (!args || args.length !== 1) return undefined;
  const candidate = args[0];
  if (!candidate || candidate.startsWith("-")) return undefined;
  return /\.(apk|ipa|app|zip)$/i.test(candidate) ? candidate : undefined;
}

export class SimmeshClient {
  async getPeerInfo(address: string, port?: number, timeoutMs = 2000): Promise<NodeInfo> {
    const config = await loadConfig();
    const actualPort = port ?? config.settings.port;
    const host = normalizeAddress(address);
    if (!host) throw new SimmeshHttpError("A peer address is required");
    const payload = await requestJson<unknown>(`${baseUrl(host, actualPort)}/api/v1/info`, { method: "GET" }, timeoutMs);
    return validateNodeInfo(payload);
  }

  async getLocalInfo(timeoutMs = 1000): Promise<NodeInfo> {
    const config = await loadConfig();
    return this.getPeerInfo("127.0.0.1", config.settings.port, timeoutMs);
  }

  async probeTailscalePeers(port?: number): Promise<ProbedTailscalePeer[]> {
    const config = await loadConfig();
    const actualPort = port ?? config.settings.port;
    const discovered = await discoverTailscalePeers();
    const candidates = discovered.filter((peer) => !peer.self && peer.online);
    return Promise.all(
      candidates.map(async (peer): Promise<ProbedTailscalePeer> => {
        const address =
          peer.tailscaleIps.find((ip) => isIP(ip) === 4) ?? peer.tailscaleIps[0] ?? peer.dnsName.replace(/\.$/, "");
        if (!address) {
          return { peer, address: "", port: actualPort, online: true, simmeshOnline: false, error: "No Tailscale address" };
        }
        try {
          const info = await this.getPeerInfo(address, actualPort, PROBE_TIMEOUT_MS);
          return { peer, address, port: actualPort, online: true, simmeshOnline: true, info };
        } catch (error) {
          return { peer, address, port: actualPort, online: true, simmeshOnline: false, error: errorMessage(error) };
        }
      })
    );
  }

  async listPeers(options: { localOnly?: boolean } = {}): Promise<PeerListResult> {
    const config = await loadConfig();
    let localInfo: NodeInfo | undefined;
    try {
      localInfo = await this.getPeerInfo("127.0.0.1", config.settings.port, 1000);
    } catch {
      localInfo = undefined;
    }

    const local: PeerStatus = {
      peer: "local",
      name: config.nodeName,
      address: "127.0.0.1",
      port: config.settings.port,
      online: localInfo !== undefined,
      local: true
    };
    if (localInfo?.os) local.os = localInfo.os;
    // The daemon HTTP MCP endpoint only exposes this host; skip remote probes.
    if (options.localOnly) return { local, peers: [] };

    const peers = await Promise.all(
      uniquePeers(config.peers).map(async (peer): Promise<PeerStatus> => {
        const status: PeerStatus = {
          peer: peer.name,
          id: peer.id,
          name: peer.name,
          address: peer.address,
          port: peer.port,
          online: false,
          local: false
        };
        if (peer.os) status.os = peer.os;
        try {
          const info = await this.getPeerInfo(peer.address, peer.port, PROBE_TIMEOUT_MS);
          status.online = true;
          status.address = peer.address;
          status.os = info.os;
        } catch (error) {
          status.error = errorMessage(error);
        }
        return status;
      })
    );
    return { local, peers };
  }

  async pairWithPeer(request: PairRequest): Promise<PairResult> {
    const config = await loadConfig();
    const address = normalizeAddress(request.address);
    if (!address) throw new SimmeshHttpError("A peer address is required");
    const port = request.port ?? config.settings.port;
    const info = await this.getPeerInfo(address, port);

    const body = {
      peerName: config.nodeName,
      peerNodeId: config.nodeId,
      code: request.code,
      address,
      port
    };
    const payload = await requestJson<PairResponse>(
      `${baseUrl(address, port)}/api/v1/pair`,
      {
        method: "POST",
        // Pairing over loopback is itself an admin action, so the local secret
        // is sent only when this exact port is the local daemon.
        headers: { ...(await localSecretHeaders(address, port)), "Content-Type": "application/json" },
        body: JSON.stringify(body)
      },
      15_000
    );
    if (!isRecord(payload) || payload.ok !== true || typeof payload.token !== "string") {
      throw new SimmeshHttpError("Peer did not return a pairing token");
    }

    const name = request.name?.trim() || info.nodeName;
    const peer: PeerRecord = {
      id: info.nodeId,
      name,
      address,
      port,
      token: payload.token,
      os: info.os,
      pairedAt: new Date().toISOString()
    };
    if (isIP(address) === 4) peer.tailscaleIp = address;
    if (info.tailscaleIp) peer.tailscaleIp = info.tailscaleIp;

    // Only evict the same node id. Keeping peers with equal display names lets
    // multi-host setups pair several machines that all report the same hostname.
    const existing = uniquePeers(config.peers.filter((candidate) => candidate.id !== peer.id));
    const usedNames = new Set(existing.map((candidate) => candidate.name));
    const baseName = peer.name.trim() || peer.id;
    let uniqueName = baseName;
    if (usedNames.has(uniqueName)) {
      let suffix = 2;
      while (usedNames.has(`${baseName}-${suffix}`)) suffix += 1;
      uniqueName = `${baseName}-${suffix}`;
    }
    peer.name = uniqueName;
    config.peers = existing;
    await addPeer(config, peer);

    let devices: DeviceInfo[] = [];
    try {
      devices = await this.fetchDevicesForPeer(peer, 4000);
    } catch {
      devices = [];
    }
    return { peer, info, devices };
  }

  async unpairPeer(peerNameOrId: string): Promise<PeerRecord> {
    const config = await loadConfig();
    const key = peerNameOrId.trim();
    const match = uniquePeers(config.peers).find((peer) => peer.id === key || peer.name === key);
    if (!match) throw new SimmeshHttpError(`No paired peer named ${key || "(empty)"}`);
    await removePeer(config, match.id);
    return match;
  }

  async listAllDevices(peerFilter?: string): Promise<AllDevicesResult> {
    const config = await loadConfig();
    const local = (await listLocalDevices()).map((device) => ({ ...device, hostPeer: "local" }));

    const filter = peerFilter?.trim().toLowerCase();
    const available = uniquePeers(config.peers);
    const selected = filter
      ? available.filter((peer) => {
          const name = peer.name.toLowerCase();
          const id = peer.id.toLowerCase();
          const address = peer.address.toLowerCase();
          return name === filter || id === filter || address === filter || name.includes(filter);
        })
      : available;

    const peers = await Promise.all(
      selected.map(async (peer): Promise<PeerDeviceGroup> => {
        try {
          const devices = await this.fetchDevicesForPeer(peer, 4000);
          return {
            peer: peer.name,
            peerId: peer.id,
            address: peer.address,
            port: peer.port,
            online: true,
            devices: devices.map((device) => ({ ...device, hostPeer: peer.name }))
          };
        } catch (error) {
          return {
            peer: peer.name,
            peerId: peer.id,
            address: peer.address,
            port: peer.port,
            online: false,
            devices: [],
            error: errorMessage(error)
          };
        }
      })
    );

    const all = [...local, ...peers.flatMap((group) => group.devices)];
    return { local, peers, all };
  }

  async execOnPeer(
    peerNameOrLocal: string,
    request: ExecRequest,
    options: { signal?: AbortSignal } = {}
  ): Promise<ExecResponse> {
    const config = await loadConfig();
    const target = peerNameOrLocal.trim() || "local";

    if (target === "local") {
      const localRequest: ExecRequest = { ...request };
      if (localRequest.command === "install") {
        const requestedPath = localRequest.appPath ?? singleArtifactArg(localRequest.args);
        if (requestedPath && !localRequest.artifactPath) {
          localRequest.artifactPath = requestedPath;
          if (localRequest.args) localRequest.args = localRequest.args.filter((arg) => arg !== requestedPath);
        }
        delete localRequest.appPath;
      }
      return runAgentDeviceCommand(localRequest);
    }

    const peer = uniquePeers(config.peers).find(
      (candidate) => candidate.id === target || candidate.name === target
    );
    if (!peer) throw new SimmeshHttpError(`No paired peer named ${target}`);

    const loopbackHeaders = await localSecretHeaders(peer.address, peer.port);
    const outgoing: ExecRequest = { ...request };
    delete outgoing.appPath;

    if (outgoing.command === "install") {
      const requestedPath = request.appPath ?? singleArtifactArg(request.args);
      if (requestedPath) {
        if (!existsSync(requestedPath)) {
          throw new SimmeshHttpError(`Artifact does not exist: ${requestedPath}`);
        }
        let size: number;
        try {
          size = (await stat(requestedPath)).size;
        } catch (error) {
          throw new SimmeshHttpError(`Cannot read ${requestedPath}: ${errorMessage(error)}`);
        }
        if (size > MAX_UPLOAD_BYTES) {
          throw new SimmeshHttpError("Artifact exceeds the 250 MB upload limit");
        }
        // Stream the file straight from disk. Base64 in JSON needed the whole
        // artifact in RAM on both ends.
        const upload = await requestJson<UploadResponse>(
          `${baseUrl(peer.address, peer.port)}/api/v1/upload`,
          {
            method: "POST",
            headers: {
              ...authHeaders(peer.token),
              ...loopbackHeaders,
              "Content-Type": "application/octet-stream",
              "Content-Length": String(size),
              // HTTP headers are ByteStrings. Percent-encode so a non-ASCII
              // filename such as 应用.apk never throws in fetch.
              "X-Simmesh-Filename": encodeURIComponent(path.basename(requestedPath))
            },
            body: createReadStream(requestedPath) as unknown as RequestInit["body"],
            duplex: "half"
          } as RequestInit,
          10 * 60_000,
          options.signal
        );
        if (!isRecord(upload) || typeof upload.path !== "string") {
          throw new SimmeshHttpError("Peer did not return an upload path");
        }
        outgoing.artifactPath = upload.path;
        if (outgoing.args) outgoing.args = outgoing.args.filter((arg) => arg !== requestedPath);
      }
    }

    const timeoutMs =
      outgoing.command === "install"
        ? 12 * 60_000
        : Math.max(30_000, (outgoing.timeoutMs ?? 120_000) + 15_000);
    return requestJson<ExecResponse>(
      `${baseUrl(peer.address, peer.port)}/api/v1/exec`,
      {
        method: "POST",
        headers: { ...authHeaders(peer.token), ...loopbackHeaders, "Content-Type": "application/json" },
        body: JSON.stringify(outgoing)
      },
      timeoutMs,
      options.signal
    );
  }

  async generateLocalCode(): Promise<{ code: string; expiresAt: number }> {
    const config = await loadConfig();
    const ensured = await ensureLocalDaemon({ port: config.settings.port });
    if (!ensured.running) {
      throw new SimmeshHttpError(ensured.error ?? "The local simmesh daemon is not running");
    }
    const payload = await requestJson<unknown>(
      `http://127.0.0.1:${config.settings.port}/api/v1/code/generate`,
      { method: "POST", headers: await localSecretHeaders("127.0.0.1", config.settings.port) },
      5000
    );
    if (!isRecord(payload) || typeof payload.code !== "string" || typeof payload.expiresAt !== "number") {
      throw new SimmeshHttpError("Daemon did not return a pairing code");
    }
    return { code: payload.code, expiresAt: payload.expiresAt };
  }

  async updateLocalSettings(patch: Partial<SecuritySettings>): Promise<SettingsResponse> {
    // Prefer the running daemon: it owns settings persistence and can report
    // restartRequired against the binding it actually has. Writing config.json
    // first would make the daemon answer "nothing changed".
    const state = await readDaemonState().catch(() => null);
    if (state) {
      try {
        return await requestJson<SettingsResponse>(
          `http://127.0.0.1:${state.port}/api/v1/settings`,
          {
            method: "POST",
            headers: {
              ...(await localSecretHeaders("127.0.0.1", state.port)),
              "Content-Type": "application/json"
            },
            body: JSON.stringify(patch)
          },
          3000
        );
      } catch (error) {
        if (error instanceof SimmeshHttpError && error.status !== undefined) throw error;
      }
    }

    const config = await loadConfig();
    const before = { ...config.settings };
    const updated = await updateSettings(config, patch);
    const restartRequired =
      before.port !== updated.settings.port || before.tailscaleOnly !== updated.settings.tailscaleOnly;
    return { settings: updated.settings, restartRequired };
  }

  /**
   * Revoke inbound access for a peer name or id through the loopback admin route.
   * Falls back to the local config file when the daemon is not running.
   */
  async revokeLocalInboundToken(peerNameOrId: string): Promise<{ ok: boolean; revoked: number }> {
    const key = peerNameOrId.trim();
    if (!key) throw new SimmeshHttpError("A peer name or id is required");
    const config = await loadConfig();
    const state = await readDaemonState().catch(() => null);
    const port = state?.port ?? config.settings.port;
    try {
      const payload = await requestJson<unknown>(
        `http://127.0.0.1:${port}/api/v1/tokens/revoke`,
        {
          method: "POST",
          headers: {
            ...(await localSecretHeaders("127.0.0.1", port)),
            "Content-Type": "application/json"
          },
          body: JSON.stringify({ peerName: key })
        },
        3000
      );
      const revoked =
        isRecord(payload) && typeof payload.revoked === "number" ? payload.revoked : 0;
      return { ok: true, revoked };
    } catch (error) {
      if (error instanceof SimmeshHttpError && error.status === undefined) {
        const local = await loadConfig();
        return { ok: true, revoked: await revokeInboundToken(local, key) };
      }
      throw error;
    }
  }

  async restartLocalDaemon(): Promise<{ running: boolean; started: boolean; error?: string }> {
    const config = await loadConfig();
    await stopLocalDaemon().catch(() => undefined);
    const ensured = await ensureLocalDaemon({ port: config.settings.port });
    return { running: ensured.running, started: ensured.started, ...(ensured.error ? { error: ensured.error } : {}) };
  }

  private async fetchDevicesForPeer(peer: PeerRecord, timeoutMs: number): Promise<DeviceInfo[]> {
    const payload = await requestJson<unknown>(
      `${baseUrl(peer.address, peer.port)}/api/v1/devices`,
      {
        method: "GET",
        headers: { ...authHeaders(peer.token), ...(await localSecretHeaders(peer.address, peer.port)) }
      },
      timeoutMs
    );
    return parseDevices(payload);
  }
}

export type { DeviceListResponse };

export async function loadClientConfig(): Promise<SimmeshConfig> {
  return loadConfig();
}
