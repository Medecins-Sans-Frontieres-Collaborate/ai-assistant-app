import {
  classifyDigestItems,
  digestPriority,
  extractDigestInsights,
  fallbackActionItems,
  heuristicCategory,
  isActionEligible,
  numberedLines,
  reconcileCategory,
  sortByDigestPriority,
} from '@/lib/services/m365/digest/digestClassify';
import { runUtilityJson } from '@/lib/services/m365/tools/mailOrchestration';

import type { DigestItem, DigestItemSignals } from '@/types/m365Digest';

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock(
  '@/lib/services/m365/tools/mailOrchestration',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@/lib/services/m365/tools/mailOrchestration')
    >()),
    runUtilityJson: vi.fn(),
  }),
);

const signals = (
  extra: Partial<DigestItemSignals> = {},
): DigestItemSignals => ({
  unanswered: false,
  mentionsMe: false,
  waitingOnOthers: false,
  broadcast: false,
  invitation: false,
  important: false,
  ageHours: 5,
  ...extra,
});

const item = (id: string, extra: Partial<DigestItem> = {}): DigestItem => ({
  id,
  source: 'mail',
  category: 'fyi',
  title: 'Subject',
  from: 'Ana',
  fromAddress: 'ana@example.org',
  whenIso: '2026-10-30T08:00:00.000Z',
  preview: '',
  reason: '',
  signals: signals(),
  ref: { messageId: id },
  ...extra,
});

describe('heuristicCategory', () => {
  it('files an unanswered direct mail as needsReply, or askedOfMe when it asks for something', () => {
    expect(
      heuristicCategory(
        item('mail:1', {
          signals: signals({ unanswered: true, mentionsMe: true }),
        }),
      ).category,
    ).toBe('needsReply');
    expect(
      heuristicCategory(
        item('mail:2', {
          preview: 'Could you review the attached budget by Friday?',
          signals: signals({ unanswered: true, mentionsMe: true }),
        }),
      ).category,
    ).toBe('askedOfMe');
  });

  it('treats broadcasts and update-shaped subjects as company updates, never needsReply', () => {
    expect(
      heuristicCategory(
        item('mail:3', {
          signals: signals({ broadcast: true, recipients: 40 }),
        }),
      ).category,
    ).toBe('companyUpdates');
    expect(
      heuristicCategory(
        item('mail:4', { title: 'Project Atlas — weekly update' }),
      ).category,
    ).toBe('companyUpdates');
  });

  it('invitations are scheduling and silent threads are waitingOnOthers', () => {
    expect(
      heuristicCategory(
        item('calendar:1', {
          signals: signals({
            invitation: true,
            unanswered: true,
            mentionsMe: true,
          }),
        }),
      ).category,
    ).toBe('scheduling');
    expect(
      heuristicCategory(
        item('mail:5', { signals: signals({ waitingOnOthers: true }) }),
      ).category,
    ).toBe('waitingOnOthers');
  });

  it('automated senders are bulk unless they address the reader', () => {
    expect(
      heuristicCategory(
        item('mail:6', { fromAddress: 'no-reply@tool.example' }),
      ).category,
    ).toBe('bulk');
  });
});

describe('broadcast and answered-thread gating', () => {
  it('a broadcast addressed to the reader among many is a company update, not needsReply', () => {
    const wide = item('bc', {
      title: 'Weekly team update',
      signals: signals({
        unanswered: true,
        mentionsMe: true,
        broadcast: true,
        recipients: 20,
      }),
    });
    expect(heuristicCategory(wide).category).toBe('companyUpdates');
    expect(reconcileCategory(wide, 'needsReply')).toBe('companyUpdates');
    expect(reconcileCategory(wide, 'askedOfMe')).toBe('companyUpdates');
    expect(isActionEligible(wide)).toBe(false);
    expect(fallbackActionItems([wide])).toEqual([]);
  });

  it('request language in an answered thread is FYI, and the model may not call it askedOfMe', () => {
    const answered = item('done', {
      title: 'Could you review the budget?',
      signals: signals({ unanswered: false, mentionsMe: true }),
    });
    expect(heuristicCategory(answered).category).toBe('fyi');
    expect(reconcileCategory(answered, 'askedOfMe')).toBe('fyi');
    expect(reconcileCategory(answered, 'needsReply')).toBe('fyi');
    expect(isActionEligible({ ...answered, category: 'askedOfMe' })).toBe(
      false,
    );
  });

  it('open invitations and unanswered asks are action-eligible', () => {
    expect(
      isActionEligible(
        item('inv', {
          source: 'calendar',
          signals: signals({
            invitation: true,
            unanswered: true,
            mentionsMe: true,
          }),
        }),
      ),
    ).toBe(true);
    expect(
      isActionEligible(
        item('ask', {
          category: 'askedOfMe',
          signals: signals({ unanswered: true }),
        }),
      ),
    ).toBe(true);
  });

  it('priority order keeps an older open ask ahead of newer broadcasts and FYIs', () => {
    const ask = item('ask', {
      whenIso: '2026-10-24T08:00:00.000Z',
      signals: signals({ unanswered: true, mentionsMe: true }),
    });
    const post = item('post', {
      source: 'channel',
      whenIso: '2026-10-30T08:00:00.000Z',
      signals: signals({ broadcast: true }),
    });
    const fyi = item('fyi', { whenIso: '2026-10-30T07:00:00.000Z' });
    const waiting = item('wait', {
      signals: signals({ waitingOnOthers: true }),
    });
    expect(
      sortByDigestPriority([post, fyi, waiting, ask]).map((i) => i.id),
    ).toEqual(['ask', 'wait', 'fyi', 'post']);
    expect(digestPriority(ask)).toBeLessThan(digestPriority(post));
  });
});

describe('reconcileCategory', () => {
  it('overrides a model category that contradicts the signals', () => {
    const direct = item('mail:1', {
      signals: signals({ unanswered: true, mentionsMe: true }),
    });
    // The model may say a direct, unanswered message needs nothing; it is
    // then kept apart from ordinary FYI. No other dismissal is accepted.
    expect(reconcileCategory(direct, 'fyi')).toBe('noReplyNeeded');
    expect(reconcileCategory(direct, 'bulk')).toBe('needsReply');
    expect(reconcileCategory(direct, 'companyUpdates')).toBe('needsReply');
    // The category is derived, never taken from the model.
    expect(reconcileCategory(direct, 'noReplyNeeded')).toBe('needsReply');
    // Only direct and unanswered items land there.
    const answered = item('mail:3', { signals: signals({ mentionsMe: true }) });
    expect(reconcileCategory(answered, 'fyi')).toBe('fyi');
    const wide = item('mail:4', {
      signals: signals({ unanswered: true, mentionsMe: true, broadcast: true }),
    });
    expect(reconcileCategory(wide, 'fyi')).not.toBe('noReplyNeeded');
    expect(reconcileCategory(direct, 'askedOfMe')).toBe('askedOfMe');
    const broadcast = item('mail:2', { signals: signals({ broadcast: true }) });
    expect(reconcileCategory(broadcast, 'needsReply')).toBe('companyUpdates');
    const invite = item('calendar:1', {
      signals: signals({ invitation: true }),
    });
    expect(reconcileCategory(invite, 'fyi')).toBe('scheduling');
  });
});

describe('classifyDigestItems', () => {
  beforeEach(() => vi.mocked(runUtilityJson).mockReset());

  it('uses model categories when they agree with the signals and flags nothing degraded', async () => {
    vi.mocked(runUtilityJson).mockResolvedValue({
      items: [
        {
          id: '1',
          category: 'askedOfMe',
          reason: 'asks for a budget review',
        },
        { id: '2', category: 'needsReply', reason: 'model got creative' },
        { id: '9', category: 'fyi', reason: 'unknown number ignored' },
      ],
    });
    const result = await classifyDigestItems(
      [
        item('mail:1', {
          signals: signals({ unanswered: true, mentionsMe: true }),
        }),
        item('mail:2', { signals: signals({ broadcast: true }) }),
      ],
      'EU',
    );
    expect(result.degraded).toBe(false);
    // The pass runs in the caller's residency region.
    expect(vi.mocked(runUtilityJson).mock.calls[0][0].region).toBe('EU');
    const byId = new Map(result.items.map((entry) => [entry.id, entry]));
    expect(byId.get('mail:1')?.category).toBe('askedOfMe');
    expect(byId.get('mail:1')?.reason).toBe('asks for a budget review');
    // Broadcast cannot become needsReply; the heuristic reason replaces the model's.
    expect(byId.get('mail:2')?.category).toBe('companyUpdates');
    expect(byId.get('mail:2')?.reason).not.toBe('model got creative');
  });

  it('never offers the derived category to the model, and files a dismissed direct message under it', async () => {
    vi.mocked(runUtilityJson).mockResolvedValue({
      items: [
        { id: '1', category: 'fyi', reason: 'a thank-you note' },
        { id: '2', category: 'noReplyNeeded', reason: 'not on offer' },
      ],
    });
    const direct = signals({ unanswered: true, mentionsMe: true });
    const result = await classifyDigestItems(
      [
        item('mail:1', { signals: direct }),
        item('mail:2', { signals: direct }),
      ],
      'EU',
      { timeoutMs: 75_000 },
    );
    const call = vi.mocked(runUtilityJson).mock.calls[0][0];
    expect(JSON.stringify(call)).not.toContain('noReplyNeeded');
    expect(call.timeoutMs).toBe(75_000);
    const byId = new Map(result.items.map((entry) => [entry.id, entry]));
    expect(byId.get('mail:1')?.category).toBe('noReplyNeeded');
    // An answer outside the offered categories is ignored: rules decide.
    expect(byId.get('mail:2')?.category).toBe('needsReply');
    // Judged to need nothing: no task is made of it, even without the model.
    expect(isActionEligible(byId.get('mail:1')!)).toBe(false);
    expect(isActionEligible(byId.get('mail:2')!)).toBe(true);
  });

  it('sends numbered lines without the real ids and maps the numbers back', async () => {
    // A real Graph id is about 150 characters; none may reach the model.
    const longId = (n: number) => `mail:${'A'.repeat(150)}${n}`;
    vi.mocked(runUtilityJson).mockResolvedValue({
      items: [
        { id: '2', category: 'askedOfMe', reason: 'second line' },
        { id: ' #1 ', category: 'askedOfMe', reason: 'padded number' },
        { id: longId(3), category: 'askedOfMe', reason: 'a real id' },
        { id: '0', category: 'askedOfMe', reason: 'below the range' },
        { id: '4', category: 'askedOfMe', reason: 'above the range' },
      ],
    });
    const direct = { signals: signals({ unanswered: true, mentionsMe: true }) };
    const result = await classifyDigestItems(
      [1, 2, 3].map((n) => item(longId(n), direct)),
      'EU',
    );
    const sent = vi.mocked(runUtilityJson).mock.calls[0][0].user;
    expect(sent).not.toContain('AAAA');
    expect(sent.split('\n').map((line) => line.split(' | ')[0])).toEqual([
      '1',
      '2',
      '3',
    ]);
    const reasons = Object.fromEntries(
      result.items.map((entry) => [entry.id, entry.reason]),
    );
    expect(reasons[longId(1)]).toBe('padded number');
    expect(reasons[longId(2)]).toBe('second line');
    expect(reasons[longId(3)]).not.toBe('a real id');
    expect(result.degraded).toBe(false);
  });

  it('reports degraded when the model answers but no id can be matched', async () => {
    vi.mocked(runUtilityJson).mockResolvedValue({
      items: [{ id: 'nothing-we-sent', category: 'fyi', reason: 'lost' }],
    });
    const result = await classifyDigestItems(
      [
        item('mail:1', {
          signals: signals({ unanswered: true, mentionsMe: true }),
        }),
      ],
      'EU',
    );
    expect(result.degraded).toBe(true);
    expect(result.items[0].category).toBe('needsReply');
  });

  it('falls back to heuristics and reports degraded when the model is unavailable', async () => {
    vi.mocked(runUtilityJson).mockResolvedValue(null);
    const result = await classifyDigestItems(
      [
        item('mail:1', {
          signals: signals({ unanswered: true, mentionsMe: true }),
        }),
      ],
      'EU',
    );
    expect(result.degraded).toBe(true);
    expect(result.items[0].category).toBe('needsReply');
  });
});

describe('extractDigestInsights', () => {
  beforeEach(() => vi.mocked(runUtilityJson).mockReset());

  it('drops action items the model invents for broadcasts and dedupes per source', async () => {
    vi.mocked(runUtilityJson).mockResolvedValue({
      themes: [
        {
          title: 'Atlas',
          summary: 'Weekly status',
          category: 'companyUpdates',
          itemIds: ['2', 'nope'],
        },
      ],
      actionItems: [
        {
          title: 'Reply to Ana about the budget',
          sourceItemId: '1',
          askedBy: 'Ana',
          dueHint: 'Friday',
        },
        {
          title: 'Duplicate',
          sourceItemId: '1',
          askedBy: '',
          dueHint: '',
        },
        {
          title: 'Read the newsletter',
          sourceItemId: '2',
          askedBy: '',
          dueHint: '',
        },
      ],
    });
    const result = await extractDigestInsights(
      [
        item('mail:1', {
          category: 'needsReply',
          signals: signals({ unanswered: true, mentionsMe: true }),
        }),
        item('mail:2', {
          category: 'companyUpdates',
          signals: signals({ broadcast: true }),
        }),
      ],
      'EU',
    );
    expect(result.actionItems).toHaveLength(1);
    expect(result.actionItems[0]).toMatchObject({
      sourceItemId: 'mail:1',
      askedBy: 'Ana',
      dueHint: 'Friday',
    });
    expect(result.themes).toEqual([
      expect.objectContaining({
        category: 'companyUpdates',
        itemIds: ['mail:2'],
      }),
    ]);
  });

  it('skips the model entirely when nothing is actionable', async () => {
    const result = await extractDigestInsights(
      [item('mail:1', { category: 'fyi' })],
      'EU',
    );
    expect(runUtilityJson).not.toHaveBeenCalled();
    expect(result).toEqual({ themes: [], actionItems: [], degraded: false });
  });

  it('fallbackActionItems names the asker for each unanswered direct item', () => {
    const actions = fallbackActionItems([
      item('mail:1', {
        signals: signals({ unanswered: true, mentionsMe: true }),
      }),
      item('mail:2', { category: 'fyi' }),
    ]);
    expect(actions).toEqual([
      expect.objectContaining({
        sourceItemId: 'mail:1',
        title: 'Reply to Ana: Subject',
      }),
    ]);
  });
});

describe('numberedLines', () => {
  it('numbers from one and resolves only numbers that are on the page', () => {
    const { text, resolve } = numberedLines(
      [item('mail:a'), item('chat:b', { source: 'chat' })],
      (entry) => ` | category: ${entry.category}`,
    );
    const lines = text.split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0].startsWith('1 | mail | ')).toBe(true);
    expect(lines[1].startsWith('2 | chat | ')).toBe(true);
    expect(lines[1].endsWith(' | category: fyi')).toBe(true);
    expect(text).not.toContain('mail:a');
    expect(resolve('1')).toBe('mail:a');
    expect(resolve(2)).toBe('chat:b');
    expect(resolve('#2')).toBe('chat:b');
    for (const off of ['0', '3', '', 'mail:a', '1.5', '-1', null, undefined]) {
      expect(resolve(off)).toBeNull();
    }
  });
});
