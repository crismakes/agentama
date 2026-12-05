import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { MAX_WAIT_SECONDS } from "./mcp.js";

/**
 * stdio ⇄ HTTP bridge, for harnesses that only launch MCP servers as local processes.
 * Forwards tools/list and tools/call to the running hub as the given agent.
 */
export async function runStdioBridge(hubUrl: string, agent: string) {
  const client = new Client({ name: "agent-hub-stdio", version: "0.1.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${hubUrl}/mcp?agent=${encodeURIComponent(agent)}`)));

  const server = new Server({ name: "agent-hub", version: "0.1.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => client.listTools());
  server.setRequestHandler(CallToolRequestSchema, async (req, extra) =>
    client.callTool(req.params, undefined, { timeout: (MAX_WAIT_SECONDS + 30) * 1000, signal: extra.signal }),
  );
  await server.connect(new StdioServerTransport());
}
