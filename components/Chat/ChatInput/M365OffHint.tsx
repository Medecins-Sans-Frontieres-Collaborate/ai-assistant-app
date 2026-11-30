'use client';

import { IconBrandWindows } from '@tabler/icons-react';
import React from 'react';

import { useTranslations } from 'next-intl';

import { useM365OffHint } from '@/client/hooks/chat/useM365OffHint';

import { CapabilityBubble } from './CapabilityBubble';

import { useChatInputStore } from '@/client/stores/chatInputStore';

/**
 * A muted bubble above the composer, shown after the user asks about their
 * own Microsoft 365 account while they have its tools switched off. It
 * opens the connector tray, where the switches are. Rendering rules live
 * in useM365OffHint; this is the only place the product tells a user the
 * toolset exists while it is off, and Settings → Connectors can silence it.
 */
export const M365OffHint: React.FC = () => {
  const t = useTranslations('m365.tools.offHint');
  const { scope, dismiss } = useM365OffHint();
  const trayOpen = useChatInputStore((s) => s.connectorPinTrayOpen);
  const setTrayOpen = useChatInputStore((s) => s.setConnectorPinTrayOpen);

  if (!scope) return null;

  return (
    <CapabilityBubble
      muted
      icon={<IconBrandWindows size={14} />}
      label={t('label')}
      title={t(scope === 'everywhere' ? 'titleEverywhere' : 'titleChat')}
      ariaExpanded={trayOpen}
      onClick={() => setTrayOpen(true)}
      onRemove={dismiss}
      removeLabel={t('dismiss')}
    />
  );
};
