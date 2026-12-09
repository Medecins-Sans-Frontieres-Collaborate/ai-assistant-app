/**
 * Whether the answering model can reach the full text of an attachment it
 * was shown only in part, and how. An attachment is shortened for the
 * prompt (excerpted) only when the answer is one: otherwise its full text
 * stays inline exactly as before.
 */
import {
  interpreterRequested,
  nativeInterpreterCapable,
  toolServerLeavesResponsesPath,
} from '@/lib/services/chat/enrichers/interpreterCapability';

import type { ChatContext } from '../pipeline/ChatContext';
import type { FullTextAccess } from './mountedFileExcerpt';

/**
 * Whether this turn's model can run the app's built-in tool servers at
 * all: a streaming, tool-capable model on the app's own clients. The first
 * half of every built-in tool gate; says nothing about which path the turn
 * is on.
 *
 * @param context - The chat context, at any pipeline stage.
 * @returns False for non-streaming turns, models without tool calling and
 *   custom-source models. Pure: no I/O.
 */
export function builtinToolsRunnable(context: ChatContext): boolean {
  if (context.stream === false) return false;
  if (context.model?.supportsTools !== true) return false;
  if (context.model.isCustomSourceModel) return false;
  return true;
}

// The condition "a tool server would move this turn off the Responses
// path" is stated once, in interpreterCapability; it is passed on here for
// the built-in tool gates that read it next to builtinToolsRunnable.
export { toolServerLeavesResponsesPath };

/**
 * Whether the attachment reader tools can be offered on this turn. Same
 * constraints as tool-delivered skills (SkillEnricher.skillDeliveryMode):
 * a streaming, tool-capable model on the app's own clients, and never a
 * turn that would leave the Responses path (native interpreter, reasoning
 * summaries) just to carry this tool.
 */
export function attachmentToolsAvailable(context: ChatContext): boolean {
  if (!builtinToolsRunnable(context)) return false;
  if (nativeInterpreterCapable(context) && interpreterRequested(context))
    return false;
  if (toolServerLeavesResponsesPath(context)) return false;
  return true;
}

/**
 * How this turn's answering model could reach a full attachment, if at
 * all: by code (native interpreter turn, file mounted), by the reader
 * tools, or not at all.
 */
export function fullTextAccess(context: ChatContext): FullTextAccess | null {
  if (nativeInterpreterCapable(context) && interpreterRequested(context))
    return 'code';
  return attachmentToolsAvailable(context) ? 'tool' : null;
}
