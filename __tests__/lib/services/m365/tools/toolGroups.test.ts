import { M365_TOOL_SPECS } from '@/lib/services/m365/tools/toolCatalog';
import {
  M365_GROUPS,
  M365_INDEX_SECTION,
  M365_LISTED_GROUPS,
  explicitGroupOfTool,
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

  it('routes every catalog tool by an explicit rule, never by the fallback', () => {
    // groupOfTool sends a name no rule covers to chats. A new tool with a
    // new prefix must fail here instead of landing there unnoticed.
    const unrouted = M365_TOOL_SPECS.map((spec) => spec.name).filter(
      (name) => explicitGroupOfTool(name) === undefined,
    );
    expect(unrouted).toEqual([]);
    for (const spec of M365_TOOL_SPECS) {
      expect(groupOfTool(spec.name)).toBe(explicitGroupOfTool(spec.name));
    }
  });

  it('has no explicit route for an unknown prefix, and falls back to chats', () => {
    // The case the guard above exists for.
    expect(explicitGroupOfTool('notes_search')).toBeUndefined();
    expect(explicitGroupOfTool('meeting_find')).toBeUndefined();
    expect(groupOfTool('notes_search')).toBe('chats');
  });

  it('routes the meeting tools to their own group, not calendar or chats', () => {
    expect(groupOfTool('meetings_find')).toBe('meetings');
    expect(groupOfTool('meetings_transcript')).toBe('meetings');
    expect(groupOfTool('calendar_list_events')).toBe('calendar');
    expect(groupOfTool('chats_search')).toBe('chats');
    expect(groupOfTool('teams_list')).toBe('chats');
    expect(groupOfTool('channels_list')).toBe('chats');
    expect(M365_LISTED_GROUPS).toContain('meetings');
    expect(
      M365_TOOL_SPECS.filter((s) => groupOfTool(s.name) === 'meetings').map(
        (s) => s.name,
      ),
    ).toEqual(['meetings_find', 'meetings_transcript']);
  });

  it('gives the meetings group one index line about past meetings', () => {
    const lines = M365_INDEX_SECTION.split('\n').filter((line) =>
      line.startsWith('- meetings: '),
    );
    expect(lines).toEqual([
      '- meetings: what was said, decided or promised in a past Teams meeting or call, from its transcript',
    ]);
    // Upcoming meetings and scheduling stay on the calendar line.
    expect(M365_INDEX_SECTION).toContain(
      '- calendar: their meetings, free time, colleagues availability',
    );
    expect(m365IndexSection(['calendar'])).not.toContain("yesterday's call");
    expect(m365IndexSection(['meetings'])).toContain(
      '"what did we decide on yesterday\'s call?"',
    );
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
