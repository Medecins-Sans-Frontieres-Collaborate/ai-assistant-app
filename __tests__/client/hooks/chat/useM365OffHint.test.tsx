import { act, renderHook } from '@testing-library/react';

import { useM365OffHint } from '@/client/hooks/chat/useM365OffHint';

import { useSettingsStore } from '@/client/stores/settingsStore';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const flags = { toolsEnabled: true };
const conversation = {
  id: 'conv-1',
  messages: [{ role: 'user', content: 'What is on my calendar tomorrow?' }] as {
    role: string;
    content: string;
  }[],
  disabledMcpServerIds: [] as string[],
};

vi.mock('@/client/hooks/useM365Enabled', () => ({
  useM365Enabled: () => flags,
}));
vi.mock('@/client/hooks/conversation/useConversations', () => ({
  useConversations: () => ({ selectedConversation: conversation }),
}));

/** The state in which the hint shows: switched off by the user, everywhere. */
function switchedOffByUser() {
  flags.toolsEnabled = true;
  conversation.id = 'conv-1';
  conversation.messages = [
    { role: 'user', content: 'What is on my calendar tomorrow?' },
  ];
  conversation.disabledMcpServerIds = [];
  useSettingsStore.setState({
    m365Connected: true,
    m365ToolsUserEnabled: false,
    m365OffHintsEnabled: true,
  });
}

describe('useM365OffHint', () => {
  beforeEach(switchedOffByUser);

  it('shows when the user switched the tools off everywhere and asks about their account', () => {
    expect(renderHook(() => useM365OffHint()).result.current.scope).toBe(
      'everywhere',
    );
  });

  it('says it is this chat when only this chat has them off', () => {
    useSettingsStore.setState({ m365ToolsUserEnabled: true });
    conversation.disabledMcpServerIds = ['builtin-m365'];
    expect(renderHook(() => useM365OffHint()).result.current.scope).toBe(
      'chat',
    );
  });

  it.each([
    [
      'the tools are on',
      () => useSettingsStore.setState({ m365ToolsUserEnabled: true }),
    ],
    [
      'the organization has not enabled them',
      () => {
        flags.toolsEnabled = false;
      },
    ],
    [
      'the user never connected Microsoft 365',
      () => useSettingsStore.setState({ m365Connected: false }),
    ],
    [
      'the user turned suggestions off',
      () => useSettingsStore.setState({ m365OffHintsEnabled: false }),
    ],
    [
      'the message is not about their account',
      () => {
        conversation.messages = [
          { role: 'user', content: 'How do I mute a channel in Teams?' },
        ];
      },
    ],
    [
      'nothing has been sent yet',
      () => {
        conversation.messages = [];
      },
    ],
  ])('stays hidden when %s', (_label, arrange) => {
    arrange();
    expect(renderHook(() => useM365OffHint()).result.current.scope).toBeNull();
  });

  it('stays dismissed for that message and returns for the next one', () => {
    const { result, rerender } = renderHook(() => useM365OffHint());
    act(() => result.current.dismiss());
    expect(result.current.scope).toBeNull();

    conversation.messages = [
      ...conversation.messages,
      { role: 'assistant', content: 'I cannot see your calendar.' },
      { role: 'user', content: 'Search my inbox for the budget' },
    ];
    rerender();
    expect(result.current.scope).toBe('everywhere');
  });
});
