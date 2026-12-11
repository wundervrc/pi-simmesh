# Changelog

All notable changes to pi-simmesh. Format follows Keep a Changelog.

## Unreleased

### Security

- Remote callers get their own agent-device session namespace: their session names are prefixed with `remote-` (no name means `remote`), so they cannot drive or close a session the local user opened.

### Fixed

- `stopLocalDaemon` only clears `daemon.json` when the recorded port refuses connections. A hung daemon is sent SIGTERM when `/api/v1/info` reports its PID, or, if that times out, when the PID's command line is still this package's daemon.

## 0.1.0 - 2026-12-06

### Security

- Shared remote exec policy (`src/exec-policy.ts`) now guards both `/api/v1/exec` and the daemon HTTP `/mcp` endpoint: catalog allowlist, platform validation, no leading `-` in `device`/`session`, safe flags only, no `appPath`, and artifacts confined to `~/.simmesh/uploads`.
- Admin routes and loopback pairing require `X-Simmesh-Local-Secret`; a paired bearer token can no longer unlock them. The secret is only sent to the local daemon's exact port.
- Any request carrying an `Origin` header is rejected with HTTP 403, closing DNS rebinding on loopback and remote sources.
- A bare artifact name such as `Foo.app` is rejected on remote `install`; only an uploaded artifact path passes.
- `pi-simmesh status` redacts `localSecret`.

### Fixed

- `updateLocalSettings()` reports `restartRequired` against the port and `tailscaleOnly` the daemon actually bound, and updates the running daemon instead of pre-writing `config.json`.
- Android `avd:` selectors map to `--device`; only `emulator-<n>` and `host:port` use `--serial`.
- Timeout errors show the effective timeout; deleted screenshot paths are no longer echoed to models.
- `simmesh` tool forwards Pi's abort signal, returns `isError` on failure and accepts `session`.
- Service install stops a running foreground daemon first (no more `EADDRINUSE`); systemd, launchd and Task Scheduler manifests are corrected, including a KeepAlive that lets `daemon-stop` stick.

### Added

- `pi-simmesh doctor` and `/simmesh-doctor` one-command health check.
- Streaming `application/octet-stream` uploads with a 15-minute sweep. The client percent-encodes `X-Simmesh-Filename` so a non-ASCII name such as `应用.apk` uploads without a ByteString error.
- `--raw` passes remote policy and keeps the original screenshot on macOS by skipping the `sips` downscale.
- GitHub Actions CI on Linux, macOS and Windows with Node 22, plus `SECURITY.md` and tests for the upload and policy paths.
- Device discovery runs `simctl`, `adb` and `emulator` concurrently, with short caches for environment, agent-device and device lists.
- macOS screenshots above 400 KB are resized to 1280px with `sips` (pass `--raw` to keep them).
- Optional peer dependencies and `CHANGELOG.md` in the published package.

(c) wundervrc
