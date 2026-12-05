/**
 * Which turns run as a Foundry agent. A message with a file or an image is
 * answered by the standard handler, where the tool loop can pause a call
 * for approval; the request that resumes such a call must reach the
 * standard handler again, although its last message (the assistant's)
 * carries no file.
 */
import {
  createTestChatContext,
  createTestMessage,
} from '@/__tests__/lib/services/chat/testUtils';
import { AgentEnricher } from '@/lib/services/chat/enrichers/AgentEnricher';
import {
  type ChatContext,
  shouldExecuteAsAgent,
} from '@/lib/services/chat/pipeline/ChatContext';

import { describe, expect, it, vi } from 'vitest';

/** A static Foundry org agent built on a tool-capable base model. */
const AGENT_MODEL = {
  id: 'org-field-reports',
  agentId: 'asst_4kPq81ZbQ0yVn2Lw7dTgHc3M',
  supportsTools: true,
};

const HELD_TRANSLATION = {
  id: 'call_Yb3Held0Translation',
  serverId: 'builtin-translation',
  toolName: 'translate_document',
  argumentsJson: JSON.stringify({
    file: 'Field report.pdf',
    language: 'fr',
    file_ref: `/api/file/${'c'.repeat(64)}.pdf`,
  }),
};

/** Spread on last: createTestChatContext drops what it does not map. */
const agentTurn = (extra: Partial<ChatContext> = {}): ChatContext => ({
  ...createTestChatContext({ model: AGENT_MODEL as never }),
  agentMode: true,
  ...extra,
});

/** As the browser resumes a paused round: the assistant's message last. */
const resumedTurn = (extra: Partial<ChatContext> = {}): ChatContext =>
  agentTurn({
    messages: [
      createTestMessage({ content: 'Translate the field report into French' }),
      createTestMessage({ role: 'assistant', content: 'I will translate it.' }),
    ],
    // Read off the last message, which carries no file.
    hasFiles: false,
    ...extra,
  });

describe('shouldExecuteAsAgent', () => {
  it('is an agent turn for a text message in agent mode', () => {
    expect(shouldExecuteAsAgent(agentTurn())).toBe(true);
  });

  it('is not when the message carries a file or an image', () => {
    expect(shouldExecuteAsAgent(agentTurn({ hasFiles: true }))).toBe(false);
    expect(shouldExecuteAsAgent(agentTurn({ hasImages: true }))).toBe(false);
  });

  it('is not without agent mode or without an agent id', () => {
    expect(shouldExecuteAsAgent(agentTurn({ agentMode: false }))).toBe(false);
    expect(
      shouldExecuteAsAgent({
        ...agentTurn(),
        model: { ...agentTurn().model, agentId: undefined },
      }),
    ).toBe(false);
  });

  it('is not for a request that resumes a call the tool loop held', () => {
    expect(
      shouldExecuteAsAgent(
        resumedTurn({ mcpPendingToolCalls: [HELD_TRANSLATION] }),
      ),
    ).toBe(false);
    // Nothing held: the same request is an ordinary agent turn.
    expect(shouldExecuteAsAgent(resumedTurn())).toBe(true);
    expect(shouldExecuteAsAgent(resumedTurn({ mcpPendingToolCalls: [] }))).toBe(
      true,
    );
  });
});

describe('AgentEnricher', () => {
  it('hands a text turn to the agent', async () => {
    const result = await new AgentEnricher().execute(agentTurn());

    expect(result.executionStrategy).toBe('agent');
  });

  it('leaves the resume of a held tool call to the standard handler', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await new AgentEnricher().execute(
      resumedTurn({ mcpPendingToolCalls: [HELD_TRANSLATION] }),
    );

    expect(result.executionStrategy).toBeUndefined();
    vi.restoreAllMocks();
  });
});
