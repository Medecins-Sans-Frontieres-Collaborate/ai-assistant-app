import { StreamInterruptedError } from '@/lib/utils/shared/chat/streamParser';

import { Conversation, Message, MessageType } from '@/types/chat';
import { OpenAIModelID, OpenAIModels } from '@/types/openai';

import { chatService } from '@/client/services';
import { useChatStore } from '@/client/stores/chatStore';
import { useConversationStore } from '@/client/stores/conversationStore';
import { useSettingsStore } from '@/client/stores/settingsStore';
import '@testing-library/jest-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-hot-toast', () => ({
  default: Object.assign(vi.fn(), {
    loading: vi.fn(() => 'toast-id'),
    success: vi.fn(),
    error: vi.fn(),
    dismiss: vi.fn(),
  }),
}));

/**
 * A response the provider's content filter stopped while it was being
 * written is sent once more to the same model, and only once. When the
 * second attempt is stopped too, the partial answer is kept without the
 * provider's notice and with what stopped it.
 */
describe('ChatStore: a response stopped by the content filter', () => {
  const initialState = useChatStore.getState();
  const NOTICE = "I'm sorry, but I cannot assist with that request.";

  const conversation = (messages = 1): Conversation =>
    ({
      id: 'conv-1',
      name: 'Plans',
      messages: Array.from({ length: messages }, (_, at) => ({
        role: at % 2 === 0 ? 'user' : 'assistant',
        content: `message ${at}`,
      })),
      model: OpenAIModels[OpenAIModelID.GPT_5_2_CHAT],
      prompt: '',
      temperature: 1,
      folderId: null,
    }) as unknown as Conversation;

  const filterStop = (retrySame = true) =>
    new StreamInterruptedError(
      'The response was stopped by the content safety filter. Filter: violence (completion).',
      'MODEL_CONTENT_FILTERED',
      false,
      undefined,
      'content_filter',
      { filters: ['violence (completion)'], discard: NOTICE, retrySame },
    );

  let sendSpy: ReturnType<typeof vi.fn>;
  let fallbackSpy: ReturnType<typeof vi.fn>;
  let saved: Message[];

  beforeEach(() => {
    vi.clearAllMocks();
    useChatStore.setState(initialState, true);
    sendSpy = vi.fn().mockResolvedValue(undefined);
    fallbackSpy = vi.fn().mockResolvedValue(undefined);
    saved = [];
    useChatStore.setState({
      sendMessage: sendSpy,
      retryWithFallbackModel: fallbackSpy,
      finalizeMessage: vi.fn(async (message: Message) => {
        saved.push(message);
      }),
    });
  });

  /** A stop arriving with a partial answer on screen. */
  const stop = (
    target: Conversation,
    error = filterStop(),
    options?: { allowFallback?: boolean },
  ) => {
    useChatStore.setState({
      isStreaming: true,
      streamingContent: `Reading the workbook.${NOTICE}`,
    });
    useChatStore.getState().handleSendError(error, target, undefined, options);
  };

  it('sends the turn once more to the same model, dropping the partial', () => {
    const target = conversation();
    stop(target);

    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy).toHaveBeenCalledWith(
      expect.objectContaining({ role: 'user', content: 'message 0' }),
      target,
      undefined,
    );
    expect(fallbackSpy).not.toHaveBeenCalled();
    expect(saved).toEqual([]);
    const state = useChatStore.getState();
    expect(state.error).toBeNull();
    expect(state.isStreaming).toBe(false);
    expect(state.streamingContent).toBe('');
  });

  it('does not send it a third time; keeps the partial with its cause', () => {
    const target = conversation();
    stop(target);
    stop(target);

    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(fallbackSpy).not.toHaveBeenCalled();
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      role: 'assistant',
      content: 'Reading the workbook.',
      error: true,
      errorInfo: {
        code: 'MODEL_CONTENT_FILTERED',
        kind: 'content_filter',
        filters: ['violence (completion)'],
      },
    });
    expect(useChatStore.getState().error).toMatch(/Filter: violence/);
  });

  it('retries a later turn of the same conversation in its own right', () => {
    stop(conversation(1));
    stop(conversation(3));
    expect(sendSpy).toHaveBeenCalledTimes(2);
  });

  it('never resends when the server did not allow it or the stream had completed', () => {
    stop(conversation(), filterStop(false));
    stop(conversation(3), filterStop(), { allowFallback: false });
    expect(sendSpy).not.toHaveBeenCalled();
    expect(saved).toHaveLength(2);
  });

  it('keeps a partial answer whole when the server marked nothing to drop', () => {
    useChatStore.setState({
      isStreaming: true,
      streamingContent: 'Half an answer',
    });
    useChatStore
      .getState()
      .handleSendError(
        new StreamInterruptedError('Stopped', 'TOOL_LOOP_FAILED'),
        conversation(),
      );
    expect(saved[0]).toMatchObject({
      content: 'Half an answer',
      errorInfo: { code: 'TOOL_LOOP_FAILED' },
    });
  });

  it('holds the filters the server named for the one request that retries', () => {
    const target = conversation();
    stop(target);
    expect(useChatStore.getState().pendingFilterRetry).toEqual({
      turn: 'conv-1:1',
      filters: ['violence (completion)'],
    });
  });
});

describe('ChatStore: the request that retries a filter-stopped turn', () => {
  const target = {
    id: 'conv-2',
    name: 'Plans',
    model: { id: 'gpt-5.2', name: 'GPT' } as never,
    prompt: '',
    temperature: 1,
    folderId: null,
    messages: [
      { role: 'user', messageType: MessageType.TEXT, content: 'Compare' },
    ],
  } as unknown as Conversation;

  const sentFilterRetry = () =>
    vi.mocked(chatService.chat).mock.calls.map((call) => call[2]?.filterRetry);

  beforeEach(() => {
    vi.restoreAllMocks();
    useSettingsStore.setState({ mcpServers: [], memoriesEnabled: false });
    useConversationStore.setState({
      conversations: [{ ...target }],
      selectedConversationId: target.id,
    });
    vi.spyOn(chatService, 'chat').mockResolvedValue(new ReadableStream());
  });

  it('carries the filter names once, and never on the request after', async () => {
    useChatStore.setState({
      pendingFilterRetry: { turn: 'conv-2:1', filters: ['hate (completion)'] },
    });
    await useChatStore.getState().sendChatRequest(target);
    await useChatStore.getState().sendChatRequest(target);
    expect(sentFilterRetry()).toEqual([['hate (completion)'], undefined]);
  });

  it('is not carried by a request for a different turn', async () => {
    useChatStore.setState({
      pendingFilterRetry: { turn: 'conv-2:3', filters: ['hate (completion)'] },
    });
    await useChatStore.getState().sendChatRequest(target);
    expect(sentFilterRetry()).toEqual([undefined]);
    expect(useChatStore.getState().pendingFilterRetry).toBeNull();
  });
});
