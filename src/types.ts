export type SourceClass = "loopback" | "tailscale" | "lan" | "external";

export interface SecuritySettings {
  tailscaleOnly: boolean;
  requirePinTailscale: boolean;
  requirePinOther: boolean;
  port: number;
  autoStartDaemon: boolean;
}

export const DEFAULT_SECURITY_SETTINGS: SecuritySettings = {
  tailscaleOnly: true,
  requirePinTailscale: true,
  requirePinOther: true,
  port: 47110,
  autoStartDaemon: true
};

export interface PeerRecord {
  id: string;
  name: string;
  address: string;
  port: number;
  token: string;
  os?: string;
  tailscaleIp?: string;
  dnsName?: string;
  pairedAt: string;
}

export interface InboundTokenRecord {
  id: string;
  peerName: string;
  /** Stable identity of the paired node. Used to deduplicate without evicting equal display names. */
  peerNodeId?: string;
  tokenHash: string;
  sourceClass: SourceClass;
  createdAt: string;
}

export interface SimmeshConfig {
  version: 1;
  nodeId: string;
  nodeName: string;
  settings: SecuritySettings;
  peers: PeerRecord[];
  inboundTokens: InboundTokenRecord[];
}

export type DevicePlatform =
  | "ios"
  | "android"
  | "android-tv"
  | "tvos"
  | "macos"
  | "windows"
  | "linux";

export type DeviceState = "booted" | "shutdown" | "available" | "unknown";

export interface DeviceInfo {
  id: string;
  name: string;
  platform: DevicePlatform;
  state: DeviceState;
  isEmulator: boolean;
  osVersion?: string;
  avdName?: string;
  hostPeer?: string;
}

export interface TailscalePeer {
  hostName: string;
  dnsName: string;
  tailscaleIps: string[];
  os: string;
  online: boolean;
  self: boolean;
}

export interface ExecRequest {
  command: string;
  args?: string[];
  platform?: DevicePlatform;
  device?: string;
  session?: string;
  artifactBase64?: string;
  artifactPath?: string;
  artifactName?: string;
  /** Local artifact path for install. Remote peers receive an uploaded copy. */
  appPath?: string;
  timeoutMs?: number;
  detached?: boolean;
}

export interface ExecResponse {
  ok: boolean;
  command: string;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  result?: unknown;
  artifactBase64?: string;
  artifactMime?: string;
  error?: string;
  timedOut?: boolean;
}

export interface NodeInfo {
  nodeId: string;
  nodeName: string;
  os: string;
  arch: string;
  version: string;
  port: number;
  tailscaleIp: string | null;
  requirePin: boolean;
  sourceClass: SourceClass;
  /** Daemon process id; only reported to loopback callers. */
  pid?: number;
}

export interface PairResponse {
  ok: true;
  token: string;
  nodeId: string;
  nodeName: string;
  peerNodeId: string;
  os: string;
}

export interface UploadResponse {
  uploadId: string;
  path: string;
}

export interface SettingsResponse {
  settings: SecuritySettings;
  restartRequired: boolean;
}

export interface DeviceListResponse {
  ok: true;
  nodeId: string;
  nodeName: string;
  devices: DeviceInfo[];
}

export interface DaemonState {
  pid: number;
  port: number;
  startedAt: string;
  tailscaleIp: string | null;
  /** Per-process loopback CSRF secret. Read by local clients from daemon.json. */
  localSecret?: string;
}

export interface PeerStatus {
  peer: string;
  id?: string;
  name: string;
  address: string;
  port: number;
  online: boolean;
  local: boolean;
  os?: string;
  error?: string;
}
