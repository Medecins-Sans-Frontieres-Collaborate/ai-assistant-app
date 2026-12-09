/**
 * The meeting service shared by the picker's route and the chat tools.
 * The route's own tests (__tests__/app/api/m365-meetings.test.ts) pin the
 * two listings end to end; this file covers what they do not reach: the
 * attendee option, the selection of finished meetings as a pure function,
 * the lazy resolve, the transcript listing order and the size cap on a
 * transcript body.
 *
 * Graph is mocked at the graphApi boundary (graphJson / graphFetch).
 */
import { NextRequest } from 'next/server';

import { M365Error } from '@/lib/services/m365/graphApi';
import {
  MEETING_CALENDAR_SCOPES,
  MEETING_EVENT_WINDOW,
  MEETING_SCOPES,
  MEETING_TRANSCRIPT_SCOPES,
  type MeetingOccurrence,
  TRANSCRIPT_GRACE_MS,
  endedWithinTranscriptGrace,
  fetchMeetingEvents,
  fetchMeetingTranscript,
  getOnlineMeetingDetails,
  listMeetingTranscripts,
  resolveMeetingResources,
  selectFinishedMeetings,
} from '@/lib/services/m365/meetingService';

import {
  SYNTHETIC_COORDINATION_VTT,
  buildSyntheticMeetings,
} from '@/evals/m365/syntheticMeetings';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const graphJsonMock = vi.hoisted(() => vi.fn());
const graphFetchMock = vi.hoisted(() => vi.fn());

vi.mock('@/auth', () => ({ auth: vi.fn(), getGraphAccessToken: vi.fn() }));
vi.mock('@/lib/services/m365/graphApi', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/lib/services/m365/graphApi')>();
  return { ...actual, graphJson: graphJsonMock, graphFetch: graphFetchMock };
});

const req = new NextRequest('http://localhost/api/chat');
const NOW_ISO = '2026-11-27T09:00:00.000Z';
const NOW = Date.parse(NOW_ISO);
const calendar = buildSyntheticMeetings(NOW_ISO);
const coordination = calendar.meetings.find((m) => m.key === 'coordination')!;

function occurrence(
  key: string,
  endOffsetMs: number | null,
  extra: Partial<MeetingOccurrence> = {},
): MeetingOccurrence {
  return {
    entry: {
      eventId: `event-${key}-${endOffsetMs}`,
      subject: `Meeting ${key}`,
      joinWebUrl: `https://teams.microsoft.com/l/meetup-join/${key}`,
      ...(endOffsetMs !== null && {
        start: new Date(NOW + endOffsetMs - 3_600_000).toISOString(),
        end: new Date(NOW + endOffsetMs).toISOString(),
      }),
    },
    cancelled: false,
    attendees: [],
    ...extra,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('fetchMeetingEvents', () => {
  const window = { start: new Date(NOW - 86_400_000), end: new Date(NOW) };

  it('keeps Teams meetings only, with the cancelled flag and UTC times', async () => {
    graphJsonMock.mockResolvedValue({ value: calendar.events });
    const listing = await fetchMeetingEvents(req, window);

    const [, scopes, path, init] = graphJsonMock.mock.calls[0];
    expect(scopes).toEqual(MEETING_CALENDAR_SCOPES);
    expect(path).toContain(
      `startDateTime=${window.start.toISOString()}&endDateTime=${window.end.toISOString()}`,
    );
    expect(path).not.toContain('attendees');
    expect(path).not.toContain('$filter');
    expect(init).toEqual({ headers: { Prefer: 'outlook.timezone="UTC"' } });

    // The lunch has no join URL: it is the one event left out.
    expect(listing.occurrences).toHaveLength(calendar.events.length - 1);
    expect(
      listing.occurrences.some((o) => o.entry.subject.startsWith('Lunch')),
    ).toBe(false);
    const cancelled = listing.occurrences.filter((o) => o.cancelled);
    expect(cancelled.map((o) => o.entry.subject)).toEqual([
      'Logistics workshop',
    ]);
    expect(listing.occurrences[0].entry.start).toMatch(/Z$/);
    expect(listing.occurrences[0].attendees).toContain('Tomasz Brandl');
    expect(listing.windowTruncated).toBe(false);
  });

  it('asks for attendees only when told to', async () => {
    graphJsonMock.mockResolvedValue({ value: [] });
    await fetchMeetingEvents(req, window, { includeAttendees: true });
    expect(graphJsonMock.mock.calls[0][2]).toContain('isCancelled,attendees&');
  });

  it('flags a full page, and only a full page, as truncated', async () => {
    const page = (count: number) => ({
      value: Array.from({ length: count }, (_, i) => ({
        ...calendar.events[0],
        id: `${calendar.events[0].id.slice(0, -4)}${String(i).padStart(4, '0')}`,
      })),
    });
    graphJsonMock.mockResolvedValue(page(MEETING_EVENT_WINDOW - 1));
    expect((await fetchMeetingEvents(req, window)).windowTruncated).toBe(false);
    graphJsonMock.mockResolvedValue(page(MEETING_EVENT_WINDOW));
    expect((await fetchMeetingEvents(req, window)).windowTruncated).toBe(true);
  });
});

describe('selectFinishedMeetings', () => {
  it('drops cancelled and running occurrences, then collapses a series', () => {
    const selection = selectFinishedMeetings(
      [
        occurrence('standup', -3 * 86_400_000),
        occurrence('standup', -2 * 86_400_000),
        // Today's occurrence is still running: the series must survive
        // through its earlier, finished occurrences.
        occurrence('standup', 600_000),
        occurrence('scrapped', -86_400_000, { cancelled: true }),
        occurrence('running', 60_000),
        occurrence('no-end', null),
        occurrence('single', -4 * 86_400_000),
      ],
      NOW,
    );
    expect(selection.candidates.map((m) => m.subject)).toEqual([
      'Meeting standup',
      'Meeting single',
      'Meeting no-end',
    ]);
    expect(selection.candidates[0].occurrences).toBe(2);
    expect(selection.candidates[0].end).toBe(
      new Date(NOW - 2 * 86_400_000).toISOString(),
    );
    // 'scrapped' and 'running': each join URL counted once.
    expect(selection.hiddenCount).toBe(2);
  });

  it('treats a meeting ending exactly now as finished, a millisecond later as running', () => {
    expect(
      selectFinishedMeetings([occurrence('edge', 0)], NOW).candidates,
    ).toHaveLength(1);
    expect(
      selectFinishedMeetings([occurrence('edge', 1)], NOW).candidates,
    ).toHaveLength(0);
  });
});

describe('endedWithinTranscriptGrace', () => {
  it('brackets the grace window', () => {
    const endedAt = (msAgo: number) => ({
      end: new Date(NOW - msAgo).toISOString(),
    });
    expect(
      endedWithinTranscriptGrace(endedAt(TRANSCRIPT_GRACE_MS - 1), NOW),
    ).toBe(true);
    expect(endedWithinTranscriptGrace(endedAt(TRANSCRIPT_GRACE_MS), NOW)).toBe(
      false,
    );
    expect(endedWithinTranscriptGrace({}, NOW)).toBe(false);
  });
});

describe('resolveMeetingResources', () => {
  it('returns null when no online meeting of the user matches', async () => {
    graphJsonMock.mockResolvedValue({ value: [] });
    expect(await resolveMeetingResources(req, coordination.joinUrl)).toBeNull();
    expect(graphJsonMock).toHaveBeenCalledTimes(1);
    expect(graphJsonMock.mock.calls[0][1]).toEqual(MEETING_SCOPES);
  });

  it('lists both artifact kinds and reports a failed listing as empty', async () => {
    graphJsonMock.mockImplementation(async (_req, _scopes, path: string) => {
      if (path.includes('$filter=JoinWebUrl')) {
        return {
          value: [
            {
              id: coordination.onlineMeetingId,
              participants: {
                organizer: {
                  identity: { user: { displayName: 'Ilse Varga' } },
                },
              },
            },
          ],
        };
      }
      if (path.endsWith('/transcripts')) {
        return { value: coordination.transcripts };
      }
      throw new M365Error('denied', 'forbidden', 403);
    });
    const resources = await resolveMeetingResources(req, coordination.joinUrl);
    expect(resources).toEqual({
      meetingId: coordination.onlineMeetingId,
      organizer: 'Ilse Varga',
      transcripts: coordination.transcripts.map((t) => ({
        id: t.id,
        created: t.createdDateTime,
      })),
      recordings: [],
    });
  });
});

describe('listMeetingTranscripts and getOnlineMeetingDetails', () => {
  it('lists newest first with the transcript scopes, undated last', async () => {
    const [newest, oldest] = coordination.transcripts;
    graphJsonMock.mockResolvedValue({
      value: [{ id: 'undated' }, oldest, newest, { createdDateTime: 'no id' }],
    });
    const transcripts = await listMeetingTranscripts(
      req,
      coordination.onlineMeetingId!,
    );
    expect(transcripts.map((t) => t.id)).toEqual([
      newest.id,
      oldest.id,
      'undated',
    ]);
    expect(graphJsonMock.mock.calls[0][1]).toEqual(MEETING_TRANSCRIPT_SCOPES);
  });

  it('does not turn a denial into an empty list', async () => {
    graphJsonMock.mockRejectedValue(new M365Error('denied', 'forbidden', 403));
    await expect(
      listMeetingTranscripts(req, coordination.onlineMeetingId!),
    ).rejects.toMatchObject({ kind: 'forbidden' });
  });

  it('reads subject, start and organiser, falling back to the upn', async () => {
    graphJsonMock.mockResolvedValue({
      id: coordination.onlineMeetingId,
      subject: '  Weekly coordination call ',
      startDateTime: '2026-11-19T08:00:00Z',
      participants: { organizer: { upn: 'ilse.varga@example.org' } },
    });
    expect(
      await getOnlineMeetingDetails(req, coordination.onlineMeetingId!),
    ).toEqual({
      subject: 'Weekly coordination call',
      start: '2026-11-19T08:00:00Z',
      organizer: 'ilse.varga@example.org',
    });
    graphJsonMock.mockResolvedValue({ id: coordination.onlineMeetingId });
    expect(
      await getOnlineMeetingDetails(req, coordination.onlineMeetingId!),
    ).toEqual({});
  });
});

describe('fetchMeetingTranscript', () => {
  const target = {
    meetingId: coordination.onlineMeetingId!,
    transcriptId: coordination.transcripts[0].id,
  };
  const bytes = (text: string) => new TextEncoder().encode(text).byteLength;

  it('parses the whole body when no cap is given', async () => {
    graphFetchMock.mockResolvedValue(new Response(SYNTHETIC_COORDINATION_VTT));
    const transcript = await fetchMeetingTranscript(req, target);
    expect(graphFetchMock.mock.calls[0][2]).toBe(
      `/me/onlineMeetings/${target.meetingId}/transcripts/${target.transcriptId}/content?$format=text/vtt`,
    );
    expect(graphFetchMock.mock.calls[0][1]).toEqual(MEETING_SCOPES);
    expect(transcript.truncated).toBe(false);
    expect(transcript.speakers).toEqual([
      'Ilse Varga',
      'Tomasz Brandl',
      'Nadia Okafor',
      'Renée Lindqvist',
    ]);
    expect(transcript.text).toContain(
      'Tomasz Brandl: Sure. The draft is at ninety two percent',
    );
  });

  it('reads a body of exactly the cap whole, and cuts one byte over', async () => {
    const size = bytes(SYNTHETIC_COORDINATION_VTT);
    graphFetchMock.mockResolvedValue(new Response(SYNTHETIC_COORDINATION_VTT));
    const atCap = await fetchMeetingTranscript(req, target, { maxBytes: size });
    expect(atCap.truncated).toBe(false);
    expect(atCap.text).toContain('same time next week.');

    graphFetchMock.mockResolvedValue(new Response(SYNTHETIC_COORDINATION_VTT));
    const over = await fetchMeetingTranscript(req, target, {
      maxBytes: size - 1,
    });
    expect(over.truncated).toBe(true);
    // The last cue lost its final byte, so it is dropped whole.
    expect(over.text).not.toContain('same time next week');
    expect(over.text).toContain('forward this meeting to all staff.');
  });

  it('stops downloading at the cap and never parses half a line', async () => {
    const cue = (i: number) =>
      `00:00:${String(i).padStart(2, '0')}.000 --> 00:00:${String(i).padStart(2, '0')}.900\n<v Renée Lindqvist>Zeile ${i} mit Umlauten: äöü</v>\n\n`;
    const chunks = ['WEBVTT\n\n', cue(1), cue(2), cue(3), cue(4)].map((part) =>
      new TextEncoder().encode(part),
    );
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled < chunks.length) controller.enqueue(chunks[pulled++]);
        else controller.close();
      },
    });
    // The cap lands inside the second cue's "ä" (a two-byte character).
    const maxBytes =
      chunks[0].byteLength +
      chunks[1].byteLength +
      new TextEncoder().encode(cue(2).split('ä')[0]).byteLength +
      1;
    graphFetchMock.mockResolvedValue(new Response(body));
    const transcript = await fetchMeetingTranscript(req, target, { maxBytes });
    expect(transcript.truncated).toBe(true);
    expect(transcript.text).toBe('Renée Lindqvist: Zeile 1 mit Umlauten: äöü');
    expect(transcript.text).not.toContain('�');
    // Cues 3 and 4 were never pulled off the wire.
    expect(pulled).toBeLessThan(chunks.length);
  });

  it('returns an empty text for a transcript with no cues', async () => {
    graphFetchMock.mockResolvedValue(new Response('WEBVTT\n\n'));
    const transcript = await fetchMeetingTranscript(req, target, {
      maxBytes: 1024,
      scopes: MEETING_TRANSCRIPT_SCOPES,
    });
    expect(transcript).toMatchObject({ text: '', speakers: [], cueCount: 0 });
    expect(graphFetchMock.mock.calls[0][1]).toEqual(MEETING_TRANSCRIPT_SCOPES);
  });
});
