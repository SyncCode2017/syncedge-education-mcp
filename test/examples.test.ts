/**
 * Guards for `examples/`: the RAG builder must keep turning a syllabus into
 * documents and answering offline, and its README must keep matching the script.
 *
 * Reads the repo from disk; the Python checks only touch bundled fixtures, so no
 * Apify call and no network access ever happens here.
 */

import { describe, expect, it } from 'vitest';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXAMPLES = path.join(ROOT, 'examples');
const SCRIPT = 'rag_syllabus_builder.py';

const read = (file: string): string => readFileSync(path.join(EXAMPLES, file), 'utf8');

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
    const secretPatterns = [/apify_api_[A-Za-z0-9]{10,}/, /ghp_[A-Za-z0-9]{20,}/, /sk-[A-Za-z0-9]{20,}/];
    for (const file of ['README.md', SCRIPT]) {
      const text = read(file);
      for (const pattern of secretPatterns) {
        expect(pattern.test(text), `${file} looks like it contains a real credential`).toBe(false);
      }
      expect(text, `${file} points at a local-only operator file`).not.toContain('docs/PUBLISHING.md');
    }
  });

  it('resolves every relative link in the example README', () => {
    const readme = read('README.md');
    const links = [...readme.matchAll(/\]\(([^)\s]+)\)/g)].map((match) => match[1] as string);
    expect(links.length).toBeGreaterThan(0);

    for (const link of links) {
      if (/^(https?:|mailto:|#)/.test(link)) continue;
      const target = link.split('#')[0] as string;
      expect(existsSync(path.resolve(EXAMPLES, target)), `${link} does not exist`).toBe(true);
    }
  });

  it('documents the offline modes the tests rely on', () => {
    const readme = read('README.md');
    for (const flag of ['--skill', '--out', '--from-json', '--from-jsonl', '--dry-run', '--search', '--ask', '--max-charge-usd']) {
      expect(readme, `README.md does not document ${flag}`).toContain(flag);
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
