import { NextRequest } from 'next/server';

import { heuristicCategory } from '@/lib/services/m365/digest/digestClassify';
import {
  collectMail,
  createDigestRun,
} from '@/lib/services/m365/digest/digestSources';
import {
  TRIAGE_CLASSIFY_LINES,
  assembleTriage,
  collectJunk,
  renderTriage,
} from '@/lib/services/m365/triage/commsTriage';

import type { DigestItem } from '@/types/m365Digest';

import {
  SYNTHETIC_USER,
  type SyntheticMailbox,
  buildSyntheticMailbox,
  syntheticFolderOf,
} from '@/evals/m365/syntheticMailbox';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/auth', () => ({ auth: vi.fn(), getGraphAccessToken: vi.fn() }));
vi.mock('@/lib/services/m365/graphApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/m365/graphApi')>()),
  mintGraphToken: vi.fn().mockResolvedValue('token'),
}));

const me = {
  id: 'me-id',
  addresses: new Set([SYNTHETIC_USER]),
  displayName: 'Me',
};
let mailbox: SyntheticMailbox;
let urls: string[];

beforeEach(() => {
  mailbox = buildSyntheticMailbox();
  urls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request) => {
      const url = decodeURIComponent(String(input));
      urls.push(url);
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({ value: syntheticFolderOf(mailbox, url) }),
      } as unknown as Response;
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

/** Runs the collectors and the assembly with a rule-based classifier. */
async function triage(
  focus: 'all' | 'respond' | 'suspicious' | 'spam' = 'all',
) {
  const window = { ...mailbox.window, preset: 'custom' as const };
  const nowMs = Date.parse(window.endIso);
  const run = createDigestRun(new NextRequest('http://localhost/x'), [
    'Mail.Read',
  ]);
  const [mail, junk] = await Promise.all([
    collectMail(run, window, me, nowMs),
    collectJunk(run, window, me, nowMs),
  ]);
  const sentToModel: DigestItem[] = [];
  const report = await assembleTriage({
    period: { window, basis: 'stated', shortened: false },
    focus,
    sources: [mail.report, junk.report],
    items: mail.items,
    junk: junk.items,
    userDomain: 'example.org',
    classify: async (items) => {
      sentToModel.push(...items);
      return {
        items: items.map((item) => ({ ...item, ...heuristicCategory(item) })),
        degraded: false,
      };
    },
  });
  return { report, sentToModel };
}

const idsOf = (items: readonly DigestItem[]) =>
  items.map((item) => item.ref.messageId).sort();
const labelled = (label: string) =>
  Object.entries(mailbox.labels)
    .filter(([, value]) => value === label)
    .map(([id]) => id)
    .sort();

describe('triage of a labelled mailbox', () => {
  it('flags exactly the deceptive messages, from the inbox and from junk', async () => {
    const { report } = await triage();
    expect(idsOf(report.suspicious)).toEqual(labelled('suspicious'));
    expect(report.suspicious).toHaveLength(10);
  });

  it('separates plain spam from colleagues filed as junk', async () => {
    const { report } = await triage();
    expect(idsOf(report.spam)).toEqual(labelled('spam'));
    expect(idsOf(report.misfiled)).toEqual(labelled('misfiled'));
  });

  it('never offers a suspicious message as something to answer', async () => {
    const { report, sentToModel } = await triage();
    const suspicious = new Set(labelled('suspicious'));
    for (const item of [...report.items, ...sentToModel]) {
      expect(suspicious.has(item.ref.messageId)).toBe(false);
    }
  });

  it('sends the model only conversations that could need the user', async () => {
    const { sentToModel } = await triage();
    const bulk = new Set([...labelled('bulk'), ...labelled('update')]);
    expect(sentToModel.length).toBeGreaterThan(0);
    expect(sentToModel.length).toBeLessThanOrEqual(TRIAGE_CLASSIFY_LINES);
    expect(sentToModel.filter((item) => bulk.has(item.ref.messageId))).toEqual(
      [],
    );
    // Every unanswered direct question is among them.
    expect(idsOf(sentToModel)).toEqual(
      expect.arrayContaining(labelled('respond')),
    );
  });

  it('lists what needs a reply and leaves out what was answered', async () => {
    const { report } = await triage();
    const respond = idsOf(
      report.items.filter(
        (item) =>
          item.category === 'needsReply' || item.category === 'askedOfMe',
      ),
    );
    expect(respond).toEqual(expect.arrayContaining(labelled('respond')));
    for (const id of labelled('answered')) expect(respond).not.toContain(id);
    expect(
      idsOf(report.items.filter((item) => item.category === 'waitingOnOthers')),
    ).toEqual(labelled('waiting'));
  });

  it.each(['suspicious', 'spam'] as const)(
    'makes no model call when the focus is %s',
    async (focus) => {
      const { sentToModel, report } = await triage(focus);
      expect(sentToModel).toEqual([]);
      expect(renderTriage(report)).not.toContain('Needs your reply');
    },
  );

  it('keeps the result small enough for a chat turn and states the period', async () => {
    const { report } = await triage();
    const text = renderTriage(report);
    // About 1,500 tokens at four characters each.
    expect(text.length).toBeLessThan(6_000);
    // The stand-in classifier is rule-based, so only the heading is fixed
    // here; evals/m365Triage.eval.ts measures the real one.
    expect(text).toMatch(/Needs your reply \(\d+\)/);
    expect(text).toContain('Suspicious (10)');
    expect(text).toContain('Spam in the junk folder (18)');
    expect(text).toContain('Possibly filed as junk by mistake (2');
    expect(text).toContain('Not listed:');
    expect(text).not.toMatch(/\[id:/);
  });

  it('lists direct messages judged to need no reply apart from the uncounted rest', async () => {
    const { report } = await triage();
    const quietBefore = Number(
      /Not listed: (\d+)/.exec(renderTriage(report))![1],
    );
    expect(renderTriage(report)).not.toContain('judged to need no reply');

    // Seven of the items the rules listed are judged courtesy notes: one
    // more than the section shows.
    const judged = report.items
      .filter((item) => item.category === 'needsReply')
      .slice(0, 7);
    expect(judged).toHaveLength(7);
    const ids = new Set(judged.map((item) => item.id));
    const text = renderTriage({
      ...report,
      items: report.items.map((item) =>
        ids.has(item.id) ? { ...item, category: 'noReplyNeeded' } : item,
      ),
    });
    expect(text).toContain('judged to need no reply (7)');
    const section = text
      .split('judged to need no reply (7)')[1]
      .split('\n\n')[0];
    expect(section.match(/^- "/gm)).toHaveLength(6);
    expect(section).toContain('- and 1 more');
    // They are shown, so they are not also counted among the unlisted.
    expect(Number(/Not listed: (\d+)/.exec(text)![1])).toBe(quietBefore);
  });

  it('tells the model when the period was a default', async () => {
    const { report } = await triage();
    const text = renderTriage({
      ...report,
      period: { ...report.period, basis: 'default' },
    });
    expect(text).toContain('No period was given');
  });

  it('reads the junk folder for the same period, capped', async () => {
    await triage();
    const junkUrl = urls.find((url) => url.includes('/junkemail/'));
    expect(junkUrl).toContain(`receivedDateTime ge ${mailbox.window.startIso}`);
    expect(junkUrl).toContain(`receivedDateTime le ${mailbox.window.endIso}`);
  });
});
