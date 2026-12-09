/**
 * How the Microsoft 365 toolset is presented to the model: a short list of
 * groups on every turn, and one tool that opens the groups a request needs.
 *
 * Declaring every tool on every turn cost about 3,000 input tokens whether
 * or not the message had anything to do with Microsoft 365. With groups, a
 * turn carries the list below and the m365_open declaration; the schemas of
 * a group, and the toolset rules, arrive only when it is opened
 * (measured with evals/m365Intent.eval.ts).
 *
 * Pure data and pure functions: importable from client and server code.
 */
import {
  M365_BUILTIN_SERVER_LABEL,
  M365_TOOLSET_INSTRUCTIONS,
  M365_TOOL_SPECS,
} from '@/lib/services/m365/tools/toolCatalog';

/**
 * The server that carries m365_open. It is separate from the toolset's own
 * server because opening runs inside the request, while the toolset's
 * calls pause for the user's approval rules.
 */
export const M365_OPEN_SERVER_ID = 'builtin-m365-open';
export const M365_OPEN_SERVER_LABEL = M365_BUILTIN_SERVER_LABEL;
export const M365_OPEN_TOOL_NAME = 'm365_open';

export const M365_GROUPS = [
  'triage',
  'mail',
  'calendar',
  'meetings',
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
  meetings:
    'what was said, decided or promised in a past Teams meeting or call, from its transcript',
  chats: 'their Teams chats and channels',
  files: 'find and read their OneDrive and SharePoint files',
  people: 'colleagues: who someone is, contact, manager',
  tasks: 'their To Do tasks',
};

/** Name prefixes of the Teams chat and channel tools. */
const CHATS_TOOL_PREFIXES = ['chats_', 'teams_', 'channels_', 'channel_'];

export function isM365Group(value: unknown): value is M365Group {
  return (M365_GROUPS as readonly unknown[]).includes(value);
}

/**
 * The group a tool name is routed to by an explicit rule, or undefined when
 * no rule covers it. Every catalog tool must have a rule (a test checks
 * this): a new tool with a new prefix then fails that test instead of
 * landing silently in the fallback group of {@link groupOfTool}.
 *
 * @param toolName - A raw tool name such as `meetings_find`.
 * @returns The group, or undefined for a name no rule routes.
 */
export function explicitGroupOfTool(toolName: string): M365Group | undefined {
  if (
    toolName === 'comms_triage' ||
    toolName === 'mail_digest' ||
    toolName === 'mail_commitments' ||
    toolName.startsWith('mail_awaiting')
  ) {
    return 'triage';
  }
  if (toolName.startsWith('mail_')) return 'mail';
  if (toolName.startsWith('calendar_')) return 'calendar';
  if (toolName.startsWith('meetings_')) return 'meetings';
  if (toolName.startsWith('person_')) return 'people';
  if (toolName.startsWith('tasks_')) return 'tasks';
  if (toolName.startsWith('files_')) return 'files';
  if (CHATS_TOOL_PREFIXES.some((prefix) => toolName.startsWith(prefix))) {
    return 'chats';
  }
  return undefined;
}

/**
 * The group a tool is listed under.
 *
 * A name no rule routes falls back to `chats`. That keeps this function
 * total for names that are not in the catalog (a resumed turn passes the
 * names of its pending calls), but it is never the intended route for a
 * catalog tool: see {@link explicitGroupOfTool}.
 *
 * @param toolName - A raw tool name.
 * @returns The tool's group.
 */
export function groupOfTool(toolName: string): M365Group {
  return explicitGroupOfTool(toolName) ?? 'chats';
}

/** The groups that have at least one of `toolNames`, in list order. */
export function groupsWithTools(toolNames: readonly string[]): M365Group[] {
  const present = new Set(toolNames.map(groupOfTool));
  return M365_GROUPS.filter((group) => present.has(group));
}

/** A request that needs a group without naming the product. */
const GROUP_EXAMPLES: Partial<Record<M365Group, string>> = {
  mail: '"did Ana reply?"',
  calendar: '"when am I free?"',
  meetings: '"what did we decide on yesterday\'s call?"',
  files: '"find the deck Sam shared"',
};

/**
 * The Microsoft 365 section for a set of groups. The wording is the result
 * of the intent eval: it is what makes "did Ana reply?" open mail and "how
 * do I mute a channel?" open nothing.
 *
 * @param groups - The groups to offer, in list order.
 */
export function m365IndexSection(groups: readonly M365Group[]): string {
  const examples = groups.flatMap((group) => GROUP_EXAMPLES[group] ?? []);
  return (
    '## Microsoft 365\n' +
    `Call ${M365_OPEN_TOOL_NAME} to look things up in the user's own account. Groups:\n` +
    groups.map((group) => `- ${group}: ${GROUP_LINES[group]}`).join('\n') +
    '\n' +
    `Open the groups a request needs whenever answering depends on their account, even if no product is named${examples.length ? ` (${examples.join(', ')})` : ''}. Looking up is read-only: do not ask permission, and when a period, person or scope is loosely stated take the most natural reading, look, and say what you covered. ` +
    'Ask first only when the request names nothing to look for ("find the report", "reply to that email") and the conversation does not say which. ' +
    'Never open a group for questions about how Microsoft products work, for text the user wants written to send themselves, or for content already pasted or attached here.'
  );
}

/** The groups that have a tool in the catalog. */
export const M365_LISTED_GROUPS: readonly M365Group[] = groupsWithTools(
  M365_TOOL_SPECS.map((spec) => spec.name),
);

/**
 * The Microsoft 365 section for a user who can use every group of the
 * catalog. A turn carries the section of the groups it actually offers
 * (offeredM365Groups in groupOpener.ts, placed by mcpSystemContext.ts);
 * this constant is that text at full consent, for evals and for callers
 * that do not know the user's consent.
 */
export const M365_INDEX_SECTION = m365IndexSection(M365_LISTED_GROUPS);

/**
 * The m365_open declaration. Its choices must be the groups the turn's
 * section lists (offeredM365Groups): a group named in the prompt but
 * missing here could not be opened, and one offered here but not
 * described would never be.
 *
 * @param groups - The groups to offer, in list order.
 * @returns The tool definition, with `groups` as the only allowed values.
 */
export function openToolDefinition(groups: readonly M365Group[]): {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
} {
  return {
    name: M365_OPEN_TOOL_NAME,
    description:
      'Open Microsoft 365 tool groups for this turn. Call once with only the groups needed; their tools can be called straight after.',
    inputSchema: {
      type: 'object',
      properties: {
        groups: { type: 'array', items: { type: 'string', enum: [...groups] } },
      },
      required: ['groups'],
    },
  };
}

/**
 * The rules that come with the first opened group. They sit in the tool
 * result, not the system prompt, so a turn that never opens Microsoft 365
 * does not pay for them.
 */
export const M365_OPENED_RULES =
  M365_TOOLSET_INSTRUCTIONS +
  ' A tool call may pause for the user to approve it: that is not a failure. If the user declines a call, accept it and continue without it.';
