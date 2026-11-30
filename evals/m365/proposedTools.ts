/**
 * Tool wording under test for the conversational Microsoft 365 work: the
 * read tools that do not exist in the catalog yet. The group list and
 * m365_open are the app's own (lib/services/m365/tools/toolGroups.ts). Nothing here
 * runs against Graph; evals/m365Intent.eval.ts reads only what the model would
 * call. Wording that survives the eval moves into
 * lib/services/m365/tools/toolCatalog.ts with its implementation.
 */
import {
  type M365ToolSpec,
  M365_TOOL_SPECS,
} from '@/lib/services/m365/tools/toolCatalog';
import {
  M365_GROUPS,
  groupOfTool,
  m365IndexSection,
  openToolDefinition,
} from '@/lib/services/m365/tools/toolGroups';

export {
  M365_OPENED_RULES,
  groupOfTool,
} from '@/lib/services/m365/tools/toolGroups';

/** The section as it will read once every proposed group has tools. */
export const M365_INDEX_SECTION = m365IndexSection(M365_GROUPS);

export const M365_OPEN_TOOL: M365ToolSpec = {
  ...openToolDefinition(M365_GROUPS),
  scopes: [],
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
