export interface CatalogEntry {
  command: string;
  summary: string;
  args: Record<string, string>;
}

export const SIMMESH_TOOL_CATALOG: CatalogEntry[] = [
  {
    command: "open",
    summary: "Open an app or deep link and start a device session.",
    args: { app: "App name, bundle id or URL (first positional arg).", platform: "ios, tvos, android or android-tv." }
  },
  {
    command: "snapshot",
    summary: "Return the current accessibility tree with tap refs such as @e2.",
    args: { "-i": "Interactive elements only when passed through args.", session: "Session id from open." }
  },
  {
    command: "press",
    summary: "Press a snapshot ref or a labeled element.",
    args: { ref: "Ref such as @e2 (first positional arg).", "--settle": "Wait for the UI to settle." }
  },
  {
    command: "fill",
    summary: "Replace text in a text field.",
    args: { ref: "Text field ref.", text: "Replacement text." }
  },
  {
    command: "type",
    summary: "Type text into the focused element.",
    args: { text: "Text to type." }
  },
  {
    command: "swipe",
    summary: "Swipe across the screen.",
    args: { direction: "up, down, left or right.", duration: "Optional duration in milliseconds." }
  },
  {
    command: "screenshot",
    summary: "Capture a PNG. The image is returned as MCP image content.",
    args: { path: "Optional output path on the runner host." }
  },
  {
    command: "boot",
    summary: "Boot a simulator or emulator by id or AVD name.",
    args: { device: "Simulator UDID or AVD name.", platform: "Optional platform hint." }
  },
  {
    command: "close",
    summary: "Close the active device session.",
    args: { session: "Optional session id." }
  },
  {
    command: "install",
    summary: "Install an .apk, .ipa or .app.zip on the target device.",
    args: { appPath: "Local artifact path. It is uploaded automatically for remote peers." }
  },
  {
    command: "logs",
    summary: "Read recent device or app logs.",
    args: { lines: "Optional line count." }
  }
];

/** Alias used by the daemon remote-execution allowlist. */
export const SIMMESH_COMMAND_CATALOG = SIMMESH_TOOL_CATALOG;
