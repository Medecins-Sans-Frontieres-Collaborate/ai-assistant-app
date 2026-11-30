/**
 * Tool wording under test for the conversational Microsoft 365 work: the
 * group list a normal turn carries, the one tool that opens a group, and
 * the read tools that do not exist in the catalog yet. Nothing here runs
 * against Graph; evals/m365Intent.eval.ts reads only what the model would
 * call. Wording that survives the eval moves into
 * lib/services/m365/tools/toolCatalog.ts with its implementation.
 */
import {
  type M365ToolSpec,
  M365_TOOL_SPECS,
} from '@/lib/services/m365/tools/toolCatalog';

export const M365_GROUPS = [
  'triage',
  'mail',
  'calendar',
  'chats',
  'files',
  'people',
  'tasks',
] as const;
export type M365Group = (typeof M365_GROUPS)[number];

const GROUP_LINES: Record<M365Group, string> = {
  triage:
    'what needs their reply or attention over a period, what is waiting on others, spam, suspicious messages',
  mail: 'find and read their email',
  calendar: 'their meetings, free time, colleagues availability',
  chats: 'their Teams chats and channels',
  files: 'find and read their OneDrive and SharePoint files',
  people: 'colleagues: who someone is, contact, manager',
  tasks: 'their To Do tasks',
};

/** The only M365 text a turn carries until a group is opened. */
export const M365_INDEX_SECTION =
  '## Microsoft 365\n' +
  "Call m365_open to look things up in the user's own account. Groups:\n" +
  M365_GROUPS.map((group) => `- ${group}: ${GROUP_LINES[group]}`).join('\n') +
  '\n' +
  'Open the groups a request needs whenever answering depends on their account, even if no product is named ("did Ana reply?", "when am I free?", "find the deck Sam shared"). Looking up is read-only: do not ask permission, and when a period, person or scope is loosely stated take the most natural reading, look, and say what you covered. ' +
  'Ask first only when the request names nothing to look for ("find the report", "reply to that email") and the conversation does not say which. ' +
  'Never open a group for questions about how Microsoft products work, for text the user wants written to send themselves, or for content already pasted or attached here.';

export const M365_OPEN_TOOL: M365ToolSpec = {
  name: 'm365_open',
  description:
    'Open Microsoft 365 tool groups for this turn. Call once with only the groups needed; their tools can be called straight after.',
  scopes: [],
  inputSchema: {
    type: 'object',
    properties: {
      groups: {
        type: 'array',
        items: { type: 'string', enum: [...M365_GROUPS] },
      },
    },
    required: ['groups'],
  },
};

const isoProp = (description: string) => ({
  type: 'string',
  description: `${description} (ISO 8601)`,
});

/** Read tools that are designed but not built. */
export const PROPOSED_TOOL_SPECS: M365ToolSpec[] = [
  {
    name: 'comms_triage',
    description:
      'One pass over everything that reached the user in a period (mail, Teams chats, followed channels, invitations): what needs their reply, what is asked of them, what is waiting on others, what is only FYI, what is spam, and what looks suspicious. Use for "triage", "what did I miss", "what do I need to answer". Give `since` when the user states or implies a period; leave it out to cover since their last working day. The result is shown to the user as a card.',
    scopes: ['Mail.Read'],
    inputSchema: {
      type: 'object',
      properties: {
        since: isoProp('Start of the period'),
        until: isoProp('End of the period (default now)'),
        sources: {
          type: 'array',
          items: {
            type: 'string',
            enum: ['mail', 'chat', 'channel', 'calendar'],
          },
          description: 'Limit to these sources (default all)',
        },
        focus: {
          type: 'string',
          enum: ['all', 'needsReply', 'suspicious'],
          description: 'Lead with one part of the result (default all)',
        },
      },
    },
  },
  {
    name: 'files_search',
    description:
      "Find files in the user's OneDrive and the SharePoint sites they can open, by words from the name or content. Returns up to 8 matches with name, location, who modified it and when. Search with the few most distinctive words, not a sentence.",
    scopes: ['Files.Read.All'],
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Distinctive words' },
        fileType: {
          type: 'string',
          enum: ['document', 'spreadsheet', 'presentation', 'pdf', 'any'],
        },
        sharedBy: {
          type: 'string',
          description: 'Name of the person who shared or last modified it',
        },
        modifiedAfter: isoProp('Only files modified after'),
        modifiedBefore: isoProp('Only files modified before'),
      },
      required: ['query'],
    },
  },
  {
    name: 'files_read',
    description:
      'Read the text of ONE file found by files_search into this conversation. Use it when the user asked to use, summarise or answer from a file and one match is clearly the one; when several matches are plausible, show them and let the user choose instead.',
    scopes: ['Files.Read.All'],
    inputSchema: {
      type: 'object',
      properties: {
        fileId: { type: 'string', description: 'id from files_search' },
      },
      required: ['fileId'],
    },
  },
];

/** The group a tool is listed under. */
export function groupOfTool(tool: string): M365Group {
  if (
    tool === 'comms_triage' ||
    tool === 'mail_digest' ||
    tool === 'mail_commitments' ||
    tool.startsWith('mail_awaiting')
  ) {
    return 'triage';
  }
  if (tool.startsWith('mail_')) return 'mail';
  if (tool.startsWith('calendar_')) return 'calendar';
  if (tool.startsWith('person_')) return 'people';
  if (tool.startsWith('tasks_')) return 'tasks';
  if (tool.startsWith('files_')) return 'files';
  return 'chats';
}

/**
 * The tools a group opens. comms_triage replaces mail_digest for the model:
 * two rollups with overlapping descriptions split its choice.
 */
export function toolsOfGroups(groups: readonly string[]): M365ToolSpec[] {
  return [...M365_TOOL_SPECS, ...PROPOSED_TOOL_SPECS].filter(
    (spec) =>
      spec.name !== 'mail_digest' && groups.includes(groupOfTool(spec.name)),
  );
}
