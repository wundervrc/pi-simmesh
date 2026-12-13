import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { SimmeshClient } from "../src/client.js";
import { addPeer, loadConfig, saveConfig } from "../src/config.js";
import {
  readDaemonState,
  setDeviceDiscovery,
  SimmeshDaemon,
  stopLocalDaemon,
  writeDaemonState
} from "../src/daemon.js";
import type { DeviceInfo, NodeInfo, SecuritySettings, SourceClass } from "../src/types.js";
import { getPackageVersion } from "../src/version.js";

interface Harness {
  dir: string;
  port: number;
  daemon: SimmeshDaemon;
  localSecret: string;
  /** Decoded filename and bytes of every streamed upload. */
  uploads: string[];
  uploaded: Buffer[];
  url(pathname: string): string;
}

interface HarnessOptions {
  settings?: Partial<SecuritySettings>;
  classify?: (reqUrl: string) => SourceClass;
  /** Devices discovery reports; defaults to none so tests never shell out to simctl/adb. */
  devices?: DeviceInfo[];
}

async function createHarness(t: TestContext, options: HarnessOptions = {}): Promise<Harness> {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-simmesh-test-"));
  const previousHome = process.env.SIMMESH_HOME;
  process.env.SIMMESH_HOME = dir;

  // Host discovery (simctl, adb, emulator) can take 15-20s on cold CI runners;
  // daemon HTTP, pairing and aggregation tests do not need it.
  const devices = options.devices ?? [];
  setDeviceDiscovery(async () => devices);
  t.after(() => setDeviceDiscovery(null));

  const config = await loadConfig();
  await saveConfig(config);

  const uploads: string[] = [];
  const uploaded: Buffer[] = [];
  const daemon = new SimmeshDaemon({
    port: 0,
    settings: options.settings,
    sourceClassOverride: options.classify ? (req) => options.classify?.(req.url ?? "/") ?? "loopback" : undefined,
    uploadSink: (filename, content) => {
      uploads.push(filename);
      uploaded.push(content);
    }
  });
  const started = await daemon.start();
  const port = started.port;
  const state = await readDaemonState();
  assert.ok(state?.localSecret, "daemon.json must contain a loopback local secret");
  const localSecret = state.localSecret;

  t.after(async () => {
    await daemon.stop().catch(() => undefined);
    if (previousHome === undefined) delete process.env.SIMMESH_HOME;
    else process.env.SIMMESH_HOME = previousHome;
    await rm(dir, { recursive: true, force: true });
  });

  return {
    dir,
    port,
    daemon,
    localSecret,
    uploads,
    uploaded,
    url: (pathname: string) => `http://127.0.0.1:${port}${pathname}`
  };
}

async function request(
  url: string,
  options: {
    method?: string;
    body?: unknown;
    token?: string;
    localSecret?: string;
    headers?: Record<string, string>;
    contentType?: string | null;
  } = {}
): Promise<{ status: number; body: unknown; text: string }> {
  const headers: Record<string, string> = { ...options.headers };
  if (options.body !== undefined && options.contentType !== null) {
    headers["Content-Type"] = options.contentType ?? "application/json";
  }
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  if (options.localSecret) headers["X-Simmesh-Local-Secret"] = options.localSecret;
  const response = await fetch(url, {
    method: options.method ?? (options.body === undefined ? "GET" : "POST"),
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body)
  });
  const text = await response.text();
  let body: unknown = undefined;
  if (text.trim()) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  return { status: response.status, body, text };
}

const WRITE_CHUNK_BYTES = 64 * 1024;

interface PostRawJsonOptions {
  headers?: Record<string, string>;
  /**
   * Send `Content-Length: <declaredLength>` instead of chunked framing. The
   * client writes only the headers, waits for the server's verdict, and streams
   * the body only after `100 Continue`, so a body rejected up front on its
   * declared length never hits the wire.
   */
  declaredLength?: number;
  /** Maximum time to wait for `100 Continue` before an interim failure is reported. */
  continueTimeoutMs?: number;
}

/**
 * POST a raw JSON body with node:http and resolve with the response as soon as
 * the server sends it.
 *
 * The server rejects oversized bodies with 413 and keeps the connection open
 * (no "Connection: close"), often before (or while) the body is still being
 * written. Blasting a multi-megabyte
 * body with a single `req.end(body)` makes Windows and macOS reset the socket
 * mid-write (read/write ECONNRESET, which can swallow the 413), so the body is
 * streamed in small chunks and writing stops immediately once the response (or
 * a write-side teardown) arrives. Write-side errors after that point are
 * ignored; the response is what the test asserts on.
 */
function postRawJson(
  url: string,
  body: string,
  options: PostRawJsonOptions = {}
): Promise<{ status: number; body: unknown }> {
  const payload = Buffer.from(body, "utf8");
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    let responded = false;
    let finished = false;
    let sent = 0;
    let pumping = false;
    /** Set once the upload must stop; a stalled drain never resumes writing. */
    let stopped = false;

    const settle = (settleWith: () => void): void => {
      if (finished) return;
      finished = true;
      settleWith();
    };

    const headers: Record<string, string | number> = {
      "Content-Type": "application/json",
      ...options.headers
    };
    if (options.declaredLength !== undefined) {
      headers["Content-Length"] = options.declaredLength;
      headers.Expect = "100-continue";
    } else {
      headers["Transfer-Encoding"] = "chunked";
    }

    const req = httpRequest(target, { method: "POST", headers }, (res) => {
      // The server has answered. Stop uploading by flag only: destroying the
      // request here cancels in-flight writes (write ECANCELED on Windows,
      // write EPIPE on macOS), and reading the 413 out cleanly is what matters.
      responded = true;
      stopped = true;
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let parsed: unknown = undefined;
        if (text.trim()) {
          try {
            parsed = JSON.parse(text);
          } catch {
            parsed = text;
          }
        }
        settle(() => resolve({ status: res.statusCode ?? 0, body: parsed }));
      });
      res.on("error", (error) => {
        if (responded && isIgnorableWriteError(error)) return;
        settle(() => reject(error));
      });
    });

    req.on("error", (error) => {
      if (isIgnorableWriteError(error)) {
        // The server refused the rest of the upload after answering; the response counts.
        if (responded) return;
        // Windows/macOS can emit write EPIPE/ECONNRESET/ECANCELED just before
        // Node delivers the 413 response event. Stop pumping and give that
        // already-buffered response a chance to resolve the promise.
        stopped = true;
        setTimeout(() => settle(() => reject(error)), 1500).unref();
        return;
      }
      settle(() => reject(error));
    });

    // Write one chunk per event-loop turn. A tight synchronous loop can push
    // megabytes into a closed socket before the response event is delivered,
    // which surfaces as write EPIPE (macOS) / write ECANCELED (Windows); yielding
    // lets the 413 response land and halt the upload before that happens.
    const writeNext = (): void => {
      if (pumping || stopped || finished || responded) return;
      if (sent >= payload.length) {
        req.end();
        return;
      }
      pumping = true;
      const chunk = payload.subarray(sent, Math.min(sent + WRITE_CHUNK_BYTES, payload.length));
      sent += chunk.length;
      const flushed = req.write(chunk);
      pumping = false;
      if (stopped || finished || responded) return;
      if (flushed) setImmediate(writeNext);
      else req.once("drain", writeNext);
    };

    if (options.declaredLength !== undefined) {
      // Headers only: the 100-continue decision (or the final response) decides
      // whether the body is ever written.
      req.flushHeaders();
      const timer = setTimeout(() => {
        if (responded || finished) return;
        settle(() => reject(new Error("server never answered an Expect: 100-continue request")));
        req.destroy();
      }, options.continueTimeoutMs ?? 15_000);
      timer.unref();
      req.on("response", () => clearTimeout(timer));
      req.on("error", () => clearTimeout(timer));
      req.on("continue", () => {
        clearTimeout(timer);
        writeNext();
      });
      return;
    }

    writeNext();
  });
}

function isIgnorableWriteError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return (
    code === "ECONNRESET" ||
    code === "ECONNABORTED" ||
    code === "EPIPE" ||
    code === "ECANCELED" ||
    code === "ERR_STREAM_DESTROYED"
  );
}

async function generateCode(harness: Harness): Promise<string> {
  const response = await request(harness.url("/api/v1/code/generate"), {
    method: "POST",
    localSecret: harness.localSecret
  });
  assert.equal(response.status, 200);
  const body = response.body as { code?: string };
  assert.match(body.code ?? "", /^\d{6}$/);
  return body.code as string;
}

function mcpToolText(body: unknown): string {
  const result = asRecord(asRecord(body).result);
  const content = result.content as { text?: string }[];
  return content[0]?.text ?? "";
}

function asRecord(value: unknown): Record<string, unknown> {
  assert.equal(typeof value, "object");
  assert.notEqual(value, null);
  return value as Record<string, unknown>;
}

function mcpRequest(
  port: number,
  payload: unknown,
  token?: string,
  localSecret?: string
): Promise<{ status: number; body: unknown }> {
  return request(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    body: payload,
    token,
    localSecret,
    headers: { Accept: "application/json, text/event-stream" }
  });
}

const initializePayload = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "pi-simmesh-tests", version: "1.0.0" }
  }
};

const listToolsPayload = { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} };

test("pairing with PIN rejects missing and wrong codes, accepts one use and locks out", async (t) => {
  const harness = await createHarness(t, {
    settings: { tailscaleOnly: true, requirePinTailscale: true, requirePinOther: true },
    classify: (reqUrl) => (reqUrl.startsWith("/api/v1/code/generate") ? "loopback" : "tailscale")
  });

  const info = await request(harness.url("/api/v1/info"));
  assert.equal(info.status, 200);
  const infoBody = asRecord(info.body);
  assert.equal(infoBody.requirePin, true);
  assert.equal(infoBody.sourceClass, "tailscale");
  assert.equal(typeof infoBody.nodeId, "string");
  assert.equal(infoBody.pid, undefined, "the daemon pid is only reported to loopback callers");

  const missing = await request(harness.url("/api/v1/pair"), { body: { peerName: "caller" } });
  assert.equal(missing.status, 401);

  const code = await generateCode(harness);
  const wrong = await request(harness.url("/api/v1/pair"), { body: { peerName: "caller", code: "000000" } });
  assert.equal(wrong.status, 401);

  const accepted = await request(harness.url("/api/v1/pair"), { body: { peerName: "caller", code } });
  assert.equal(accepted.status, 200);
  const pairBody = asRecord(accepted.body);
  assert.equal(pairBody.ok, true);
  assert.match(String(pairBody.token), /^[a-f0-9]{64}$/);
  assert.equal(typeof pairBody.nodeId, "string");
  assert.equal(typeof pairBody.nodeName, "string");

  const reused = await request(harness.url("/api/v1/pair"), { body: { peerName: "caller", code } });
  assert.equal(reused.status, 401);

  const lockoutCode = await generateCode(harness);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const failure = await request(harness.url("/api/v1/pair"), { body: { peerName: "caller", code: "999999" } });
    assert.equal(failure.status, 401);
  }
  const fifth = await request(harness.url("/api/v1/pair"), { body: { peerName: "caller", code: "999999" } });
  assert.equal(fifth.status, 401);
  assert.match(String(asRecord(fifth.body).error), /Too many failed attempts/);

  const afterLockout = await request(harness.url("/api/v1/pair"), { body: { peerName: "caller", code: lockoutCode } });
  assert.equal(afterLockout.status, 401);
});

test("pairing without PIN works for Tailscale and for LAN when enabled", async (t) => {
  const tailscaleHarness = await createHarness(t, {
    settings: { tailscaleOnly: true, requirePinTailscale: false, requirePinOther: true },
    classify: () => "tailscale"
  });
  const noPin = await request(tailscaleHarness.url("/api/v1/pair"), { body: { peerName: "caller" } });
  assert.equal(noPin.status, 200);
  assert.match(String(asRecord(noPin.body).token), /^[a-f0-9]{64}$/);

  const lanHarness = await createHarness(t, {
    settings: { tailscaleOnly: false, requirePinTailscale: true, requirePinOther: false },
    classify: () => "lan"
  });
  const lan = await request(lanHarness.url("/api/v1/pair"), { body: { peerName: "caller" } });
  assert.equal(lan.status, 200);
  assert.equal(asRecord(lan.body).ok, true);

  const externalHarness = await createHarness(t, {
    settings: { tailscaleOnly: false, requirePinOther: true },
    classify: () => "external"
  });
  const external = await request(externalHarness.url("/api/v1/pair"), { body: { peerName: "caller" } });
  assert.equal(external.status, 401);
});

test("tailscaleOnly enforces allowed source classes", async (t) => {
  const lanBlocked = await createHarness(t, {
    settings: { tailscaleOnly: true },
    classify: () => "lan"
  });
  assert.equal((await request(lanBlocked.url("/api/v1/info"))).status, 403);
  assert.equal((await request(lanBlocked.url("/api/v1/pair"), { body: { peerName: "x" } })).status, 403);

  const externalBlocked = await createHarness(t, {
    settings: { tailscaleOnly: true },
    classify: () => "external"
  });
  assert.equal((await request(externalBlocked.url("/api/v1/info"))).status, 403);

  const tailscaleAllowed = await createHarness(t, {
    settings: { tailscaleOnly: true },
    classify: () => "tailscale"
  });
  const info = await request(tailscaleAllowed.url("/api/v1/info"));
  assert.equal(info.status, 200);
  assert.equal(asRecord(info.body).sourceClass, "tailscale");

  const lanAllowed = await createHarness(t, {
    settings: { tailscaleOnly: false },
    classify: () => "lan"
  });
  assert.equal((await request(lanAllowed.url("/api/v1/info"))).status, 200);

  const adminBlocked = await createHarness(t, {
    settings: { tailscaleOnly: false, requirePinOther: false },
    classify: () => "tailscale"
  });
  assert.equal((await request(adminBlocked.url("/api/v1/settings"), { body: { port: 48000 } })).status, 403);
  assert.equal((await request(adminBlocked.url("/api/v1/shutdown"), { method: "POST" })).status, 403);
});

test("authenticated devices and upload reject anonymous callers", async (t) => {
  const harness = await createHarness(t, {
    settings: { tailscaleOnly: false, requirePinTailscale: false, requirePinOther: false },
    classify: () => "tailscale"
  });
  const paired = await request(harness.url("/api/v1/pair"), { body: { peerName: "tester" } });
  assert.equal(paired.status, 200);
  const token = String(asRecord(paired.body).token);

  assert.equal((await request(harness.url("/api/v1/devices"))).status, 401);
  assert.equal((await request(harness.url("/api/v1/devices"), { token: "f".repeat(64) })).status, 401);
  const devices = await request(harness.url("/api/v1/devices"), { token });
  assert.equal(devices.status, 200);
  const deviceBody = asRecord(devices.body);
  assert.equal(Array.isArray(deviceBody.devices), true);

  assert.equal((await request(harness.url("/api/v1/upload"), { body: { filename: "app.apk", dataBase64: "" } })).status, 401);

  const contents = Buffer.from("fake apk bytes");
  const upload = await request(harness.url("/api/v1/upload"), {
    token,
    body: { filename: "../../My App.apk", dataBase64: contents.toString("base64") }
  });
  assert.equal(upload.status, 200);
  const uploadBody = asRecord(upload.body);
  assert.equal(typeof uploadBody.uploadId, "string");
  const uploadPath = String(uploadBody.path);
  assert.equal(path.dirname(uploadPath), path.join(harness.dir, "uploads"));
  assert.equal(path.basename(uploadPath).endsWith("My_App.apk"), true);
  if (process.platform !== "win32") {
    assert.equal((await stat(path.join(harness.dir, "uploads"))).mode & 0o777, 0o700);
  }
  assert.deepEqual(await readFile(uploadPath), contents);
  if (process.platform !== "win32") {
    assert.equal((await stat(uploadPath)).mode & 0o777, 0o600);
  }
  await rm(uploadPath, { force: true });

  const invalid = await request(harness.url("/api/v1/upload"), {
    token,
    body: { filename: "bad.apk", dataBase64: "not base64!!" }
  });
  assert.equal(invalid.status, 400);

  const config = await loadConfig();
  assert.equal(config.inboundTokens.length, 1);
  assert.equal(config.inboundTokens[0]?.tokenHash.includes(token), false);
  const raw = await readFile(path.join(harness.dir, "config.json"), "utf8");
  assert.equal(raw.includes(token), false);
});

test("loopback admin routes require the local secret and reject proxy headers", async (t) => {
  const harness = await createHarness(t, {
    settings: { tailscaleOnly: true },
    classify: () => "loopback"
  });

  assert.equal(
    (await request(harness.url("/api/v1/code/generate"), { method: "POST" })).status,
    401
  );
  assert.equal(
    (await request(harness.url("/api/v1/settings"), { body: { port: 47111 } })).status,
    401
  );
  assert.equal((await request(harness.url("/api/v1/peers"))).status, 401);
  assert.equal(
    (await request(harness.url("/api/v1/shutdown"), { method: "POST" })).status,
    401
  );

  const forbiddenHeaders: Record<string, string>[] = [
    { Origin: "http://evil.example" },
    { "X-Forwarded-For": "203.0.113.9" },
    { Forwarded: "for=203.0.113.9" },
    { "X-Real-IP": "203.0.113.9" },
    { "Tailscale-User-Login": "attacker@example.com" }
  ];
  for (const headers of forbiddenHeaders) {
    const response = await request(harness.url("/api/v1/code/generate"), {
      method: "POST",
      localSecret: harness.localSecret,
      headers
    });
    assert.equal(response.status, 403, JSON.stringify(headers));
  }

  const settings = await request(harness.url("/api/v1/settings"), {
    localSecret: harness.localSecret,
    body: { requirePinTailscale: false, port: 47111 }
  });
  assert.equal(settings.status, 200);
  const body = asRecord(settings.body);
  assert.equal(asRecord(body.settings).requirePinTailscale, false);
  assert.equal(body.restartRequired, true);

  const code = await request(harness.url("/api/v1/code/generate"), {
    method: "POST",
    localSecret: harness.localSecret
  });
  assert.equal(code.status, 200);
  assert.match(String(asRecord(code.body).code), /^\d{6}$/);
});

test("JSON POST routes reject a missing Content-Type with 415", async (t) => {
  const harness = await createHarness(t, {
    settings: { tailscaleOnly: false, requirePinTailscale: false, requirePinOther: false },
    classify: (reqUrl) => (reqUrl.startsWith("/api/v1/pair") ? "tailscale" : "loopback")
  });

  const pairWithoutType = await request(harness.url("/api/v1/pair"), {
    body: { peerName: "no-type", peerNodeId: "no-type-node" },
    contentType: null
  });
  assert.equal(pairWithoutType.status, 415);

  const settingsWithoutType = await request(harness.url("/api/v1/settings"), {
    localSecret: harness.localSecret,
    body: { requirePinTailscale: false },
    contentType: null
  });
  assert.equal(settingsWithoutType.status, 415);

  const wrongType = await request(harness.url("/api/v1/settings"), {
    localSecret: harness.localSecret,
    body: { requirePinTailscale: false },
    contentType: "text/plain"
  });
  assert.equal(wrongType.status, 415);

  const pairWithType = await request(harness.url("/api/v1/pair"), {
    body: { peerName: "typed", peerNodeId: "typed-node" }
  });
  assert.equal(pairWithType.status, 200);
});

test("pairing deduplicates by peerNodeId so equal display names do not evict", async (t) => {
  const harness = await createHarness(t, {
    settings: { tailscaleOnly: true, requirePinTailscale: false, requirePinOther: true },
    classify: () => "tailscale"
  });

  const first = await request(harness.url("/api/v1/pair"), {
    body: { peerName: "studio-mac", peerNodeId: "node-alpha" }
  });
  assert.equal(first.status, 200);
  assert.equal(typeof asRecord(first.body).peerNodeId, "string");

  const second = await request(harness.url("/api/v1/pair"), {
    body: { peerName: "studio-mac", peerNodeId: "node-beta" }
  });
  assert.equal(second.status, 200);
  assert.match(String(asRecord(second.body).token), /^[a-f0-9]{64}$/);

  let config = await loadConfig();
  assert.equal(config.inboundTokens.length, 2);
  assert.deepEqual(
    config.inboundTokens.map((token) => token.peerNodeId).sort(),
    ["node-alpha", "node-beta"]
  );

  // Re-pairing the same node refreshes its token without growing the list.
  const again = await request(harness.url("/api/v1/pair"), {
    body: { peerName: "studio-mac", peerNodeId: "node-alpha" }
  });
  assert.equal(again.status, 200);
  config = await loadConfig();
  assert.equal(config.inboundTokens.length, 2);

  const client = new SimmeshClient();
  await addPeer(config, {
    id: "client-peer-a",
    name: "same-name",
    address: "127.0.0.1",
    port: 1,
    token: "a".repeat(64)
  });
  await addPeer(config, {
    id: "client-peer-b",
    name: "same-name",
    address: "127.0.0.1",
    port: 1,
    token: "b".repeat(64)
  });
  const listed = await client.listPeers();
  const names = listed.peers.map((peer) => peer.name).sort();
  assert.deepEqual(names, ["same-name", "same-name-2"]);
  assert.equal(new Set(listed.peers.map((peer) => peer.id)).size, 2);
});

test("inbound tokens can be revoked by peer name or id over loopback", async (t) => {
  const harness = await createHarness(t, {
    settings: { tailscaleOnly: true, requirePinTailscale: false, requirePinOther: false },
    classify: (reqUrl) =>
      reqUrl.startsWith("/api/v1/tokens/revoke") ? "loopback" : "tailscale"
  });

  const first = await request(harness.url("/api/v1/pair"), {
    body: { peerName: "alpha", peerNodeId: "alpha-node" }
  });
  const second = await request(harness.url("/api/v1/pair"), {
    body: { peerName: "beta", peerNodeId: "beta-node" }
  });
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  const alphaToken = String(asRecord(first.body).token);
  const betaToken = String(asRecord(second.body).token);

  assert.equal(
    (await request(harness.url("/api/v1/devices"), { token: alphaToken })).status,
    200
  );

  const revokeAlpha = await request(harness.url("/api/v1/tokens/revoke"), {
    localSecret: harness.localSecret,
    body: { peerName: "alpha" }
  });
  assert.equal(revokeAlpha.status, 200);
  assert.equal(asRecord(revokeAlpha.body).revoked, 1);
  assert.equal(
    (await request(harness.url("/api/v1/devices"), { token: alphaToken })).status,
    401
  );

  const config = await loadConfig();
  const betaId = config.inboundTokens.find((token) => token.peerNodeId === "beta-node")?.id;
  assert.ok(betaId);
  const revokeBeta = await request(harness.url("/api/v1/tokens/revoke"), {
    localSecret: harness.localSecret,
    body: { id: betaId }
  });
  assert.equal(revokeBeta.status, 200);
  assert.equal(asRecord(revokeBeta.body).revoked, 1);
  assert.equal(
    (await request(harness.url("/api/v1/devices"), { token: betaToken })).status,
    401
  );
  assert.equal((await loadConfig()).inboundTokens.length, 0);
});

test("remote HTTP MCP is pinned to local and rejects appPath", async (t) => {
  const harness = await createHarness(t, {
    settings: { tailscaleOnly: true, requirePinTailscale: false, requirePinOther: false },
    classify: () => "tailscale"
  });
  const config = await loadConfig();
  await addPeer(config, {
    id: "shadow-peer-id",
    name: "shadow-peer",
    address: "127.0.0.1",
    port: 1,
    token: "c".repeat(64)
  });

  const initialized = await mcpRequest(harness.port, initializePayload);
  assert.equal(initialized.status, 200);

  const appPathCall = await mcpRequest(harness.port, {
    jsonrpc: "2.0",
    id: 10,
    method: "tools/call",
    params: {
      name: "simmesh_run",
      arguments: { command: "install", appPath: "/etc/hosts" }
    }
  });
  assert.equal(appPathCall.status, 200);
  const appPathResult = asRecord(asRecord(appPathCall.body).result);
  assert.equal(appPathResult.isError, true);
  const appPathText = (appPathResult.content as { text?: string }[])[0]?.text ?? "";
  assert.match(appPathText, /appPath is not allowed/);

  // A peer name that exists in this host's config must not be used as a pivot.
  const pivotCall = await mcpRequest(harness.port, {
    jsonrpc: "2.0",
    id: 11,
    method: "tools/call",
    params: {
      name: "simmesh_run",
      arguments: { command: "logs", peer: "shadow-peer" }
    }
  });
  assert.equal(pivotCall.status, 200);
  const pivotResult = asRecord(asRecord(pivotCall.body).result);
  const pivotText = (pivotResult.content as { text?: string }[])[0]?.text ?? "";
  assert.equal(pivotText.includes("Cannot reach"), false);
  assert.equal(pivotText.includes("No paired peer"), false);
});

test("Streamable HTTP MCP lists the lazy gateway tools", async (t) => {
  const harness = await createHarness(t, {
    settings: { tailscaleOnly: false, requirePinTailscale: false, requirePinOther: false },
    classify: () => "tailscale"
  });

  const initialized = await mcpRequest(harness.port, initializePayload);
  assert.equal(initialized.status, 200);
  const initBody = asRecord(initialized.body);
  assert.equal(asRecord(initBody.result).serverInfo !== undefined, true);
  assert.equal(asRecord(asRecord(initBody.result).serverInfo).version, await getPackageVersion());

  const listed = await mcpRequest(harness.port, listToolsPayload);
  assert.equal(listed.status, 200);
  const result = asRecord(asRecord(listed.body).result);
  const tools = result.tools as { name: string }[];
  const names = tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, ["simmesh_devices", "simmesh_peers", "simmesh_run", "simmesh_tools"]);

  const catalog = await mcpRequest(harness.port, {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "simmesh_tools", arguments: {} }
  });
  assert.equal(catalog.status, 200);
  const catalogBody = asRecord(catalog.body);
  const content = asRecord(catalogBody.result).content as { type: string; text?: string }[];
  assert.equal(content[0]?.type, "text");
  assert.match(content[0]?.text ?? "", /screenshot/);
});

test("MCP requires a bearer token when the PIN policy is on", async (t) => {
  const harness = await createHarness(t, {
    settings: { tailscaleOnly: true, requirePinTailscale: true },
    classify: (reqUrl) => (reqUrl.startsWith("/api/v1/code/generate") ? "loopback" : "tailscale")
  });

  const anonymous = await mcpRequest(harness.port, initializePayload);
  assert.equal(anonymous.status, 401);

  const code = await generateCode(harness);
  const paired = await request(harness.url("/api/v1/pair"), { body: { peerName: "mcp-client", code } });
  assert.equal(paired.status, 200);
  const token = String(asRecord(paired.body).token);

  const authorized = await mcpRequest(harness.port, listToolsPayload, token);
  assert.equal(authorized.status, 200);
  const tools = asRecord(asRecord(authorized.body).result).tools as { name: string }[];
  assert.equal(tools.length, 4);
});

test("client pairs, aggregates devices, marks offline peers and unpairs", async (t) => {
  const harness = await createHarness(t, {
    settings: { tailscaleOnly: false, requirePinTailscale: true, requirePinOther: true },
    classify: (reqUrl) => (reqUrl.startsWith("/api/v1/code/generate") ? "loopback" : "tailscale")
  });

  const code = await generateCode(harness);
  const client = new SimmeshClient();
  const paired = await client.pairWithPeer({ address: "127.0.0.1", port: harness.port, code });
  assert.equal(paired.peer.address, "127.0.0.1");
  assert.equal(paired.peer.port, harness.port);
  assert.match(paired.peer.token, /^[a-f0-9]{64}$/);

  const info: NodeInfo = await client.getPeerInfo("127.0.0.1", harness.port);
  assert.equal(typeof info.nodeId, "string");
  assert.equal(info.port, harness.port);

  const devices = await client.listAllDevices();
  assert.equal(devices.peers.length, 1);
  assert.equal(devices.peers[0]?.online, true);
  assert.equal(devices.all.every((device: DeviceInfo) => typeof device.hostPeer === "string"), true);

  const config = await loadConfig();
  await addPeer(config, {
    id: "offline-peer",
    name: "offline-peer",
    address: "127.0.0.1",
    port: 1,
    token: "a".repeat(64)
  });
  const withOffline = await client.listAllDevices();
  const offline = withOffline.peers.find((group) => group.peer === "offline-peer");
  assert.ok(offline);
  assert.equal(offline?.online, false);
  assert.equal(withOffline.peers.find((group) => group.peer === paired.peer.name)?.online, true);

  const removed = await client.unpairPeer(paired.peer.name);
  assert.equal(removed.name, paired.peer.name);
  const after = await loadConfig();
  assert.equal(after.peers.some((peer) => peer.name === paired.peer.name), false);
});

test("Origin headers are rejected on remote requests too", async (t) => {
  const harness = await createHarness(t, {
    settings: { tailscaleOnly: false, requirePinTailscale: false, requirePinOther: false },
    classify: () => "tailscale"
  });

  assert.equal(
    (await request(harness.url("/api/v1/info"), { headers: { Origin: "http://evil.example" } })).status,
    403
  );

  const paired = await request(harness.url("/api/v1/pair"), { body: { peerName: "remote-origin" } });
  assert.equal(paired.status, 200);
  const token = String(asRecord(paired.body).token);
  assert.equal((await request(harness.url("/api/v1/devices"), { token })).status, 200);
  assert.equal(
    (await request(harness.url("/api/v1/devices"), { token, headers: { Origin: "null" } })).status,
    403
  );
});

test("admin routes reject remote bearer tokens and require the local secret", async (t) => {
  const harness = await createHarness(t, {
    settings: { tailscaleOnly: false, requirePinTailscale: false, requirePinOther: false },
    classify: (reqUrl) => (reqUrl.startsWith("/api/v1/pair") ? "tailscale" : "loopback")
  });

  const paired = await request(harness.url("/api/v1/pair"), { body: { peerName: "remote-admin" } });
  assert.equal(paired.status, 200);
  const token = String(asRecord(paired.body).token);

  for (const pathname of ["/api/v1/settings", "/api/v1/code/generate", "/api/v1/tokens/revoke", "/api/v1/shutdown"]) {
    const response = await request(harness.url(pathname), {
      method: "POST",
      token,
      ...(pathname === "/api/v1/settings" || pathname === "/api/v1/tokens/revoke"
        ? { body: pathname.endsWith("revoke") ? { peerName: "remote-admin" } : { port: 47112 } }
        : {})
    });
    assert.equal(response.status, 401, `${pathname} must not accept a bearer token`);
  }

  const withSecret = await request(harness.url("/api/v1/settings"), {
    localSecret: harness.localSecret,
    body: { requirePinTailscale: false }
  });
  assert.equal(withSecret.status, 200);

  // Even with the secret, a non-loopback source cannot administer this host.
  const remoteHarness = await createHarness(t, {
    settings: { tailscaleOnly: false, requirePinOther: false },
    classify: () => "tailscale"
  });
  assert.equal(
    (await request(remoteHarness.url("/api/v1/settings"), {
      method: "POST",
      localSecret: remoteHarness.localSecret,
      body: { port: 47113 }
    })).status,
    403
  );
  assert.equal(
    (await request(remoteHarness.url("/api/v1/shutdown"), {
      method: "POST",
      localSecret: remoteHarness.localSecret
    })).status,
    403
  );
});

test("HTTP MCP enforces the remote exec policy and stays local-only", async (t) => {
  const harness = await createHarness(t, {
    settings: { tailscaleOnly: true, requirePinTailscale: false, requirePinOther: false },
    classify: () => "tailscale"
  });

  const initialized = await mcpRequest(harness.port, initializePayload);
  assert.equal(initialized.status, 200);

  const runCall = (id: number, args: Record<string, unknown>) =>
    mcpRequest(harness.port, {
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "simmesh_run", arguments: args }
    });

  const blockedPath = await runCall(20, { command: "install", artifactPath: "/etc/hosts.apk" });
  assert.equal(blockedPath.status, 200);
  assert.equal(asRecord(asRecord(blockedPath.body).result).isError, true);
  assert.match(mcpToolText(blockedPath.body), /uploads directory/);

  const blockedArg = await runCall(21, { command: "open", args: ["/x.apk"] });
  assert.equal(asRecord(asRecord(blockedArg.body).result).isError, true);
  assert.match(mcpToolText(blockedArg.body), /uploaded artifact/);

  const blockedCommand = await runCall(22, { command: "rm", args: [] });
  assert.equal(asRecord(asRecord(blockedCommand.body).result).isError, true);
  assert.match(mcpToolText(blockedCommand.body), /not allowed/);

  const peersCall = await mcpRequest(harness.port, {
    jsonrpc: "2.0",
    id: 23,
    method: "tools/call",
    params: { name: "simmesh_peers", arguments: {} }
  });
  const peersBody = JSON.parse(mcpToolText(peersCall.body)) as {
    local?: { name?: string };
    peers: unknown[];
  };
  assert.equal(Array.isArray(peersBody.peers), true);
  assert.equal(peersBody.peers.length, 0);
  assert.equal(typeof peersBody.local?.name, "string");

  const devicesCall = await mcpRequest(harness.port, {
    jsonrpc: "2.0",
    id: 24,
    method: "tools/call",
    params: { name: "simmesh_devices", arguments: {} }
  });
  const devicesBody = JSON.parse(mcpToolText(devicesCall.body)) as {
    local: DeviceInfo[];
    peers: unknown[];
    all: DeviceInfo[];
  };
  assert.deepEqual(devicesBody.peers, []);
  assert.equal(devicesBody.all.every((device) => device.hostPeer === "local"), true);
});

test("SimmeshClient streams a non-ASCII .apk filename to a live peer", async (t) => {
  const harness = await createHarness(t, {
    settings: { tailscaleOnly: true, requirePinTailscale: false, requirePinOther: false },
    classify: (reqUrl) => (reqUrl.startsWith("/api/v1/code/generate") ? "loopback" : "tailscale")
  });

  // A loopback pairing hands the client a real bearer token for this peer.
  const config = await loadConfig();
  config.settings.port = harness.port;
  await saveConfig(config);
  const client = new SimmeshClient();
  const paired = await client.pairWithPeer({ address: "127.0.0.1", port: harness.port });

  const source = await mkdtemp(path.join(tmpdir(), "pi-simmesh-upload-"));
  const artifact = path.join(source, "应用.apk");
  const contents = Buffer.from("streamed apk bytes from the client");
  await writeFile(artifact, contents);
  t.after(async () => {
    await rm(source, { recursive: true, force: true });
  });

  // Whatever the install itself does on this host, the upload happens first.
  const response = await client.execOnPeer(paired.peer.name, { command: "install", args: [artifact] });
  assert.equal(response.error?.includes("Peer did not return an upload path"), false);

  // The daemon decoded the percent-encoded header back to the real name.
  assert.deepEqual(harness.uploads, ["应用.apk"]);

  // A remote install deletes its upload, so compare against the sink copy.
  assert.equal(harness.uploaded.length, 1);
  assert.deepEqual(harness.uploaded[0], contents);

  // A missing artifact is reported before the client ever dials out.
  await assert.rejects(
    () => client.execOnPeer(paired.peer.name, { command: "install", args: [path.join(source, "missing.apk")] }),
    /Artifact does not exist/
  );
  assert.equal(paired.peer.port, harness.port);
});

test("octet-stream uploads stream to disk and keep the JSON form working", async (t) => {
  const harness = await createHarness(t, {
    settings: { tailscaleOnly: false, requirePinTailscale: false, requirePinOther: false },
    classify: () => "tailscale"
  });
  const paired = await request(harness.url("/api/v1/pair"), { body: { peerName: "uploader" } });
  const token = String(asRecord(paired.body).token);

  const payload = Buffer.from("streamed apk bytes");
  const response = await fetch(harness.url("/api/v1/upload"), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/octet-stream",
      "X-Simmesh-Filename": "../../Large App.apk",
      "Content-Length": String(payload.length)
    },
    body: payload
  });
  assert.equal(response.status, 200);
  const body = asRecord(await response.json());
  const uploadPath = String(body.path);
  assert.equal(path.dirname(uploadPath), path.join(harness.dir, "uploads"));
  assert.equal(path.basename(uploadPath).endsWith("Large_App.apk"), true);
  assert.deepEqual(await readFile(uploadPath), payload);

  const empty = await fetch(harness.url("/api/v1/upload"), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/octet-stream",
      "X-Simmesh-Filename": "empty.apk"
    },
    body: Buffer.alloc(0)
  });
  assert.equal(empty.status, 400);
});

test("updateLocalSettings reports restartRequired against the bound binding", async (t) => {
  const harness = await createHarness(t, {
    settings: { tailscaleOnly: true, requirePinTailscale: true, requirePinOther: true },
    classify: () => "loopback"
  });
  // The harness binds port 0 for isolation. Point the persisted setting at the
  // actual bound port so this mirrors a normal daemon that owns its port.
  const config = await loadConfig();
  config.settings.port = harness.port;
  await saveConfig(config);

  const client = new SimmeshClient();

  const harmless = await client.updateLocalSettings({ requirePinTailscale: false });
  assert.equal(harmless.settings.requirePinTailscale, false);
  assert.equal(harmless.restartRequired, false);

  const portChange = await client.updateLocalSettings({ port: harness.port + 1 });
  assert.equal(portChange.settings.port, harness.port + 1);
  assert.equal(portChange.restartRequired, true);

  const tailscaleChange = await client.updateLocalSettings({ tailscaleOnly: false });
  assert.equal(tailscaleChange.settings.tailscaleOnly, false);
  assert.equal(tailscaleChange.restartRequired, true);
});

test("pi-simmesh status redacts the daemon local secret", async (t) => {
  const harness = await createHarness(t, {
    settings: { tailscaleOnly: false, requirePinTailscale: false, requirePinOther: false },
    classify: () => "loopback"
  });
  const cliPath = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ["--import", "tsx", cliPath, "status"],
    { env: { ...process.env, SIMMESH_HOME: harness.dir }, timeout: 60_000 }
  );
  assert.equal(stdout.includes(harness.localSecret), false);
  const parsed = JSON.parse(stdout) as { daemon?: { port?: number; localSecret?: string } };
  assert.equal(parsed.daemon?.localSecret, undefined);
  assert.equal(parsed.daemon?.port, harness.port);
});

test("remote exec rejects host desktop platforms, file URLs and a missing platform", async (t) => {
  const harness = await createHarness(t, {
    settings: { tailscaleOnly: true, requirePinTailscale: false, requirePinOther: false },
    classify: () => "tailscale"
  });
  const paired = await request(harness.url("/api/v1/pair"), { body: { peerName: "desktop-probe" } });
  const token = String(asRecord(paired.body).token);
  const exec = (body: Record<string, unknown>) => request(harness.url("/api/v1/exec"), { body, token });

  for (const platform of ["macos", "windows", "linux"]) {
    const response = await exec({ command: "screenshot", platform });
    assert.equal(response.status, 403, platform);
    assert.match(String(asRecord(response.body).error), /not allowed for remote callers/);
  }
  const fileUrl = await exec({ command: "open", platform: "ios", args: ["file:///etc/passwd"] });
  assert.equal(fileUrl.status, 403);
  assert.match(String(asRecord(fileUrl.body).error), /file URLs/);

  const missing = await exec({ command: "type", args: ["hello"] });
  assert.equal(missing.status, 403);
  assert.match(String(asRecord(missing.body).error), /platform is required/);

  const initialized = await mcpRequest(harness.port, initializePayload);
  assert.equal(initialized.status, 200);
  const mcpCall = await mcpRequest(harness.port, {
    jsonrpc: "2.0",
    id: 30,
    method: "tools/call",
    params: { name: "simmesh_run", arguments: { command: "screenshot", platform: "macos" } }
  });
  assert.equal(asRecord(asRecord(mcpCall.body).result).isError, true);
  assert.match(mcpToolText(mcpCall.body), /not allowed for remote callers/);
  const mcpMissing = await mcpRequest(harness.port, {
    jsonrpc: "2.0",
    id: 31,
    method: "tools/call",
    params: { name: "simmesh_run", arguments: { command: "screenshot" } }
  });
  assert.equal(asRecord(asRecord(mcpMissing.body).result).isError, true);
  assert.match(mcpToolText(mcpMissing.body), /platform is required/);
});

test("oversized JSON bodies get 413 before they are buffered", async (t) => {
  const harness = await createHarness(t, {
    settings: { tailscaleOnly: true, requirePinTailscale: false, requirePinOther: false },
    classify: () => "tailscale"
  });
  const paired = await request(harness.url("/api/v1/pair"), { body: { peerName: "big-body" } });
  const token = String(asRecord(paired.body).token);

  const strategy = { headers: { Authorization: `Bearer ${token}` } };
  // Declared-length cases: comfortably over the 2 MB (exec, /mcp) and 16 MB (upload) limits.
  const bodies = [
    [
      harness.url("/api/v1/exec"),
      JSON.stringify({ command: "type", platform: "ios", args: ["x".repeat(3 * 1024 * 1024)] })
    ],
    [
      harness.url("/api/v1/upload"),
      JSON.stringify({ filename: "big.apk", dataBase64: "A".repeat(17 * 1024 * 1024) })
    ]
  ] as const;
  const oversizedMcp = JSON.stringify({ ...initializePayload, padding: "x".repeat(3 * 1024 * 1024) });

  // Chunked cases: just one 64 KB chunk past each limit, so streaming stops almost
  // immediately once the server rejects the body.
  const chunkedBodies = [
    [
      harness.url("/api/v1/exec"),
      JSON.stringify({ command: "type", platform: "ios", args: ["x".repeat(2 * 1024 * 1024 + 64 * 1024)] })
    ],
    [
      harness.url("/api/v1/upload"),
      JSON.stringify({ filename: "big.apk", dataBase64: "A".repeat(16 * 1024 * 1024 + 64 * 1024) })
    ]
  ] as const;
  const oversizedMcpChunked = JSON.stringify({
    ...initializePayload,
    padding: "x".repeat(2 * 1024 * 1024 + 64 * 1024)
  });

  // (a) A declared Content-Length over the limit is rejected before any body is read.
  for (const [url, body] of bodies) {
    const declared = await postRawJson(url, body, { ...strategy, declaredLength: Buffer.byteLength(body) });
    assert.equal(declared.status, 413, `${url} (Content-Length)`);
  }
  const declaredMcp = await postRawJson(`http://127.0.0.1:${harness.port}/mcp`, oversizedMcp, {
    declaredLength: Buffer.byteLength(oversizedMcp),
    headers: { Accept: "application/json, text/event-stream" }
  });
  assert.equal(declaredMcp.status, 413);

  // (b) A chunked body without a declared length is rejected once it exceeds the limit, before buffering.
  for (const [url, body] of chunkedBodies) {
    const chunked = await postRawJson(url, body, strategy);
    assert.equal(chunked.status, 413, `${url} (chunked)`);
  }
  const chunkedMcp = await postRawJson(`http://127.0.0.1:${harness.port}/mcp`, oversizedMcpChunked, {
    headers: { Accept: "application/json, text/event-stream" }
  });
  assert.equal(chunkedMcp.status, 413);

  const small = await request(harness.url("/api/v1/upload"), {
    body: { filename: "small.apk", dataBase64: Buffer.from("apk").toString("base64") },
    token
  });
  assert.equal(small.status, 200);
});

async function unusedPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

test("stopLocalDaemon never signals a stale PID from daemon.json", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-simmesh-stop-"));
  const previousHome = process.env.SIMMESH_HOME;
  process.env.SIMMESH_HOME = dir;
  await saveConfig(await loadConfig());

  // Stands in for an unrelated process that reused the daemon's old PID.
  const bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const exited = new Promise<void>((resolve) => bystander.once("exit", () => resolve()));
  t.after(async () => {
    if (bystander.exitCode === null && bystander.signalCode === null) {
      bystander.kill();
      await exited;
    }
    if (previousHome === undefined) delete process.env.SIMMESH_HOME;
    else process.env.SIMMESH_HOME = previousHome;
    await rm(dir, { recursive: true, force: true });
  });
  assert.ok(bystander.pid);

  const port = await unusedPort();
  await writeDaemonState({ pid: bystander.pid, port, startedAt: new Date().toISOString(), tailscaleIp: null });
  const result = await stopLocalDaemon();
  assert.deepEqual(result, { stopped: false, port });
  assert.equal(bystander.exitCode, null);
  assert.equal(bystander.signalCode, null);
  assert.doesNotThrow(() => process.kill(bystander.pid as number, 0));
  assert.equal(await readDaemonState(), null);
});

test("/api/v1/info reports the daemon pid to loopback callers", async (t) => {
  const harness = await createHarness(t);
  const info = await request(harness.url("/api/v1/info"));
  assert.equal(info.status, 200);
  assert.equal(asRecord(info.body).pid, process.pid);
});

async function withStopFixture(
  t: TestContext,
  argv: string[],
  respond: ((port: number) => import("node:net").Server) | null
): Promise<{ child: ReturnType<typeof spawn>; port: number; exited: Promise<void> }> {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-simmesh-stop-"));
  const previousHome = process.env.SIMMESH_HOME;
  process.env.SIMMESH_HOME = dir;
  await saveConfig(await loadConfig());

  const child = spawn(process.execPath, argv, { stdio: "ignore" });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const port = await unusedPort();
  const server = respond ? respond(port) : null;
  if (server) await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", () => resolve()));
  t.after(async () => {
    server?.close();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await exited;
    }
    if (previousHome === undefined) delete process.env.SIMMESH_HOME;
    else process.env.SIMMESH_HOME = previousHome;
    await rm(dir, { recursive: true, force: true });
  });
  assert.ok(child.pid);
  await writeDaemonState({ pid: child.pid, port, startedAt: new Date().toISOString(), tailscaleIp: null });
  return { child, port, exited };
}

/** Accepts connections and never answers, like a wedged daemon. */
function hungServer(): import("node:net").Server {
  const sockets = new Set<import("node:net").Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  const close = server.close.bind(server);
  server.close = (callback?: (error?: Error) => void) => {
    for (const socket of sockets) socket.destroy();
    return close(callback);
  };
  return server;
}

const idle = "setInterval(() => {}, 1000)";
const cliSource = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

test("stopLocalDaemon sends SIGTERM to a hung daemon and keeps state until it is gone", async (t) => {
  if (process.platform === "win32") {
    t.skip("no process command line check on Windows");
    return;
  }
  // Same argv shape as a daemon started by ensureLocalDaemon.
  const { child, port, exited } = await withStopFixture(t, ["-e", idle, cliSource, "daemon"], hungServer);
  const result = await stopLocalDaemon();
  assert.deepEqual(result, { stopped: true, port });
  await exited;
  assert.equal(child.signalCode, "SIGTERM");
  assert.equal(await readDaemonState(), null);
});

test("stopLocalDaemon keeps daemon.json and does not signal a non-daemon PID behind a hung port", async (t) => {
  const { child, port } = await withStopFixture(t, ["-e", idle], hungServer);
  const result = await stopLocalDaemon();
  assert.deepEqual(result, { stopped: false, port });
  assert.equal(child.exitCode, null);
  assert.equal(child.signalCode, null);
  assert.equal((await readDaemonState())?.pid, child.pid);
});

test("stopLocalDaemon does not signal when /info reports a different pid", async (t) => {
  const { child, port } = await withStopFixture(t, ["-e", idle, cliSource, "daemon"], () => {
    const server = createServer((socket) => {
      socket.once("data", async (chunk) => {
        const isInfo = chunk.toString("utf8").startsWith("GET /api/v1/info");
        const config = await loadConfig();
        const body = isInfo
          ? JSON.stringify({ nodeId: config.nodeId, nodeName: config.nodeName, pid: process.pid })
          : JSON.stringify({ ok: false });
        const status = isInfo ? "200 OK" : "500 Internal Server Error";
        socket.end(
          `HTTP/1.1 ${status}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`
        );
      });
    });
    return server;
  });
  const result = await stopLocalDaemon();
  assert.deepEqual(result, { stopped: false, port });
  assert.equal(child.exitCode, null);
  assert.equal(child.signalCode, null);
  assert.equal((await readDaemonState())?.pid, child.pid);
});

test("the daemon keeps retrying the Tailscale bind until it succeeds", async (t) => {
  // 127.0.0.2 stands in for the Tailscale address; only Linux routes all of 127/8.
  if (process.platform !== "linux") {
    t.skip("needs a second bindable loopback address");
    return;
  }
  const dir = await mkdtemp(path.join(tmpdir(), "pi-simmesh-retry-"));
  const previousHome = process.env.SIMMESH_HOME;
  process.env.SIMMESH_HOME = dir;
  await saveConfig(await loadConfig());

  let calls = 0;
  const daemon = new SimmeshDaemon({
    port: 0,
    settings: { tailscaleOnly: true },
    tailscaleRetryMs: 20,
    detectTailscaleIp: async () => {
      calls += 1;
      return calls < 3 ? null : "127.0.0.2";
    }
  });
  t.after(async () => {
    await daemon.stop().catch(() => undefined);
    if (previousHome === undefined) delete process.env.SIMMESH_HOME;
    else process.env.SIMMESH_HOME = previousHome;
    await rm(dir, { recursive: true, force: true });
  });

  const started = await daemon.start();
  assert.equal(started.tailscaleIp, null);
  assert.deepEqual(started.addresses, [`127.0.0.1:${started.port}`]);

  const deadline = Date.now() + 5000;
  while (daemon.localTailscaleIp === null && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(daemon.localTailscaleIp, "127.0.0.2");
  assert.equal(calls, 3);
  const info = await fetch(`http://127.0.0.2:${started.port}/api/v1/info`);
  assert.equal(info.status, 200);
  // daemon.json is refreshed right after the bind.
  let recorded = (await readDaemonState())?.tailscaleIp;
  while (recorded !== "127.0.0.2" && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    recorded = (await readDaemonState())?.tailscaleIp;
  }
  assert.equal(recorded, "127.0.0.2");
});
