# Security

pi-simmesh lets a machine reach simulators and emulators that run on another host. This page describes what protects that path and how to report a problem.

## Transport

The daemon listens on the tailnet or on every interface when `tailscaleOnly` is off. Tailscale encrypts traffic between nodes with WireGuard. When Tailscale is not present, the daemon speaks plain HTTP, so run it only on a network you trust.

## Authentication

A host pairs with another host through a six-digit PIN that expires after five minutes and locks after five wrong attempts. Pairing returns a bearer token. The daemon stores only the SHA-256 hash of each inbound token and compares hashes in constant time.

The daemon writes a random local secret to `daemon.json`. Admin routes for pairing codes, settings, token revocation and shutdown accept only that secret, only from loopback. A paired bearer token cannot reach them.

Every request that carries an `Origin` header is rejected to close DNS rebinding. Loopback requests that carry forwarding or Tailscale identity headers are rejected to close CSRF and proxy bypass.

## Warnings

- `tailscaleOnly: false` exposes the daemon to the whole local network. Open ports on every interface and enable both PIN checks first. Anyone who can reach the port can attempt a pairing.
- With the PIN requirement turned off for a source class, any client in that class can reach `/api/v1/pair` and `/mcp` without a code. Keep PIN checks on unless the network itself is already trusted.
- A bearer token grants every data route for the paired host: device listing, command execution and artifact upload. Revoke a token with `pi-simmesh revoke <peer>` when a host should lose access.
- Uploaded `.apk` and `.ipa` files sit in `~/.simmesh/uploads` with mode `0700` until they are swept after one hour.

## Reporting a vulnerability

Do not open a public issue for a security problem. Use GitHub Security Advisories for `wundervrc/pi-simmesh` at https://github.com/wundervrc/pi-simmesh/security/advisories/new so the report and the fix stay private until a release ships. If advisories are unavailable, open a minimal issue at https://github.com/wundervrc/pi-simmesh/issues that names the affected route and asks for a private channel without detailing the exploit.

Include the version, the platform, the affected route and the steps to reproduce. This project is maintained by one person, so an acknowledgement may take a few days.
