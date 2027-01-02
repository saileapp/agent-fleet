import type { Automation } from "./automation.ts";
import { sandboxTool } from "./mcp.ts";
import { createServer } from "node:http";
import { Refusal, Sessions } from "./sessions.ts";
import type { Program } from "./workspace.ts";

export interface Grant {
  tenant: string;
  member: string;
  programs: Record<string, Program>;
}

// Browser, MCP and preview traffic have separate fixed routes on the private socket.
export function server(sessions: Sessions, grants: Grant[], automation?: Automation) {
  let exporting = false;
  return createServer(async (req, res) => {
    const reply = (status: number, value: unknown, key?: string, outcome?: string) => {
      if (key) res.setHeader("X-AF-Create-Key", key);
      if (outcome) res.setHeader("X-AF-Create-Outcome", outcome);
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(value));
    };
    const route = req.url?.match(/^\/preview\/([a-f0-9-]{36})\/([1-9][0-9]{0,4})$/);
    if (req.method === "GET" && route) {
      res.setHeader("Cache-Control", "no-store");
      try {
        const link = await sessions.preview(route[1], Number(route[2]));
        return link ? reply(200, link) : reply(404, {});
      } catch {
        return reply(503, {});
      }
    }
    const taskPath = automation && req.url?.startsWith("/automation/") ? req.url.slice("/automation".length) : null;
    if (!taskPath && (req.method !== "POST" || (req.url !== "/dispatch" && req.url !== "/mcp"))) return reply(404, {});
    const tenant = req.headers["x-fleet-tenant"];
    const member = req.headers["x-fleet-member"];
    const grant = grants.find(g => g.tenant === tenant && g.member === member);
    if (!tenant || !member || !grant) return reply(403, { error: "Sandbox access disabled" });
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 65536) return reply(413, { error: "Request too large" });
        chunks.push(chunk);
      }
      const data = taskPath && !size ? {} : JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!data || typeof data !== "object") return reply(400, { error: "Expected object" });
      if (taskPath && automation) return automation.handle(JSON.stringify([tenant,member]), grant.programs, req.method ?? "", taskPath, data, reply);
      if (req.url === "/mcp") return reply(200, sandboxTool(sessions, JSON.stringify([tenant,member]), grant.programs, data));
      if (data.action === "inspect") return reply(200,await sessions.inspect(JSON.stringify([tenant,member]),grant.programs,data));
      // SQLite materializes a whole checkpoint. A slow reader must not
      // let repeated exports accumulate more copies in broker memory.
      if (data.action === "export" && exporting) return reply(429, { error: "Another download is active" });
      const result = sessions.dispatch(JSON.stringify([tenant,member]), grant.programs, data);
      if (result instanceof Uint8Array) {
        if (res.destroyed) return;
        exporting = true;
        res.once("close", () => { exporting = false; });
        res.writeHead(200, { "Content-Type": "application/gzip" });
        res.end(result);
      } else reply(200, result);
    } catch (error) {
      if (error instanceof Refusal) return reply(409, { error: error.message });
      if (error instanceof SyntaxError) return reply(400, { error: "Invalid JSON" });
      reply(500, { error: "Sandbox storage unavailable" });
    }
  });
}
