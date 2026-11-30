import { M365_TOOL_SPECS } from '@/lib/services/m365/tools/toolCatalog';
import {
  M365_GROUPS,
  M365_INDEX_SECTION,
  M365_LISTED_GROUPS,
  groupOfTool,
  groupsWithTools,
  m365IndexSection,
  openToolDefinition,
} from '@/lib/services/m365/tools/toolGroups';

import { describe, expect, it } from 'vitest';

describe('Microsoft 365 tool groups', () => {
  it('files every catalog tool under a known group', () => {
    for (const spec of M365_TOOL_SPECS) {
      expect(M365_GROUPS).toContain(groupOfTool(spec.name));
    }
  });

  it('keeps the rollup tools apart from plain mail search', () => {
    expect(groupOfTool('mail_awaiting_my_reply')).toBe('triage');
    expect(groupOfTool('mail_digest')).toBe('triage');
    expect(groupOfTool('mail_search')).toBe('mail');
    expect(groupOfTool('channel_messages')).toBe('chats');
    expect(groupOfTool('person_resolve')).toBe('people');
  });

  it('offers only groups that have a tool, in list order', () => {
    expect(groupsWithTools(['tasks_list', 'mail_search'])).toEqual([
      'mail',
      'tasks',
    ]);
    expect(groupsWithTools([])).toEqual([]);
  });

  it('lists in the prompt exactly the groups the catalog can serve', () => {
    for (const group of M365_GROUPS) {
      const listed = M365_INDEX_SECTION.includes(`\n- ${group}: `);
      expect(listed).toBe(M365_LISTED_GROUPS.includes(group));
    }
  });

  it('gives an example only for a group it offers', () => {
    expect(m365IndexSection(['tasks'])).not.toContain('deck');
    expect(m365IndexSection(['files'])).toContain('find the deck Sam shared');
  });

  it('declares m365_open with the offered groups as its only choices', () => {
    const tool = openToolDefinition(['mail', 'calendar']);
    expect(tool.name).toBe('m365_open');
    expect(tool.inputSchema).toMatchObject({
      properties: { groups: { items: { enum: ['mail', 'calendar'] } } },
      required: ['groups'],
    });
  });
});
