import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { operations } from "../dist/v2-generated.js";
import { toolName } from "../dist/v2.js";

const dual = { PTERODACTYL_CLIENT_API_KEY: "ptlc_test", PTERODACTYL_APPLICATION_API_KEY: "ptla_test" };

async function connect(t, env, { version = 2, admin = true } = {}) {
  const calls = [];
  const panel = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const body = [];
    for await (const chunk of req) body.push(chunk);
    calls.push({ url, method: req.method, headers: req.headers, body: Buffer.concat(body).toString() });
    res.setHeader("Content-Type", "application/json");
    const send = value => res.end(JSON.stringify(value));
    if (version === 1 && ["/api/application/tags", "/api/client/account/activity/filters"].includes(url.pathname)) {
      res.statusCode = 404;
      return send({ errors: [] });
    }
    if (url.pathname === "/api/client/account") return send({ attributes: { admin } });
    if (url.pathname.endsWith("/logs")) return send({ attributes: { lines: ["first", "second"] } });
    if (url.pathname.endsWith("/files/contents")) return res.end("001");
    if (url.pathname.endsWith("/files/write")) {
      res.statusCode = 204;
      return res.end();
    }
    if (url.pathname.endsWith("/servers/denied")) {
      res.statusCode = 403;
      return send({ errors: [{ detail: "not allowed" }] });
    }
    if (["/api/client", "/api/application/servers"].includes(url.pathname) && req.method === "GET") {
      const page = Number(url.searchParams.get("page") || 1);
      return send({
        object: "list", data: [{ attributes: { name: `server${page}`, identifier: `id${page}` } }],
        meta: { pagination: { total: 2, total_pages: 2, current_page: page } },
      });
    }
    send({ ok: true });
  });
  panel.listen(0, "127.0.0.1");
  await once(panel, "listening");
  t.after(() => panel.close());
  const client = new Client({ name: "test", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath, args: ["dist/index.js"],
    env: { ...env, PTERODACTYL_URL: `http://127.0.0.1:${panel.address().port}` },
  });
  t.after(() => client.close());
  await client.connect(transport);
  const { tools } = await client.listTools();
  const call = (name, args = {}) => client.callTool({ name, arguments: args });
  return { calls, tools, call };
}

// Synthesize minimum inputs from the schema received over MCP, not the internal Zod objects.
function sample(schema) {
  if ("const" in schema) return schema.const;
  if (schema.enum) return schema.enum[0];
  if (schema.anyOf) return sample(schema.anyOf[0]);
  if (schema.type === "object") return Object.fromEntries((schema.required ?? []).map(k =>
    [k, k === "base64" ? "YWJj" : sample(schema.properties[k])]));
  if (schema.type === "array") return [];
  if (schema.type === "boolean") return true;
  if (schema.type === "string") return "example";
  return 1;
}

test("every key-capable SDK operation round-trips through stdio and the correct HTTP namespace", async t => {
  const { calls, tools, call } = await connect(t, dual);
  assert.equal(operations.length, 251);
  assert.equal(new Set(operations.map(op => `${op.method} ${op.url}`)).size, 251);
  assert.equal(tools.filter(x => x.name.startsWith("ptero_v2_")).length, 236);
  assert.ok(!tools.some(x => x.name.includes("nest")));
  for (const op of operations) {
    const tool = tools.find(x => x.name === toolName(op));
    if (op.session) {
      assert.equal(tool, undefined);
      continue;
    }
    assert.ok(tool, op.name);
    const args = sample(tool.inputSchema);
    const count = calls.length;
    const result = await call(tool.name, args);
    assert.ok(!result.isError, `${op.name}: ${result.content[0].text}`);
    assert.equal(calls.length, count + 1, op.name);
    const request = calls.at(-1);
    assert.equal(request.method, op.method);
    assert.equal(request.url.pathname, op.url.replace(/\{(\w+)\}/g, (_, k) => args.path[k]));
    assert.equal(request.headers.authorization, op.url.startsWith("/api/application") ? "Bearer ptla_test" : "Bearer ptlc_test");
    if (op.encoding === "multipart") {
      assert.match(request.headers["content-type"], /^multipart\/form-data; boundary=/);
      assert.match(request.body, /abc/);
    }
    if (op.encoding === "text") {
      assert.match(request.headers["content-type"], /^text\/plain/);
      assert.equal(request.body, "example");
      assert.equal(result.structuredContent.result.status, 204);
    }
    if (op.name === "clientGetFileContents") assert.equal(result.structuredContent.result, "001");
  }
});

test("cross-owner discovery, scoped pagination, REST logs, filters and error handling", async t => {
  const { calls, call } = await connect(t, dual);
  const servers = await call("pterodactyl_list_servers", { type: "admin-all", response_format: "json" });
  assert.deepEqual(servers.structuredContent.servers.map(x => x.name), ["server1", "server2"]);
  assert.deepEqual(calls.slice(-2).map(x => x.url.searchParams.get("type")), ["admin-all", "admin-all"]);
  const app = await call("pterodactyl_admin_list_servers", { all_pages: true, response_format: "json" });
  assert.equal(app.structuredContent.servers.length, 2);
  const logs = await call("pterodactyl_get_console", { server: "serv_abc", lines: 2 });
  assert.equal(logs.content[0].text, "first\nsecond");
  assert.equal(calls.at(-1).url.searchParams.get("lines"), "2");
  await call("ptero_v2_client_list_server_activity", { path: { server_uuid: "abc" }, query: { "filter[event_name]": "server:power.start" } });
  assert.equal(calls.at(-1).url.searchParams.get("filter[event_name]"), "server:power.start");
  const denied = await call("ptero_v2_client_get_server", { path: { server_uuid: "denied" } });
  assert.ok(denied.isError);
  assert.match(denied.content[0].text, /not allowed/);
  const count = calls.length;
  for (const value of ["..", "../account", "%2f"]) {
    assert.ok((await call("ptero_v2_client_get_server", { path: { server_uuid: value } })).isError);
  }
  assert.equal(calls.length, count);
});

test("v1 application-only legacy key retains nests without exposing Client tools", async t => {
  const { tools } = await connect(t, { PTERODACTYL_API_KEY: "ptla_test" }, { version: 1 });
  assert.ok(tools.some(x => x.name === "pterodactyl_admin_list_nests"));
  assert.ok(tools.every(x => x.name.startsWith("pterodactyl_admin_")));
});

test("ordinary client key cannot request administrator discovery", async t => {
  const { tools, call, calls } = await connect(t, { PTERODACTYL_API_KEY: "ptlc_test" }, { admin: false });
  assert.equal(tools.filter(x => x.name.startsWith("ptero_v2_")).length, 76);
  const before = calls.length;
  assert.ok((await call("pterodactyl_list_servers", { type: "admin-all" })).isError);
  assert.equal(calls.length, before);
});

test("application-only detection, tags, deployment defaults and v2 input validation", async t => {
  const { tools, call, calls } = await connect(t, { PTERODACTYL_APPLICATION_API_KEY: "ptla_test" });
  assert.equal(calls[0].url.pathname, "/api/application/tags");
  assert.equal(tools.filter(x => x.name.startsWith("ptero_v2_")).length, 42);
  const body = {
    name: "sample", user: 1, egg: 2, startup: "start", docker_image: "example",
    limits: { memory: 128, swap: 0, disk: 100, io: 500, cpu: 100 }, feature_limits: {},
    deploy: { locations: [1], tags: [2, "premium"] },
  };
  const result = await call("ptero_v2_application_create_server", { body });
  assert.ok(!result.isError, result.content[0].text);
  assert.deepEqual(JSON.parse(calls.at(-1).body).deploy, { ...body.deploy, dedicated_ip: false, port_range: [] });
  const count = calls.length;
  assert.ok((await call("ptero_v2_application_create_server", { body: { ...body, nest: 1 } })).isError);
  assert.equal(calls.length, count);
});
