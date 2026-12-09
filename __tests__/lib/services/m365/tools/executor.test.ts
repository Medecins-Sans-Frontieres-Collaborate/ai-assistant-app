/**
 * Executor policy: consent-filtered listing (scope probe + cache), unknown
 * tools, budget exhaustion, pre-dispatch args validation, and the
 * never-throw failure mapping (throttling, M365Error kinds). Graph is
 * mocked at the graphApi boundary; catalog data and rendering are real.
 */
import { Session } from 'next-auth';
import { NextRequest } from 'next/server';

import { M365Error } from '@/lib/services/m365/graphApi';
import {
  M365_IMPLEMENTED_TOOL_NAMES,
  classifyToolAvailability,
  createM365ToolExecutor,
} from '@/lib/services/m365/tools/executor';
import { clearScopeProbeCache } from '@/lib/services/m365/tools/scopeProbe';
import {
  M365_TOOL_SCOPES,
  M365_TOOL_SPECS,
} from '@/lib/services/m365/tools/toolCatalog';

import { beforeEach, describe, expect, it, vi } from 'vitest';

const graphJsonMock = vi.hoisted(() => vi.fn());
const graphFetchMock = vi.hoisted(() => vi.fn());
const mintGraphTokenMock = vi.hoisted(() => vi.fn());

vi.mock('@/auth', () => ({ getGraphAccessToken: vi.fn() }));

vi.mock('@/lib/services/m365/graphApi', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/lib/services/m365/graphApi')>();
  return {
    ...actual,
    graphJson: graphJsonMock,
    graphFetch: graphFetchMock,
    mintGraphToken: mintGraphTokenMock,
  };
});

const req = new NextRequest('http://localhost/api/chat');

function makeSession(id: string): Session {
  return { user: { id, mail: 'me@contoso.com' } } as unknown as Session;
}

beforeEach(() => {
  vi.clearAllMocks();
  clearScopeProbeCache();
});

const MEETING_ONLY_SCOPES = [
  'OnlineMeetings.Read',
  'OnlineMeetingTranscript.Read.All',
];
const RECORDING_SCOPE = 'OnlineMeetingRecording.Read.All';
const MEETING_TOOLS = ['meetings_find', 'meetings_transcript'];

describe('catalog and implementations', () => {
  it('has an implementation for every catalog tool', () => {
    // A catalog tool without one is listed to the model and then fails
    // when called (mail_thread_brief and mail_commitments once did).
    const missing = M365_TOOL_SPECS.map((spec) => spec.name).filter(
      (name) => !M365_IMPLEMENTED_TOOL_NAMES.includes(name),
    );
    expect(missing).toEqual([]);
  });

  it('has a catalog entry for every implementation', () => {
    const names = M365_TOOL_SPECS.map((spec) => spec.name);
    const unlisted = M365_IMPLEMENTED_TOOL_NAMES.filter(
      (name) => !names.includes(name),
    );
    expect(unlisted).toEqual([]);
    expect(new Set(names).size).toBe(names.length);
  });

  it('dispatches the two tools that were once left out', async () => {
    const executor = createM365ToolExecutor(req, makeSession('u-1'));
    // An argument error comes from the implementation itself: proof that
    // the call reached one instead of calling undefined.
    const brief = await executor.callTool('mail_thread_brief', {
      conversationId: '   ',
    });
    expect(brief.resultText).toBe(
      'Invalid arguments: conversationId is required and must be a string',
    );
    const commitments = await executor.callTool('mail_commitments', {
      window: 'decade',
    });
    expect(commitments.isError).toBe(true);
    expect(commitments.resultText).toMatch(/^Invalid arguments: /);
    expect(commitments.resultText).not.toMatch(/not a function/);
  });
});

describe('listTools (meeting scopes)', () => {
  it('lists both meeting tools in the opened group when the scopes are granted', async () => {
    mintGraphTokenMock.mockResolvedValue('token');
    const executor = createM365ToolExecutor(req, makeSession('u-meet'), {
      openedGroups: new Set(['meetings']),
    });
    expect((await executor.listTools()).map((tool) => tool.name)).toEqual(
      MEETING_TOOLS,
    );
  });

  it('hides only the meeting tools when the organisation has not consented to their scopes', async () => {
    mintGraphTokenMock.mockImplementation(
      async (_req: unknown, scopes: string[]) => {
        if (scopes.some((scope) => MEETING_ONLY_SCOPES.includes(scope))) {
          throw new M365Error('AADSTS65001', 'consent_missing', 403);
        }
        return 'token';
      },
    );
    const executor = createM365ToolExecutor(req, makeSession('u-no-meet'));
    const names = (await executor.listTools()).map((tool) => tool.name);
    expect(names).toHaveLength(M365_TOOL_SPECS.length - MEETING_TOOLS.length);
    expect(names).not.toContain('meetings_find');
    expect(names).not.toContain('meetings_transcript');
    // The calendar scope is shared with meetings_find and still granted.
    expect(names).toContain('calendar_list_events');
    // A refusal is an answer: the group is not "unchecked".
    expect(await executor.listUncheckedGroups!()).toEqual([]);
  });

  it('keeps every other tool when minting the meeting scopes fails outright', async () => {
    // Not a consent answer: an outage on these scopes alone. It must not
    // empty the listing the way a wholly failed probe does.
    mintGraphTokenMock.mockImplementation(
      async (_req: unknown, scopes: string[]) => {
        if (scopes.some((scope) => MEETING_ONLY_SCOPES.includes(scope))) {
          throw new M365Error('token endpoint down', 'graph_error', 502);
        }
        return 'token';
      },
    );
    const executor = createM365ToolExecutor(req, makeSession('u-flaky'));
    const names = (await executor.listTools()).map((tool) => tool.name);
    expect(names).toHaveLength(M365_TOOL_SPECS.length - MEETING_TOOLS.length);
    expect(names).toContain('mail_search');
    expect(names).toContain('files_read');
    // Nothing is known about the meeting scopes, and the executor says so
    // rather than letting the group read as "not granted".
    expect(await executor.listUncheckedGroups!()).toEqual(['meetings']);
  });

  it('reports no unchecked group when everything is granted or the probe verified nothing', async () => {
    mintGraphTokenMock.mockResolvedValue('token');
    expect(
      await createM365ToolExecutor(req, makeSession('u-all-meet'))
        .listUncheckedGroups!(),
    ).toEqual([]);

    mintGraphTokenMock.mockRejectedValue(
      new M365Error('token endpoint down', 'graph_error', 502),
    );
    const down = createM365ToolExecutor(req, makeSession('u-all-down'));
    expect(await down.listTools()).toEqual([]);
    // Every group is unverified; the opener offers none of them because
    // no tool is usable (groupOpener.test.ts).
    expect((await down.listUncheckedGroups!()).length).toBeGreaterThan(0);
  });

  it('lists both meeting tools when only the recording scope is missing', async () => {
    // The reader without the finder would leave the model no way to get
    // a meeting id: neither tool requires the recording scope.
    mintGraphTokenMock.mockImplementation(
      async (_req: unknown, scopes: string[]) => {
        if (scopes.includes(RECORDING_SCOPE)) {
          throw new M365Error('AADSTS65001', 'consent_missing', 403);
        }
        return 'token';
      },
    );
    const executor = createM365ToolExecutor(req, makeSession('u-no-rec'), {
      openedGroups: new Set(['meetings']),
    });
    expect((await executor.listTools()).map((tool) => tool.name)).toEqual(
      MEETING_TOOLS,
    );
  });

  it('never lists the transcript reader without the tool that finds a meeting', async () => {
    // Whatever single scope is missing, the group is whole or absent.
    for (const [index, missing] of M365_TOOL_SCOPES.entries()) {
      clearScopeProbeCache();
      mintGraphTokenMock.mockImplementation(
        async (_req: unknown, scopes: string[]) => {
          if (scopes.includes(missing)) {
            throw new M365Error('AADSTS65001', 'consent_missing', 403);
          }
          return 'token';
        },
      );
      const executor = createM365ToolExecutor(
        req,
        makeSession(`u-missing-${index}`),
        { openedGroups: new Set(['meetings']) },
      );
      const names = (await executor.listTools()).map((tool) => tool.name);
      expect(
        names.includes('meetings_transcript'),
        `with ${missing} missing`,
      ).toBe(names.includes('meetings_find'));
    }
  });

  it('adds the two transcript scopes to the consent probe, and not the recording scope', () => {
    // No tool requires the recording scope, so the probe does not mint it.
    expect(M365_TOOL_SCOPES).not.toContain(RECORDING_SCOPE);
    for (const scope of MEETING_ONLY_SCOPES) {
      expect(M365_TOOL_SCOPES).toContain(scope);
      const users = M365_TOOL_SPECS.filter((spec) =>
        spec.scopes.includes(scope),
      ).map((spec) => spec.name);
      expect(users.every((name) => MEETING_TOOLS.includes(name))).toBe(true);
    }
  });
});

describe('classifyToolAvailability', () => {
  const spec = (
    name: string,
    scopes: string[],
    needsTool?: string,
  ): (typeof M365_TOOL_SPECS)[number] => ({
    name,
    description: name,
    scopes,
    ...(needsTool && { needsTool }),
    inputSchema: { type: 'object' },
  });
  const specs = [
    spec('mail_search', ['Mail.Read']),
    spec('meetings_find', ['Calendars.ReadWrite', 'Transcripts']),
    spec('meetings_transcript', ['Transcripts'], 'meetings_find'),
    spec('tasks_list', ['Tasks.ReadWrite']),
  ];
  const classify = (granted: string[], unverified: string[] = []) => {
    const result = classifyToolAvailability(specs, {
      granted: new Set(granted),
      unverified: new Set(unverified),
    });
    return {
      available: result.available.map((s) => s.name),
      unchecked: result.uncheckedGroups,
    };
  };

  it('lists a tool only when the tool it cannot do without is listed', () => {
    // The reader's own scope is granted, the finder's calendar is refused.
    expect(classify(['Mail.Read', 'Transcripts'])).toEqual({
      available: ['mail_search'],
      unchecked: [],
    });
    expect(
      classify(['Mail.Read', 'Transcripts', 'Calendars.ReadWrite']).available,
    ).toEqual(['mail_search', 'meetings_find', 'meetings_transcript']);
  });

  it('calls a group unchecked only when nothing it needs was refused', () => {
    // Unverified scope, nothing refused: unchecked.
    expect(
      classify(['Mail.Read', 'Calendars.ReadWrite'], ['Transcripts']),
    ).toEqual({ available: ['mail_search'], unchecked: ['meetings'] });
    // One scope unverified, the other refused: the group is refused.
    expect(classify(['Mail.Read'], ['Transcripts']).unchecked).toEqual([]);
    // Refused outright: not unchecked.
    expect(classify(['Mail.Read']).unchecked).toEqual([]);
  });

  it('does not call a group unchecked while it still has a usable tool', () => {
    const mixed = [
      spec('mail_search', ['Mail.Read']),
      spec('mail_get_thread', ['Mail.ReadBasic']),
    ];
    const result = classifyToolAvailability(mixed, {
      granted: new Set(['Mail.Read']),
      unverified: new Set(['Mail.ReadBasic']),
    });
    expect(result.available.map((s) => s.name)).toEqual(['mail_search']);
    expect(result.uncheckedGroups).toEqual([]);
  });

  it('holds for the real catalog: every needed tool exists', () => {
    const names = M365_TOOL_SPECS.map((s) => s.name);
    for (const { name, needsTool } of M365_TOOL_SPECS) {
      if (needsTool) expect(names, name).toContain(needsTool);
    }
    expect(
      M365_TOOL_SPECS.find((s) => s.name === 'meetings_transcript')!.needsTool,
    ).toBe('meetings_find');
  });
});

describe('listTools (scope probe)', () => {
  it('lists every catalog tool when every scope is granted', async () => {
    mintGraphTokenMock.mockResolvedValue('token');
    const executor = createM365ToolExecutor(req, makeSession('u-all'));
    const tools = await executor.listTools();
    expect(tools).toHaveLength(M365_TOOL_SPECS.length);
    expect(tools[0]).toEqual({
      name: M365_TOOL_SPECS[0].name,
      description: M365_TOOL_SPECS[0].description,
      inputSchema: M365_TOOL_SPECS[0].inputSchema,
    });
  });

  it('lists both rollups in the opened triage group, shared mailbox or not', async () => {
    mintGraphTokenMock.mockResolvedValue('token');
    const executor = createM365ToolExecutor(req, makeSession('u-mail'), {
      openedGroups: new Set(['triage']),
    });
    const names = (await executor.listTools()).map((tool) => tool.name);
    expect(names).toContain('comms_triage');
    expect(names).toContain('mail_digest');
    expect(names).not.toContain('mail_search');
  });

  it('omits chats_search when Chat.Read consent is missing', async () => {
    mintGraphTokenMock.mockImplementation(
      async (_req: unknown, scopes: string[]) => {
        if (scopes.includes('Chat.Read')) {
          throw new M365Error('AADSTS65001', 'consent_missing', 403);
        }
        return 'token';
      },
    );
    const executor = createM365ToolExecutor(req, makeSession('u-partial'));
    const names = (await executor.listTools()).map((tool) => tool.name);
    expect(names).not.toContain('chats_search');
    // chats_search is the only tool that needs Chat.Read alone.
    expect(names).toHaveLength(M365_TOOL_SPECS.length - 1);
    expect(names).toContain('calendar_list_events');
    expect(names).toContain('channel_messages');
  });

  it('probes each distinct scope once and caches across listings', async () => {
    mintGraphTokenMock.mockResolvedValue('token');
    const executor = createM365ToolExecutor(req, makeSession('u-cache'));
    await executor.listTools();
    expect(mintGraphTokenMock).toHaveBeenCalledTimes(M365_TOOL_SCOPES.length);
    await executor.listTools();
    // Cached: the second listing mints nothing.
    expect(mintGraphTokenMock).toHaveBeenCalledTimes(M365_TOOL_SCOPES.length);
  });

  it('returns an empty listing when the probe hard-fails', async () => {
    mintGraphTokenMock.mockRejectedValue(
      new M365Error('No Microsoft 365 session', 'not_connected', 401),
    );
    const executor = createM365ToolExecutor(req, makeSession('u-down'));
    expect(await executor.listTools()).toEqual([]);
  });
});

describe('callTool policy', () => {
  it('rejects unknown tools without touching Graph', async () => {
    const executor = createM365ToolExecutor(req, makeSession('u-1'));
    const result = await executor.callTool('mail_send', {});
    expect(result.isError).toBe(true);
    expect(result.resultText).toContain('Unknown tool');
    expect(graphJsonMock).not.toHaveBeenCalled();
  });

  it('returns the friendly limit message when the budget is exhausted', async () => {
    const consumeBudget = vi.fn().mockResolvedValue(false);
    const executor = createM365ToolExecutor(req, makeSession('u-1'), {
      consumeBudget,
    });
    const result = await executor.callTool('teams_list', {});
    expect(result).toEqual({
      resultText:
        'Daily Microsoft 365 tool limit reached — try again tomorrow.',
      isError: true,
    });
    expect(graphJsonMock).not.toHaveBeenCalled();
  });

  it('fails missing/mistyped args before consuming budget', async () => {
    const consumeBudget = vi.fn().mockResolvedValue(true);
    const executor = createM365ToolExecutor(req, makeSession('u-1'), {
      consumeBudget,
    });

    const missing = await executor.callTool('calendar_list_events', {});
    expect(missing.isError).toBe(true);
    expect(missing.resultText).toContain(
      'Missing required argument: startDate',
    );

    const mistyped = await executor.callTool('calendar_list_events', {
      startDate: '2026-08-03',
      endDate: '2026-08-04',
      maxEvents: 'five',
    });
    expect(mistyped.isError).toBe(true);
    expect(mistyped.resultText).toContain('maxEvents must be a number');

    expect(consumeBudget).not.toHaveBeenCalled();
    expect(graphJsonMock).not.toHaveBeenCalled();
  });

  it('maps Graph throttling to the retry-later message', async () => {
    graphJsonMock.mockRejectedValue(
      new M365Error('Request was throttled. Retry later.', 'graph_error', 502),
    );
    const executor = createM365ToolExecutor(req, makeSession('u-1'));
    const result = await executor.callTool('teams_list', {});
    expect(result.isError).toBe(true);
    expect(result.resultText).toBe(
      'Microsoft 365 is throttling requests — try again in a minute.',
    );

    graphJsonMock.mockRejectedValue(
      new M365Error('Graph request failed (429)', 'graph_error', 502),
    );
    const numeric = await executor.callTool('teams_list', {});
    expect(numeric.resultText).toBe(
      'Microsoft 365 is throttling requests — try again in a minute.',
    );
  });

  it('maps M365Error kinds to readable text and never throws', async () => {
    graphJsonMock.mockRejectedValue(new M365Error('missing', 'not_found', 404));
    const executor = createM365ToolExecutor(req, makeSession('u-1'));
    const notFound = await executor.callTool('teams_list', {});
    expect(notFound.isError).toBe(true);
    expect(notFound.resultText).toBe(
      'The requested Microsoft 365 item was not found.',
    );

    graphJsonMock.mockRejectedValue(new Error('socket hang up'));
    const generic = await executor.callTool('teams_list', {});
    expect(generic.isError).toBe(true);
    expect(generic.resultText).toContain('Microsoft 365 request failed');
  });
});
