/**
 * Teams meetings for the §4 meeting-import flow (third pass).
 *
 * GET /api/m365/meetings                         → recent online meetings
 *     (calendarView, past 14 days, one row per recurring series; listing
 *     needs only calendar read — the tenant granted Calendars.ReadWrite,
 *     there is no narrower Calendars.Read in the grant, which user-facing
 *     consent copy should note).
 * GET /api/m365/meetings?artifacts=required      → the same listing, but
 *     filtered server-side to meetings that actually have a transcript or
 *     recording, each carrying its resolved resources inline. Costs a
 *     bounded Graph fan-out (see meetingArtifacts.ts); the plain listing
 *     above probes nothing and stays the fallback for "show everything".
 * GET /api/m365/meetings?joinWebUrl=…            → resolve one meeting to its
 *     online-meeting id + available transcripts/recordings.
 * GET /api/m365/meetings?meetingId=…&transcriptId=… → the transcript as
 *     speaker-attributed plain text (VTT parsed server-side).
 *
 * All delegated: a transcript resolves only through the signed-in user's
 * own online meetings. Whether that covers meetings they attended without
 * organizing has not been verified against Graph (the probe treats "no
 * match" as its own status, see meetingArtifacts.ts). A denied transcript
 * surfaces M365_FORBIDDEN and the client names the organizer — Teams has no
 * request-access flow for transcripts.
 *
 * The Graph work lives in lib/services/m365/meetingService.ts, shared with
 * the chat tools (lib/services/m365/tools/meetingTools.ts); this file only
 * validates parameters and shapes responses.
 */
import { NextRequest } from 'next/server';

import {
  isValidGraphId,
  m365ErrorResponse,
} from '@/lib/services/m365/graphApi';
import {
  fetchMeetingTranscript,
  listMeetingsWithArtifacts,
  listRecentMeetings,
  resolveMeetingResources,
} from '@/lib/services/m365/meetingService';
import { meetingTranscriptFilename } from '@/lib/services/m365/meetingTranscript';

import {
  badRequestResponse,
  successResponse,
  unauthorizedResponse,
} from '@/lib/utils/server/api/apiResponse';

import { auth } from '@/auth';

/**
 * The probe fan-out (up to 25 meetings x 3 Graph calls) runs inside the
 * request, so the platform default is too tight for the filtered path.
 */
export const maxDuration = 60;

export async function GET(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.id) {
    return unauthorizedResponse();
  }

  const params = req.nextUrl.searchParams;
  const joinWebUrl = params.get('joinWebUrl');
  const meetingId = params.get('meetingId');
  const transcriptId = params.get('transcriptId');
  const artifacts = params.get('artifacts');

  try {
    if (meetingId || transcriptId) {
      if (!isValidGraphId(meetingId) || !isValidGraphId(transcriptId)) {
        return badRequestResponse('Invalid meetingId or transcriptId');
      }
      const subject = params.get('subject') ?? undefined;
      const start = params.get('start') ?? undefined;
      const parsed = await fetchMeetingTranscript(req, {
        meetingId,
        transcriptId,
      });
      if (!parsed.text) {
        return badRequestResponse(
          'Transcript is empty',
          'M365_EMPTY_TRANSCRIPT',
        );
      }
      return successResponse({
        transcript: parsed.text,
        speakers: parsed.speakers,
        fileName: meetingTranscriptFilename(subject, start),
      });
    }

    if (joinWebUrl) {
      const resources = await resolveMeetingResources(req, joinWebUrl);
      if (!resources) {
        return badRequestResponse(
          'No online meeting found for this event',
          'M365_MEETING_NOT_FOUND',
        );
      }
      return successResponse(resources);
    }

    if (artifacts !== null && artifacts !== 'required') {
      return badRequestResponse('artifacts must be "required" when present');
    }

    const now = new Date();
    if (artifacts !== 'required') {
      return successResponse({ meetings: await listRecentMeetings(req, now) });
    }
    return successResponse(await listMeetingsWithArtifacts(req, now));
  } catch (error) {
    return m365ErrorResponse(error);
  }
}
