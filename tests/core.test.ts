import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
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
import { formatDoctorReport } from "../src/doctor.js";
import { checkRemoteExecPolicy, enforceRemoteExecPolicy, SAFE_FLAGS } from "../src/exec-policy.js";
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
  assert.equal(systemdUnitPath("/home/tester"), path.join("/home/tester", ".config", "systemd", "user", "pi-simmesh.service"));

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
    path.join("/home/tester", "Library", "LaunchAgents", "io.wundervrc.pi-simmesh.plist")
  );

  const plistWithHome = buildLaunchAgentPlist({ ...options, simmeshHome: "/home/tester/.simmesh" });
  assert.ok(plistWithHome.includes("<key>SIMMESH_HOME</key>"));

  const xml = buildWindowsTaskXml(options);
  assert.ok(xml.includes("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>"));
  assert.ok(xml.includes("<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>"));
  assert.ok(xml.includes("<RestartOnFailure>"));
  assert.ok(xml.includes("<Hidden>true</Hidden>"));
  assert.ok(xml.includes("/opt/pi-simmesh/dist/cli.js"));
  assert.ok(xml.includes("<WorkingDirectory>/home/tester</WorkingDirectory>"));

  const task = buildWindowsTaskCreateArgs(options);
  assert.deepEqual(task, ["/Create", "/TN", "pi-simmesh", "/XML", windowsTaskXmlPath(options), "/F"]);
  assert.equal(windowsTaskXmlPath(options), "/home/tester/.simmesh/pi-simmesh-task.xml");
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
    /must not start with/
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
 * Write a fake agent-device bin that records argv and writes a tiny PNG. The
 * real package.json stays in place so the src/ lookup still resolves.
 */
async function writeFakeAgentDevice(directory: string): Promise<string> {
  const packageDir = path.join(directory, "node_modules", "agent-device");
  const bin = path.join(packageDir, "bin", "agent-device.mjs");
  const script = [
    "import { writeFileSync } from 'node:fs';",
    "const args = process.argv.slice(2);",
    "if (process.env.PI_SIMMESH_TEST_CAPTURE) writeFileSync(process.env.PI_SIMMESH_TEST_CAPTURE, JSON.stringify(args));",
    "const target = args[0] === 'screenshot' ? args[1] : undefined;",
    "if (target && target.endsWith('.png')) writeFileSync(target, Buffer.from('iVBORw0KGgo='));",
    "process.stdout.write(JSON.stringify({ success: true, data: {} }));"
  ].join("\n");
  await mkdir(path.join(packageDir, "bin"), { recursive: true });
  await writeFile(bin, script);
  // Pin the manifest so the device selectors do not depend on the real one.
  await writeFile(
    path.join(packageDir, "package.json"),
    JSON.stringify({ name: "agent-device", bin: { "agent-device": "bin/agent-device.mjs" } })
  );
  return bin;
}

test("screenshot strips --raw before invoking agent-device", async (t) => {
  // agent-device is located from the pi-simmesh module tree, so the fake must
  // sit in a parent of this test file and not in the scratch cwd. Device
  // discovery never imports it, so the suite still loads with the real one.
  const directory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  // Keep the record out of the tree so a crash cannot leave it behind.
  // Keep the record out of the tree so a crash cannot leave it behind.
  const capture = path.join(tmpdir(), "pi-simmesh-agent-device-capture.json");
  const previousCwd = process.cwd();
  const previousCapture = process.env.PI_SIMMESH_TEST_CAPTURE;
  assert.equal(existsSync(path.join(directory, "node_modules", "agent-device", "package.json")), true);
  await writeFakeAgentDevice(directory);
  process.chdir(directory);
  process.env.PI_SIMMESH_TEST_CAPTURE = capture;
  t.after(async () => {
    process.chdir(previousCwd);
    if (previousCapture === undefined) delete process.env.PI_SIMMESH_TEST_CAPTURE;
    else process.env.PI_SIMMESH_TEST_CAPTURE = previousCapture;
    await rm(capture, { force: true });
    // Put the real bin and manifest back so later tests keep working.
    await rm(path.join(directory, "node_modules", "agent-device", "bin"), { recursive: true, force: true });
    await rm(path.join(directory, "node_modules", "agent-device", "package.json"), { force: true });
  });

  assert.deepEqual(stripAgentDeviceArgs(["--raw", "-i"]), ["-i"]);
  assert.deepEqual(stripAgentDeviceArgs(["a", "b"]), ["a", "b"]);

  const response = await runAgentDeviceCommand({
    command: "screenshot",
    platform: "android",
    args: ["--raw", "-i"]
  });
  assert.equal(response.ok, true, response.error);

  // The fake exits 0 and writes no PNG, so assert on its argv record.
  const argv = JSON.parse(await readFile(capture, "utf8")) as string[];
  assert.equal(argv[0], "screenshot");
  assert.equal(argv.includes("--raw"), false);
  assert.equal(argv.includes("-i"), true);
  assert.match(path.basename(argv[1] ?? ""), /^pi-simmesh-[0-9a-f-]+\.png$/);
});
