import {
  createMessageGroup,
  entryToDisplayMessage,
} from '@/lib/utils/shared/chat/messageVersioning';

import { Message, MessageType } from '@/types/chat';

import { describe, expect, it } from 'vitest';

/** Why a failed message failed survives being stored as a version. */
describe('message versions keep the cause of a failure', () => {
  const errorInfo = {
    code: 'MODEL_CONTENT_FILTERED',
    kind: 'content_filter',
    filters: ['violence (completion)'],
  };

  it('carries errorInfo into the version and back out', () => {
    const message: Message = {
      role: 'assistant',
      content: 'Partial',
      messageType: MessageType.TEXT,
      error: true,
      errorInfo,
    };
    const group = createMessageGroup(message);
    expect(group.versions[0].errorInfo).toEqual(errorInfo);
    expect(entryToDisplayMessage(group).errorInfo).toEqual(errorInfo);
  });

  it('leaves a message that did not fail without one', () => {
    const group = createMessageGroup({
      role: 'assistant',
      content: 'Fine',
      messageType: MessageType.TEXT,
    });
    expect(group.versions[0].errorInfo).toBeUndefined();
  });
});
