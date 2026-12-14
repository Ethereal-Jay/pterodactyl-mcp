import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import FormData from "form-data";
import { handleApiError, type ApiType, type PterodactylClient } from "./api-client.js";
import { operations, type Operation } from "./v2-generated.js";

export function toolName(op: Operation) {
  return "ptero_v2_" + op.name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}

function multipart(body: Record<string, unknown>) {
  const form = new FormData();
  for (const [field, value] of Object.entries(body)) {
    if (value && typeof value === "object" && "base64" in value) {
      const file = value as { filename: string; base64: string; mime?: string };
      form.append(field, Buffer.from(file.base64, "base64"), { filename: file.filename, contentType: file.mime });
    } else if (value != null) {
      form.append(field, String(value));
    }
  }
  return form;
}

function scopeOf(op: Operation) {
  return op.url.split("/")[2] as ApiType;
}

export async function executeOperation(client: PterodactylClient, op: Operation, input: unknown) {
  if (op.session || client.version !== "2") throw new Error("Operation unavailable for this connection.");
  const { path = {}, query, body } = op.input.parse(input) as {
    path?: Record<string, string | number>;
    query?: Record<string, unknown>;
    body?: Record<string, unknown> | string;
  };
  const scope = scopeOf(op);
  const url = op.url.slice(`/api/${scope}`.length).replace(/\{(\w+)\}/g, (_, key) => {
    const value = String(path[key] ?? "");
    if (!value || value === "." || value === ".." || /[/\\%\x00-\x1f]/.test(value)) {
      throw new Error(`Invalid path parameter: ${key}`);
    }
    return encodeURIComponent(value);
  });
  const data = op.encoding === "multipart" && typeof body === "object" ? multipart(body) : body;
  const headers = data instanceof FormData ? data.getHeaders() :
    op.encoding === "text" ? { "Content-Type": "text/plain" } : {};
  const response = await client.api(scope).request({
    method: op.method, url, params: query, data, headers,
    responseType: op.response === "blob" ? "arraybuffer" : op.response === "text" ? "text" : "json",
  });
  if (op.response === "blob") return { mime: response.headers["content-type"], base64: response.data.toString("base64") };
  if (response.status === 204 || (op.response === "json" && response.data === "")) return { status: response.status };
  return response.data;
}

export function registerV2(server: McpServer, client: PterodactylClient) {
  for (const op of operations) {
    const scope = scopeOf(op);
    if (op.session || (scope === "admin" ? !client.rootAdmin : !client.config[scope])) continue;
    const read = op.method === "GET";
    const title = op.name.replace(/([a-z])([A-Z])/g, "$1 $2");
    server.registerTool(toolName(op), {
      title,
      description: `${title} — ${op.method} ${op.url} (Panel 2.0).${op.encoding === "multipart" ? " Supply files as {filename, base64, mime?}." : ""}`,
      inputSchema: op.input,
      annotations: { readOnlyHint: read, destructiveHint: !read, idempotentHint: read, openWorldHint: true },
    }, async args => {
      try {
        const result = await executeOperation(client, op, args);
        return {
          content: [{ type: "text", text: typeof result === "string" ? result : JSON.stringify(result) }],
          structuredContent: { result },
        };
      } catch (error) {
        return { isError: true, content: [{ type: "text", text: handleApiError(error) }] };
      }
    });
  }
}
