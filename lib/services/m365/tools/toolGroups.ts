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

export function isM365Group(value: unknown): value is M365Group {
  return (M365_GROUPS as readonly unknown[]).includes(value);
}

/** The group a tool is listed under. */
export function groupOfTool(toolName: string): M365Group {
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
  if (toolName.startsWith('person_')) return 'people';
  if (toolName.startsWith('tasks_')) return 'tasks';
  if (toolName.startsWith('files_')) return 'files';
  return 'chats';
}

/**
 * Tools listed only for users who configured a shared mailbox: for everyone
 * else comms_triage covers the same ground, and two rollups with
 * overlapping descriptions split the model's choice (intent eval).
 */
export const M365_SHARED_MAILBOX_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'mail_digest',
]);

/** The groups that have at least one of `toolNames`, in list order. */
export function groupsWithTools(toolNames: readonly string[]): M365Group[] {
  const present = new Set(toolNames.map(groupOfTool));
  return M365_GROUPS.filter((group) => present.has(group));
}

/** A request that needs a group without naming the product. */
const GROUP_EXAMPLES: Partial<Record<M365Group, string>> = {
  mail: '"did Ana reply?"',
  calendar: '"when am I free?"',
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
 * The only Microsoft 365 text a turn carries until a group is opened. It
 * offers the catalog's groups; a group the user's consent does not cover
 * is answered by m365_open, which keeps this text identical for everyone.
 */
export const M365_INDEX_SECTION = m365IndexSection(M365_LISTED_GROUPS);

/**
 * The m365_open declaration, offering only groups that have tools for
 * this user.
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
