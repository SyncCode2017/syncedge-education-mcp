/**
 * MCP server wiring: exposes two tools over the Apify Actor
 * `syncedge_solutions~syllabus-resource-aggregator`.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import {
  ApifyRequestError,
  compactInput,
  DEFAULT_ACTOR_ID,
  getRun,
  getSyllabusOutput,
  isTerminalStatus,
  runSyllabusActor,
  type ActorRun,
  type ApifyRestConfig,
  type SyllabusOutputRecord,
} from './apify.js';
import { formatRunReport, type ReportOptions } from './report.js';

const SERVER_NAME = 'syncedge-education-mcp';

/**
 * Reported in MCP `serverInfo.version`. Read from package.json so the handshake
 * never drifts from the published release (`../package.json` resolves to the repo
 * root both from `src/` and from `dist/`).
 */
export const SERVER_VERSION: string = (() => {
  try {
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const version = (JSON.parse(raw) as { version?: unknown }).version;
    return typeof version === 'string' ? version : '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

const platforms = ['youtube', 'coursera', 'udemy', 'pdf', 'github', 'docs', 'web'] as const;

const reportOptionsShape = {
  includeMarkdown: z
    .boolean()
    .optional()
    .describe('Append the Actor\'s own Markdown syllabus to the response. Default true.'),
  includeTranscriptText: z
    .boolean()
    .optional()
    .describe('Inline YouTube transcript text in the response. Default false (keeps context small).'),
  transcriptCharsPerVideo: z
    .number()
    .int()
    .min(200)
    .max(8000)
    .optional()
    .describe('Characters of transcript text kept per video when includeTranscriptText is true. Default 1200.'),
  maxResources: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe('How many resources to list in the report. Default 25.'),
};

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

function textResult(text: string): ToolResult {
  return { content: [{ type: 'text', text }] };
}

function errorResult(text: string): ToolResult {
  return { content: [{ type: 'text', text }], isError: true };
}

function toReportOptions(args: ReportOptions): ReportOptions {
  return {
    includeMarkdown: args.includeMarkdown,
    includeTranscriptText: args.includeTranscriptText,
    transcriptCharsPerVideo: args.transcriptCharsPerVideo,
    maxResources: args.maxResources,
  };
}

function failureReport(run: ActorRun, context: string): string {
  const lines = [
    `${context}`,
    `- Run: ${run.id} · status ${run.status}`,
    run.consoleUrl ? `- Logs: ${run.consoleUrl}` : '',
  ].filter(Boolean);
  return lines.join('\n');
}

function describeError(error: unknown): string {
  if (error instanceof ApifyRequestError) return error.message;
  if (error instanceof Error) return error.message;
  return String(error);
}

/** Render a finished run, or explain why no report can be produced yet. */
async function reportForRun(
  config: ApifyRestConfig,
  run: ActorRun,
  options: ReportOptions,
): Promise<ToolResult> {
  if (!isTerminalStatus(run.status)) {
    return textResult(
      failureReport(run, 'The Actor run is still in progress. Call get_syllabus_run again with the same runId.'),
    );
  }
  if (run.status.toUpperCase() !== 'SUCCEEDED') {
    return errorResult(failureReport(run, `The Actor run ended with status ${run.status}.`));
  }

  const output: SyllabusOutputRecord | undefined = await getSyllabusOutput(
    config,
    run.defaultKeyValueStoreId,
  );
  if (!output) {
    return errorResult(
      failureReport(
        run,
        'The run finished but produced no OUTPUT record (it returned zero resources, so nothing was charged).',
      ),
    );
  }
  return textResult(formatRunReport(run, output, options));
}

export function createServer(config: ApifyRestConfig): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  const actorLabel = config.actorId ?? DEFAULT_ACTOR_ID;

  server.registerTool(
    'build_study_syllabus',
    {
      title: 'Build a study syllabus',
      description: [
        `Runs the Apify Actor "${actorLabel}" and returns a goal-ranked, week-by-week study plan`,
        'with real courses, YouTube videos and transcripts, PDF guides, GitHub repositories, and docs.',
        'Send the learning topic in "skill" (for example "Rust programming"). Costs about $0.04 per',
        'syllabus plus $0.01 per extracted YouTube transcript; "maxChargeUsd" caps the spend of a run.',
      ].join(' '),
      inputSchema: {
        skill: z
          .string()
          .min(1)
          .max(200)
          .describe('Topic to learn, e.g. "Rust programming" or "System Design". Required.'),
        goals: z
          .array(z.string())
          .max(12)
          .optional()
          .describe('Concrete outcomes (max 12, 240 chars each) used to rank resources and title weeks.'),
        level: z
          .enum(['beginner', 'intermediate', 'advanced'])
          .optional()
          .describe('Starting experience level. Default "beginner".'),
        timeframeWeeks: z
          .number()
          .int()
          .min(1)
          .max(52)
          .optional()
          .describe('Weeks to spread the syllabus across, 1-52. Default 12.'),
        hoursPerWeek: z
          .number()
          .min(1)
          .max(60)
          .optional()
          .describe('Study hours available per week, 1-60. Default 12.'),
        pricing: z
          .enum(['free', 'paid', 'both'])
          .optional()
          .describe('Filter by pricing: "free" (audit-friendly), "paid", or "both". Default "both".'),
        platforms: z
          .array(z.enum(platforms))
          .optional()
          .describe('Sources to search. Default: all seven platforms.'),
        seedUrls: z
          .array(z.string().url())
          .max(25)
          .optional()
          .describe('Extra public http(s) URLs to extract from directly (max 25). Private and loopback URLs are rejected.'),
        includeTranscripts: z
          .boolean()
          .optional()
          .describe('Download YouTube captions ($0.01 per extracted transcript). Default true.'),
        maxTranscriptChars: z
          .number()
          .int()
          .min(500)
          .max(50000)
          .optional()
          .describe('Characters kept per transcript, 500-50000. Default 8000.'),
        maxResultsPerPlatform: z
          .number()
          .int()
          .min(1)
          .max(15)
          .optional()
          .describe('Maximum resources kept from each platform, 1-15. Default 5.'),
        language: z
          .string()
          .regex(/^[a-zA-Z]{2}(-[a-zA-Z]{2})?$/)
          .optional()
          .describe('ISO 639-1 language code with optional region, e.g. "en", "es", "en-GB". Default "en".'),
        useApifyProxy: z
          .boolean()
          .optional()
          .describe('Route scraping through Apify Proxy when Coursera/Udemy block datacenter IPs. Default false.'),
        maxChargeUsd: z
          .number()
          .min(0.1)
          .max(10)
          .optional()
          .describe('Pay-per-event cap for this run in USD (min 0.1). Default: Actor minimum, $0.10.'),
        maxWaitMinutes: z
          .number()
          .min(0.5)
          .max(15)
          .optional()
          .describe('How long to wait for the run to finish, 0.5-15 minutes. Default 8.'),
        ...reportOptionsShape,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args): Promise<ToolResult> => {
      const input = compactInput({
        skill: args.skill,
        goals: args.goals,
        level: args.level,
        timeframeWeeks: args.timeframeWeeks,
        hoursPerWeek: args.hoursPerWeek,
        pricing: args.pricing,
        platforms: args.platforms,
        seedUrls: args.seedUrls,
        includeTranscripts: args.includeTranscripts,
        maxTranscriptChars: args.maxTranscriptChars,
        maxResultsPerPlatform: args.maxResultsPerPlatform,
        language: args.language,
        useApifyProxy: args.useApifyProxy,
      });

      try {
        const run = await runSyllabusActor(
          { ...config, maxWaitMs: (args.maxWaitMinutes ?? 8) * 60_000 },
          input,
          { maxTotalChargeUsd: args.maxChargeUsd ?? 0.1 },
        );
        return await reportForRun(config, run, toReportOptions(args));
      } catch (error) {
        return errorResult(`Could not build the syllabus: ${describeError(error)}`);
      }
    },
  );

  server.registerTool(
    'get_syllabus_run',
    {
      title: 'Read a syllabus run',
      description: [
        'Reads an existing Apify Actor run of the syllabus aggregator by runId and returns the same',
        'compact report as build_study_syllabus. Use it to poll a run that is still in progress, or to',
        're-read a run without paying for a new one.',
      ].join(' '),
      inputSchema: {
        runId: z.string().min(1).describe('Apify Actor run ID returned by build_study_syllabus.'),
        ...reportOptionsShape,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args): Promise<ToolResult> => {
      try {
        const run = await getRun(config, args.runId);
        return await reportForRun(config, run, toReportOptions(args));
      } catch (error) {
        return errorResult(`Could not read run ${args.runId}: ${describeError(error)}`);
      }
    },
  );

  return server;
}

