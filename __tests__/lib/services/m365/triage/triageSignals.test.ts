import {
  type SuspicionFacts,
  WEAK_SIGNS_NEEDED,
  isSuspicious,
  suspicionReasons,
  suspicionSigns,
} from '@/lib/services/m365/triage/triageSignals';

import { describe, expect, it } from 'vitest';

const USER_DOMAIN = 'example.org';

function facts(overrides: Partial<SuspicionFacts> = {}): SuspicionFacts {
  return {
    fromName: 'Ana Ruiz',
    fromAddress: 'ana@partner.net',
    subject: 'Notes from Tuesday',
    preview: 'Here are the notes we discussed.',
    inJunk: false,
    ...overrides,
  };
}

const kinds = (overrides: Partial<SuspicionFacts>) =>
  suspicionSigns(facts(overrides), USER_DOMAIN).map((sign) => sign.kind);

describe('suspicionSigns', () => {
  it('finds nothing on ordinary external and internal mail', () => {
    expect(kinds({})).toEqual([]);
    expect(kinds({ fromAddress: 'sam@example.org' })).toEqual([]);
  });

  it('flags a domain that imitates the user own, at the edit limit and not past it', () => {
    expect(kinds({ fromAddress: 'it@examp1e.org' })).toEqual(['lookalike']);
    expect(kinds({ fromAddress: 'it@exampel-x.org' })).toEqual([]);
    expect(kinds({ fromAddress: 'it@xn--exmple-cua.org' })).toEqual([
      'lookalike',
    ]);
  });

  it('flags a display name that shows a different address', () => {
    expect(
      kinds({ fromName: 'director@example.org', fromAddress: 'x@mailer.biz' }),
    ).toEqual(['nameSpoof']);
    // The same organisation writing from a subdomain is not a spoof.
    expect(
      kinds({
        fromName: 'news@partner.net',
        fromAddress: 'n@mail.partner.net',
      }),
    ).toEqual([]);
  });

  it('treats a different reply-to as weak, and a related one as nothing', () => {
    expect(kinds({ replyToAddress: 'x@elsewhere.com' })).toEqual(['replyTo']);
    expect(kinds({ replyToAddress: 'x@reply.partner.net' })).toEqual([]);
  });

  it.each([
    ['Please verify your account today', 'credentials'],
    ['Your password expires in 24 hours', 'credentials'],
    ['Votre compte sera suspendu', 'credentials'],
    ['Verifique su cuenta', 'credentials'],
    ['I need you to buy gift cards', 'payment'],
    ['Please note our new bank details', 'payment'],
    ['Paiement urgent', 'payment'],
  ])('reads "%s" as %s wording', (subject, kind) => {
    expect(kinds({ subject })).toEqual([kind]);
  });

  it('does not read ordinary finance and account talk as pressure', () => {
    for (const subject of [
      'Invoice 2231 attached',
      'Your account manager changed',
      'Bank holiday schedule',
      'Password policy reminder',
    ]) {
      expect(kinds({ subject })).toEqual([]);
    }
  });
});

describe('isSuspicious', () => {
  it('needs one strong sign, or the stated number of weak ones', () => {
    expect(WEAK_SIGNS_NEEDED).toBe(2);
    const weak = { kind: 'replyTo', strength: 'weak', reason: '' } as const;
    const strong = {
      kind: 'lookalike',
      strength: 'strong',
      reason: '',
    } as const;
    expect(isSuspicious([])).toBe(false);
    expect(isSuspicious([weak])).toBe(false);
    expect(isSuspicious([weak, weak])).toBe(true);
    expect(isSuspicious([strong])).toBe(true);
  });
});

describe('suspicionReasons', () => {
  it('calls junk with nothing else spam, not suspicious', () => {
    expect(suspicionReasons(facts({ inJunk: true }), USER_DOMAIN)).toEqual([]);
  });

  it('calls junk that also asks for credentials suspicious', () => {
    expect(
      suspicionReasons(
        facts({ inJunk: true, subject: 'Verify your account' }),
        USER_DOMAIN,
      ),
    ).toHaveLength(2);
  });

  it('leaves a newsletter with its own reply-to alone', () => {
    expect(
      suspicionReasons(
        facts({ replyToAddress: 'reply@sendgrid.example' }),
        USER_DOMAIN,
      ),
    ).toEqual([]);
  });

  it('lists the strong sign first', () => {
    const reasons = suspicionReasons(
      facts({ inJunk: true, fromAddress: 'it@examp1e.org' }),
      USER_DOMAIN,
    );
    expect(reasons[0]).toContain('looks like your domain');
  });

  it('skips the imitation check when the user domain is unknown', () => {
    expect(
      suspicionReasons(facts({ fromAddress: 'a@examp1e.org' }), null),
    ).toEqual([]);
  });
});
