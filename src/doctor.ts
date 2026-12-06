import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { loadConfig } from "./config.js";
import { probeDaemonInfo, readDaemonState } from "./daemon.js";
import {
  getAndroidSdkRoot,
  listLocalDevices,
  resolveAgentDeviceEntry
} from "./device-driver.js";
import { getLocalTailscaleIp, resolveTailscaleBinary } from "./network.js";
import { getServiceStatus } from "./service.js";

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
  /** Short, actionable remedy shown when the check fails. */
  fix?: string;
}

export interface DoctorReport {
  ok: boolean;
  checks: DoctorCheck[];
  deviceCount: number;
}

function run(file: string, args: string[], timeoutMs = 5000): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { encoding: "utf8", timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ ok: !error, stdout: stdout ?? "", stderr: stderr ?? (error ? error.message : "") });
    });
  });
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function checkNode(): Promise<DoctorCheck> {
  const major = Number(process.versions.node.split(".")[0]);
  const ok = Number.isFinite(major) && major >= 22;
  return {
    name: "Node.js",
    ok,
    detail: `v${process.versions.node}`,
    ...(ok ? {} : { fix: "Install Node.js 22 or newer from https://nodejs.org" })
  };
}

async function checkTailscale(): Promise<DoctorCheck> {
  const binary = resolveTailscaleBinary();
  const ip = await getLocalTailscaleIp().catch(() => null);
  const resolved = existsSync(binary) || (await run(binary, ["version"])).ok;
  if (!resolved) {
    return {
      name: "Tailscale",
      ok: false,
      detail: "CLI not found",
      fix: "Install Tailscale and run `tailscale up` on this host"
    };
  }
  if (!ip) {
    return {
      name: "Tailscale",
      ok: false,
      detail: "CLI found but no Tailscale IP",
      fix: "Run `tailscale up` and sign in to the same tailnet"
    };
  }
  return { name: "Tailscale", ok: true, detail: ip };
}

async function checkDaemon(): Promise<DoctorCheck> {
  const config = await loadConfig().catch(() => null);
  const state = await readDaemonState().catch(() => null);
  const port = state?.port ?? config?.settings.port;
  if (!port) {
    return { name: "Daemon", ok: false, detail: "No configured port", fix: "Run `pi-simmesh daemon`" };
  }
  const info = await probeDaemonInfo(port, 700);
  if (!info) {
    return {
      name: "Daemon",
      ok: false,
      detail: `Not reachable on port ${port}`,
      fix: "Run `pi-simmesh daemon` or `/simmesh daemon` to start it"
    };
  }
  return { name: "Daemon", ok: true, detail: `Running on port ${port} (node ${info.nodeName})` };
}

async function checkIos(): Promise<DoctorCheck | null> {
  if (process.platform !== "darwin") return null;
  const xcrun = await run("xcrun", ["--find", "simctl"]);
  if (!xcrun.ok || !xcrun.stdout.trim()) {
    return {
      name: "Xcode simctl",
      ok: false,
      detail: "xcrun simctl is unavailable",
      fix: "Install Xcode and run `xcode-select --install`"
    };
  }
  const listed = await run("xcrun", ["simctl", "list", "devices", "available", "-j"], 15_000);
  if (!listed.ok) {
    return {
      name: "Xcode simctl",
      ok: false,
      detail: "simctl could not list devices",
      fix: "Open Xcode once, accept the license and install a simulator runtime"
    };
  }
  return { name: "Xcode simctl", ok: true, detail: "Simulator runtimes available" };
}

async function checkAndroid(): Promise<DoctorCheck | null> {
  if (process.platform === "darwin" || process.platform === "win32" || process.platform === "linux") {
    const root = getAndroidSdkRoot();
    if (!root) {
      return {
        name: "Android SDK",
        ok: false,
        detail: "Android SDK not found",
        fix: "Install Android Studio or set ANDROID_HOME to a directory containing platform-tools and emulator"
      };
    }
    const tool = process.platform === "win32" ? ".exe" : "";
    const adbCandidate = path.join(root, "platform-tools", `adb${tool}`);
    const emulatorCandidate = path.join(root, "emulator", `emulator${tool}`);
    const adb = existsSync(adbCandidate) ? adbCandidate : "adb";
    const emulator = existsSync(emulatorCandidate) ? emulatorCandidate : "emulator";
    const hasAdb = existsSync(adbCandidate) || (await run(adb, ["version"])).ok;
    const hasEmulator = existsSync(emulatorCandidate) || (await run(emulator, ["-list-avds"])).ok;
    if (!hasAdb || !hasEmulator) {
      return {
        name: "Android SDK",
        ok: false,
        detail: `${root} is missing ${!hasAdb ? "adb" : "the emulator"}`,
        fix: "In Android Studio SDK Manager install Android SDK Platform-Tools and the Android Emulator"
      };
    }
    const avds = await run(emulator, ["-list-avds"]);
    const names = avds.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (!(await run(adb, ["devices"])).ok) {
      return {
        name: "Android SDK",
        ok: false,
        detail: "adb is present but not runnable",
        fix: "Re-run `adb version` in a shell to see the error"
      };
    }
    return {
      name: "Android SDK",
      ok: true,
      detail: `${root}${names.length ? ` (${String(names.length)} AVD(s))` : " (no AVDs yet)"}`
    };
  }
  return null;
}

async function checkAgentDevice(): Promise<DoctorCheck> {
  try {
    const entry = await resolveAgentDeviceEntry();
    return { name: "agent-device", ok: true, detail: entry };
  } catch (error) {
    return {
      name: "agent-device",
      ok: false,
      detail: errorText(error),
      fix: "Reinstall pi-simmesh so its agent-device dependency is present"
    };
  }
}

async function checkService(): Promise<DoctorCheck> {
  try {
    const status = await getServiceStatus();
    if (!status.supported) {
      return { name: "Background service", ok: true, detail: `Not supported on ${status.platform}` };
    }
    if (!status.installed) {
      return {
        name: "Background service",
        ok: true,
        detail: "Not installed (optional)",
        fix: "Run `pi-simmesh service install` to keep the daemon running after Pi exits"
      };
    }
    return {
      name: "Background service",
      ok: status.running,
      detail: status.running ? "Installed and running" : "Installed but not running",
      ...(status.running ? {} : { fix: "Run `pi-simmesh service install` to reload it" })
    };
  } catch (error) {
    return {
      name: "Background service",
      ok: false,
      detail: errorText(error),
      fix: "Run `pi-simmesh service status` to inspect it"
    };
  }
}

export async function runDoctor(): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  checks.push(await checkNode());
  checks.push(await checkTailscale());
  checks.push(await checkDaemon());
  const ios = await checkIos();
  if (ios) checks.push(ios);
  const android = await checkAndroid();
  if (android) checks.push(android);
  checks.push(await checkAgentDevice());
  checks.push(await checkService());

  let deviceCount = 0;
  try {
    deviceCount = (await listLocalDevices()).length;
  } catch {
    deviceCount = 0;
  }

  return { ok: checks.every((check) => check.ok), checks, deviceCount };
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines = ["pi-simmesh doctor", ""];
  for (const check of report.checks) {
    lines.push(`${check.ok ? "OK  " : "FAIL"}  ${check.name}: ${check.detail}`);
    if (!check.ok && check.fix) lines.push(`      fix: ${check.fix}`);
  }
  lines.push("");
  lines.push(`Devices visible on this host: ${String(report.deviceCount)}`);
  lines.push(report.ok ? "Everything looks ready." : "Fix the FAIL lines above, then run this again.");
  return lines.join("\n");
}
