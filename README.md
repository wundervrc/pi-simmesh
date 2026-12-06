# pi-simmesh

Discover and control iOS simulators and Android emulators across machines over Tailscale. pi-simmesh ships as a Pi extension, a standalone MCP server and a small CLI.

## Why

- Keep simulators on the machine that can run them. Drive them from Pi anywhere on your tailnet.
- Pair once with a short-lived 6-digit code. Later calls use a bearer token.
- Tailscale-only by default. LAN and external access stay closed until you opt in.
- Lazy MCP tools keep the model context small. The `simmesh` gateway advertises one tool and discovers the rest on demand.

## Requirements

- Node.js 22 or newer.
- Tailscale on each host for mesh discovery and stable addresses.
- macOS with Xcode command line tools for iOS simulators.
- Android SDK with `adb` and `emulator` on `PATH` or `ANDROID_HOME` set for Android emulators.

## Install

```bash
pi install npm:pi-simmesh
```

The package registers the `simmesh` tool, the `/simmesh-*` commands and the `simmesh` skill. The daemon starts with Pi by default.

To use the CLI and standalone MCP server without Pi:

```bash
npm install -g pi-simmesh
pi-simmesh status
```

## Quick start

On the host with simulators:

```text
/simmesh-code
```

This starts the daemon if needed and shows a 6-digit code, the Tailscale address and the expiry.

On the host that runs Pi:

```text
/simmesh-pair
```

Choose a discovered Tailscale peer or enter an address by hand. Enter the code when the peer asks for a PIN. The paired peer and its simulators are saved in `~/.simmesh/config.json`.

Then ask the agent to use the `simmesh` tool or run:

```text
/simmesh-devices
/simmesh-status
```

## Pi commands

| Command | Purpose |
| --- | --- |
| `/simmesh` | Dispatch `status`, `pair`, `code`, `devices`, `settings`, `unpair` or `daemon` |
| `/simmesh-pair` | Probe Tailscale peers, enter an address and pair |
| `/simmesh-code` | Create a 6-digit pairing code for this host |
| `/simmesh-status` | Show daemon, peer, pairing and device counts |
| `/simmesh-devices [peer]` | List simulators and emulators |
| `/simmesh-settings` | Toggle security options, change the port, manage the background service or restart the daemon |
| `/simmesh-service [install\|uninstall\|status]` | Install, uninstall or inspect the always-on background service |
| `/simmesh-unpair [name]` | Remove a paired peer |

## Pi tool

The extension registers one compact tool named `simmesh`. It supports these actions:

- `peers` lists the local host and paired peers with online state.
- `devices` lists devices across hosts. Pass `peer` to limit the result.
- `tools` returns the command catalog for lazy discovery.
- `run` runs a command on `local` or a named peer. A screenshot comes back as an image block.
- `pair_status` reports pairing and security state.

```json
{ "action": "run", "peer": "sim-host", "command": "screenshot", "device": "<device-id>" }
```

pi-simmesh never calls `pi.registerMcpServer`, so it works alongside `pi-mcp-adapter`.

## Security

Defaults:

- Tailscale-only mode is on. LAN and external clients receive HTTP 403.
- A pairing PIN is required for Tailscale, LAN and external clients.
- Loopback admin routes require the per-process `X-Simmesh-Local-Secret` value written to `daemon.json`, or a valid paired bearer token. Loopback is never implicitly trusted.
- Loopback requests carrying `Origin`, `X-Forwarded-For`, `Forwarded`, `X-Real-IP` or any `Tailscale-User-*` header are rejected with HTTP 403 to block CSRF, DNS rebinding and proxy bypass.
- JSON POST routes require `Content-Type: application/json` and return HTTP 415 otherwise.
- Inbound tokens are stored as SHA-256 hashes and compared in constant time. Revoke them with `pi-simmesh revoke <peer>` or `POST /api/v1/tokens/revoke`.
- `config.json` and `daemon.json` are private to the current user on POSIX systems.

Open `/simmesh-settings` to change these options:

- Tailscale-only mode. Turn it off to listen on all interfaces for LAN or external access.
- Require a pairing PIN on Tailscale.
- Require a pairing PIN on non-Tailscale sources.
- Auto-start the daemon with Pi.
- Background service. Install the daemon as a user service that keeps running when Pi is closed.
- The daemon port. The default is `47110`.
- Restart the daemon to apply binding changes.

Keep both PIN options on when you enable LAN or external access. Pairing codes expire after five minutes and lock after five wrong attempts.

## Standalone MCP

Run the MCP server over stdio:

```bash
pi-simmesh mcp
```

Point any MCP client at that command. The server exposes `simmesh_peers`, `simmesh_devices`, `simmesh_tools` and `simmesh_run`.

The daemon also serves Streamable HTTP MCP at `/mcp` on the configured port. A paired peer sends `Authorization: Bearer <token>`. When the PIN requirement for the source class is off, an allowed source may call `/mcp` without a token.

```bash
pi-simmesh daemon --port 47110
```

## Background service

Pi starts the daemon when it runs. On an always-on host that should keep the daemon and the HTTP MCP server running when Pi is closed, install the background service:

```bash
pi-simmesh service install
pi-simmesh service status
pi-simmesh service uninstall
```

The same actions are available from `/simmesh-service`, from `/simmesh service` and from the `Background service` entry in `/simmesh-settings`.

Linux writes a systemd user unit to `~/.config/systemd/user/pi-simmesh.service` and enables it. macOS writes a LaunchAgent to `~/Library/LaunchAgents/io.wundervrc.pi-simmesh.plist` and loads it for the current user. Windows creates a per-user logon Scheduled Task named `pi-simmesh`. The service runs the current Node binary with `dist/cli.js daemon`. Linux and macOS restart it on failure.

Admin routes for code generation, settings, peers, token revocation and shutdown only accept loopback clients and need the local secret. Remote calls to `/api/v1/devices`, `/api/v1/exec`, `/api/v1/upload` and `/mcp` need a bearer token unless the current PIN policy allows anonymous access.

Remote `/api/v1/exec` callers are limited to the `simmesh` command catalog plus `boot` and `install`. Device and session values may not start with `-`, and `artifactPath` must resolve inside the private uploads directory observed by the daemon. The daemon HTTP `/mcp` endpoint always forces `peer: "local"` and rejects `appPath`, so a remote MCP caller cannot pivot through this host to another peer or install a local path.

## CLI

```bash
pi-simmesh daemon [--port <p>]
pi-simmesh daemon-stop
pi-simmesh mcp
pi-simmesh service [install|uninstall|status]
pi-simmesh status
pi-simmesh devices [--peer <name>]
pi-simmesh code
pi-simmesh pair <address> [--port <p>] [--code <code>]
pi-simmesh unpair <name>
pi-simmesh revoke <name>
pi-simmesh settings [--tailscale-only on|off] [--pin-tailscale on|off] [--pin-other on|off]
```

`daemon` runs in the foreground. The extension starts a detached daemon when `/simmesh-code` runs or when Pi starts with auto-start enabled.

## Files

- `~/.simmesh/config.json` stores node identity, settings, peers and hashed inbound tokens.
- `~/.simmesh/daemon.json` stores the running daemon PID, port and loopback local secret.
- `~/.simmesh/daemon.log` receives daemon stderr when Pi auto-starts it.
- Uploads for `install` go to `~/.simmesh/uploads` (mode `0700`). Files older than one hour are swept on startup and removed after a remote install.

Set `SIMMESH_HOME` to use a different config directory.

## Cross-platform notes

- macOS supports iOS and tvOS simulators through `xcrun simctl` and Android emulators through `adb`.
- Linux supports Android emulators and devices. iOS simulators need macOS.
- Windows supports Android emulators and devices. Use Tailscale for Windows if you pair from a Windows host.
- Screenshots are PNG on every platform. Uploads are capped at 250 MB.
- The background service uses systemd on Linux, launchd on macOS and a per-user Scheduled Task on Windows.

## Development

```bash
npm install
npm run typecheck
npm run build
npm test
```

`npm run build` emits `dist/cli.js` and `dist/extension.js`. Tests run TypeScript directly with `tsx` and do not write to `dist`.

## License

MIT (c) wundervrc
