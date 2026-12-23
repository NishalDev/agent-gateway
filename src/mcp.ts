import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { withTenant } from "./app.ts";
import { searchChunks } from "./rag.ts";
import { proposeWrite, ChangeError, TABLES } from "./guard.ts";

const Values = z.record(z.string(), z.union([z.string().max(1000), z.number(), z.boolean(), z.null()]));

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
        "Propose one change. Small changes run at once (status executed), the rest wait for a human (status pending). " +
        "insert takes values, delete takes where, update takes both. " +
        "where matches exact column values. Returns only the id and status.",
      inputSchema: z.strictObject({
        action: z.enum(["insert", "update", "delete"]),
        table: z.enum(TABLES),
        where: Values.optional(),
        values: Values.optional(),
      }),
    },
    async (change) => {
      try {
        const { id, status } = await withTenant(tenantId, (c) => proposeWrite(c, tenantId, change));
        return json({ id, status });
      } catch (err) {
        if (err instanceof ChangeError) return { ...json({ error: err.message }), isError: true };
        console.error("propose_write refused:", (err as { code?: string }).code ?? "unknown");
        return { ...json({ error: "proposal refused" }), isError: true };
      }
    },
  );

  return server;
}
