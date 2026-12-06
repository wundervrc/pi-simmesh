import { createHash, randomInt, timingSafeEqual } from "node:crypto";
import type { SecuritySettings, SourceClass } from "./types.js";

const DEFAULT_TTL_MS = 5 * 60_000;
const MAX_FAILED_ATTEMPTS = 5;

interface ActiveCode {
  codeHash: string;
  expiresAt: number;
  failedAttempts: number;
}

function hashCode(code: string): Buffer {
  return createHash("sha256").update(code, "utf8").digest();
}

export class PairingManager {
  private activeCode: ActiveCode | null = null;

  generateCode(ttlMs = DEFAULT_TTL_MS): { code: string; expiresAt: number } {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new RangeError("ttlMs must be a positive finite number");
    }
    const code = randomInt(100000, 1000000).toString();
    const expiresAt = Date.now() + ttlMs;
    this.activeCode = { codeHash: hashCode(code).toString("hex"), expiresAt, failedAttempts: 0 };
    return { code, expiresAt };
  }

  requiresPin(sourceClass: SourceClass, settings: SecuritySettings): boolean {
    if (sourceClass === "loopback") return false;
    if (sourceClass === "tailscale") return settings.requirePinTailscale;
    return settings.requirePinOther;
  }

  verifyAndConsumeCode(code: string): { ok: boolean; error?: string } {
    const active = this.activeCode;
    if (!active) return { ok: false, error: "No active pairing code" };

    if (Date.now() > active.expiresAt) {
      this.activeCode = null;
      return { ok: false, error: "Pairing code expired" };
    }

    if (active.failedAttempts >= MAX_FAILED_ATTEMPTS) {
      this.activeCode = null;
      return { ok: false, error: "Too many failed attempts; pairing code invalidated" };
    }

    const submitted = hashCode(typeof code === "string" ? code : "");
    const expected = Buffer.from(active.codeHash, "hex");
    const matches = submitted.length === expected.length && timingSafeEqual(submitted, expected);
    if (matches) {
      this.activeCode = null;
      return { ok: true };
    }

    active.failedAttempts += 1;
    if (active.failedAttempts >= MAX_FAILED_ATTEMPTS) {
      this.activeCode = null;
      return { ok: false, error: "Too many failed attempts; pairing code invalidated" };
    }
    return { ok: false, error: "Invalid pairing code" };
  }

  getActiveCodeInfo(): { active: boolean; expiresAt?: number } {
    if (!this.activeCode) return { active: false };
    if (Date.now() > this.activeCode.expiresAt) {
      this.activeCode = null;
      return { active: false };
    }
    return { active: true, expiresAt: this.activeCode.expiresAt };
  }
}
