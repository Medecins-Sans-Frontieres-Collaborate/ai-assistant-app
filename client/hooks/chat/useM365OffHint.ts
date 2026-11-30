import { useState } from 'react';

import { useConversations } from '@/client/hooks/conversation/useConversations';
import { useM365Enabled } from '@/client/hooks/useM365Enabled';

import { M365_BUILTIN_SERVER_ID } from '@/lib/services/m365/tools/toolCatalog';

import { looksLikeAccountRequest } from '@/lib/utils/shared/m365/accountIntent';

import { isAssistantMessageGroup } from '@/types/chat';

import { useSettingsStore } from '@/client/stores/settingsStore';

/** Why Microsoft 365 did not take part in the last message. */
export type M365OffScope = 'everywhere' | 'chat';

export interface M365OffHintState {
  /** Where the toolset is switched off; null when no hint should show. */
  scope: M365OffScope | null;
  /** Hides the hint for the message it is showing for. */
  dismiss: () => void;
}

/**
 * Decides whether to remind the user that Microsoft 365 tools are off.
 *
 * The hint shows only when ALL of these hold:
 *  - the organization has the toolset enabled and the user has connected
 *    their account (otherwise there is nothing for them to switch on);
 *  - the USER switched it off, everywhere or for this chat;
 *  - they have not turned these suggestions off;
 *  - the last message they sent reads as a request about their own account.
 *
 * It costs no tokens: the model is never told the toolset exists while it
 * is off, so the reminder has to come from the interface.
 */
export function useM365OffHint(): M365OffHintState {
  const { toolsEnabled } = useM365Enabled();
  const connected = useSettingsStore((s) => s.m365Connected);
  const userEnabled = useSettingsStore((s) => s.m365ToolsUserEnabled);
  const hintsEnabled = useSettingsStore((s) => s.m365OffHintsEnabled);
  const { selectedConversation } = useConversations();
  const [dismissedFor, setDismissedFor] = useState<string | null>(null);

  const messages = selectedConversation?.messages ?? [];
  const lastUserIndex = messages.findLastIndex(
    (entry) => !isAssistantMessageGroup(entry) && entry.role === 'user',
  );
  const lastUser = lastUserIndex >= 0 ? messages[lastUserIndex] : undefined;
  const lastUserText =
    lastUser && !isAssistantMessageGroup(lastUser)
      ? typeof lastUser.content === 'string'
        ? lastUser.content
        : ''
      : '';
  const messageKey = `${selectedConversation?.id ?? ''}:${lastUserIndex}`;

  const chatOff =
    selectedConversation?.disabledMcpServerIds?.includes(
      M365_BUILTIN_SERVER_ID,
    ) ?? false;
  const scope: M365OffScope | null = !userEnabled
    ? 'everywhere'
    : chatOff
      ? 'chat'
      : null;

  const show =
    toolsEnabled &&
    connected &&
    hintsEnabled &&
    scope !== null &&
    dismissedFor !== messageKey &&
    looksLikeAccountRequest(lastUserText);

  return {
    scope: show ? scope : null,
    dismiss: () => setDismissedFor(messageKey),
  };
}
