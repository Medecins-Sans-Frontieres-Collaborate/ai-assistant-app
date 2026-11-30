/** One-off: translate new UI strings into every locale. Deleted after use. */
import { getEvalClients } from './lib/clients';

import fs from 'fs';
import { describe, it } from 'vitest';

const OUT = process.env.TRANSLATE_OUT!;
const MODEL = process.env.TRANSLATE_MODEL ?? 'gpt-5.4';

describe('translate', () => {
  it('writes one JSON object per locale', async () => {
    const en = JSON.parse(fs.readFileSync('messages/en.json', 'utf8'));
    const source = {
      ...Object.fromEntries(
        Object.entries(en.m365.tools.offHint).map(([k, v]) => [
          `offHint.${k}`,
          v,
        ]),
      ),
      readsDefaultNote: en.m365.tools.readsDefaultNote,
      actionAsk: en.toolApprovals.actionAsk,
    };
    const done: Record<string, unknown> = fs.existsSync(OUT)
      ? JSON.parse(fs.readFileSync(OUT, 'utf8'))
      : {};
    const locales = fs
      .readdirSync('messages')
      .filter((f) => f.endsWith('.json') && f !== 'en.json')
      .map((f) => f.slice(0, -5))
      .filter((locale) => !done[locale]);
    const queue = [...locales];
    const worker = async () => {
      for (let locale = queue.shift(); locale; locale = queue.shift()) {
        const existing = JSON.parse(
          fs.readFileSync(`messages/${locale}.json`, 'utf8'),
        );
        const glossary = {
          'Always allow': existing.toolApprovals?.actionApprove,
          Ask: existing.toolApprovals?.policyAsk,
          'tools description': existing.m365?.tools?.trayDescription,
          Enabled: existing.connectors?.enabledLabel,
        };
        const response =
          await getEvalClients().openAICompat.chat.completions.create({
            model: MODEL,
            max_completion_tokens: 3000,
            response_format: { type: 'json_object' },
            messages: [
              {
                role: 'system',
                content:
                  `Translate user-interface strings from English into the language with locale code "${locale}". ` +
                  'Return a JSON object with exactly the same keys. Keep "Microsoft 365" unchanged. Be natural and concise, as short as the English; ' +
                  'match the tone and terminology of the existing translations given. Do not use em dashes or emojis. ' +
                  '"connector tools" is a panel in a chat app; "message box" is the chat input.',
              },
              {
                role: 'user',
                content: JSON.stringify({
                  existingTranslations: glossary,
                  translate: source,
                }),
              },
            ],
          });
        try {
          const parsed = JSON.parse(
            response.choices[0]?.message?.content ?? '{}',
          );
          const value = parsed.translate ?? parsed;
          const ok = Object.keys(source).every(
            (key) => typeof value[key] === 'string' && value[key].trim(),
          );
          if (ok) done[locale] = value;
          else console.log('BAD', locale);
        } catch {
          console.log('UNPARSEABLE', locale);
        }
        fs.writeFileSync(OUT, JSON.stringify(done, null, 1));
      }
    };
    await Promise.all(Array.from({ length: 6 }, worker));
    console.log('DONE', Object.keys(done).length);
  });
});
