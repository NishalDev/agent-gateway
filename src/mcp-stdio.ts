import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { UUID_RE } from "./app.ts";
import { buildMcpServer } from "./mcp.ts";

const tenantId = process.env.AGENT_TENANT_ID ?? "";
if (!UUID_RE.test(tenantId)) {
  console.error("AGENT_TENANT_ID must be a tenant uuid");
  process.exit(1);
}

await buildMcpServer(tenantId).connect(new StdioServerTransport());
