import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  addInboundToken,
  generateToken,
  hashToken,
  loadConfig,
  revokeInboundToken,
  verifyToken
} from "../src/config.js";
import {
  buildDeviceSelectorArgs,
  getAndroidSdkRoot,
  resolveAgentDeviceEntry,
  runAgentDeviceCommand,
  stripAgentDeviceArgs,
  unsafeZipEntry
} from "../src/device-driver.js";
import { matchesSimmeshDaemonCommandLine, parseWindowsCommandLine } from "../src/daemon.js";
import { formatDoctorReport } from "../src/doctor.js";
import {
  checkRemoteExecPolicy,
  enforceRemoteExecPolicy,
  REMOTE_PLATFORM_VALUES,
  resolveRemotePlatform,
  SAFE_FLAGS,
  scopeRemoteSession
} from "../src/exec-policy.js";
import { classifyIp } from "../src/network.js";
import { PairingManager } from "../src/pairing.js";
import {
  buildLaunchAgentPlist,
  buildSystemdUnit,
  buildWindowsTaskCreateArgs,
  buildWindowsTaskXml,
  launchAgentPlistPath,
  systemdUnitPath,
  windowsTaskXmlPath
} from "../src/service.js";
import { DEFAULT_SECURITY_SETTINGS } from "../src/types.js";
import type { DeviceInfo, ExecRequest } from "../src/types.js";

test("classifyIp recognizes loopback, Tailscale, LAN, and external sources", () => {
  assert.equal(classifyIp("127.0.0.1"), "loopback");
  assert.equal(classifyIp("::1"), "loopback");
  assert.equal(classifyIp("::ffff:127.0.0.1"), "loopback");
  assert.equal(classifyIp("100.64.0.1"), "tailscale");
  assert.equal(classifyIp("100.127.255.254"), "tailscale");
  assert.equal(classifyIp("::ffff:100.100.100.100"), "tailscale");
  assert.equal(classifyIp("fd7a:115c:a1e0::1"), "tailscale");
  assert.equal(classifyIp("10.1.2.3"), "lan");
  assert.equal(classifyIp("172.16.0.1"), "lan");
  assert.equal(classifyIp("192.168.1.20"), "lan");
  assert.equal(classifyIp("fe80::1%en0"), "lan");
  assert.equal(classifyIp("fd12:3456::1"), "lan");
  assert.equal(classifyIp("8.8.8.8"), "external");
  assert.equal(classifyIp("2001:db8::1"), "external");
  assert.equal(classifyIp("not-an-ip"), "external");
});

test("tokens are hashed and compared safely", () => {
  const token = generateToken();
  assert.match(token, /^[a-f0-9]{64}$/);
  const hash = hashToken(token);
  assert.equal(hash.length, 64);
  assert.equal(verifyToken(token, hash), true);
  assert.equal(verifyToken(`${token}0`, hash), false);
  assert.equal(verifyToken(token, "not-a-hash"), false);
});

test("config is atomic, private where supported, and stores only inbound hashes", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "pi-simmesh-config-"));
  const previousHome = process.env.SIMMESH_HOME;
  process.env.SIMMESH_HOME = directory;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.SIMMESH_HOME;
    else process.env.SIMMESH_HOME = previousHome;
    await rm(directory, { recursive: true, force: true });
  });

  const config = await loadConfig();
  assert.deepEqual(config.settings, DEFAULT_SECURITY_SETTINGS);
  assert.equal(config.nodeName, hostname());
  const token = generateToken();
  await addInboundToken(config, { peerName: "peer-one", token, sourceClass: "tailscale" });
  const contents = await readFile(path.join(directory, "config.json"), "utf8");
  assert.equal(contents.includes(token), false);
  assert.equal(contents.includes(hashToken(token)), true);
  if (process.platform !== "win32") {
    const mode = (await stat(path.join(directory, "config.json"))).mode & 0o777;
    assert.equal(mode, 0o600);
  }
});

test("pairing codes are single use and lock out after five failures", () => {
  const manager = new PairingManager();
  const { code, expiresAt } = manager.generateCode(60_000);
  assert.match(code, /^\d{6}$/);
  assert.equal(manager.getActiveCodeInfo().active, true);
  assert.equal(manager.verifyAndConsumeCode("000000").ok, false);
  assert.deepEqual(manager.verifyAndConsumeCode(code), { ok: true });
  assert.equal(manager.getActiveCodeInfo().active, false);
  assert.equal(manager.verifyAndConsumeCode(code).ok, false);

  manager.generateCode(60_000);
  for (let attempt = 0; attempt < 5; attempt += 1) manager.verifyAndConsumeCode("999999");
  assert.equal(manager.getActiveCodeInfo().active, false);
  assert.equal(manager.getActiveCodeInfo().expiresAt, undefined);
  assert.ok(expiresAt > Date.now());
});

test("pairing PIN policy follows the source class", () => {
  const manager = new PairingManager();
  assert.equal(manager.requiresPin("loopback", DEFAULT_SECURITY_SETTINGS), false);
  assert.equal(manager.requiresPin("tailscale", DEFAULT_SECURITY_SETTINGS), true);
  assert.equal(manager.requiresPin("lan", DEFAULT_SECURITY_SETTINGS), true);
  assert.equal(
    manager.requiresPin("external", { ...DEFAULT_SECURITY_SETTINGS, requirePinOther: false }),
    false
  );
});


test("inbound tokens revoke by display name, id or peerNodeId", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "pi-simmesh-revoke-"));
  const previousHome = process.env.SIMMESH_HOME;
  process.env.SIMMESH_HOME = directory;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.SIMMESH_HOME;
    else process.env.SIMMESH_HOME = previousHome;
    await rm(directory, { recursive: true, force: true });
  });

  const config = await loadConfig();
  await addInboundToken(config, {
    peerName: "alpha",
    peerNodeId: "node-alpha",
    token: generateToken(),
    sourceClass: "tailscale"
  });
  await addInboundToken(config, {
    peerName: "beta",
    token: generateToken(),
    sourceClass: "tailscale"
  });
  await addInboundToken(config, {
    peerName: "gamma",
    peerNodeId: "node-gamma",
    token: generateToken(),
    sourceClass: "tailscale"
  });

  assert.equal(await revokeInboundToken(config, "alpha"), 1);
  assert.equal(await revokeInboundToken(config, "node-gamma"), 1);
  const betaId = config.inboundTokens[0]?.id;
  assert.ok(betaId);
  assert.equal(await revokeInboundToken(config, betaId), 1);
  assert.equal(config.inboundTokens.length, 0);
  assert.equal((await loadConfig()).inboundTokens.length, 0);
});

test("zip entry inspection rejects absolute and traversal paths", () => {
  assert.equal(unsafeZipEntry(["Payload/My.app/Info.plist", "Payload/"]), null);
  assert.equal(unsafeZipEntry(["Payload/../evil.app/Info.plist"]), "Payload/../evil.app/Info.plist");
  assert.equal(unsafeZipEntry(["../evil"]), "../evil");
  assert.equal(unsafeZipEntry(["/etc/passwd"]), "/etc/passwd");
  assert.equal(unsafeZipEntry(["C:\\Windows\\system32\\evil.dll"]), "C:\\Windows\\system32\\evil.dll");
  assert.equal(unsafeZipEntry(["Payload\\..\\evil"]), "Payload\\..\\evil");
});

test("device selectors map UDIDs, ADB serials and names to the right agent-device flag", () => {
  const udid = "12345678-1234-1234-1234-123456789abc";
  assert.deepEqual(buildDeviceSelectorArgs("ios", udid), ["--udid", udid]);
  assert.deepEqual(buildDeviceSelectorArgs("ios", udid.toUpperCase()), ["--udid", udid.toUpperCase()]);
  assert.deepEqual(buildDeviceSelectorArgs("tvos", udid), ["--udid", udid]);
  assert.deepEqual(buildDeviceSelectorArgs("ios", "iPhone 15 Pro"), ["--device", "iPhone 15 Pro"]);
  assert.deepEqual(buildDeviceSelectorArgs("android", "emulator-5554"), ["--serial", "emulator-5554"]);
  assert.deepEqual(buildDeviceSelectorArgs("android", "192.168.1.20:5555"), ["--serial", "192.168.1.20:5555"]);
  assert.deepEqual(buildDeviceSelectorArgs("android", "127.0.0.1:5555"), ["--serial", "127.0.0.1:5555"]);
  assert.deepEqual(buildDeviceSelectorArgs("android", "avd:Pixel_10_Pro"), ["--device", "Pixel_10_Pro"]);
  assert.deepEqual(buildDeviceSelectorArgs("android", "Pixel_10_Pro"), ["--device", "Pixel_10_Pro"]);
  assert.deepEqual(buildDeviceSelectorArgs("android-tv", "emulator-5556"), ["--serial", "emulator-5556"]);
  assert.deepEqual(buildDeviceSelectorArgs("android", "Pixel 7 API 34"), ["--device", "Pixel 7 API 34"]);
  assert.deepEqual(buildDeviceSelectorArgs(undefined, "Pixel 7 API 34"), ["--device", "Pixel 7 API 34"]);
  assert.deepEqual(buildDeviceSelectorArgs("ios", undefined), []);
  assert.deepEqual(buildDeviceSelectorArgs("android", "   "), []);
});

test("agent-device resolves to a JavaScript entry file, never a shell shim", async () => {
  const entry = await resolveAgentDeviceEntry();
  assert.equal(path.isAbsolute(entry), true);
  assert.equal(entry.toLowerCase().endsWith(".cmd"), false);
  assert.equal(entry.toLowerCase().endsWith(".exe"), false);
  assert.match(path.basename(entry), /\.(mjs|cjs|js)$/);
});

test("background service manifests include restart policy, logs and PATH", () => {
  const options = {
    execPath: "/opt/node/bin/node",
    cliPath: "/opt/pi-simmesh/dist/cli.js",
    homeDir: "/home/tester",
    envPath: "/usr/bin:/bin",
    androidSdkRoot: "/home/tester/Android/Sdk"
  };

  const unit = buildSystemdUnit(options);
  assert.match(unit, /ExecStart=\/opt\/node\/bin\/node \/opt\/pi-simmesh\/dist\/cli\.js daemon/);
  assert.match(unit, /Restart=on-failure/);
  assert.match(unit, /RestartSec=3/);
  assert.ok(unit.includes("/opt/node/bin"));
  assert.ok(unit.includes("/home/tester/Android/Sdk/platform-tools"));
  assert.match(unit, /Environment="PATH=\/opt\/node\/bin:[^"]*Android\/Sdk\/platform-tools[^"]*"/);
  // systemd parses WorkingDirectory itself, so quoting the path breaks it.
  assert.match(unit, /^WorkingDirectory=\/home\/tester$/m);
  assert.equal(
    systemdUnitPath("/home/tester"),
    path.posix.join("/home/tester", ".config", "systemd", "user", "pi-simmesh.service")
  );

  const unitWithHome = buildSystemdUnit({ ...options, simmeshHome: "/home/tester/.simmesh" });
  assert.ok(unitWithHome.includes('Environment="SIMMESH_HOME=/home/tester/.simmesh"'));

  const plist = buildLaunchAgentPlist(options);
  assert.ok(plist.includes("<string>io.wundervrc.pi-simmesh</string>"));
  assert.ok(plist.includes("<key>RunAtLoad</key>"));
  assert.ok(plist.includes("<key>KeepAlive</key>"));
  assert.ok(plist.includes("<key>SuccessfulExit</key>"));
  assert.ok(plist.includes("<false/>"));
  assert.ok(plist.includes("/home/tester/.simmesh/daemon.log"));
  assert.ok(plist.includes("/opt/homebrew/bin"));
  assert.ok(plist.includes("/usr/local/bin"));
  assert.ok(plist.includes("/opt/pi-simmesh/dist/cli.js"));
  assert.equal(
    launchAgentPlistPath("/home/tester"),
    path.posix.join("/home/tester", "Library", "LaunchAgents", "io.wundervrc.pi-simmesh.plist")
  );

  const plistWithHome = buildLaunchAgentPlist({ ...options, simmeshHome: "/home/tester/.simmesh" });
  assert.ok(plistWithHome.includes("<key>SIMMESH_HOME</key>"));

  const windowsOptions = {
    execPath: "C:\\Program Files\\nodejs\\node.exe",
    cliPath: "C:\\pi-simmesh\\dist\\cli.js",
    homeDir: "C:\\Users\\tester",
    envPath: "C:\\Windows\\System32",
    androidSdkRoot: "C:\\Users\\tester\\Android\\Sdk",
    simmeshHome: "C:\\Users\\tester\\.simmesh"
  };
  const xml = buildWindowsTaskXml(windowsOptions);
  assert.ok(xml.includes("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>"));
  assert.ok(xml.includes("<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>"));
  assert.ok(xml.includes("<RestartOnFailure>"));
  assert.ok(xml.includes("<Hidden>true</Hidden>"));
  assert.ok(xml.includes("C:\\pi-simmesh\\dist\\cli.js"));
  assert.ok(xml.includes("<WorkingDirectory>C:\\Users\\tester</WorkingDirectory>"));

  const task = buildWindowsTaskCreateArgs(windowsOptions);
  assert.deepEqual(task, ["/Create", "/TN", "pi-simmesh", "/XML", windowsTaskXmlPath(windowsOptions), "/F"]);
  assert.equal(
    windowsTaskXmlPath(windowsOptions),
    path.win32.join("C:\\Users\\tester\\.simmesh", "pi-simmesh-task.xml")
  );
});

test("doctor formats a short fix for every failing check", () => {
  const report = formatDoctorReport({
    ok: false,
    deviceCount: 2,
    checks: [
      { name: "Node.js", ok: true, detail: "v22.0.0" },
      { name: "Tailscale", ok: false, detail: "CLI not found", fix: "Install Tailscale" }
    ]
  });
  assert.match(report, /OK\s+Node\.js: v22\.0\.0/);
  assert.match(report, /FAIL\s+Tailscale: CLI not found/);
  assert.match(report, /fix: Install Tailscale/);
  assert.match(report, /Devices visible on this host: 2/);
});


test("Android SDK detection ignores stale roots without platform-tools or emulator", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "pi-simmesh-android-"));
  const stale = path.join(directory, "stale-sdk");
  await mkdir(stale, { recursive: true });
  const previousHome = process.env.ANDROID_HOME;
  const previousRoot = process.env.ANDROID_SDK_ROOT;
  process.env.ANDROID_HOME = stale;
  process.env.ANDROID_SDK_ROOT = "";
  t.after(async () => {
    if (previousHome === undefined) delete process.env.ANDROID_HOME;
    else process.env.ANDROID_HOME = previousHome;
    if (previousRoot === undefined) delete process.env.ANDROID_SDK_ROOT;
    else process.env.ANDROID_SDK_ROOT = previousRoot;
    await rm(directory, { recursive: true, force: true });
  });

  assert.notEqual(getAndroidSdkRoot(), path.resolve(stale));
  await mkdir(path.join(stale, "platform-tools"), { recursive: true });
  assert.equal(getAndroidSdkRoot(), path.resolve(stale));
});

test("remote exec policy confines commands, flags and artifacts", async (t) => {
  const uploads = await mkdtemp(path.join(tmpdir(), "pi-simmesh-policy-"));
  t.after(async () => {
    await rm(uploads, { recursive: true, force: true });
  });
  const upload = path.join(uploads, "app.apk");
  await writeFile(upload, "apk");

  assert.equal(checkRemoteExecPolicy({ command: "snapshot", device: "emulator-5554", args: ["-i"] }, uploads), null);
  assert.equal(checkRemoteExecPolicy({ command: "install", artifactPath: upload }, uploads), null);
  assert.equal(checkRemoteExecPolicy({ command: "boot", platform: "android" }, uploads), null);
  assert.equal(checkRemoteExecPolicy({ command: "open", args: ["com.example.app"] }, uploads), null);
  assert.equal(
    checkRemoteExecPolicy({ command: "open", args: ["exp://127.0.0.1:8081"] }, uploads),
    null
  );
  assert.equal(checkRemoteExecPolicy({ command: "type", args: ["hello world"] }, uploads), null);
  assert.equal(checkRemoteExecPolicy({ command: "open", args: [upload] }, uploads), null);

  assert.match(
    checkRemoteExecPolicy({ command: "install", artifactPath: "/etc/hosts.apk" }, uploads)?.message ?? "",
    /uploads directory/
  );
  assert.match(
    checkRemoteExecPolicy(
      { command: "install", artifactPath: path.join(uploads, "..", "evil.apk") },
      uploads
    )?.message ?? "",
    /uploads directory/
  );
  assert.match(
    checkRemoteExecPolicy({ command: "open", args: ["/x.apk"] }, uploads)?.message ?? "",
    /uploaded artifact/
  );
  assert.match(
    checkRemoteExecPolicy({ command: "open", args: ["evil.apk"] }, uploads)?.message ?? "",
    /uploaded artifact/
  );
  assert.match(
    checkRemoteExecPolicy({ command: "open", appPath: "/Applications/My.app" }, uploads)?.message ?? "",
    /appPath is not allowed/
  );
  assert.match(checkRemoteExecPolicy({ command: "rm" }, uploads)?.message ?? "", /not allowed/);
  assert.match(
    checkRemoteExecPolicy({ command: "open", platform: "solaris" as never }, uploads)?.message ?? "",
    /platform must be one of/
  );
  assert.match(
    checkRemoteExecPolicy({ command: "open", device: "--device" }, uploads)?.message ?? "",
    /start with "-"/
  );
  assert.match(
    checkRemoteExecPolicy({ command: "open", session: "-closed" }, uploads)?.message ?? "",
    /start with "-"/
  );
  assert.match(
    checkRemoteExecPolicy({ command: "press", args: ["--force"] }, uploads)?.message ?? "",
    /not allowed/
  );
});

test("remote exec policy allows --raw and rejects bare install artifact names", async (t) => {
  const uploads = await mkdtemp(path.join(tmpdir(), "pi-simmesh-policy-raw-"));
  t.after(async () => {
    await rm(uploads, { recursive: true, force: true });
  });

  assert.equal(SAFE_FLAGS.has("--raw"), true);
  assert.equal(checkRemoteExecPolicy({ command: "screenshot", args: ["--raw"] }, uploads), null);
  assert.equal(checkRemoteExecPolicy({ command: "screenshot", args: ["--raw", "-i"] }, uploads), null);
  assert.match(
    checkRemoteExecPolicy({ command: "screenshot", args: ["--rawx"] }, uploads)?.message ?? "",
    /not allowed/
  );

  // install would open the first argument as a file, so a bare artifact name
  // must be rejected just like a relative path.
  const bareApp = checkRemoteExecPolicy({ command: "install", args: ["Foo.app"] }, uploads);
  assert.equal(bareApp?.status, 403);
  assert.match(bareApp?.message ?? "", /uploaded artifact/);
  assert.equal(checkRemoteExecPolicy({ command: "install", args: ["evil.apk"] }, uploads)?.status, 403);
  assert.equal(checkRemoteExecPolicy({ command: "install", args: ["My App.ipa"] }, uploads)?.status, 403);
  assert.equal(checkRemoteExecPolicy({ command: "install", args: ["Build.zip"] }, uploads)?.status, 403);
  assert.equal(checkRemoteExecPolicy({ command: "snapshot", args: ["Foo.app"] }, uploads), null);
});

/**
 * Write a fake agent-device script that records argv and writes a tiny PNG.
 * It lives in the OS temp dir; the installed package in node_modules is never
 * touched, so a test failure cannot destroy the real agent-device install.
 */
async function writeFakeAgentDevice(directory: string): Promise<string> {
  const bin = path.join(directory, "agent-device.mjs");
  const script = [
    "import { writeFileSync } from 'node:fs';",
    "const args = process.argv.slice(2);",
    "if (process.env.PI_SIMMESH_TEST_CAPTURE) writeFileSync(process.env.PI_SIMMESH_TEST_CAPTURE, JSON.stringify(args));",
    "const target = args[0] === 'screenshot' ? args[1] : undefined;",
    "if (target && target.endsWith('.png')) writeFileSync(target, Buffer.from('iVBORw0KGgo='));",
    "process.stdout.write(JSON.stringify({ success: true, data: {} }));"
  ].join("\n");
  await writeFile(bin, script);
  return bin;
}

test("screenshot strips --raw before invoking agent-device", async (t) => {
  // Keep both the fake entry and its argv record in the OS temp dir so the
  // installed agent-device package is never overwritten or deleted.
  const directory = await mkdtemp(path.join(tmpdir(), "pi-simmesh-agent-device-"));
  const capture = path.join(tmpdir(), "pi-simmesh-agent-device-capture.json");
  const previousCapture = process.env.PI_SIMMESH_TEST_CAPTURE;
  const entry = await writeFakeAgentDevice(directory);
  process.env.PI_SIMMESH_TEST_CAPTURE = capture;
  t.after(async () => {
    if (previousCapture === undefined) delete process.env.PI_SIMMESH_TEST_CAPTURE;
    else process.env.PI_SIMMESH_TEST_CAPTURE = previousCapture;
    await rm(capture, { force: true });
    await rm(directory, { recursive: true, force: true });
  });

  assert.deepEqual(stripAgentDeviceArgs(["--raw", "-i"]), ["-i"]);
  assert.deepEqual(stripAgentDeviceArgs(["a", "b"]), ["a", "b"]);

  const response = await runAgentDeviceCommand(
    {
      command: "screenshot",
      platform: "android",
      args: ["--raw", "-i"]
    },
    { agentDeviceEntry: entry }
  );
  assert.equal(response.ok, true, response.error);

  // The fake exits 0 and writes no PNG, so assert on its argv record.
  const argv = JSON.parse(await readFile(capture, "utf8")) as string[];
  assert.equal(argv[0], "screenshot");
  assert.equal(argv.includes("--raw"), false);
  assert.equal(argv.includes("-i"), true);
  assert.match(path.basename(argv[1] ?? ""), /^pi-simmesh-[0-9a-f-]+\.png$/);
});

test("remote exec policy rejects host desktop platforms", () => {
  const uploads = path.join(tmpdir(), "pi-simmesh-policy-platform");
  assert.deepEqual([...REMOTE_PLATFORM_VALUES].sort(), ["android", "android-tv", "ios", "tvos"]);
  for (const platform of ["ios", "tvos", "android", "android-tv"] as const) {
    assert.equal(checkRemoteExecPolicy({ command: "screenshot", platform }, uploads), null);
  }
  for (const platform of ["macos", "windows", "linux"] as const) {
    for (const command of ["open", "press", "type", "fill", "screenshot", "logs"]) {
      const issue = checkRemoteExecPolicy({ command, platform }, uploads);
      assert.equal(issue?.status, 403, `${command} on ${platform}`);
      assert.match(issue?.message ?? "", /not allowed for remote callers/);
    }
  }
});

test("remote exec policy blocks file URLs and other path rule bypasses", async (t) => {
  const uploads = await mkdtemp(path.join(tmpdir(), "pi-simmesh-policy-url-"));
  t.after(async () => {
    await rm(uploads, { recursive: true, force: true });
  });
  const blocked = [
    "file:///etc/passwd",
    "FILE:///etc/passwd",
    "file:/etc/passwd",
    "file://localhost/etc/passwd",
    " file:///etc/passwd",
    "\u0000file:///etc/passwd",
    "/etc/passwd#://x",
    " /etc/passwd",
    "..\\secret.txt",
    ".\\secret.txt",
    "\\Windows\\System32"
  ];
  for (const arg of blocked) {
    const issue = checkRemoteExecPolicy({ command: "open", platform: "ios", args: [arg] }, uploads);
    assert.equal(issue?.status, 403, JSON.stringify(arg));
  }
  for (const arg of ["https://example.com/a", "exp://127.0.0.1:8081", "myapp://deep/link", "com.example.app", "@e2"]) {
    assert.equal(checkRemoteExecPolicy({ command: "open", platform: "ios", args: [arg] }, uploads), null, arg);
  }
});

test("remote platform must resolve to a simulator or emulator", () => {
  const devices: DeviceInfo[] = [
    { id: "00008030-001A2B3C4D5E6F70", name: "iPhone 17", platform: "ios", state: "booted", isEmulator: true },
    { id: "emulator-5554", name: "Pixel 10", platform: "android", state: "booted", isEmulator: true, avdName: "Pixel_10" },
    { id: "avd:Android_TV", name: "Android_TV", platform: "android-tv", state: "available", isEmulator: true },
    { id: "R58M123ABC", name: "Galaxy", platform: "android", state: "booted", isEmulator: false },
    { id: "host-mac", name: "My Mac", platform: "macos", state: "booted", isEmulator: true }
  ];
  const resolved = (request: ExecRequest): ExecRequest | string => {
    const issue = resolveRemotePlatform(request, devices);
    return issue ? issue.message : request;
  };

  assert.equal((resolved({ command: "snapshot", device: "emulator-5554" }) as ExecRequest).platform, "android");
  assert.equal((resolved({ command: "open", device: "Pixel_10" }) as ExecRequest).platform, "android");
  assert.equal((resolved({ command: "boot", device: "avd:Android_TV" }) as ExecRequest).platform, "android-tv");
  assert.equal((resolved({ command: "boot", device: "Android_TV" }) as ExecRequest).platform, "android-tv");
  assert.equal(
    (resolved({ command: "screenshot", device: "00008030-001A2B3C4D5E6F70" }) as ExecRequest).platform,
    "ios"
  );
  assert.equal((resolved({ command: "install", artifactPath: "/up/a.apk" }) as ExecRequest).platform, "android");
  assert.equal((resolved({ command: "install", args: ["/up/a.app.zip"] }) as ExecRequest).platform, "ios");
  assert.equal((resolved({ command: "open", platform: "ios" }) as ExecRequest).platform, "ios");
  // boot without a platform or device takes its target from the first positional argument.
  assert.equal((resolved({ command: "boot", args: ["Pixel_10"] }) as ExecRequest).platform, "android");
  assert.equal((resolved({ command: "boot", args: ["avd:Android_TV", "--cold"] }) as ExecRequest).platform, "android-tv");
  assert.equal((resolved({ command: "boot", args: ["  Android_TV  "] }) as ExecRequest).platform, "android-tv");
  assert.equal((resolved({ command: "boot", args: ["iPhone 17"] }) as ExecRequest).platform, "ios");
  assert.equal((resolved({ command: "boot", args: [], device: "" }) as ExecRequest).platform, undefined);

  for (const request of [
    { command: "screenshot" },
    { command: "snapshot", session: "default" },
    { command: "open", device: "My Mac" },
    { command: "open", device: "host-mac" },
    { command: "open", device: "R58M123ABC" },
    { command: "open", device: "unknown" }
  ]) {
    assert.match(String(resolved(request)), /platform is required for remote callers/, JSON.stringify(request));
  }
});

test("remote session names are scoped away from local sessions", () => {
  const scoped = (session?: string) => {
    const request: ExecRequest = { command: "snapshot" };
    if (session !== undefined) request.session = session;
    scopeRemoteSession(request);
    return request.session;
  };
  assert.equal(scoped(), "remote");
  assert.equal(scoped(""), "remote");
  assert.equal(scoped("default"), "remote-default");
  assert.equal(scoped("my-app"), "remote-my-app");
  // Names already in the remote namespace (e.g. echoed back by open) stay put.
  assert.equal(scoped("remote"), "remote");
  assert.equal(scoped("remote-my-app"), "remote-my-app");
});

test("ps command lines match the daemon even with spaces in node and package paths", () => {
  const nodeWithSpaces = "/opt/My Node/bin/node";
  const packageRoot = "/Users/dev/My Projects/pi-simmesh";
  const isOurPackageCli = (candidate: string) => {
    const relative = candidate.slice(packageRoot.length);
    return candidate.startsWith(packageRoot + "/") && (relative === "/dist/cli.js" || relative === "/src/cli.ts");
  };
  // These are Unix ps lines, so pin the platform: this suite also runs on Windows CI.
  const matches = (commandLine: string, execPath = nodeWithSpaces) =>
    matchesSimmeshDaemonCommandLine(commandLine, { isCliPath: isOurPackageCli, execPath, platform: "darwin" });

  // Unix ps output joins argv with spaces; both paths contain spaces.
  const standard = `${nodeWithSpaces} ${packageRoot}/dist/cli.js daemon`;
  assert.equal(matches(standard), true);
  assert.equal(matches(standard + " --port 4370"), true);
  assert.equal(matches(`${nodeWithSpaces}  ${packageRoot}/dist/cli.js   daemon`), true);
  // The TypeScript entry point launched through the loader.
  assert.equal(matches(`${nodeWithSpaces} --import tsx ${packageRoot}/src/cli.ts daemon`), true);
  // The running execPath is trusted even when it does not end in "node".
  assert.equal(matches(standard, "/opt/My Node/bin/nodedev"), true);
  // A short node token still works when no spaces are involved.
  const isTmpPackageCli = (candidate: string) =>
    candidate.startsWith("/tmp/pi-simmesh/") && candidate.endsWith("/dist/cli.js");
  assert.equal(
    matchesSimmeshDaemonCommandLine("/usr/local/bin/node /tmp/pi-simmesh/dist/cli.js daemon", {
      isCliPath: isTmpPackageCli,
      execPath: "/usr/local/bin/node",
      platform: "darwin"
    }),
    true
  );

  // Wrong package: the CLI belongs to another project directory. The package
  // root is not the CLI path, so isOurPackageCli must reject it itself.
  const wrongPackageRoot = "/Users/dev/Other Project";
  const otherProjectCli = `${wrongPackageRoot}/dist/cli.js`;
  assert.equal(isOurPackageCli(wrongPackageRoot), false);
  assert.equal(isOurPackageCli(`${packageRoot}/dist/cli.js`), true);
  assert.equal(isOurPackageCli(otherProjectCli), false);
  assert.equal(
    matchesSimmeshDaemonCommandLine(`${nodeWithSpaces} /Users/dev/Other Project/dist/cli.js daemon`, {
      isCliPath: isOurPackageCli,
      execPath: nodeWithSpaces,
      platform: "darwin"
    }),
    false
  );
  // Missing the daemon argument.
  assert.equal(matches(`${nodeWithSpaces} ${packageRoot}/dist/cli.js`), false);
  assert.equal(matches(`${nodeWithSpaces} ${packageRoot}/dist/cli.js serve`), false);
  assert.equal(matches(`${nodeWithSpaces} ${packageRoot}/dist/cli.js daemon-extra`), false);
  assert.equal(matches(`${nodeWithSpaces} ${packageRoot}/dist/cli.js --daemon daemonize`), false);
  // Not a node executable.
  assert.equal(matches(`/usr/bin/python3 ${packageRoot}/dist/cli.js daemon`), false);
  assert.equal(matches(`nodefake ${packageRoot}/dist/cli.js daemon`), false);
  assert.equal(matches(`notnode ${packageRoot}/dist/cli.js daemon`), false);
  assert.equal(matches(""), false);
  // The NUL-delimited shape used for exact argv (Linux /proc) matches too.
  assert.equal(
    matchesSimmeshDaemonCommandLine([nodeWithSpaces, `${packageRoot}/dist/cli.js`, "daemon", "--port", "4370"].join("\0"), {
      isCliPath: isOurPackageCli,
      execPath: nodeWithSpaces,
      platform: "darwin"
    }),
    true
  );
});

test("Windows command lines are parsed around quoted paths with spaces", () => {
  const commandLine = '"C:\\Program Files\\nodejs\\node.exe" "C:\\My Projects\\pi-simmesh\\dist\\cli.js" daemon';
  assert.deepEqual(parseWindowsCommandLine(commandLine), [
    "C:\\Program Files\\nodejs\\node.exe",
    "C:\\My Projects\\pi-simmesh\\dist\\cli.js",
    "daemon"
  ]);
  // Quoted and bare tokens mix, runs of spaces and tabs collapse.
  assert.deepEqual(parseWindowsCommandLine('-a "b c"  d\t"e f"'), ["-a", "b c", "d", "e f"]);
  assert.deepEqual(parseWindowsCommandLine(""), []);
  assert.deepEqual(parseWindowsCommandLine("   "), []);
  // A quoted backslash before the closing quote must not escape it.
  assert.deepEqual(parseWindowsCommandLine('"C:\\dir\\" next'), ["C:\\dir\\", "next"]);
  // Empty arguments survive, since CommandLineToArgvW keeps them.
  assert.deepEqual(parseWindowsCommandLine('node.exe "" daemon'), ["node.exe", "", "daemon"]);
});
test("remote exec policy rejects leading-whitespace flags and control characters", async (t) => {
  const uploads = await mkdtemp(path.join(tmpdir(), "pi-simmesh-policy-trim-"));
  t.after(async () => {
    await rm(uploads, { recursive: true, force: true });
  });

  for (const field of ["session", "device"] as const) {
    for (const value of ["  -bad", "\t-bad", "\u0000-bad", " -i", "bad\u0000name", "\u007f"]) {
      const issue = checkRemoteExecPolicy({ command: "screenshot", platform: "ios", [field]: value }, uploads);
      assert.equal(issue?.status, 400, `${field}=${JSON.stringify(value)}`);
    }
    // Surrounding whitespace around a harmless name is fine.
    assert.equal(checkRemoteExecPolicy({ command: "snapshot", platform: "ios", [field]: " my-device " }, uploads), null);
  }

  // scopeRemoteSession only ever sees a validated name, so it must never prefix a flag.
  const request: ExecRequest = { command: "snapshot", session: "  -bad" };
  const issue = checkRemoteExecPolicy(request, uploads);
  assert.equal(issue?.status, 400);
  scopeRemoteSession(request);
  assert.equal(request.session, "remote--bad");

  const scoped: ExecRequest = { command: "snapshot", session: "  my-app  " };
  assert.equal(checkRemoteExecPolicy(scoped, uploads), null);
  scopeRemoteSession(scoped);
  assert.equal(scoped.session, "remote-my-app");
});

test("remote platform resolves from boot arguments without an explicit platform", () => {
  const devices: DeviceInfo[] = [
    { id: "00008030-001A2B3C4D5E6F70", name: "iPhone 17", platform: "ios", state: "shutdown", isEmulator: true },
    { id: "avd:Pixel_10_Pro", name: "Pixel_10_Pro", platform: "android", state: "available", isEmulator: true, avdName: "Pixel_10_Pro" },
    { id: "avd:TV_6_0", name: "TV_6_0", platform: "android-tv", state: "available", isEmulator: true, avdName: "TV_6_0" },
    { id: "tvos-001A", name: "Apple TV", platform: "tvos", state: "shutdown", isEmulator: true }
  ];
  const resolved = (request: ExecRequest): ExecRequest | string => {
    const issue = resolveRemotePlatform(request, devices);
    return issue ? issue.message : request;
  };

  assert.equal((resolved({ command: "boot", args: ["Pixel_10_Pro"] }) as ExecRequest).platform, "android");
  assert.equal((resolved({ command: "boot", args: ["avd:TV_6_0"] }) as ExecRequest).platform, "android-tv");
  assert.equal((resolved({ command: "boot", args: ["Apple TV"] }) as ExecRequest).platform, "tvos");
  assert.equal((resolved({ command: "boot", args: ["-i", "00008030-001A2B3C4D5E6F70"] }) as ExecRequest).platform, "ios");
  // A device field still wins and an explicit platform is never overridden.
  assert.equal((resolved({ command: "boot", device: "TV_6_0", args: ["Pixel_10_Pro"] }) as ExecRequest).platform, "android-tv");
  assert.equal((resolved({ command: "boot", platform: "ios", args: ["Pixel_10_Pro"] }) as ExecRequest).platform, "ios");
  // Only boot reads its target from args.
  assert.match(String(resolved({ command: "snapshot", args: ["Pixel_10_Pro"] })), /platform is required/);
  // Unknown AVDs and URLs keep being rejected.
  for (const args of [["Ghost_Device"], ["avd:Unknown"], ["https://example.com/a"], []]) {
    const issue = resolved({ command: "boot", args });
    assert.match(String(issue), /platform is required for remote callers/, JSON.stringify(args));
  }
});
