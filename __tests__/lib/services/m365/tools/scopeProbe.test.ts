/**
 * The consent probe: which scopes are granted, which were refused, and
 * which could not be verified, and for how long each answer is kept.
 *
 * The point of the third state: a token-endpoint failure on some scopes
 * must not read as "the organisation has not granted them" for the whole
 * cache lifetime. Graph is mocked at mintGraphToken; time is faked so the
 * lifetimes are bracketed exactly.
 */
import { Session } from 'next-auth';
import { NextRequest } from 'next/server';

import { M365Error } from '@/lib/services/m365/graphApi';
import {
  SCOPE_PROBE_RETRY_MS,
  SCOPE_PROBE_TTL_MS,
  clearScopeProbeCache,
  probeScopes,
} from '@/lib/services/m365/tools/scopeProbe';
import { M365_TOOL_SCOPES } from '@/lib/services/m365/tools/toolCatalog';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mintGraphTokenMock = vi.hoisted(() => vi.fn());

vi.mock('@/auth', () => ({ getGraphAccessToken: vi.fn() }));
vi.mock('@/lib/services/m365/graphApi', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/lib/services/m365/graphApi')>();
  return { ...actual, mintGraphToken: mintGraphTokenMock };
});

const req = new NextRequest('http://localhost/api/chat');
const session = (id: string): Session =>
  ({ user: { id } }) as unknown as Session;

const TRANSCRIPT_SCOPE = 'OnlineMeetingTranscript.Read.All';
const MEETING_SCOPE = 'OnlineMeetings.Read';
const CHAT_SCOPE = 'Chat.Read';

/** How each scope answers; any scope not named mints a token. */
function tokenEndpoint(answers: {
  refused?: string[];
  failing?: string[];
}): void {
  mintGraphTokenMock.mockImplementation(
    async (_req: unknown, [scope]: string[]) => {
      if (answers.refused?.includes(scope)) {
        throw new M365Error('AADSTS65001', 'consent_missing', 403);
      }
      if (answers.failing?.includes(scope)) {
        throw new M365Error('token endpoint down', 'graph_error', 502);
      }
      return 'token';
    },
  );
}

const mintedScopes = (): string[] =>
  mintGraphTokenMock.mock.calls.map((call) => (call[1] as string[])[0]);

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-27T09:00:00Z'));
  clearScopeProbeCache();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('probeScopes: three answers', () => {
  it('uses scopes that are really in the catalog', () => {
    for (const scope of [TRANSCRIPT_SCOPE, MEETING_SCOPE, CHAT_SCOPE]) {
      expect(M365_TOOL_SCOPES).toContain(scope);
    }
  });

  it('tells granted, refused and unverified scopes apart', async () => {
    tokenEndpoint({
      refused: [CHAT_SCOPE],
      failing: [TRANSCRIPT_SCOPE, MEETING_SCOPE],
    });
    const result = await probeScopes(req, session('u-three'));

    expect([...result.unverified].sort()).toEqual(
      [MEETING_SCOPE, TRANSCRIPT_SCOPE].sort(),
    );
    // A refusal is an answer: in neither set.
    expect(result.granted.has(CHAT_SCOPE)).toBe(false);
    expect(result.unverified.has(CHAT_SCOPE)).toBe(false);
    expect(result.granted.size).toBe(M365_TOOL_SCOPES.length - 3);
    expect(result.granted.has('Mail.Read')).toBe(true);
  });

  it('mints one single-scope token per catalog scope', async () => {
    tokenEndpoint({});
    await probeScopes(req, session('u-each'));
    expect(mintedScopes().sort()).toEqual([...M365_TOOL_SCOPES].sort());
    for (const call of mintGraphTokenMock.mock.calls) {
      expect(call[1]).toHaveLength(1);
    }
  });

  it('knows nothing, and mints nothing, without a user id', async () => {
    const result = await probeScopes(req, { user: {} } as unknown as Session);
    expect(result.granted.size).toBe(0);
    expect(result.unverified.size).toBe(0);
    expect(mintGraphTokenMock).not.toHaveBeenCalled();
  });

  it('shares one probe between concurrent callers', async () => {
    tokenEndpoint({});
    const [a, b] = await Promise.all([
      probeScopes(req, session('u-twice')),
      probeScopes(req, session('u-twice')),
    ]);
    expect(a).toBe(b);
    expect(mintGraphTokenMock).toHaveBeenCalledTimes(M365_TOOL_SCOPES.length);
  });
});

describe('probeScopes: how long an answer is kept', () => {
  it('keeps consent answers, refusals included, for the full lifetime', async () => {
    tokenEndpoint({ refused: [CHAT_SCOPE] });
    const user = session('u-ttl');
    await probeScopes(req, user);
    const firstProbe = mintGraphTokenMock.mock.calls.length;

    vi.advanceTimersByTime(SCOPE_PROBE_TTL_MS);
    await probeScopes(req, user);
    expect(mintGraphTokenMock).toHaveBeenCalledTimes(firstProbe);

    // One millisecond past the lifetime everything is asked again.
    vi.advanceTimersByTime(1);
    await probeScopes(req, user);
    expect(mintGraphTokenMock).toHaveBeenCalledTimes(firstProbe * 2);
  });

  it('asks again for the unverified scopes alone after the retry delay, and recovers', async () => {
    const user = session('u-flaky');
    tokenEndpoint({ failing: [TRANSCRIPT_SCOPE, MEETING_SCOPE] });
    const first = await probeScopes(req, user);
    expect(first.unverified.size).toBe(2);

    // The token endpoint is healthy again.
    tokenEndpoint({});
    mintGraphTokenMock.mockClear();

    // Just inside the delay: the cached answer, nothing minted.
    vi.advanceTimersByTime(SCOPE_PROBE_RETRY_MS - 1);
    expect((await probeScopes(req, user)).unverified.size).toBe(2);
    expect(mintGraphTokenMock).not.toHaveBeenCalled();

    // At the delay: only the two unknown scopes are minted, and the group
    // is back a minute after the hiccup, not a quarter of an hour.
    vi.advanceTimersByTime(1);
    const recovered = await probeScopes(req, user);
    expect(mintedScopes().sort()).toEqual(
      [MEETING_SCOPE, TRANSCRIPT_SCOPE].sort(),
    );
    expect(recovered.unverified.size).toBe(0);
    expect(recovered.granted.size).toBe(M365_TOOL_SCOPES.length);

    // Settled: no further minting inside the lifetime.
    mintGraphTokenMock.mockClear();
    vi.advanceTimersByTime(SCOPE_PROBE_RETRY_MS * 3);
    await probeScopes(req, user);
    expect(mintGraphTokenMock).not.toHaveBeenCalled();
  });

  it('keeps retrying a scope that stays unverified, without asking for the others', async () => {
    const user = session('u-stuck');
    tokenEndpoint({ failing: [TRANSCRIPT_SCOPE] });
    await probeScopes(req, user);
    mintGraphTokenMock.mockClear();

    for (let retry = 1; retry <= 3; retry++) {
      vi.advanceTimersByTime(SCOPE_PROBE_RETRY_MS);
      const result = await probeScopes(req, user);
      expect(result.unverified.has(TRANSCRIPT_SCOPE)).toBe(true);
      expect(result.granted.has('Mail.Read')).toBe(true);
      expect(mintedScopes()).toEqual(Array(retry).fill(TRANSCRIPT_SCOPE));
    }
  });

  it('turns an unverified scope into a refusal when the retry says consent is missing', async () => {
    const user = session('u-refused-later');
    tokenEndpoint({ failing: [TRANSCRIPT_SCOPE] });
    await probeScopes(req, user);
    tokenEndpoint({ refused: [TRANSCRIPT_SCOPE] });
    vi.advanceTimersByTime(SCOPE_PROBE_RETRY_MS);
    const result = await probeScopes(req, user);
    expect(result.unverified.size).toBe(0);
    expect(result.granted.has(TRANSCRIPT_SCOPE)).toBe(false);
  });

  it('drops a probe that verified nothing after the retry delay and starts over', async () => {
    const user = session('u-down');
    mintGraphTokenMock.mockRejectedValue(
      new M365Error('No Microsoft 365 session', 'not_connected', 401),
    );
    const down = await probeScopes(req, user);
    expect(down.granted.size).toBe(0);
    expect(down.unverified.size).toBe(M365_TOOL_SCOPES.length);

    tokenEndpoint({});
    mintGraphTokenMock.mockClear();
    vi.advanceTimersByTime(SCOPE_PROBE_RETRY_MS - 1);
    await probeScopes(req, user);
    expect(mintGraphTokenMock).not.toHaveBeenCalled();

    vi.advanceTimersByTime(2);
    const back = await probeScopes(req, user);
    expect(back.granted.size).toBe(M365_TOOL_SCOPES.length);
    expect(mintGraphTokenMock).toHaveBeenCalledTimes(M365_TOOL_SCOPES.length);
  });
});
