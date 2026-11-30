/**
 * Triage accuracy and cost on the invented labelled mailbox
 * (evals/m365/syntheticMailbox.ts). Microsoft Graph is faked; the helper
 * model is real, called with exactly the request the app builds, so the
 * token counts are the app's.
 *
 *   EVAL_AUTH=default TRIAGE_MODELS=gpt-5.6-luna,gpt-5-mini \
 *     npx vitest --run --config ./vitest.config.evals.mts evals/m365Triage.eval.ts
 *
 * Env: TRIAGE_MODELS (comma list), TRIAGE_RUNS (default 1), TRIAGE_OUT
 * (jsonl path, optional).
 */
import { NextRequest } from 'next/server';

import { classifyDigestItems } from '@/lib/services/m365/digest/digestClassify';
import {
  collectMail,
  createDigestRun,
} from '@/lib/services/m365/digest/digestSources';
import {
  TRIAGE_CLASSIFY_OPTIONS,
  assembleTriage,
  collectJunk,
  isOpenForUser,
  renderTriage,
} from '@/lib/services/m365/triage/commsTriage';

import { getEvalClients } from './lib/clients';
import { envList, envNumber, envString } from './lib/env';
import {
  SYNTHETIC_USER,
  buildSyntheticMailbox,
  syntheticFolderOf,
} from './m365/syntheticMailbox';

import fs from 'fs';
import type OpenAI from 'openai';
import { describe, it, vi } from 'vitest';

const usage = { model: '', input: 0, output: 0, calls: 0, ms: 0 };

vi.mock('@/auth', () => ({ auth: vi.fn(), getGraphAccessToken: vi.fn() }));
vi.mock('@/lib/services/m365/graphApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/m365/graphApi')>()),
  mintGraphToken: vi.fn().mockResolvedValue('token'),
}));
// The app's helper-model chain needs a deployed configuration; here the
// same request goes straight to the model under test.
vi.mock(
  '@/lib/services/auxiliary/auxiliaryCompletion',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@/lib/services/auxiliary/auxiliaryCompletion')
    >()),
    getAuxiliaryCompletions: async () => ({
      completeJson: async <T>(call: {
        params: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming;
        accept: (
          response: OpenAI.Chat.Completions.ChatCompletion,
        ) => T | undefined;
      }) => {
        const started = Date.now();
        const response =
          await getEvalClients().openAICompat.chat.completions.create({
            ...call.params,
            model: usage.model,
          });
        usage.ms += Date.now() - started;
        usage.calls += 1;
        usage.input += response.usage?.prompt_tokens ?? 0;
        usage.output += response.usage?.completion_tokens ?? 0;
        if (process.env.TRIAGE_RAW) {
          console.log(
            'RAW',
            usage.model,
            (response.choices[0]?.message?.content ?? '').slice(0, 2600),
          );
        }
        const value = call.accept(response);
        if (value === undefined) throw new Error('helper reply not accepted');
        return { value, source: 'auxiliary', model: usage.model };
      },
    }),
  }),
);

// Everything the triage lists as waiting on the user: a question about
// dates or attendance is filed under scheduling and still shown.
/** The Microsoft Graph host whose calls the synthetic mailbox answers. */
const GRAPH_HOST = 'graph.microsoft.com';

const RESPOND = new Set(['needsReply', 'askedOfMe', 'scheduling']);

describe('triage on a labelled mailbox', () => {
  it('measures what is found and what it costs per helper model', async () => {
    const mailbox = buildSyntheticMailbox();
    const realFetch = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      async (input: string | URL | Request, init?: RequestInit) => {
        const raw = String(input instanceof Request ? input.url : input);
        // Only Graph itself is replaced by the synthetic mailbox; the host
        // is compared exactly, so a URL that merely mentions it is not.
        if (new URL(raw).hostname !== GRAPH_HOST) return realFetch(input, init);
        const url = decodeURIComponent(raw);
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({ value: syntheticFolderOf(mailbox, url) }),
        } as unknown as Response;
      },
    );
    const me = {
      id: 'me',
      addresses: new Set([SYNTHETIC_USER]),
      displayName: 'Me',
    };
    const window = { ...mailbox.window, preset: 'custom' as const };
    const nowMs = Date.parse(window.endIso);
    const out = envString('TRIAGE_OUT');

    for (const model of envList('TRIAGE_MODELS', ['gpt-5.6-luna'])) {
      for (
        let runIndex = 0;
        runIndex < envNumber('TRIAGE_RUNS', 1);
        runIndex++
      ) {
        Object.assign(usage, { model, input: 0, output: 0, calls: 0, ms: 0 });
        const run = createDigestRun(new NextRequest('http://localhost/x'), [
          'Mail.Read',
        ]);
        const [mail, junk] = await Promise.all([
          collectMail(run, window, me, nowMs),
          collectJunk(run, window, me, nowMs),
        ]);
        const report = await assembleTriage({
          period: { window, basis: 'stated', shortened: false },
          focus: 'all',
          sources: [mail.report, junk.report],
          items: mail.items,
          junk: junk.items,
          userDomain: 'example.org',
          classify: (items) =>
            classifyDigestItems(items, 'us' as never, TRIAGE_CLASSIFY_OPTIONS),
        });
        const flagged = new Set(
          report.items
            .filter((item) => RESPOND.has(item.category) && isOpenForUser(item))
            .map((item) => item.ref.messageId),
        );
        const shouldRespond = Object.entries(mailbox.labels)
          .filter(([, label]) => label === 'respond')
          .map(([id]) => id);
        const found = shouldRespond.filter((id) => flagged.has(id)).length;
        const wrong = [...flagged].filter(
          (id) => mailbox.labels[id] !== 'respond',
        );
        if (envString('TRIAGE_DEBUG')) {
          for (const item of report.items) {
            const label = mailbox.labels[item.ref.messageId];
            const listed = RESPOND.has(item.category) && isOpenForUser(item);
            if ((label === 'respond') !== listed && label !== 'waiting') {
              console.log(
                'MISS',
                model,
                label,
                '->',
                item.category,
                '|',
                item.title,
                '|',
                item.reason,
              );
            }
          }
        }
        const text = renderTriage(report);
        const row = {
          model,
          messages:
            mailbox.inbox.length + mailbox.sent.length + mailbox.junk.length,
          degraded: report.degraded,
          respondFound: `${found}/${shouldRespond.length}`,
          respondWrong: wrong.length,
          respondWrongLabels: wrong.map((id) => mailbox.labels[id]),
          suspicious: report.suspicious.length,
          spam: report.spam.length,
          helperCalls: usage.calls,
          helperInputTokens: usage.input,
          helperOutputTokens: usage.output,
          helperSeconds: Math.round(usage.ms / 100) / 10,
          resultChars: text.length,
        };
        console.log('TRIAGE', JSON.stringify(row));
        if (out) fs.appendFileSync(out, `${JSON.stringify(row)}\n`);
      }
    }
    vi.unstubAllGlobals();
  });
});
