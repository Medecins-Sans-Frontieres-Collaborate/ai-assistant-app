/**
 * Measures which content filters fire on code-interpreter turns, without
 * being blocked by them.
 *
 * Run against an account whose policy ANNOTATES (the dev accounts do):
 * a filter that would block under a stricter policy then reports
 * `detected: true` and the response still completes, so the same turn can
 * be compared with and without a change to the instructions.
 *
 *   EVAL_AUTH=default PROBE_CASES=cases.json \
 *     npx vitest --run --config ./vitest.config.evals.mts evals/contentFilterProbe.eval.ts
 *
 * Env:
 *   PROBE_CASES   JSON file: [{ "id", "prompt", "attach"?: path, "runs"?: n }]
 *   PROBE_MODEL   deployment name (default gpt-5.6-luna)
 *   PROBE_VARIANTS comma list of `base`, `retry` (default both): `base` is
 *                 the interpreter section alone, `retry` adds the note a
 *                 retried turn gets (filterRetryNote) for PROBE_FILTERS
 *   PROBE_FILTERS comma list of filter labels the `retry` note names
 *                 (default "protected material code (completion)")
 *                 A `name=path` entry is a custom variant: today's section
 *                 followed by the text in that file.
 *   PROBE_OUT     JSONL results file (default evals/results/contentFilterProbe.jsonl)
 *
 * Each line of the results: case, variant, run, the response status, the
 * filters that fired (category and what was judged), how much code ran,
 * how much the tool printed, and the first words of the answer.
 */
import {
  filterRetryNote,
  firedFilters,
} from '@/lib/services/chat/contentFilterVerdict';

import { CODE_INTERPRETER_PROMPT_SECTION } from '@/lib/utils/app/systemPrompt';

import { getEvalClients } from './lib/clients';
import { envList, envString } from './lib/env';

import fs from 'fs';
import { toFile } from 'openai';
import path from 'path';
import { describe, it } from 'vitest';

interface ProbeCase {
  id: string;
  prompt: string;
  attach?: string;
  runs?: number;
}

const VARIANTS: Record<string, string> = {
  base: CODE_INTERPRETER_PROMPT_SECTION,
  retry: `${CODE_INTERPRETER_PROMPT_SECTION}\n${filterRetryNote(
    envList('PROBE_FILTERS', ['protected material code (completion)']),
  )}`,
};

describe('content filter probe', () => {
  it('records which filters fire per case and instruction variant', async () => {
    const casesFile = envString('PROBE_CASES');
    if (!casesFile) throw new Error('Set PROBE_CASES to a JSON file of cases');
    const cases = JSON.parse(fs.readFileSync(casesFile, 'utf8')) as ProbeCase[];
    const model = envString('PROBE_MODEL', 'gpt-5.6-luna') as string;
    const variants = envList('PROBE_VARIANTS', ['base', 'retry']).map(
      (spec) => {
        const [name, file] = spec.split('=');
        if (file) {
          VARIANTS[name] =
            `${CODE_INTERPRETER_PROMPT_SECTION}\n${fs.readFileSync(file, 'utf8')}`;
        }
        if (!VARIANTS[name]) throw new Error(`Unknown variant "${name}"`);
        return name;
      },
    );
    const out = envString(
      'PROBE_OUT',
      'evals/results/contentFilterProbe.jsonl',
    ) as string;
    fs.mkdirSync(path.dirname(out), { recursive: true });
    const client = getEvalClients().azureOpenAI;

    for (const probe of cases) {
      for (const variant of variants) {
        for (let run = 0; run < (probe.runs ?? 1); run++) {
          let fileId: string | undefined;
          const result: Record<string, unknown> = {
            case: probe.id,
            variant,
            run,
            model,
          };
          try {
            if (probe.attach) {
              const uploaded = await client.files.create({
                purpose: 'assistants',
                file: await toFile(
                  fs.createReadStream(probe.attach),
                  path.basename(probe.attach),
                ),
              });
              fileId = uploaded.id;
            }
            const response = await client.responses.create({
              model,
              store: false,
              instructions: VARIANTS[variant],
              input: probe.prompt,
              include: ['code_interpreter_call.outputs'],
              tools: [
                {
                  type: 'code_interpreter',
                  container: {
                    type: 'auto',
                    ...(fileId ? { file_ids: [fileId] } : {}),
                  },
                },
              ],
            });
            const calls = response.output.filter(
              (item) => item.type === 'code_interpreter_call',
            );
            Object.assign(result, {
              status: response.status,
              incomplete: response.incomplete_details?.reason ?? null,
              fired: firedFilters(response),
              codeRuns: calls.length,
              codeChars: calls.reduce(
                (sum, call) => sum + (call.code?.length ?? 0),
                0,
              ),
              printedChars: calls.reduce(
                (sum, call) =>
                  sum +
                  (call.outputs ?? []).reduce(
                    (inner, output) =>
                      inner + ('logs' in output ? output.logs.length : 0),
                    0,
                  ),
                0,
              ),
              answer: response.output_text.slice(0, 200),
              tokens: response.usage?.total_tokens,
            });
          } catch (error) {
            Object.assign(result, {
              status: 'error',
              error: error instanceof Error ? error.message : String(error),
              fired: firedFilters(
                (error as { error?: unknown } | null)?.error ?? error,
              ),
            });
          } finally {
            if (fileId) await client.files.delete(fileId).catch(() => {});
          }
          fs.appendFileSync(out, `${JSON.stringify(result)}\n`);
          console.log(JSON.stringify(result));
        }
      }
    }
  });
});
