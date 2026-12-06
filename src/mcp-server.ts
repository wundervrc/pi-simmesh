import type { IncomingMessage, ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { SIMMESH_TOOL_CATALOG } from "./catalog.js";
import type { CatalogEntry } from "./catalog.js";
import { SimmeshClient } from "./client.js";
import type { DevicePlatform, ExecRequest, ExecResponse } from "./types.js";

const PLATFORM_VALUES = ["ios", "android", "android-tv", "tvos", "macos", "windows", "linux"] as const;

function textContent(value: unknown): { type: "text"; text: string } {
  return {
    type: "text",
    text: typeof value === "string" ? value : JSON.stringify(value, null, 2)
  };
}

function errorResult(error: unknown): { content: { type: "text"; text: string }[]; isError: true } {
  return { content: [textContent(error instanceof Error ? error.message : String(error))], isError: true };
}

function summarizeExec(response: ExecResponse): string {
  const lines = [`${response.command}: ${response.ok ? "ok" : "failed"}`];
  if (response.result !== undefined) lines.push(`result: ${JSON.stringify(response.result)}`);
  if (response.stdout.trim()) lines.push(`stdout:\n${response.stdout.trim()}`);
  if (response.stderr.trim()) lines.push(`stderr:\n${response.stderr.trim()}`);
  if (response.error) lines.push(`error: ${response.error}`);
  if (response.artifactBase64) lines.push(`artifact: image/png (${response.artifactBase64.length} base64 chars)`);
  return lines.join("\n");
}

function toExecRequest(input: {
  command: string;
  device?: string;
  platform?: DevicePlatform;
  session?: string;
  args?: string[];
  appPath?: string;
  artifactPath?: string;
  artifactBase64?: string;
  artifactName?: string;
  timeoutMs?: number;
}): ExecRequest {
  const request: ExecRequest = { command: input.command };
  if (input.device) request.device = input.device;
  if (input.platform) request.platform = input.platform;
  if (input.session) request.session = input.session;
  if (input.args) request.args = input.args;
  if (input.appPath) request.appPath = input.appPath;
  if (input.artifactPath) request.artifactPath = input.artifactPath;
  if (input.artifactBase64) request.artifactBase64 = input.artifactBase64;
  if (input.artifactName) request.artifactName = input.artifactName;
  if (input.timeoutMs) request.timeoutMs = input.timeoutMs;
  return request;
}

export interface McpServerOptions {
  /** Force every run to the local host (used by the daemon HTTP endpoint). */
  forceLocal?: boolean;
  /** Reject appPath arguments so remote callers cannot install arbitrary host paths. */
  allowAppPath?: boolean;
}

export function createSimmeshMcpServer(
  client = new SimmeshClient(),
  options: McpServerOptions = {}
): McpServer {
  const server = new McpServer({ name: "pi-simmesh", version: "0.1.0" });

  server.registerTool(
    "simmesh_peers",
    {
      title: "List simulator peers",
      description:
        "List the local host and every paired peer with address and online status. Start here when a device host is unknown.",
      inputSchema: {}
    },
    async () => {
      try {
        return { content: [textContent(await client.listPeers())] };
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    "simmesh_devices",
    {
      title: "List simulators and emulators",
      description:
        "List simulators and emulators across the local host and paired peers. Pass peer to limit results to one peer name or id. Offline peers are reported without failing the call.",
      inputSchema: {
        peer: z.string().optional().describe("Optional peer name or id. Omit to list every host.")
      }
    },
    async (args) => {
      try {
        return { content: [textContent(await client.listAllDevices(args.peer))] };
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    "simmesh_tools",
    {
      title: "Discover simulator commands",
      description:
        "Return the catalog of supported agent-device commands and argument shapes. Call this before simmesh_run for lazy discovery.",
      inputSchema: {}
    },
    async () => ({ content: [textContent(SIMMESH_TOOL_CATALOG)] })
  );

  server.registerTool(
    "simmesh_run",
    {
      title: "Run a simulator command",
      description:
        "Run any simulator command on a peer or on local. Pass appPath to install a local artifact on a remote peer; it is uploaded automatically. A screenshot returns an image content block.",
      inputSchema: {
        command: z.string().min(1).describe("Command such as open, snapshot, press, fill, type, swipe, screenshot, boot, close, install or logs."),
        peer: z.string().optional().describe("Peer name or id. Defaults to local."),
        device: z.string().optional().describe("Device id, simulator UDID or AVD name."),
        platform: z.enum(PLATFORM_VALUES).optional().describe("Target platform."),
        session: z.string().optional().describe("Session id returned by open."),
        args: z.array(z.string()).optional().describe("Extra positional arguments for the command."),
        appPath: z.string().optional().describe("Local .apk, .ipa or .app.zip path for install."),
        artifactPath: z.string().optional().describe("Artifact path already present on the target host."),
        artifactBase64: z.string().optional().describe("Inline artifact bytes for install."),
        artifactName: z.string().optional().describe("Filename used to infer the inline artifact type."),
        timeoutMs: z.number().int().positive().optional().describe("Command timeout in milliseconds.")
      }
    },
    async (args) => {
      try {
        if (options.allowAppPath === false && args.appPath !== undefined && args.appPath !== "") {
          return errorResult(
            new Error("appPath is not allowed over the daemon HTTP MCP endpoint")
          );
        }
        const peer = options.forceLocal ? "local" : (args.peer ?? "local");
        const response = await client.execOnPeer(
          peer,
          toExecRequest({ ...args, platform: args.platform as DevicePlatform | undefined })
        );
        const content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[] = [
          textContent(summarizeExec(response))
        ];
        if (response.artifactBase64) {
          content.push({
            type: "image",
            data: response.artifactBase64,
            mimeType: response.artifactMime ?? "image/png"
          });
        }
        return { content };
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  return server;
}

export async function startStdioMcpServer(options?: { client?: SimmeshClient }): Promise<McpServer> {
  const server = createSimmeshMcpServer(options?.client);
  await server.connect(new StdioServerTransport());
  return server;
}

export { SIMMESH_TOOL_CATALOG };
export type { CatalogEntry };

export type HttpMcpHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  body?: unknown
) => Promise<void>;

export function createHttpMcpHandler(): HttpMcpHandler {
  return async (req, res, body) => {
    // The daemon's /mcp endpoint is reachable by paired peers. Pin it to this
    // host so a remote caller can never pivot to another peer or install a
    // local path.
    const server = createSimmeshMcpServer(new SimmeshClient(), {
      forceLocal: true,
      allowAppPath: false
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true
    });
    res.on("close", () => {
      void transport.close().catch(() => undefined);
      void server.close().catch(() => undefined);
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  };
}