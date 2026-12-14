#!/usr/bin/env node
/**
 * MCP Server for Pterodactyl Game Panel.
 *
 * Provides comprehensive tools for managing Pterodactyl servers, files,
 * databases, backups, schedules, allocations, subusers (Client API) and
 * users, servers, nodes, locations, nests/eggs (Application API).
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { configuration, PterodactylClient } from "./api-client.js";
import { registerV2 } from "./v2.js";
import { registerClientServerTools } from "./tools/client-servers.js";
import { registerClientFileTools } from "./tools/client-files.js";
import { registerClientDatabaseTools } from "./tools/client-databases.js";
import { registerClientBackupTools } from "./tools/client-backups.js";
import { registerClientScheduleTools } from "./tools/client-schedules.js";
import { registerClientAllocationTools } from "./tools/client-allocations.js";
import { registerClientSubuserTools } from "./tools/client-subusers.js";
import { registerAdminUserTools } from "./tools/admin-users.js";
import { registerAdminServerTools } from "./tools/admin-servers.js";
import { registerAdminNodeTools } from "./tools/admin-nodes.js";
import { registerAdminLocationTools } from "./tools/admin-locations.js";
import { registerAdminNestTools } from "./tools/admin-nests.js";

const server = new McpServer({
  name: "pterodactyl-mcp-server",
  version: "1.0.0",
});

async function main() {
  const client = new PterodactylClient(configuration(process.env));
  await client.initialize();
  console.error(`Panel API version: ${client.version}`);

  if (client.config.client) {
    registerClientServerTools(server, client);
    registerClientFileTools(server, client);
    registerClientDatabaseTools(server, client);
    registerClientBackupTools(server, client);
    registerClientScheduleTools(server, client);
    registerClientAllocationTools(server, client);
    registerClientSubuserTools(server, client);
  }

  if (client.config.application) {
    registerAdminUserTools(server, client);
    registerAdminServerTools(server, client);
    registerAdminNodeTools(server, client);
    registerAdminLocationTools(server, client);
    if (client.version === "1") registerAdminNestTools(server, client);
  }
  if (client.version === "2") registerV2(server, client);

  const transport = new StdioServerTransport();
  await server.connect(transport);

  console.error("Pterodactyl MCP server running via stdio");
}

main().catch((error) => {
  console.error("Fatal error:", error.message);
  process.exit(1);
});
