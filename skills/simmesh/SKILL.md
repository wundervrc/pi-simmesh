---
name: simmesh
description: Drive iOS simulators and Android emulators on this host or on paired peers through the simmesh tool.
---

# Simmesh

`simmesh` controls simulators locally or on peers over Tailscale. Peers are paired hosts.

## Flow

1. `peers` lists the local host and paired peers.
2. `devices` lists simulators and emulators, optionally scoped with `peer`.
3. `tools` returns the command catalog. Call once if command shapes are unclear.
4. `run` executes a command with `peer` `device` and `platform`.

## Drive an app

`open` then `snapshot args: ["-i"]` then `press`/`fill` then `screenshot` then `close`.

Reuse the `session` returned by `open` on every later call. Snapshot before press or fill so refs like `@e2` are current. Close the session when done.

## Rules

- Installing: pass a local `appPath` (`.apk` `.ipa` or `.app.zip`) and simmesh uploads it to remote peers automatically. Never pass a remote `artifactPath`. It is restricted to the peer uploads directory.
- Screenshots: `screenshot` works standalone without `open` and returns an inline image. It is downscaled on macOS, so pass `args: ["--raw"]` only for full Retina pixels.
- Device ids: pass the UDID serial or AVD name from `devices` as `device` with `platform` set to `ios` `android` or `android-tv`.
- Remote peers only accept `ios`, `tvos`, `android` and `android-tv`. Pass `platform` on every remote `run`, including calls that only carry a `session`.
- Pairing: run `/simmesh-code` on the host and `/simmesh-pair` on the client. Run `/simmesh-doctor` for diagnostics.
