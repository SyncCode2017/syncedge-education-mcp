/**
 * Publishing guard: the things that must stay in sync before this repo goes
 * public — tool names, registry metadata, npm ownership (mcpName) and secrets.
 *
 * Reads the repo files from disk; no network, no Apify calls.
 */

import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SERVER_VERSION } from '../src/server.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file: string): string => readFileSync(path.join(ROOT, file), 'utf8');
const exists = (file: string): boolean => existsSync(path.join(ROOT, file));

interface PackageJson {
  name: string;
  version: string;
  mcpName: string;
  description: string;
  license: string;
  bin: Record<string, string>;
  files: string[];
  keywords: string[];
  engines: { node: string };
  publishConfig: { access: string };
  repository: { type: string; url: string };
  homepage: string;
  bugs: { url: string };
  scripts: Record<string, string>;
}

interface ServerJson {
  $schema: string;
  name: string;
  title: string;
  description: string;
  version: string;
  websiteUrl: string;
  repository: { url: string; source: string };
  packages: {
    registryType: string;
    identifier: string;
    version: string;
    runtimeHint: string;
    transport: { type: string };
    environmentVariables: { name: string; isRequired: boolean; isSecret: boolean }[];
  }[];
}

const pkg = JSON.parse(read('package.json')) as PackageJson;
const SERVER_JSON = JSON.parse(read('server.json')) as ServerJson;
const GLAMA = JSON.parse(read('glama.json')) as { maintainers: string[] };
const README = read('README.md');
const LLMS = read('llms.txt');
const SMITHERY = read('smithery.yaml');

/** Every file a user or registry can read from this repo. */
const PUBLISHED_TEXT_FILES = [
  'README.md',
  'llms.txt',
  'server.json',
  'smithery.yaml',
  'glama.json',
  'package.json',
  '.env.example',
  'src/index.ts',
  'src/server.ts',
  'src/apify.ts',
  'src/report.ts',
];

const TOOL_NAMES = ['build_study_syllabus', 'get_syllabus_run'];

describe('publishing guard', () => {
  it('registers both tools everywhere', () => {
    for (const name of TOOL_NAMES) {
      expect(README, `README.md is missing ${name}`).toContain(name);
      expect(LLMS, `llms.txt is missing ${name}`).toContain(name);
    }
    expect(SERVER_JSON.packages[0]?.identifier).toBe(pkg.name);
    expect(SERVER_JSON.packages[0]?.registryType).toBe('npm');
    expect(SERVER_JSON.packages[0]?.runtimeHint).toBe('npx');
    expect(SERVER_JSON.packages[0]?.transport.type).toBe('stdio');
    // The registry proves npm ownership through package.json#mcpName.
    expect(SERVER_JSON.name).toBe(pkg.mcpName);
    expect(pkg.mcpName).toBe('io.github.SyncCode2017/syncedge-education-mcp');
  });

  it('keeps server.json inside the official MCP registry schema limits', () => {
    expect(SERVER_JSON.$schema).toMatch(
      /^https:\/\/static\.modelcontextprotocol\.io\/schemas\/\d{4}-\d{2}-\d{2}\/server\.schema\.json$/,
    );
    expect(SERVER_JSON.name).toMatch(/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/);
    expect(SERVER_JSON.description.length, 'description must be 1-100 chars').toBeGreaterThan(0);
    expect(
      SERVER_JSON.description.length,
      `description is ${SERVER_JSON.description.length} chars, max 100`,
    ).toBeLessThanOrEqual(100);
    expect(SERVER_JSON.title.length).toBeLessThanOrEqual(100);
    expect(SERVER_JSON.websiteUrl).toBe(
      'https://apify.com/syncedge_solutions/syllabus-resource-aggregator',
    );

    const token = SERVER_JSON.packages[0]?.environmentVariables.find((env) => env.name === 'APIFY_TOKEN');
    expect(token, 'APIFY_TOKEN must be declared as an environment variable').toBeTruthy();
    expect(token?.isRequired).toBe(true);
    expect(token?.isSecret).toBe(true);

    expect(SERVER_JSON.repository).toEqual({
      url: `https://github.com/SyncCode2017/${pkg.name}`,
      source: 'github',
    });
  });

  it('keeps versions and repository links in agreement', () => {
    expect(SERVER_JSON.version).toBe(pkg.version);
    expect(SERVER_JSON.packages[0]?.version).toBe(pkg.version);
    // The stdio handshake reports the same version as npm and the registry.
    expect(SERVER_VERSION).toBe(pkg.version);
    expect(pkg.repository.url).toBe(`git+${SERVER_JSON.repository.url}.git`);
    expect(pkg.homepage).toBe(`${SERVER_JSON.repository.url}#readme`);
    expect(pkg.bugs.url).toBe(`${SERVER_JSON.repository.url}/issues`);
    expect(pkg.publishConfig.access).toBe('public');
    expect(pkg.license).toBe('MIT');
  });

  it('never ships a secret-looking string and no .env file', () => {
    const secretPatterns = [
      /apify_api_[A-Za-z0-9]{10,}/,
      /gho_[A-Za-z0-9]{20,}/,
      /ghp_[A-Za-z0-9]{20,}/,
      /sk-[A-Za-z0-9]{20,}/,
    ];
    for (const file of PUBLISHED_TEXT_FILES) {
      const text = read(file);
      for (const pattern of secretPatterns) {
        expect(pattern.test(text), `${file} looks like it contains a real credential (${pattern})`).toBe(false);
      }
      expect(text, `${file} points at a local-only operator file`).not.toContain('docs/PUBLISHING.md');
    }

    expect(exists('.env'), '.env must never be committed').toBe(false);
    expect(read('.gitignore')).toMatch(/^\.env$/m);
    expect(read('.gitignore')).toMatch(/^docs\/$/m);
    expect(exists('.env.example'), '.env.example documents APIFY_TOKEN').toBe(true);
  });

  it('publishes the compiled server, its docs and the bin entry', () => {
    for (const entry of ['dist', 'README.md', 'LICENSE', 'llms.txt', 'server.json']) {
      expect(pkg.files, `package.json files[] is missing ${entry}`).toContain(entry);
      expect(exists(entry), `${entry} does not exist`).toBe(true);
    }
    expect(pkg.bin['syncedge-education-mcp']).toBe('dist/index.js');
    expect(read('src/index.ts'), 'the bin entry needs a shebang').toMatch(/^#!\/usr\/bin\/env node\n/);
    expect(pkg.engines.node).toBe('>=20.0.0');
    expect(pkg.scripts.smoke).toBeTruthy();
  });

  it('README carries the install command, the token requirement and the Actor link', () => {
    expect(README).toContain('npx -y syncedge-education-mcp@latest');
    expect(README).toContain('APIFY_TOKEN');
    expect(README).toContain('https://github.com/SyncCode2017/syncedge-education-mcp');
    expect(README).toContain('https://www.npmjs.com/package/syncedge-education-mcp');
    expect(README).toContain('https://apify.com/syncedge_solutions/syllabus-resource-aggregator');
    expect(README).toContain('## For AI Agents');
    expect(LLMS).toContain('npx -y syncedge-education-mcp@latest');
    expect(LLMS).toContain('io.github.SyncCode2017/syncedge-education-mcp');
    // The old placeholder repo URL must not survive anywhere.
    for (const file of PUBLISHED_TEXT_FILES) {
      expect(read(file), `${file} still links github.com/syncedge/`).not.toContain('github.com/syncedge/');
    }
  });

  it('keeps the Smithery and Glama manifests in shape', () => {
    expect(SMITHERY).toMatch(/startCommand:/);
    expect(SMITHERY).toMatch(/type: stdio/);
    expect(SMITHERY).toMatch(/apifyToken/);
    expect(SMITHERY).toContain('syncedge-education-mcp@latest');
    expect(SMITHERY).toMatch(/APIFY_TOKEN/);
    expect(GLAMA.maintainers).toContain('SyncCode2017');
  });
});
