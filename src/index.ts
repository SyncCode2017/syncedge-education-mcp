#!/usr/bin/env node
/**
 * stdio entry point. Logs go to stderr so stdout stays a clean MCP transport.
 */

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { DEFAULT_ACTOR_ID } from './apify.js';
import { createServer } from './server.js';

async function main(): Promise<void> {
  const token = process.env.APIFY_TOKEN?.trim();
  if (!token) {
    console.error(
      'syncedge-education-mcp: APIFY_TOKEN is not set. Create a token at https://console.apify.com/settings/integrations and add it to the MCP server env.',
    );
    process.exit(1);
  }

  const actorId = process.env.SYLLABUS_ACTOR_ID?.trim() || DEFAULT_ACTOR_ID;
  const server = createServer({ token, actorId });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`syncedge-education-mcp: ready on stdio (actor ${actorId})`);
}

main().catch((error: unknown) => {
  console.error(`syncedge-education-mcp: fatal error: ${(error as Error).message}`);
  process.exit(1);
});
