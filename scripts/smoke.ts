/**
 * End-to-end smoke test: spawns the built stdio server, lists its tools, and makes one
 * tool call that is expected to fail gracefully (unknown run ID with a dummy token).
 *
 * Usage: npm run build && npm run smoke
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const entry = path.resolve(here, '..', 'dist', 'index.js');

function cleanEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') env[key] = value;
  }
  env.APIFY_TOKEN = 'smoke-test-token-not-valid';
  return env;
}

async function main(): Promise<void> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    env: cleanEnv(),
  });
  const client = new Client({ name: 'syncedge-education-mcp-smoke', version: '1.0.0' });

  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name).sort();
    console.log(`tools: ${names.join(', ')}`);
    if (!names.includes('build_study_syllabus') || !names.includes('get_syllabus_run')) {
      throw new Error(`unexpected tool list: ${names.join(', ')}`);
    }

    const buildTool = tools.find((tool) => tool.name === 'build_study_syllabus');
    const schema = buildTool?.inputSchema as { properties?: Record<string, unknown>; required?: string[] };
    if (!schema?.properties?.skill) throw new Error('build_study_syllabus is missing the "skill" property');
    console.log(`build_study_syllabus properties: ${Object.keys(schema.properties).length}`);

    const call = await client.callTool({
      name: 'get_syllabus_run',
      arguments: { runId: 'smoke-nonexistent-run' },
    });
    const first = (call.content as Array<{ type: string; text?: string }>)[0];
    if (!first?.text) throw new Error('get_syllabus_run returned no text content');
    console.log(`get_syllabus_run isError=${String(call.isError)} -> ${first.text.slice(0, 140)}`);
    if (!call.isError) {
      throw new Error('expected an error result for a nonexistent run ID');
    }
  } finally {
    await client.close();
  }

  console.log('smoke test passed');
}

main().catch((error: unknown) => {
  console.error(`smoke test failed: ${(error as Error).message}`);
  process.exit(1);
});
