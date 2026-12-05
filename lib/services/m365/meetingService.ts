/**
 * Teams meetings read through the signed-in user's delegated access: the
 * calendar listing, the choice of which meetings are worth probing, the
 * resolution of one meeting to its transcripts and recordings, and the
 * transcript text itself.
 *
 * Two callers share these functions so they cannot drift: the picker's
 * route (app/api/m365/meetings/route.ts) and the chat tools
 * (lib/services/m365/tools/meetingTools.ts).
 *
 * Time convention, stated once: every event time is requested from Graph
 * in UTC (`Prefer: outlook.timezone="UTC"`) and Graph answers with naive
 * date-times, so `normalizeEvent` appends the `Z`. Everything downstream
 * compares those ISO strings or their `Date.parse` values.
 */
import { NextRequest } from 'next/server';

import { graphFetch, graphJson } from '@/lib/services/m365/graphApi';
import {
  MEETING_PROBE_SCOPES,
  MEETING_TRANSCRIPT_PROBE_SCOPES,
  joinUrlFilter,
  probeMeetingArtifacts,
} from '@/lib/services/m365/meetingArtifacts';
import {
  type MeetingTranscriptResult,
  parseVttTranscript,
} from '@/lib/services/m365/meetingTranscript';

import type {
  M365FilteredMeetingList,
  M365MeetingArtifact,
  M365MeetingCandidate,
  M365MeetingEntry,
  M365MeetingResources,
} from '@/types/m365';

/** Listing needs only the calendar (the tenant grant has no narrower read). */
export const MEETING_CALENDAR_SCOPES = ['Calendars.ReadWrite'];
/** Resolving a meeting and reading its transcripts and recordings. */
export const MEETING_SCOPES = MEETING_PROBE_SCOPES;
/**
 * What reading one transcript needs: no recording is touched, so the
 * recording scope is left out.
 */
export const MEETING_TRANSCRIPT_SCOPES = MEETING_TRANSCRIPT_PROBE_SCOPES;

/** How far back the picker's listing looks. */
export const MEETING_LOOKBACK_DAYS = 14;
/** Rows a listing returns at most. */
export const MAX_LISTED_MEETINGS = 50;
/**
 * Raw calendarView page size: larger than MAX_LISTED_MEETINGS because the
 * online-meeting filter happens in code, after the fetch.
 */
export const MEETING_EVENT_WINDOW = 200;
/**
 * A meeting that ended moments ago may have no transcript *yet*: Teams
 * publishes minutes after the fact. Inside this window "nothing found"
 * reports as pending rather than absent.
 */
export const TRANSCRIPT_GRACE_MS = 30 * 60_000;

const MS_PER_DAY = 86_400_000;

interface GraphEvent {
  id?: string;
  subject?: string;
  start?: { dateTime?: string; timeZone?: string };
  end?: { dateTime?: string };
  isOnlineMeeting?: boolean;
  isCancelled?: boolean;
  onlineMeeting?: { joinUrl?: string };
  organizer?: { emailAddress?: { name?: string; address?: string } };
  attendees?: { emailAddress?: { name?: string } }[];
}

interface GraphMeetingArtifact {
  id?: string;
  createdDateTime?: string;
}

interface GraphOnlineMeeting {
  id?: string;
  subject?: string;
  startDateTime?: string;
  participants?: {
    organizer?: {
      upn?: string;
      identity?: { user?: { displayName?: string } };
    };
  };
}

/** One calendar occurrence of a Teams meeting. */
export interface MeetingOccurrence {
  entry: M365MeetingEntry;
  /** The occurrence was cancelled. */
  cancelled: boolean;
  /** Attendee display names; empty unless the listing asked for them. */
  attendees: string[];
}

/** The Teams meetings of one calendar window, before any narrowing. */
export interface MeetingEventListing {
  /** Every occurrence with a join URL, in Graph's order. */
  occurrences: MeetingOccurrence[];
  /**
   * The raw window filled its page, so some events in the range were never
   * seen. A silent truncation would read as "nothing there".
   */
  windowTruncated: boolean;
}

/** The meetings worth probing, and how many were set aside. */
export interface FinishedMeetingSelection {
  /** One row per join URL, newest ended occurrence first. */
  candidates: M365MeetingEntry[];
  /** Join URLs with no occurrence that is both live and ended. */
  hiddenCount: number;
}

/** A transcript's text, and whether the fetch stopped at the size cap. */
export interface FetchedMeetingTranscript extends MeetingTranscriptResult {
  /** The VTT body was longer than `maxBytes`; `text` is its beginning. */
  truncated: boolean;
}

/** What Graph knows about one online meeting, for a result header. */
export interface OnlineMeetingDetails {
  subject?: string;
  /** Start of the meeting (of the series, for a recurring one). */
  start?: string;
  organizer?: string;
}

function normalizeEvent(event: GraphEvent): M365MeetingEntry | null {
  const joinWebUrl = event.onlineMeeting?.joinUrl;
  if (!event.id || !joinWebUrl) return null;
  return {
    eventId: event.id,
    subject: event.subject?.trim() || '(no subject)',
    joinWebUrl,
    ...(event.start?.dateTime && { start: `${event.start.dateTime}Z` }),
    ...(event.end?.dateTime && { end: `${event.end.dateTime}Z` }),
    ...(event.organizer?.emailAddress?.name && {
      organizer: event.organizer.emailAddress.name,
    }),
  };
}

function toArtifacts(
  artifacts: GraphMeetingArtifact[] | undefined,
): M365MeetingArtifact[] {
  return (artifacts ?? [])
    .filter((a): a is { id: string; createdDateTime?: string } => !!a.id)
    .map((a) => ({ id: a.id, created: a.createdDateTime }));
}

function organizerOf(meeting: GraphOnlineMeeting): string | undefined {
  return (
    meeting.participants?.organizer?.identity?.user?.displayName ??
    meeting.participants?.organizer?.upn
  );
}

/**
 * Collapses a recurring series into one row. Every occurrence of a
 * recurring Teams meeting carries the same join URL and therefore the same
 * online meeting, and the same transcripts. Without this a daily standup
 * fills the list, and probes the identical meeting once per occurrence.
 * The most recent occurrence represents the group.
 *
 * Both of the picker's listings collapse this way. The filtered view's
 * `hiddenCount` is a count of join URLs, and "Show all meetings (N hidden)"
 * swaps to the plain listing, so the plain listing must count in the same
 * unit, or a calendar full of standups would reveal far more rows than N
 * advertised.
 *
 * @param meetings - Occurrences, in any order.
 * @returns One entry per join URL; `occurrences` is set only when more
 *   than one occurrence collapsed into it.
 */
export function dedupeByJoinWebUrl(
  meetings: M365MeetingEntry[],
): M365MeetingEntry[] {
  const groups = new Map<string, M365MeetingEntry>();
  for (const meeting of meetings) {
    const existing = groups.get(meeting.joinWebUrl);
    if (!existing) {
      groups.set(meeting.joinWebUrl, meeting);
      continue;
    }
    const newer = (meeting.start ?? '') > (existing.start ?? '');
    groups.set(meeting.joinWebUrl, {
      ...(newer ? meeting : existing),
      occurrences: (existing.occurrences ?? 1) + 1,
    });
  }
  // `occurrences` is documented as absent for a single-instance meeting.
  return [...groups.values()];
}

/**
 * Sort comparator: newest start first, meetings without a start last.
 *
 * @param a - One meeting.
 * @param b - Another meeting.
 * @returns Negative when `a` starts later than `b`.
 */
export function byStartDesc(a: M365MeetingEntry, b: M365MeetingEntry): number {
  return (b.start ?? '').localeCompare(a.start ?? '');
}

/**
 * Reads the Teams meetings on the user's calendar in a window.
 *
 * Graph requires explicit start and end, and calendarView supports neither
 * `$filter` on isOnlineMeeting nor a reliable `$orderby`, so the window is
 * fetched plain and filtered in code: an event without a join URL is
 * dropped. One page of MEETING_EVENT_WINDOW events is read.
 *
 * @param req - The incoming request (carries the session for the token).
 * @param window - The range to read; `end` is normally "now".
 * @param options.includeAttendees - Also read attendee names, for matching
 *   a meeting by who was in it.
 * @returns The occurrences and whether the page filled.
 * @throws M365Error when the token cannot be minted or Graph refuses.
 */
export async function fetchMeetingEvents(
  req: NextRequest,
  window: { start: Date; end: Date },
  options: { includeAttendees?: boolean } = {},
): Promise<MeetingEventListing> {
  const path =
    `/me/calendarView?startDateTime=${window.start.toISOString()}&endDateTime=${window.end.toISOString()}` +
    `&$select=id,subject,start,end,isOnlineMeeting,onlineMeeting,organizer,isCancelled${options.includeAttendees ? ',attendees' : ''}` +
    `&$top=${MEETING_EVENT_WINDOW}`;
  const data = await graphJson<{ value?: GraphEvent[] }>(
    req,
    MEETING_CALENDAR_SCOPES,
    path,
    // Graph already defaults event times to UTC; asking explicitly makes
    // the `Z` normalizeEvent appends true by contract rather than by
    // default, which the "has it ended" filter relies on.
    { headers: { Prefer: 'outlook.timezone="UTC"' } },
  );
  const events = data.value ?? [];
  const occurrences: MeetingOccurrence[] = [];
  for (const event of events) {
    const entry = normalizeEvent(event);
    if (!entry) continue;
    occurrences.push({
      entry,
      cancelled: event.isCancelled === true,
      attendees: (event.attendees ?? [])
        .map((attendee) => attendee.emailAddress?.name?.trim() ?? '')
        .filter(Boolean),
    });
  }
  return {
    occurrences,
    windowTruncated: events.length >= MEETING_EVENT_WINDOW,
  };
}

/**
 * Narrows a listing to the meetings that can have a transcript, BEFORE any
 * Graph call is spent on them: a cancelled or still-running meeting can
 * have nothing attached, and a recurring series is one meeting.
 *
 * Both narrowing passes run per OCCURRENCE and before dedupe. Dropping
 * occurrences first is what makes the representative meaningful: pick it
 * first and a series whose latest occurrence is still in progress would
 * take every earlier, transcribed occurrence down with it, even though the
 * probe is keyed on the join URL they all share. For the same reason one
 * cancelled instance never speaks for a whole series.
 *
 * @param occurrences - The listing's occurrences.
 * @param nowMs - The current time; an occurrence ending after it is still
 *   running. An occurrence with no parseable end (all-day or malformed) is
 *   kept: that is not grounds to drop a meeting sight unseen.
 * @returns The candidates, newest first, and the number of join URLs of
 *   which no occurrence survived (each counted once).
 */
export function selectFinishedMeetings(
  occurrences: readonly MeetingOccurrence[],
  nowMs: number,
): FinishedMeetingSelection {
  const finished = occurrences
    .filter((occurrence) => !occurrence.cancelled)
    .map((occurrence) => occurrence.entry)
    .filter((meeting) => {
      const ended = meeting.end ? Date.parse(meeting.end) : NaN;
      return !Number.isFinite(ended) || ended <= nowMs;
    });
  const finishedUrls = new Set(finished.map((meeting) => meeting.joinWebUrl));
  let hiddenCount = 0;
  for (const url of new Set(occurrences.map((o) => o.entry.joinWebUrl))) {
    if (!finishedUrls.has(url)) hiddenCount++;
  }
  return {
    candidates: dedupeByJoinWebUrl(finished).sort(byStartDesc),
    hiddenCount,
  };
}

/**
 * Whether a meeting ended so recently that Teams may still be publishing
 * its transcript.
 *
 * @param meeting - The meeting; one without an end is never "recent".
 * @param nowMs - The current time.
 * @returns True inside TRANSCRIPT_GRACE_MS after the end.
 */
export function endedWithinTranscriptGrace(
  meeting: Pick<M365MeetingEntry, 'end'>,
  nowMs: number,
): boolean {
  return !!meeting.end && nowMs - Date.parse(meeting.end) < TRANSCRIPT_GRACE_MS;
}

/**
 * The picker's plain listing: the Teams meetings of the last
 * MEETING_LOOKBACK_DAYS, one row per recurring series, newest first.
 * Nothing is probed. Cancelled occurrences are kept on purpose: this is
 * the "show everything" view, and the filtered view counts a wholly
 * cancelled series among the rows it hides.
 *
 * @param req - The incoming request.
 * @param now - The end of the window.
 * @returns At most MAX_LISTED_MEETINGS meetings.
 * @throws M365Error when the calendar cannot be read.
 */
export async function listRecentMeetings(
  req: NextRequest,
  now: Date,
): Promise<M365MeetingEntry[]> {
  const { occurrences } = await fetchMeetingEvents(req, lookbackWindow(now));
  return dedupeByJoinWebUrl(occurrences.map((occurrence) => occurrence.entry))
    .sort(byStartDesc)
    .slice(0, MAX_LISTED_MEETINGS);
}

/**
 * The picker's filtered listing: the same window, narrowed to meetings
 * that have a transcript or recording the user can reach, each with its
 * resources inline. Costs a bounded Graph fan-out (meetingArtifacts.ts).
 *
 * `hiddenCount` is what "Show all meetings (N hidden)" promises, so it
 * counts every meeting this view drops for ANY reason, not just the ones a
 * probe proved empty. It counts join URLs (one per recurring series), and
 * the plain listing the toggle reveals is collapsed the same way, so N is
 * exactly the rows the toggle adds, up to MAX_LISTED_MEETINGS on either
 * side.
 *
 * @param req - The incoming request.
 * @param now - The end of the window and the "has it ended" reference.
 * @returns The rows and the counters the picker explains itself with.
 * @throws M365Error when the calendar cannot be read or the probe's token
 *   cannot be minted. A failure on one meeting is an outcome, not a throw.
 */
export async function listMeetingsWithArtifacts(
  req: NextRequest,
  now: Date,
): Promise<M365FilteredMeetingList> {
  const nowMs = now.getTime();
  const { occurrences, windowTruncated } = await fetchMeetingEvents(
    req,
    lookbackWindow(now),
  );
  const selection = selectFinishedMeetings(occurrences, nowMs);
  let hiddenCount = selection.hiddenCount;
  const { outcomes, budgetExhausted, throttled } = await probeMeetingArtifacts(
    req,
    selection.candidates,
  );
  const byEventId = new Map(selection.candidates.map((m) => [m.eventId, m]));

  let unprobedCount = 0;
  const candidates: M365MeetingCandidate[] = [];
  for (const outcome of outcomes) {
    const meeting = byEventId.get(outcome.eventId);
    if (!meeting) continue;
    if (outcome.status === 'available') {
      candidates.push({
        ...meeting,
        availability: 'available',
        resources: outcome.resources,
        ...(outcome.partial && { partial: true }),
      });
    } else if (outcome.status === 'forbidden') {
      // Denied is not empty: keep the row so the modal can name the
      // organizer to ask, which is the only route Teams offers.
      candidates.push({ ...meeting, availability: 'forbidden' });
    } else if (outcome.status === 'unprobed') {
      // Unknown, so not shown, but still a row "Show all" would reveal.
      unprobedCount++;
      hiddenCount++;
    } else if (
      outcome.status === 'none' &&
      endedWithinTranscriptGrace(meeting, nowMs)
    ) {
      // Probed clean and empty, but Teams may still be publishing. Only
      // 'none' earns this: an unresolved meeting has nothing to wait for.
      candidates.push({ ...meeting, availability: 'pending' });
    } else {
      hiddenCount++;
    }
  }

  return {
    meetings: candidates.sort(byStartDesc).slice(0, MAX_LISTED_MEETINGS),
    hiddenCount,
    unprobedCount,
    ...(budgetExhausted && { budgetExhausted: true }),
    ...(throttled && { throttled: true }),
    ...(windowTruncated && { windowTruncated: true }),
  };
}

function lookbackWindow(now: Date): { start: Date; end: Date } {
  return {
    start: new Date(now.getTime() - MEETING_LOOKBACK_DAYS * MS_PER_DAY),
    end: now,
  };
}

/**
 * Resolves a calendar event's join URL to its online meeting and lists the
 * transcripts and recordings attached to it (the picker's lazy resolve).
 *
 * A failed artifact listing is reported as an empty list here: a person is
 * reading the panel and can retry. Code that DECIDES something from the
 * answer must use probeMeetingArtifacts, which tells a denial from "none".
 *
 * @param req - The incoming request.
 * @param joinWebUrl - The Teams join URL from the calendar event.
 * @returns The meeting's resources, or null when no online meeting of the
 *   signed-in user matches the URL.
 * @throws M365Error when the meeting lookup itself fails.
 */
export async function resolveMeetingResources(
  req: NextRequest,
  joinWebUrl: string,
): Promise<M365MeetingResources | null> {
  const data = await graphJson<{ value?: GraphOnlineMeeting[] }>(
    req,
    MEETING_SCOPES,
    joinUrlFilter(joinWebUrl),
  );
  const meeting = data.value?.[0];
  if (!meeting?.id) return null;
  const id = encodeURIComponent(meeting.id);
  const [transcripts, recordings] = await Promise.all([
    graphJson<{ value?: GraphMeetingArtifact[] }>(
      req,
      MEETING_SCOPES,
      `/me/onlineMeetings/${id}/transcripts`,
    ).catch(() => ({ value: [] })),
    graphJson<{ value?: GraphMeetingArtifact[] }>(
      req,
      MEETING_SCOPES,
      `/me/onlineMeetings/${id}/recordings`,
    ).catch(() => ({ value: [] })),
  ]);
  return {
    meetingId: meeting.id,
    organizer: organizerOf(meeting),
    transcripts: toArtifacts(transcripts.value),
    recordings: toArtifacts(recordings.value),
  };
}

/**
 * Reads one online meeting's subject, start and organiser.
 *
 * @param req - The incoming request.
 * @param meetingId - The online-meeting id (already validated as a Graph id).
 * @param scopes - The scopes to mint; defaults to MEETING_TRANSCRIPT_SCOPES.
 * @returns The details Graph has; any of them may be missing.
 * @throws M365Error ('not_found' for an id that is not the user's meeting,
 *   'forbidden' when access is denied).
 */
export async function getOnlineMeetingDetails(
  req: NextRequest,
  meetingId: string,
  scopes: string[] = MEETING_TRANSCRIPT_SCOPES,
): Promise<OnlineMeetingDetails> {
  const meeting = await graphJson<GraphOnlineMeeting>(
    req,
    scopes,
    `/me/onlineMeetings/${encodeURIComponent(meetingId)}?$select=id,subject,startDateTime,participants`,
  );
  const organizer = organizerOf(meeting);
  return {
    ...(meeting.subject?.trim() && { subject: meeting.subject.trim() }),
    ...(meeting.startDateTime && { start: meeting.startDateTime }),
    ...(organizer && { organizer }),
  };
}

/**
 * Lists the transcripts of one online meeting. A recurring series shares
 * one online meeting, so each occurrence that was transcribed adds one.
 *
 * @param req - The incoming request.
 * @param meetingId - The online-meeting id (already validated).
 * @param scopes - The scopes to mint; defaults to MEETING_TRANSCRIPT_SCOPES.
 * @returns The transcripts, most recently created first; ones without a
 *   creation date last.
 * @throws M365Error; unlike resolveMeetingResources a failure is not
 *   turned into an empty list.
 */
export async function listMeetingTranscripts(
  req: NextRequest,
  meetingId: string,
  scopes: string[] = MEETING_TRANSCRIPT_SCOPES,
): Promise<M365MeetingArtifact[]> {
  const data = await graphJson<{ value?: GraphMeetingArtifact[] }>(
    req,
    scopes,
    `/me/onlineMeetings/${encodeURIComponent(meetingId)}/transcripts`,
  );
  return toArtifacts(data.value).sort((a, b) =>
    (b.created ?? '').localeCompare(a.created ?? ''),
  );
}

/**
 * Reads at most `maxBytes` of a response body as UTF-8 text and stops the
 * download there.
 */
async function readTextCapped(
  response: Response,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    return text.length > maxBytes
      ? { text: text.slice(0, maxBytes), truncated: true }
      : { text, truncated: false };
  }
  const decoder = new TextDecoder();
  let text = '';
  let received = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const room = maxBytes - received;
    if (value.byteLength > room) {
      text += decoder.decode(value.subarray(0, room), { stream: true });
      truncated = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
    received += value.byteLength;
    text += decoder.decode(value, { stream: true });
  }
  if (!truncated) return { text: text + decoder.decode(), truncated };
  // The cut can land inside a line (or inside one character): keep whole
  // lines only, so the parser never sees half a cue.
  const lastBreak = text.lastIndexOf('\n');
  return { text: lastBreak === -1 ? '' : text.slice(0, lastBreak), truncated };
}

/**
 * Fetches one transcript and converts it from WebVTT to the app's
 * speaker-attributed text ("Name: text" paragraphs).
 *
 * @param req - The incoming request.
 * @param target - The online-meeting id and transcript id, both already
 *   validated as Graph ids.
 * @param options.maxBytes - Stop downloading after this many bytes of VTT
 *   and parse what arrived; `truncated` then says so. Without it the whole
 *   body is read, however large.
 * @param options.scopes - The scopes to mint; defaults to MEETING_SCOPES.
 * @returns The parsed transcript. An empty `text` means the transcript has
 *   no spoken content; the caller decides how to report that.
 * @throws M365Error when the token cannot be minted or Graph refuses.
 */
export async function fetchMeetingTranscript(
  req: NextRequest,
  target: { meetingId: string; transcriptId: string },
  options: { maxBytes?: number; scopes?: string[] } = {},
): Promise<FetchedMeetingTranscript> {
  const content = await graphFetch(
    req,
    options.scopes ?? MEETING_SCOPES,
    `/me/onlineMeetings/${encodeURIComponent(target.meetingId)}/transcripts/${encodeURIComponent(target.transcriptId)}/content?$format=text/vtt`,
  );
  const { text: vtt, truncated } =
    options.maxBytes === undefined
      ? { text: await content.text(), truncated: false }
      : await readTextCapped(content, options.maxBytes);
  return { ...parseVttTranscript(vtt), truncated };
}
