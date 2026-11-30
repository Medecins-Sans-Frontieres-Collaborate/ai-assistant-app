import {
  StreamInterruptedError,
  StreamParser,
} from '@/lib/utils/shared/chat/streamParser';

import { describe, expect, it } from 'vitest';

/**
 * The in-band streamError now carries the provider error `kind`
 * (lib/services/chat/providerErrors.ts) so the client can reason about the
 * cause without parsing codes. It must survive parsing and reach the error.
 */
describe('StreamParser streamError.kind', () => {
  it('extracts kind from the terminal metadata block', () => {
    const parser = new StreamParser();
    const payload = JSON.stringify({
      streamError: {
        message: 'Too many requests',
        code: 'MODEL_RATE_LIMITED',
        kind: 'rate_limit',
        retry: true,
      },
    });
    parser.processChunk(
      new TextEncoder().encode(
        `Hello\n\n<<<METADATA_START>>>${payload}<<<METADATA_END>>>`,
      ),
      { stream: false },
    );
    parser.finalize();
    expect(parser.getStreamError()).toEqual({
      message: 'Too many requests',
      code: 'MODEL_RATE_LIMITED',
      kind: 'rate_limit',
      retry: true,
    });
  });

  it('carries kind on StreamInterruptedError', () => {
    const error = new StreamInterruptedError(
      'filtered',
      'MODEL_CONTENT_FILTERED',
      false,
      undefined,
      'content_filter',
    );
    expect(error.kind).toBe('content_filter');
    expect(error.retry).toBe(false);
  });

  it('carries what the server said about a content-filter stop', () => {
    const parser = new StreamParser();
    const streamError = {
      message: 'Stopped by the filter. Filter: violence (completion).',
      code: 'MODEL_CONTENT_FILTERED',
      kind: 'content_filter',
      filters: ['violence (completion)'],
      discard: 'Sorry.',
      retrySame: true,
    };
    parser.processChunk(
      new TextEncoder().encode(
        `Partial\n\n<<<METADATA_START>>>${JSON.stringify({ streamError })}<<<METADATA_END>>>`,
      ),
      { stream: false },
    );
    parser.finalize();
    expect(parser.getStreamError()).toEqual(streamError);
  });

  it('drops filter fields of the wrong type', () => {
    const parser = new StreamParser();
    const payload = JSON.stringify({
      streamError: {
        message: 'Stopped',
        filters: ['hate', 7, null],
        discard: 5,
        retrySame: 'yes',
      },
    });
    parser.processChunk(
      new TextEncoder().encode(
        `x\n\n<<<METADATA_START>>>${payload}<<<METADATA_END>>>`,
      ),
      { stream: false },
    );
    parser.finalize();
    expect(parser.getStreamError()).toEqual({
      message: 'Stopped',
      filters: ['hate'],
    });
  });
});
