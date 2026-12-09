import {
  GROUP_NOT_GRANTED_ADVICE,
  GROUP_UNCHECKED_ADVICE,
  createM365GroupOpener,
  groupsOfPendingCalls,
  offeredM365Groups,
} from '@/lib/services/m365/tools/groupOpener';
import {
  type M365Group,
  M365_GROUPS,
  M365_OPENED_RULES,
  m365IndexSection,
} from '@/lib/services/m365/tools/toolGroups';

import { describe, expect, it } from 'vitest';

const tool = (name: string) => ({ name, inputSchema: { type: 'object' } });
const CONSENTED = ['mail_search', 'mail_get_thread', 'calendar_list_events'];

function opener(available: string[] = CONSENTED, unchecked: M365Group[] = []) {
  const opened = new Set<M365Group>();
  const executor = createM365GroupOpener({
    opened,
    listAvailableTools: async () => available.map(tool),
    listUncheckedGroups: async () => unchecked,
  });
  return { opened, executor };
}

/** The groups m365_open declares as its choices. */
async function declaredGroups(
  executor: ReturnType<typeof opener>['executor'],
): Promise<M365Group[]> {
  const [declared] = await executor.listTools();
  const schema = declared.inputSchema as {
    properties: { groups: { items: { enum: M365Group[] } } };
  };
  return schema.properties.groups.items.enum;
}

describe('m365_open', () => {
  it('runs inside the request and offers only groups the user has tools for', async () => {
    const { executor } = opener();
    expect(executor.immediate).toBe(true);
    const [declared] = await executor.listTools();
    expect(declared.inputSchema).toMatchObject({
      properties: { groups: { items: { enum: ['mail', 'calendar'] } } },
    });
  });

  it('is not offered at all when the user has no Microsoft 365 tools', async () => {
    expect(await opener([]).executor.listTools()).toEqual([]);
  });

  it('opens the named groups and names their tools', async () => {
    const { opened, executor } = opener();
    const result = await executor.callTool('m365_open', { groups: ['mail'] });
    expect(result.isError).toBe(false);
    expect([...opened]).toEqual(['mail']);
    expect(result.resultText).toContain(
      'Opened: mail. Tools now available: mail_search, mail_get_thread.',
    );
  });

  it('gives the toolset rules with the first opening only', async () => {
    const { executor } = opener();
    const first = await executor.callTool('m365_open', { groups: ['mail'] });
    const second = await executor.callTool('m365_open', {
      groups: ['calendar'],
    });
    expect(first.resultText).toContain(M365_OPENED_RULES);
    expect(second.resultText).not.toContain(M365_OPENED_RULES);
  });

  it('opens what it can and says what is not available', async () => {
    const { opened, executor } = opener();
    const result = await executor.callTool('m365_open', {
      groups: ['calendar', 'tasks'],
    });
    expect([...opened]).toEqual(['calendar']);
    expect(result.isError).toBe(false);
    expect(result.resultText).toContain(
      'Not available for this account: tasks',
    );
  });

  it('describes in the prompt exactly the groups m365_open declares, and every one of them answers usefully', async () => {
    // Mail and calendar are consented; meetings could not be verified;
    // every other group was refused.
    const { executor } = opener(CONSENTED, ['meetings']);
    const offered = await declaredGroups(executor);
    expect(offered).toEqual(['mail', 'calendar', 'meetings']);
    expect(
      await offeredM365Groups({
        listAvailableTools: async () => CONSENTED.map(tool),
        listUncheckedGroups: async () => ['meetings'],
      }),
    ).toEqual(offered);

    // The section built from the same list names those groups and no other.
    const section = m365IndexSection(offered);
    for (const group of M365_GROUPS) {
      expect(section.includes(`\n- ${group}: `), group).toBe(
        offered.includes(group),
      );
    }

    // Going through the declared schema, no choice ends in "not granted".
    for (const group of offered) {
      const result = await executor.callTool('m365_open', { groups: [group] });
      expect(result.resultText, group).not.toContain(GROUP_NOT_GRANTED_ADVICE);
      expect(result.resultText, group).toMatch(
        /^(Opened: |Could not be checked just now: )/,
      );
    }
  });

  it('does not offer a group whose permission was refused, so the turn carries no text about it', async () => {
    const { executor } = opener();
    const offered = await declaredGroups(executor);
    expect(offered).toEqual(['mail', 'calendar']);
    const section = m365IndexSection(offered);
    expect(section).not.toContain('- meetings:');
    expect(section).not.toContain("yesterday's call");
    // The full catalog's section does carry both.
    expect(m365IndexSection(M365_GROUPS)).toContain('- meetings:');
    expect(m365IndexSection(M365_GROUPS)).toContain("yesterday's call");
  });

  it('declares the groups it was given for the turn, without listing again', async () => {
    // The chat handler determines the groups once for the prompt and hands
    // the same list over: the two cannot drift within a turn.
    let listings = 0;
    const executor = createM365GroupOpener({
      opened: new Set<M365Group>(),
      listAvailableTools: async () => {
        listings++;
        return CONSENTED.map(tool);
      },
      offeredGroups: ['mail'],
    });
    const [declared] = await executor.listTools();
    expect(declared.inputSchema).toMatchObject({
      properties: { groups: { items: { enum: ['mail'] } } },
    });
    expect(listings).toBe(0);
    // Given none, it declares nothing.
    expect(
      await createM365GroupOpener({
        opened: new Set<M365Group>(),
        listAvailableTools: async () => CONSENTED.map(tool),
        offeredGroups: [],
      }).listTools(),
    ).toEqual([]);
  });

  it('offers nothing when no tool is usable, even if groups could not be verified', async () => {
    const { executor } = opener([], ['mail', 'meetings']);
    expect(await executor.listTools()).toEqual([]);
  });

  it('says a group could not be checked, never that its permission is missing, after a failed verification', async () => {
    const { opened, executor } = opener(CONSENTED, ['meetings']);
    const result = await executor.callTool('m365_open', {
      groups: ['meetings'],
    });
    expect(result.isError).toBe(true);
    expect(opened.size).toBe(0);
    expect(result.resultText).toBe(
      `Could not be checked just now: meetings. ${GROUP_UNCHECKED_ADVICE}`,
    );
    expect(result.resultText).toContain('try again in a minute');
    expect(result.resultText).not.toContain('has not yet granted');
    expect(result.resultText).not.toContain('administrator');
    expect(result.resultText.length).toBeLessThan(300);
  });

  it('tells the three outcomes apart in one call', async () => {
    const { opened, executor } = opener(CONSENTED, ['meetings']);
    const result = await executor.callTool('m365_open', {
      groups: ['mail', 'meetings', 'tasks'],
    });
    expect([...opened]).toEqual(['mail']);
    expect(result.isError).toBe(false);
    const [openedLine, uncheckedLine, refusedLine] =
      result.resultText.split('\n');
    expect(openedLine).toBe(
      'Opened: mail. Tools now available: mail_search, mail_get_thread.',
    );
    expect(uncheckedLine).toBe(
      `Could not be checked just now: meetings. ${GROUP_UNCHECKED_ADVICE}`,
    );
    expect(refusedLine).toBe(
      `Not available for this account: tasks. ${GROUP_NOT_GRANTED_ADVICE}`,
    );
  });

  it('says the permission is not granted when a model names a refused group anyway, not an empty success', async () => {
    // A group whose scopes the organisation refused is not offered, but a
    // model can still name it (from an earlier turn, or from habit).
    const { opened, executor } = opener();
    expect(await declaredGroups(executor)).not.toContain('meetings');

    const result = await executor.callTool('m365_open', {
      groups: ['meetings'],
    });
    expect(result.isError).toBe(true);
    expect(opened.size).toBe(0);
    expect(result.resultText).toBe(
      `Not available for this account: meetings. ${GROUP_NOT_GRANTED_ADVICE}`,
    );
    expect(result.resultText).toContain(
      'The organisation has not yet granted this app the Microsoft 365 permission',
    );
    expect(result.resultText).not.toContain('Opened');
    // Short enough to relay, and the user's summary line is the same text.
    expect(result.resultText.length).toBeLessThan(300);
    expect(
      executor.recordOutput?.('m365_open', { groups: ['meetings'] }, result),
    ).toBe(result.resultText);
  });

  it('opens the meetings group once its tools are available', async () => {
    const { opened, executor } = opener([
      ...CONSENTED,
      'meetings_find',
      'meetings_transcript',
    ]);
    const result = await executor.callTool('m365_open', {
      groups: ['meetings'],
    });
    expect([...opened]).toEqual(['meetings']);
    expect(result.resultText).toContain(
      'Opened: meetings. Tools now available: meetings_find, meetings_transcript.',
    );
  });

  it('fails when nothing asked for can be opened', async () => {
    const { opened, executor } = opener();
    for (const args of [{ groups: ['tasks'] }, { groups: [] }, {}, null]) {
      expect((await executor.callTool('m365_open', args)).isError).toBe(true);
    }
    expect(
      (await executor.callTool('m365_open', { groups: ['nonsense', 7] }))
        .isError,
    ).toBe(true);
    expect(opened.size).toBe(0);
  });

  it('shows the user what was opened, not the rules', async () => {
    const { executor } = opener();
    const result = await executor.callTool('m365_open', { groups: ['mail'] });
    expect(
      executor.recordOutput?.('m365_open', { groups: ['mail'] }, result),
    ).toBe('Opened: mail. Tools now available: mail_search, mail_get_thread.');
  });
});

describe('a turn resumed after an approval pause', () => {
  it('starts with the groups of the calls it paused on', () => {
    expect([
      ...groupsOfPendingCalls([
        'mail_search',
        'person_resolve',
        'mail_get_thread',
      ]),
    ]).toEqual(['mail', 'people']);
    expect(groupsOfPendingCalls([]).size).toBe(0);
  });
});
