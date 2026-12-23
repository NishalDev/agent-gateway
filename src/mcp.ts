import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { withTenant } from "./app.ts";
import { searchChunks } from "./rag.ts";
import { proposeWrite } from "./guard.ts";

const json = (data: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(data) }],
});

export function buildMcpServer(tenantId: string): McpServer {
  const server = new McpServer({ name: "agent-gateway", version: "0.3.0" });

  server.registerTool(
    "search_docs",
    {
      description: "Search this shop's documents. Returns the closest chunks.",
      inputSchema: { query: z.string().min(1).max(1000) },
    },
    async ({ query }) => {
      const hits = await withTenant(tenantId, (c) => searchChunks(c, query, 3));
      return json(hits.map((h) => ({ docId: h.doc_id, chunk: h.chunk_index, content: h.content })));
    },
  );

  server.registerTool(
    "list_invoices",
    {
      description: "List this shop's invoices (newest first, max 50).",
      inputSchema: {},
    },
    async () => {
      const rows = await withTenant(tenantId, async (c) =>
        (
          await c.query(
            "SELECT id, customer_id, amount_paise, status FROM invoices ORDER BY created_at DESC LIMIT 50",
          )
        ).rows,
      );
      return json(rows);
    },
  );

  server.registerTool(
    "propose_write",
    {
      description:
        "Propose ONE INSERT, UPDATE or DELETE with $1..$n args. Nothing runs until a human approves. " +
        "Returns only the pending action id.",
      inputSchema: {
        sql: z.string().min(1).max(5000),
        args: z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])).max(50),
      },
    },
    async ({ sql, args }) => {
      try {
        const { id } = await withTenant(tenantId, (c) => proposeWrite(c, tenantId, sql, args));
        return json({ id, status: "pending" });
      } catch (err) {
        console.error("propose_write refused:", (err as { code?: string }).code ?? "not a plain write");
        return { ...json({ error: "proposal refused" }), isError: true };
      }
    },
  );

  return server;
}
