/**
 * Guards for `examples/`: the RAG builder must keep turning a syllabus into
 * documents and answering offline, the n8n blueprints must stay importable, and the
 * READMEs must keep matching what ships.
 *
 * Reads the repo from disk; the Python checks only touch bundled fixtures, so no
 * Apify call and no network access ever happens here.
 */

import { describe, expect, it } from 'vitest';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXAMPLES = path.join(ROOT, 'examples');
const SCRIPT = 'rag_syllabus_builder.py';
const ACTOR_SLUG = 'syncedge_solutions~syllabus-resource-aggregator';
const BLUEPRINTS = ['weekly-syllabus-digest.json', 'syllabus-plan-api.json'];

/** Node types and versions the blueprints are written against. */
const NODE_VERSIONS: Record<string, number> = {
  'n8n-nodes-base.httpRequest': 4.2,
  'n8n-nodes-base.webhook': 2,
  'n8n-nodes-base.scheduleTrigger': 1.2,
  'n8n-nodes-base.filter': 2.2,
  'n8n-nodes-base.if': 2.2,
  'n8n-nodes-base.code': 2,
  'n8n-nodes-base.respondToWebhook': 1.4,
  'n8n-nodes-base.set': 3.4,
};

const read = (file: string): string => readFileSync(path.join(EXAMPLES, file), 'utf8');

/** Every file under `examples/`, so the secret and link guards cannot be dodged. */
const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });

const EXAMPLES_FILES = walk(EXAMPLES);

interface BlueprintNode {
  id: string;
  name: string;
  type: string;
  typeVersion: number;
  position: [number, number];
  parameters: Record<string, any>;
  credentials?: Record<string, { id: string; name: string }>;
  webhookId?: string;
}

interface Blueprint {
  name: string;
  nodes: BlueprintNode[];
  connections: Record<string, { main?: Array<Array<{ node: string; type: string; index: number }>> }>;
  settings: { executionOrder?: string };
  pinData: Record<string, unknown>;
  active?: boolean;
}

const blueprint = (file: string): Blueprint =>
  JSON.parse(read(path.join('n8n', file))) as Blueprint;

/** Every node reachable from `start` through the workflow's connections. */
const reachable = (workflow: Blueprint, start: string): Set<string> => {
  const seen = new Set<string>();
  const queue = [start];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    if (seen.has(current)) continue;
    seen.add(current);
    for (const branch of workflow.connections[current]?.main ?? []) {
      for (const link of branch ?? []) queue.push(link.node);
    }
  }
  return seen;
};

const byName = (workflow: Blueprint): Record<string, BlueprintNode> =>
  Object.fromEntries(workflow.nodes.map((node) => [node.name, node]));

/** Looks a node up by name, failing with the workflow name when it is missing. */
const node = (workflow: Blueprint, name: string): BlueprintNode => {
  const found = workflow.nodes.find((entry) => entry.name === name);
  if (!found) throw new Error(`${workflow.name} has no node named ${name}`);
  return found;
};

const apifyNodes = (workflow: Blueprint): BlueprintNode[] =>
  workflow.nodes.filter(
    (node) =>
      node.type === 'n8n-nodes-base.httpRequest'
      && JSON.stringify(node.parameters.url ?? '').includes('api.apify.com'),
  );

const queryNames = (node: BlueprintNode): string[] =>
  (node.parameters.queryParameters?.parameters ?? []).map((entry: { name: string }) => entry.name);

/** First Python interpreter on PATH, or undefined when the Python checks must be skipped. */
const PYTHON = ['python3', 'python'].find((candidate) => spawnSync(candidate, ['--version']).status === 0);

/** Runs the example with the token blanked out, so a test can never spend money. */
const runPython = (args: string[]): SpawnSyncReturns<string> =>
  spawnSync(PYTHON as string, args, {
    encoding: 'utf8',
    cwd: EXAMPLES,
    env: { ...process.env, APIFY_TOKEN: '', PYTHONDONTWRITEBYTECODE: '1' },
  });

interface ExampleDocument {
  page_content: string;
  metadata: Record<string, unknown>;
}

interface SearchHit {
  score: number;
  docType?: string;
  title?: string;
  url?: string;
  platform?: string;
  snippet: string;
}

interface DryRunReport {
  documentCount: number;
  byDocType: Record<string, number>;
  run: unknown;
  out: string | null;
  search?: { query: string; hits: SearchHit[] };
  documents: ExampleDocument[];
}

/** Parses the JSON report printed by `--json`, failing with stderr when the run failed. */
const jsonReport = (result: SpawnSyncReturns<string>): DryRunReport => {
  expect(result.status, `the example exited with ${result.status}: ${result.stderr}`).toBe(0);
  return JSON.parse(result.stdout) as DryRunReport;
};

describe('examples stay consistent with the Actor they call', () => {
  it('names the published Actor, its prices and the charge cap', () => {
    const script = read(SCRIPT);
    const readme = read('README.md');

    for (const text of [script, readme]) {
      expect(text).toContain('syncedge_solutions');
      expect(text).toContain('syllabus-resource-aggregator');
      expect(text).toContain('$0.04');
      expect(text).toContain('$0.01');
    }
    expect(script).toContain('syncedge_solutions~syllabus-resource-aggregator');
    expect(script).toContain('maxTotalChargeUsd');
    expect(script).toContain('records/OUTPUT');
    expect(readme).toContain('https://apify.com/syncedge_solutions/syllabus-resource-aggregator');
    expect(readme).toContain('APIFY_TOKEN');
  });

  it('ships no credential and no local-only document link', () => {
    const secretPatterns = [
      /apify_api_[A-Za-z0-9]{10,}/,
      /ghp_[A-Za-z0-9]{20,}/,
      /github_pat_[A-Za-z0-9_]{10,}/,
      /sk-[A-Za-z0-9]{20,}/,
      /-----BEGIN [A-Z ]*PRIVATE KEY/,
    ];
    for (const file of EXAMPLES_FILES) {
      const relative = path.relative(ROOT, file);
      const text = readFileSync(file, 'utf8');
      for (const pattern of secretPatterns) {
        expect(pattern.test(text), `${relative} looks like it contains a real credential`).toBe(false);
      }
      expect(text, `${relative} points at a local-only operator file`).not.toContain('docs/PUBLISHING.md');
      expect(path.basename(file).startsWith('.env'), `${relative} must not be committed`).toBe(false);
    }
    expect(existsSync(path.join(EXAMPLES, '.env'))).toBe(false);

    // The Make recipes must keep the token as a placeholder header, never inline.
    const make = read('make/README.md');
    expect(make).toContain('Authorization: Bearer <APIFY_TOKEN>');
    expect(make).toContain('outputRecordKey=OUTPUT');
  });

  it('resolves every relative link in every example README', () => {
    const docs = EXAMPLES_FILES.filter((file) => file.endsWith('.md'));
    expect(docs.map((file) => path.relative(EXAMPLES, file)).sort()).toEqual([
      'README.md',
      path.join('make', 'README.md'),
      path.join('n8n', 'README.md'),
    ]);

    for (const file of docs) {
      const text = readFileSync(file, 'utf8');
      const links = [...text.matchAll(/\]\(([^)\s]+)\)/g)].map((match) => match[1] as string);
      expect(links.length, `${path.relative(ROOT, file)} links nothing`).toBeGreaterThan(0);

      for (const link of links) {
        if (/^(https?:|mailto:|#)/.test(link)) continue;
        const target = link.split('#')[0] as string;
        expect(
          existsSync(path.resolve(path.dirname(file), target)),
          `${path.relative(ROOT, file)} links a missing file: ${link}`,
        ).toBe(true);
      }
    }
  });

  it('documents the offline modes the tests rely on', () => {
    const readme = read('README.md');
    for (const flag of ['--skill', '--out', '--from-json', '--from-jsonl', '--dry-run', '--search', '--ask', '--max-charge-usd']) {
      expect(readme, `README.md does not document ${flag}`).toContain(flag);
    }
  });
});

describe('n8n blueprints', () => {
  it('every blueprint is an importable workflow with pinned node versions', () => {
    for (const file of BLUEPRINTS) {
      const workflow = blueprint(file);

      expect(workflow.name.length, `${file} needs a workflow name`).toBeGreaterThan(0);
      expect(workflow.nodes.length, `${file} has no nodes`).toBeGreaterThan(0);
      expect(workflow.settings.executionOrder, `${file} must pin the v1 execution order`).toBe('v1');
      expect(workflow.pinData, `${file} must not ship pinned test data`).toEqual({});
      expect(workflow.active, `${file} must import inactive`).toBe(false);

      const ids = workflow.nodes.map((node) => node.id);
      expect(new Set(ids).size, `${file} has duplicate node ids`).toBe(ids.length);
      const names = workflow.nodes.map((node) => node.name);
      expect(new Set(names).size, `${file} has duplicate node names`).toBe(names.length);

      for (const node of workflow.nodes) {
        expect(node.id && node.name && node.type, `${file}: a node is missing id, name or type`).toBeTruthy();
        expect(
          Array.isArray(node.position) && node.position.length === 2,
          `${file}: ${node.name} has no position`,
        ).toBe(true);
        expect(
          node.typeVersion,
          `${file}: ${node.name} uses ${node.type} v${node.typeVersion}, expected v${NODE_VERSIONS[node.type]}`,
        ).toBe(NODE_VERSIONS[node.type]);
        expect(typeof node.parameters, `${file}: ${node.name} has no parameters`).toBe('object');
      }

      for (const [source, spec] of Object.entries(workflow.connections)) {
        expect(names, `${file}: connection from unknown node ${source}`).toContain(source);
        for (const branch of spec.main ?? []) {
          for (const link of branch ?? []) {
            expect(names, `${file}: ${source} links to unknown node ${link.node}`).toContain(link.node);
            expect(link.index, `${file}: ${source} links to an unexpected output index`).toBe(0);
          }
        }
      }
    }
  });

  it('only calls the syllabus Actor, over authenticated HTTP, with a charge cap', () => {
    for (const file of BLUEPRINTS) {
      const workflow = blueprint(file);
      const text = read(path.join('n8n', file));

      const slugs = new Set([...text.matchAll(/syncedge_solutions~[a-z0-9-]+/g)].map((match) => match[0]));
      expect(slugs.size, `${file} calls no SyncEdge Actor`).toBeGreaterThan(0);
      for (const slug of slugs) {
        expect(slug, `${file} calls a different Actor: ${slug}`).toBe(ACTOR_SLUG);
      }

      const calls = apifyNodes(workflow);
      expect(calls.length, `${file} never calls api.apify.com`).toBeGreaterThan(0);

      for (const node of calls) {
        const url = JSON.stringify(node.parameters.url);
        expect(url, `${file}: ${node.name} must use run-sync`).toContain('run-sync');
        expect(node.parameters.authentication, `${file}: ${node.name} sends no credential`).toBe('genericCredentialType');
        expect(node.parameters.genericAuthType, `${file}: ${node.name} must use Header Auth`).toBe('httpHeaderAuth');
        expect(
          node.credentials?.httpHeaderAuth?.name,
          `${file}: ${node.name} must use the "Apify token" credential`,
        ).toBe('Apify token');
        expect(url.includes('token='), `${file}: ${node.name} puts a token in the URL`).toBe(false);

        const query = queryNames(node);
        expect(query, `${file}: ${node.name} must read the OUTPUT record`).toContain('outputRecordKey');
        expect(query, `${file}: ${node.name} must cap what one run can cost`).toContain('maxTotalChargeUsd');
        const outputKey = node.parameters.queryParameters.parameters.find(
          (entry: { name: string }) => entry.name === 'outputRecordKey',
        );
        expect(outputKey.value, `${file}: ${node.name} must ask for the OUTPUT record`).toBe('OUTPUT');
        expect(
          node.parameters.options?.timeout,
          `${file}: ${node.name} must stay inside the 300 s run-sync limit`,
        ).toBeLessThanOrEqual(300000);
      }
    }
  });

  it('every Code node body is valid JavaScript', () => {
    for (const file of BLUEPRINTS) {
      for (const node of blueprint(file).nodes) {
        if (node.type !== 'n8n-nodes-base.code') continue;
        expect(node.parameters.mode, `${file}: ${node.name} runs once per item`).toBe('runOnceForAllItems');
        // n8n evaluates the code as a function body, which is exactly what this compiles.
        expect(
          () => new Function('$input', '$', node.parameters.jsCode),
          `${file}: ${node.name} does not compile`,
        ).not.toThrow();
      }
    }
  });

  it('the digest is a weekly schedule that reads the plan and caps the run', () => {
    const file = 'weekly-syllabus-digest.json';
    const workflow = blueprint(file);
    const nodes = byName(workflow);
    const text = read(path.join('n8n', file));

    const trigger = workflow.nodes.find((node) => node.type === 'n8n-nodes-base.scheduleTrigger');
    expect(trigger, 'the digest must run on a schedule').toBeTruthy();
    const interval = trigger?.parameters.rule.interval[0];
    expect(interval.field).toBe('weeks');
    expect(interval.weeksInterval).toBe(1);
    expect(interval.triggerAtDay, 'the digest runs on Monday').toEqual([1]);
    expect(interval.triggerAtHour).toBe(7);

    const config = nodes.Config;
    expect(config?.type).toBe('n8n-nodes-base.set');
    const fields = (config?.parameters.assignments.assignments ?? []).map((entry: { name: string }) => entry.name);
    for (const field of [
      'actor',
      'skill',
      'goals',
      'level',
      'timeframeWeeks',
      'hoursPerWeek',
      'pricing',
      'platforms',
      'includeTranscripts',
      'maxResultsPerPlatform',
      'maxChargeUsd',
      'notifyFormat',
      'notifyWebhookUrl',
    ]) {
      expect(fields, `the Config node is missing ${field}`).toContain(field);
    }

    const apify = node(workflow, 'Apify syllabus');
    expect(apify.parameters.url, 'the Actor slug lives in the Config node').toContain('{{ $json.actor }}');
    expect(String(apify.parameters.jsonBody), 'the digest builds the Actor input').toContain(
      'includeTranscripts: $json.includeTranscripts === true',
    );
    expect(apify.parameters.queryParameters.parameters[1].value).toContain('$json.maxChargeUsd');

    expect(reachable(workflow, 'Apify syllabus').has('Format digest'), 'the record must reach the formatter').toBe(true);
    expect(reachable(workflow, 'Format digest').has('Notify webhook'), 'the message must be posted').toBe(true);
    expect(node(workflow, 'Has plan').type, 'an empty run must be filtered out').toBe('n8n-nodes-base.filter');

    const notify = node(workflow, 'Notify webhook');
    expect(String(notify.parameters.url), 'the webhook URL is configurable').toContain('$json.notifyWebhookUrl');
    expect(text).toContain('notifyFormat');
    expect(text, 'the message adapts to Slack and Discord').toMatch(/discord/);
    expect(text, 'the digest reports the week-by-week plan').toContain('syllabus.weeks');
    expect(text, 'the digest reports the resource counts').toContain('summary.totalResources');
    expect(text, 'the digest names the Actor it called').toContain(ACTOR_SLUG.replace('~', '/'));
  });

  it('the plan API answers every request and keeps transcripts off by default', () => {
    const file = 'syllabus-plan-api.json';
    const workflow = blueprint(file);
    const nodes = byName(workflow);
    const text = read(path.join('n8n', file));

    const webhook = workflow.nodes.find((node) => node.type === 'n8n-nodes-base.webhook');
    expect(webhook, 'the API must be triggered by a webhook').toBeTruthy();
    expect(webhook?.parameters.httpMethod).toBe('POST');
    expect(webhook?.parameters.path).toBe('syllabus-plan');
    expect(webhook?.parameters.responseMode, 'every request must be answered by a Respond node').toBe('responseNode');
    expect(webhook?.webhookId, 'a stable webhook id keeps the URL after import').toBeTruthy();

    const responders = [...reachable(workflow, 'Webhook')].filter(
      (name) => nodes[name]?.type === 'n8n-nodes-base.respondToWebhook',
    );
    expect(responders.length, 'a request without a skill and a priced request must both answer').toBeGreaterThanOrEqual(2);
    expect(node(workflow, 'Respond 400').parameters.options.responseCode).toBe(400);
    expect(reachable(workflow, 'Respond 400').size, 'the 400 branch must not reach Apify').toBe(1);
    expect(reachable(workflow, 'Compose plan').has('Respond to Webhook'), 'the plan must be answered').toBe(true);

    const apify = node(workflow, 'Apify syllabus');
    expect(String(apify.parameters.jsonBody), 'an open webhook must not buy transcripts by default').toContain(
      'includeTranscripts: $json.body.includeTranscripts === true',
    );
    expect(apify.parameters.options.response.response.neverError, 'an Apify error must not become a bare 500').toBe(true);
    expect(apify.parameters.queryParameters.parameters[1].value, 'a caller cannot uncap the charge').toContain('Math.min');
    expect(text).toContain('INVALID_INPUT');
    expect(text).toContain('ACTOR_FAILED');
    expect(text, 'the plan names the Actor it called').toContain(ACTOR_SLUG.replace('~', '/'));
  });

  it('the docs index the blueprints and document the credential and the cost', () => {
    const readme = readFileSync(path.join(ROOT, 'README.md'), 'utf8');
    const llms = readFileSync(path.join(ROOT, 'llms.txt'), 'utf8');

    expect(readme).toMatch(/^## Examples$/m);

    const files = [
      'examples/README.md',
      'examples/rag_syllabus_builder.py',
      'examples/n8n/weekly-syllabus-digest.json',
      'examples/n8n/syllabus-plan-api.json',
      'examples/n8n/README.md',
      'examples/make/README.md',
    ];
    for (const file of files) {
      expect(readme, `README.md must link ${file}`).toContain(file);
      expect(existsSync(path.join(ROOT, file)), `${file} is linked but missing`).toBe(true);
    }
    for (const file of [
      'examples/README.md',
      'examples/rag_syllabus_builder.py',
      'examples/n8n/weekly-syllabus-digest.json',
      'examples/n8n/syllabus-plan-api.json',
    ]) {
      expect(llms, `llms.txt must mention ${file}`).toContain(file);
    }

    const n8nReadme = read('n8n/README.md');
    for (const needle of [
      'Apify token',
      'Authorization',
      'Bearer <your APIFY_TOKEN>',
      'https://console.apify.com/settings/integrations',
      'outputRecordKey=OUTPUT',
      'maxTotalChargeUsd',
      '$0.04',
      '$0.01',
      '300 seconds',
      '408',
    ]) {
      expect(n8nReadme, `examples/n8n/README.md does not mention ${needle}`).toContain(needle);
    }

    const makeReadme = read('make/README.md');
    for (const needle of [ACTOR_SLUG, 'outputRecordKey=OUTPUT', 'maxTotalChargeUsd', '$0.04', '$0.01']) {
      expect(makeReadme, `examples/make/README.md does not mention ${needle}`).toContain(needle);
    }
  });
});

describe.skipIf(!PYTHON)('rag_syllabus_builder.py', () => {
  it('compiles and imports with the standard library only', () => {
    const compiled = spawnSync(
      PYTHON as string,
      [
        '-c',
        'import py_compile, sys; py_compile.compile(sys.argv[1], cfile=sys.argv[2], doraise=True)',
        path.join(EXAMPLES, SCRIPT),
        path.join(os.tmpdir(), 'syncedge_rag_syllabus_builder.pyc'),
      ],
      { encoding: 'utf8' },
    );
    expect(compiled.status, `py_compile failed: ${compiled.stderr}`).toBe(0);

    const imported = runPython([
      '-c',
      'import sys; sys.path.insert(0, sys.argv[1]); import rag_syllabus_builder as m; '
        + 'print(m.ACTOR_ID, m.DEFAULT_MAX_CHARGE_USD, m.SYLLABUS_PRICE_USD, m.TRANSCRIPT_PRICE_USD)',
      EXAMPLES,
    ]);
    expect(imported.status, `importing the example failed: ${imported.stderr}`).toBe(0);
    expect(imported.stdout.trim()).toBe('syncedge_solutions~syllabus-resource-aggregator 0.1 0.04 0.01');
  });

  it('turns the bundled syllabus into one plan document and one per resource', () => {
    const report = jsonReport(runPython([SCRIPT, '--dry-run', '--json']));

    expect(report.documentCount).toBe(4);
    expect(report.byDocType).toEqual({ syllabus: 1, resource: 3 });
    expect(report.run, 'an offline run must not invent a run').toBeNull();

    const [plan, ...resources] = report.documents;
    expect(plan?.metadata.docType).toBe('syllabus');
    expect(plan?.page_content).toContain('Study plan: Rust programming for beginners');
    expect(plan?.page_content).toContain('## Week 1 - Ownership and borrowing');
    expect(plan?.metadata.timeframeWeeks).toBe(6);

    for (const document of resources) {
      expect(document.metadata.docType).toBe('resource');
      expect(document.metadata.title, 'every resource needs a title').toBeTruthy();
      expect(document.metadata.url, 'every resource needs a URL').toBeTruthy();
      expect(document.metadata.platform).toBeTruthy();
      expect(document.page_content).toContain('Platform:');
    }

    const video = resources.find((document) => document.metadata.platform === 'youtube');
    expect(video?.metadata.hasTranscript).toBe(true);
    expect(video?.page_content, 'the transcript must be searchable text').toContain('borrow checker');
    expect(video?.page_content).toContain('Transcript:');

    const repo = resources.find((document) => document.metadata.platform === 'github');
    expect(repo?.metadata.hasTranscript).toBe(false);
    expect(repo?.metadata.kind).toBe('repository');
  });

  it('searches offline and ranks the video above the plan', () => {
    const report = jsonReport(
      runPython([SCRIPT, '--dry-run', '--search', 'ownership and borrowing', '--json']),
    );
    const hits = report.search?.hits ?? [];

    expect(hits.length).toBeGreaterThanOrEqual(3);
    expect(hits[0]?.title).toBe('Rust Ownership and Borrowing Explained');
    expect(hits[0]?.platform).toBe('youtube');
    expect(hits[0]?.score).toBeGreaterThan(hits[1]?.score ?? 0);
    for (const hit of hits) expect(hit.snippet.length).toBeGreaterThan(20);

    const empty = jsonReport(runPython([SCRIPT, '--dry-run', '--search', 'zzzqqq', '--json']));
    expect(empty.search?.hits).toEqual([]);
  });

  it('round-trips JSONL and re-indexes a saved OUTPUT record', () => {
    const workdir = mkdtempSync(path.join(os.tmpdir(), 'syllabus-rag-'));
    const jsonl = path.join(workdir, 'docs.jsonl');

    const written = jsonReport(runPython([SCRIPT, '--dry-run', '--out', jsonl, '--json']));
    expect(written.out).toBe(jsonl);
    const lines = readFileSync(jsonl, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(4);
    const firstLine = JSON.parse(lines[0] as string) as ExampleDocument;
    expect(firstLine.page_content.length).toBeGreaterThan(0);

    const reloaded = jsonReport(runPython([SCRIPT, '--from-jsonl', jsonl, '--json']));
    expect(reloaded.documentCount).toBe(4);
    expect(reloaded.documents.map((document) => document.metadata.title)).toEqual(
      written.documents.map((document) => document.metadata.title),
    );

    // Save the bundled OUTPUT record the way a user would from the run's key-value store.
    const outputRecord = path.join(workdir, 'OUTPUT.json');
    const dumped = runPython([
      '-c',
      'import json, sys; sys.path.insert(0, sys.argv[1]); import rag_syllabus_builder as m; '
        + 'print(json.dumps(m.FIXTURE_OUTPUT))',
      EXAMPLES,
    ]);
    expect(dumped.status, `dumping the fixture failed: ${dumped.stderr}`).toBe(0);
    writeFileSync(outputRecord, dumped.stdout, 'utf8');

    const fromRecord = jsonReport(runPython([SCRIPT, '--from-json', outputRecord, '--json']));
    expect(fromRecord.documentCount).toBe(4);
    expect(fromRecord.byDocType).toEqual({ syllabus: 1, resource: 3 });
  });

  it('fails loudly instead of hanging when the token or the topic is missing', () => {
    const noArgs = runPython([SCRIPT]);
    expect(noArgs.status).toBe(1);
    expect(noArgs.stderr).toContain('--skill');

    const noToken = runPython([SCRIPT, '--skill', 'Rust programming']);
    expect(noToken.status).toBe(1);
    expect(noToken.stderr).toContain('APIFY_TOKEN');
    expect(noToken.stderr).toContain('console.apify.com/settings/integrations');
    expect(noToken.stdout).toBe('');
  });
});
