import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import { bind } from "./grants.mjs";
const descriptions = {
  watchboard:
    "Open requests for the filtered product or variant rows at the time of export. Weekly retained signups are separate and may be unavailable. Counts cannot establish unique shoppers, conversions, sales or complete history.",
  analytics:
    "Filtered preorder counts by checkout currency and shop dates. Keep test and live activity separate. No revenue, conversion rates or forecasts.",
  batches:
    "Paid scheduled units by planned release day UTC for the filtered order window. No shipment or actual release confirmation.",
  waitlist:
    "Retained requests only. Partial history. Counts are requests, not people. Provider acceptance does not prove delivery. Never infer sales or conversion rates.",
};
try {
  if (process.argv.length !== 3) throw Error();
  const access = bind(process.argv[2]);
  const server = new McpServer({
    name: "prestockit-local-reports",
    version: "0.1.0",
  });
  const scope =
    "One manually approved CSV snapshot. It may be filtered and out of date. " +
    descriptions[access.kind];
  server.registerTool(
    "prestockit_" + access.kind,
    {
      description: scope,
      inputSchema: z.strictObject({}),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const result = { scope, report: access.read() };
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: result,
        };
      } catch {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Report access unavailable. Request a fresh review.",
            },
          ],
        };
      }
    },
  );
  await server.connect(new StdioServerTransport());
} catch {
  console.error(
    "No active PreStockIt report. Review one export and restart the local tool.",
  );
  process.exitCode = 1;
}
