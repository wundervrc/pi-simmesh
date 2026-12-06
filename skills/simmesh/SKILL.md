---
name: simmesh
description: Control iOS simulators and Android emulators on this machine and paired peers through the simmesh tool.
---

# Simmesh

Use the `simmesh` tool to inspect and control simulators on this host or on a paired peer over Tailscale.

## Workflow

1. Call `simmesh` with `action: "peers"` to see the local host and paired peers.
2. Call `simmesh` with `action: "devices"` and an optional `peer` to pick a device.
3. Call `simmesh` with `action: "tools"` to discover supported commands and argument shapes.
4. Call `simmesh` with `action: "run"` and a command such as `open`, `snapshot`, `press` or `fill`.

## Commands

- `open` starts an app or deep link on a device.
- `snapshot` returns the accessibility tree with refs such as `@e2`.
- `press` clicks a ref and `fill` replaces text in a field.
- `screenshot` returns the screen as an image block.
- `install` accepts a local `appPath` and uploads it automatically for a remote peer.
- `close` ends the device session when work is finished.

Prefer `snapshot` before `press` or `fill` so refs are current. Close sessions when done.

## Pairing

On the simulator host run `/simmesh-code` in Pi to show a short-lived 6-digit code. On the other host run `/simmesh-pair` and choose the peer. Pairing stores a bearer token in `~/.simmesh/config.json`.
