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
    .describe(
      'Append the Actor\'s own Markdown syllabus to the response. Default true; set false for a shorter answer.',
    ),
  includeTranscriptText: z
    .boolean()
    .optional()
    .describe(
      'Inline YouTube transcript text in the response. Default false to keep the context window small; expect about transcriptCharsPerVideo characters per video when true.',
    ),
  transcriptCharsPerVideo: z
    .number()
    .int()
    .min(200)
    .max(8000)
    .optional()
    .describe(
      'Characters of transcript text kept per video when includeTranscriptText is true, integer 200-8000. Default 1200.',
    ),
  maxResources: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe(
      'How many resources to list in the report, integer 1-100. Default 25; the full list always stays in the run\'s OUTPUT record.',
    ),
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
        'Builds a week-by-week study syllabus for a learning topic and returns it as a compact Markdown report:',
        'weekly themes, daily tasks with estimated minutes, and ranked real resources (courses, YouTube videos with',
        'timestamped transcripts, PDF guides, GitHub repositories, official docs).',
        'Use it when the user asks for a learning path, study plan, curriculum, roadmap, or curated list of resources',
        'on a topic. Do not use it for a single lookup, a definition, or a homework answer, and do not use it to',
        're-read a plan you already generated - call get_syllabus_run with the runId instead.',
        `Side effects and cost: each call starts a new paid run of the Apify Actor "${actorLabel}" on the account`,
        'behind the APIFY_TOKEN environment variable (a token is required, and the call fails with a clear message',
        'when it is missing). Billing is pay-per-event, about $0.04 per syllabus plus $0.01 per extracted YouTube',
        'transcript, hard-capped per run by maxChargeUsd (default $0.10). Nothing is written to local disk.',
        'A run usually takes 30-120 seconds; maxWaitMinutes bounds the wait. If the run is still going when the wait',
        'ends, the result carries a runId and no plan - poll it with get_syllabus_run. A run that finds no resources',
        'produces no OUTPUT record and is not charged.',
      ].join(' '),
      inputSchema: {
        skill: z
          .string()
          .min(1)
          .max(200)
          .describe(
            'Topic to learn, 1-200 characters, e.g. "Rust programming" or "System Design". Required; it drives the search queries and the syllabus title.',
          ),
        goals: z
          .array(z.string())
          .max(12)
          .optional()
          .describe(
            'Concrete outcomes the learner wants (max 12, 240 characters each). Each goal titles a week and re-ranks the resources; omit it for a generic plan.',
          ),
        level: z
          .enum(['beginner', 'intermediate', 'advanced'])
          .optional()
          .describe('Starting experience level: "beginner", "intermediate", or "advanced". Default "beginner".'),
        timeframeWeeks: z
          .number()
          .int()
          .min(1)
          .max(52)
          .optional()
          .describe('Weeks to spread the syllabus across, integer 1-52. Default 12; read it together with hoursPerWeek to get the daily minute targets.'),
        hoursPerWeek: z
          .number()
          .min(1)
          .max(60)
          .optional()
          .describe('Study hours the learner has per week, 1-60. Default 12; it divides timeframeWeeks into per-day tasks.'),
        pricing: z
          .enum(['free', 'paid', 'both'])
          .optional()
          .describe('Pricing filter: "free" keeps only free or audit-friendly resources, "paid" keeps only paid ones, "both" keeps everything. Default "both".'),
        platforms: z
          .array(z.enum(platforms))
          .optional()
          .describe(
            'Which sources to search: any subset of "youtube", "coursera", "udemy", "pdf", "github", "docs", "web". Default all seven; fewer platforms finish faster and cost less.',
          ),
        seedUrls: z
          .array(z.string().url())
          .max(25)
          .optional()
          .describe(
            'Up to 25 extra public http(s) URLs to extract from directly instead of searching, e.g. a syllabus page the learner already has. Private and loopback URLs are rejected.',
          ),
        includeTranscripts: z
          .boolean()
          .optional()
          .describe(
            'Download YouTube captions for the videos found. Default true; each extracted transcript adds about $0.01, so set false to keep a run at roughly $0.04.',
          ),
        maxTranscriptChars: z
          .number()
          .int()
          .min(500)
          .max(50000)
          .optional()
          .describe('Characters kept per transcript when includeTranscripts is true, integer 500-50000. Default 8000; lower it to protect the context window.'),
        maxResultsPerPlatform: z
          .number()
          .int()
          .min(1)
          .max(15)
          .optional()
          .describe('Maximum resources kept from each platform, integer 1-15. Default 5; higher values lengthen the run and can raise the charge.'),
        language: z
          .string()
          .regex(/^[a-zA-Z]{2}(-[a-zA-Z]{2})?$/)
          .optional()
          .describe('ISO 639-1 language code with optional region for results and transcripts, e.g. "en", "es", "en-GB". Default "en".'),
        useApifyProxy: z
          .boolean()
          .optional()
          .describe('Set true to route Coursera and Udemy scraping through Apify Proxy when those sites block datacenter IPs (adds proxy cost). Default false.'),
        maxChargeUsd: z
          .number()
          .min(0.1)
          .max(10)
          .optional()
          .describe(
            'Hard pay-per-event cap for this run in USD, 0.1-10. Default 0.10, which covers one syllabus ($0.04) plus about six transcripts; raise it when you raise maxResultsPerPlatform or keep transcripts on.',
          ),
        maxWaitMinutes: z
          .number()
          .min(0.5)
          .max(15)
          .optional()
          .describe('How long to wait for the run to finish before returning a runId to poll, 0.5-15 minutes. Default 8.'),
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
        'Reads one existing syllabus run by runId and returns the same compact Markdown report as',
        'build_study_syllabus: run metrics, weekly plan, ranked resources, warnings, and the optional Markdown syllabus.',
        'Use it to poll a run that build_study_syllabus left in progress, or to re-read a syllabus that was already',
        'generated. Do not use it to plan a new topic and do not call build_study_syllabus again for a topic you',
        'already paid for - this tool never starts a run and never charges.',
        'Side effects: read-only. It only fetches the run status and the run\'s OUTPUT record from the Apify API using',
        'the APIFY_TOKEN environment variable, so it is safe to call repeatedly. While the run is still RUNNING the',
        'result says so - call again with the same runId. A finished run with no OUTPUT record produced nothing and',
        'was not charged.',
      ].join(' '),
      inputSchema: {
        runId: z
          .string()
          .min(1)
          .describe(
            'Apify Actor run ID returned by build_study_syllabus, or taken from an Apify Console run URL. Reuse the same value while polling a run that is still in progress.',
          ),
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

