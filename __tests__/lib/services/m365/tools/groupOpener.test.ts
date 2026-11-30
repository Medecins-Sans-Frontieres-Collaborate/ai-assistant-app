import {
  createM365GroupOpener,
  groupsOfPendingCalls,
} from '@/lib/services/m365/tools/groupOpener';
import {
  type M365Group,
  M365_OPENED_RULES,
} from '@/lib/services/m365/tools/toolGroups';

import { describe, expect, it } from 'vitest';

const tool = (name: string) => ({ name, inputSchema: { type: 'object' } });
const CONSENTED = ['mail_search', 'mail_get_thread', 'calendar_list_events'];

function opener(available: string[] = CONSENTED) {
  const opened = new Set<M365Group>();
  const executor = createM365GroupOpener({
    opened,
    listAvailableTools: async () => available.map(tool),
  });
  return { opened, executor };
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
