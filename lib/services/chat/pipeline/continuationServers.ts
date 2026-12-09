/**
 * How many tool servers a resumed tool-loop round can be served by, for the
 * limits check that decides whether the round is a continuation of a message
 * already paid for (lib/services/limits/continuationToken.ts).
 *
 * The browser only sends the connectors the person switched on. Some
 * servers are added by the SERVER on its own and are never in that list:
 * whole-file translation (a translatable file is in reach) and skills. A
 * call of theirs that paused for approval is resumed by a request whose
 * client-sent list may be empty, and counting only that list metered the
 * approval as a second chat message.
 */
import type { ChatContext } from '@/lib/services/chat/pipeline/ChatContext';
import { SKILL_SERVER_ID } from '@/lib/services/skills/skillTools';

import { DOCUMENT_TRANSLATION_SERVER_ID } from '@/lib/utils/shared/chat/documentTranslationToolCalls';

/**
 * Servers the chat handler registers from the context alone, whose calls
 * can pause for the person's approval. A pending call that names one of
 * them is served even when the browser sent no connector.
 */
export const SERVER_DERIVED_TOOL_SERVER_IDS: ReadonlySet<string> = new Set([
  DOCUMENT_TRANSLATION_SERVER_ID,
  SKILL_SERVER_ID,
]);

/**
 * Counts the servers a resumed round can run against: the connectors the
 * browser sent, plus each server-derived built-in that one of the pending
 * calls names.
 *
 * The count is only the "is there a tool loop at all" half of the
 * continuation check. It grants nothing by itself: every pending call must
 * still carry a server-signed token for the caller.
 *
 * @param context - The parts of the chat context the count is read from:
 *   the client-sent connector entries and the pending calls being resumed.
 * @returns The number of servers; 0 when the round has no server to resume
 *   on, which the limits check meters as a new message. Never throws.
 *
 * @example
 * continuationServerCount({
 *   mcpServers: [],
 *   mcpPendingToolCalls: [
 *     { id: 'call_1', serverId: 'builtin-translation', ... },
 *   ],
 * }); // 1
 */
export function continuationServerCount(
  context: Pick<ChatContext, 'mcpServers' | 'mcpPendingToolCalls'>,
): number {
  const derived = new Set(
    (context.mcpPendingToolCalls ?? [])
      .map((call) => call.serverId)
      .filter((serverId) => SERVER_DERIVED_TOOL_SERVER_IDS.has(serverId)),
  );
  return (context.mcpServers?.length ?? 0) + derived.size;
}
