import { looksLikeAccountRequest } from '@/lib/utils/shared/m365/accountIntent';

import intentCases from '@/evals/m365/intentCases.json';
import { describe, expect, it } from 'vitest';

describe('looksLikeAccountRequest', () => {
  it.each([
    'Search my inbox for the Q3 budget emails',
    "What's on my calendar tomorrow?",
    'Did Ana ever get back to me about the visas?',
    'When am I free on Thursday afternoon?',
    'Find the deck Sam shared with me last week',
    '¿Qué reuniones tengo mañana?',
    'Montre-moi mes messages non lus',
  ])('matches a request about the user’s own account: %s', (text) => {
    expect(looksLikeAccountRequest(text)).toBe(true);
  });

  it.each([
    'How do I mute a channel in Teams?',
    'How do I set up an automatic reply rule in Outlook?',
    "What's the difference between SharePoint and OneDrive?",
    'Write a Python function that lists a user’s messages with the Microsoft Graph API',
    'Give me a good agenda for a 30 minute project kickoff meeting',
    'What is the difference between cholera and typhoid?',
    '',
  ])(
    'stays quiet for a question that is not about their account: %s',
    (text) => {
      expect(looksLikeAccountRequest(text)).toBe(false);
    },
  );

  it('treats a long paste as content, not a request', () => {
    expect(
      looksLikeAccountRequest(`Summarise my email: ${'word '.repeat(120)}`),
    ).toBe(false);
  });

  // The hint may be wrong in either direction, but not often: the corpus
  // the model is measured on bounds how wrong.
  it('is quiet on most commands that should not use the account and fires on a useful share of those that should', () => {
    const rate = (expect: string) => {
      const cases = intentCases.filter((item) => item.expect === expect);
      return (
        cases.filter((item) => looksLikeAccountRequest(item.prompt)).length /
        cases.length
      );
    };
    expect(rate('none')).toBeLessThanOrEqual(0.15);
    expect(rate('trigger')).toBeGreaterThanOrEqual(0.4);
  });
});
