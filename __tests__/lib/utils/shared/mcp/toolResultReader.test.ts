import {
  MAX_HANDLE_VALUE_CHARS,
  describeStartPollPairProblems,
  isSafeHandleValue,
  readJobState,
  readResultValue,
  resolveJsonPointer,
} from '@/lib/utils/shared/mcp/toolResultReader';

import { LUMENHALL_TEMPLATE } from '@/__tests__/fixtures/mcp/connectorTemplates';
import type {
  McpTemplateJobStatus,
  McpTemplateStartPollPair,
} from '@/config/mcpConnectorPresets';
import { describe, expect, it } from 'vitest';

const NOTEBOOK_PAIR: McpTemplateStartPollPair =
  LUMENHALL_TEMPLATE.surfaces.find((surface) => surface.key === 'notebook')!
    .metadata!.startPollPairs![0];
const STATUS: McpTemplateJobStatus = NOTEBOOK_PAIR.status;

describe('resolveJsonPointer', () => {
  const document = {
    run: { id: 'run-7', steps: [{ name: 'load' }, { name: 'query' }] },
    'a/b': 1,
    'm~n': 2,
  };

  it('follows object keys, array indices and escaped tokens', () => {
    expect(resolveJsonPointer(document, '/run/id')).toBe('run-7');
    expect(resolveJsonPointer(document, '/run/steps/1/name')).toBe('query');
    expect(resolveJsonPointer(document, '/a~1b')).toBe(1);
    expect(resolveJsonPointer(document, '/m~0n')).toBe(2);
    expect(resolveJsonPointer(document, '')).toBe(document);
  });

  it('returns undefined for what is not there or not a pointer', () => {
    expect(resolveJsonPointer(document, '/run/missing')).toBeUndefined();
    expect(resolveJsonPointer(document, '/run/steps/2')).toBeUndefined();
    expect(resolveJsonPointer(document, '/run/steps/-1')).toBeUndefined();
    expect(resolveJsonPointer(document, '/run/steps/01')).toBeUndefined();
    expect(resolveJsonPointer(document, 'run/id')).toBeUndefined();
  });

  it('never reaches inherited properties', () => {
    expect(resolveJsonPointer({}, '/constructor')).toBeUndefined();
    expect(resolveJsonPointer({}, '/__proto__')).toBeUndefined();
    expect(resolveJsonPointer([], '/length')).toBeUndefined();
  });
});

describe('readResultValue', () => {
  const reader = NOTEBOOK_PAIR.pollArguments[0];
  if (!('fromResult' in reader)) throw new Error('fixture changed');
  const handle = reader.fromResult;

  it('prefers structured content over the text', () => {
    expect(
      readResultValue(
        { text: 'run id: from-text', structuredContent: { run: { id: 7 } } },
        handle,
      ),
    ).toBe('7');
  });

  it('tries the pointers in order', () => {
    expect(
      readResultValue(
        { text: '', structuredContent: { run_id: 'r-2' } },
        handle,
      ),
    ).toBe('r-2');
  });

  it('reads pointers from a text that is a JSON document', () => {
    expect(readResultValue({ text: '{"run":{"id":"r-3"}}' }, handle)).toBe(
      'r-3',
    );
  });

  it('falls back to the pattern over plain text', () => {
    expect(
      readResultValue({ text: 'Started. run id: r-4 (queued)' }, handle),
    ).toBe('r-4');
  });

  it('returns null when nothing matches, and for non-scalar values', () => {
    expect(readResultValue({ text: 'nothing here' }, handle)).toBeNull();
    expect(
      readResultValue(
        { text: '', structuredContent: { run: { id: { nested: true } } } },
        handle,
      ),
    ).toBeNull();
    expect(readResultValue({ text: '{broken json' }, handle)).toBeNull();
  });

  it('returns null for an unusable pattern instead of throwing', () => {
    expect(
      readResultValue({ text: 'abc' }, { pointers: [], textPattern: '([' }),
    ).toBeNull();
  });
});

describe('isSafeHandleValue', () => {
  it('accepts short printable values', () => {
    expect(isSafeHandleValue('01f0-ab_c.9:7')).toBe(true);
    expect(isSafeHandleValue('x'.repeat(MAX_HANDLE_VALUE_CHARS))).toBe(true);
  });

  it('refuses long values, spaces, control and non-ASCII characters', () => {
    expect(isSafeHandleValue('x'.repeat(MAX_HANDLE_VALUE_CHARS + 1))).toBe(
      false,
    );
    expect(isSafeHandleValue('run 7')).toBe(false);
    expect(isSafeHandleValue('run\n7')).toBe(false);
    expect(isSafeHandleValue('rün')).toBe(false);
    expect(isSafeHandleValue('')).toBe(false);
  });
});

describe('readJobState', () => {
  it('classifies without regard to case', () => {
    expect(
      readJobState(
        { text: '', structuredContent: { state: 'RUNNING' } },
        STATUS,
      ),
    ).toEqual({ state: 'running', status: 'RUNNING' });
    expect(
      readJobState(
        { text: '', structuredContent: { state: 'Failed' } },
        STATUS,
      ),
    ).toEqual({ state: 'failed', status: 'Failed' });
  });

  it('treats any other status as finished and a missing one as unknown', () => {
    expect(
      readJobState({ text: '', structuredContent: { state: 'DONE' } }, STATUS),
    ).toEqual({ state: 'finished', status: 'DONE' });
    expect(readJobState({ text: 'plain answer' }, STATUS)).toEqual({
      state: 'unknown',
      status: null,
    });
  });

  it('reads the status from text through the fallback pattern', () => {
    expect(readJobState({ text: 'state: queued' }, STATUS).state).toBe(
      'running',
    );
  });
});

describe('describeStartPollPairProblems', () => {
  it('finds nothing wrong with the fixture pair', () => {
    expect(describeStartPollPairProblems(NOTEBOOK_PAIR)).toEqual([]);
  });

  it('names what is wrong with a broken pair', () => {
    const problems = describeStartPollPairProblems({
      startTool: 'job_run',
      pollTool: 'job_run',
      pollArguments: [{ argument: 'notebook', fromStartArgument: 'notebook' }],
      status: {
        value: { pointers: ['state'], textPattern: 'state: [a-z]+' },
        running: ['running'],
        failed: ['RUNNING'],
      },
    });
    expect(problems).toEqual([
      'start-and-poll pair "job_run" must name different tools',
      'start-and-poll pair "job_run" reads no handle from the start result',
      'start-and-poll pair "job_run" status pointer "state" is not a JSON pointer',
      'start-and-poll pair "job_run" status pattern has no capture group',
      'start-and-poll pair "job_run" lists a status as both running and failed',
    ]);
  });
});
