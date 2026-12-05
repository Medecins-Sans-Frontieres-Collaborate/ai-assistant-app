import type { M365BuiltinExecutor } from '@/lib/services/m365/tools/executor';
import {
  M365_BUILTIN_SERVER_ID,
  M365_BUILTIN_SERVER_LABEL,
} from '@/lib/services/m365/tools/toolCatalog';
import {
  ExecutedToolResult,
  ToolLoopProviderStrategy,
  runToolLoopCore,
} from '@/lib/services/mcp/toolLoopCore';

import {
  FILES_TRANSLATE_TOOL,
  describeStartedTranslation,
} from '@/lib/utils/shared/chat/documentTranslationToolCalls';
import { StreamParser } from '@/lib/utils/shared/chat/streamParser';

import type { DocumentTranslationPendingReference } from '@/types/documentTranslation';

import { ResolvedMcpServer } from '@/config/mcpCatalog';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A Microsoft 365 tool's translation reference on its way to the browser.
 * Microsoft 365 calls always pause for the approval rules, so they run on
 * the RESUME path: that is where the loop must copy `documentTranslation`
 * from the executor's result onto the TOOL_CALL_RECORD, show the person
 * the executor's summary line, and still give the model the full text.
 */

vi.mock('@/lib/services/mcp/McpClientService', () => ({
  connectMcp: vi.fn(),
  isMcpAuthError: () => false,
}));

const server: ResolvedMcpServer = {
  id: M365_BUILTIN_SERVER_ID,
  label: M365_BUILTIN_SERVER_LABEL,
  url: '',
  transport: 'streamable-http',
  auth: { style: 'none' },
  trusted: true,
  provenance: 'builtin',
};

const JOB_ID = '5b0c1d7e-9a42-4f3b-8c6d-1e2f3a4b5c6d';
const USER_ID = '7c1d2f0a-4b3e-4c8d-9a6f-2e5b8d1c0f37';
const FILE_ID = `b!${'Kx7Qm2ZpR4tVw8Yb'.repeat(4)}/01${'K7QW3ZPLMNOA4RST'.repeat(2)}`;
const ARGUMENTS = JSON.stringify({ fileId: FILE_ID, language: 'French' });
const MODEL_TEXT =
  'The translation of "Framework agreement.pdf" into French has started and takes a few minutes. The user sees a card with the download under your reply.';

const PENDING: DocumentTranslationPendingReference = {
  async: true,
  jobId: JOB_ID,
  originalFilename: 'Framework agreement.pdf',
  originalFileUrl: `/api/document-translation/content/${JOB_ID}?filename=Framework%20agreement.pdf&ext=pdf&original=true`,
  translatedFilename: 'Framework agreement_fr.pdf',
  targetLanguage: 'fr',
  targetLanguageName: 'French',
  fileExtension: 'pdf',
  submittedAt: '2026-12-04T10:15:00.000Z',
};

const usage = {
  modelId: 'claude-sonnet-5',
  region: 'EU' as const,
  onUsage: vi.fn(),
};

/** The Microsoft 365 executor's shape, with one tool whose call is played. */
function executorWith(
  callTool: M365BuiltinExecutor['callTool'],
): M365BuiltinExecutor {
  return {
    instructions: '',
    listTools: async () => [
      { name: FILES_TRANSLATE_TOOL, inputSchema: { type: 'object' } },
    ],
    callTool,
    recordOutput: (_name, _args, result) =>
      result.isError || !result.documentTranslation
        ? result.resultText
        : describeStartedTranslation(result.documentTranslation),
  };
}

/** Runs the approved (or denied) pending call and returns what came of it. */
async function resume(
  callTool: M365BuiltinExecutor['callTool'],
  approve: boolean,
) {
  const fed: ExecutedToolResult[][] = [];
  const strategy: ToolLoopProviderStrategy<string> = {
    reconstructTranscript: (messages) => messages,
    appendToolResults: (messages, results) => {
      fed.push(results);
      return messages;
    },
    runModelRound: async (_messages, _servers, _allow, write, started) => {
      started?.();
      write('The translation has started.');
      return { finishedWithToolUse: false, calls: [], usage: null };
    },
  };
  const response = await runToolLoopCore<string>({
    strategy,
    preparedMessages: ['translate the framework agreement', 'One moment.'],
    servers: [server],
    builtinExecutor: executorWith(callTool),
    pendingToolCalls: [
      {
        id: 'call_files_translate_1',
        serverId: M365_BUILTIN_SERVER_ID,
        toolName: FILES_TRANSLATE_TOOL,
        argumentsJson: ARGUMENTS,
      },
    ],
    approvalResponses: [
      { approval_request_id: 'call_files_translate_1', approve },
    ],
    loopRound: 1,
    userId: USER_ID,
    usage,
  });
  const parser = new StreamParser();
  parser.processChunk(new TextEncoder().encode(await response.text()));
  return { records: parser.getToolCallRecords(), fed };
}

beforeEach(() => vi.clearAllMocks());

describe('a Microsoft 365 translation resumed after approval', () => {
  it('puts the reference on the record, the summary line in its output, and only the text in the transcript', async () => {
    const callTool = vi.fn(async () => ({
      resultText: MODEL_TEXT,
      isError: false,
      documentTranslation: PENDING,
    }));

    const { records, fed } = await resume(callTool, true);

    expect(callTool).toHaveBeenCalledOnce();
    expect(callTool.mock.calls[0].slice(0, 2)).toEqual([
      FILES_TRANSLATE_TOOL,
      { fileId: FILE_ID, language: 'French' },
    ]);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      id: 'call_files_translate_1',
      status: 'completed',
      document_translation: PENDING,
      // The person reads a plain line, not the advice written for the model.
      output: 'Started translating "Framework agreement.pdf" into French',
    });
    expect(fed[0][0].text).toBe(MODEL_TEXT);
    expect(JSON.stringify(fed)).not.toContain(JOB_ID);
  });

  it('puts no reference on the record of a call that failed', async () => {
    const refusal =
      "Not started: today's allowance of 20 document translations is used up (0 left). Tell the user; do not try again today.";
    const callTool = vi.fn(async () => ({
      resultText: refusal,
      isError: true,
      // Even if an executor wrongly sent one, a failed record carries none.
      documentTranslation: PENDING,
    }));

    const { records } = await resume(callTool, true);

    expect(records).toHaveLength(1);
    expect(records[0].status).toBe('failed');
    expect(records[0]).not.toHaveProperty('document_translation');
    expect(JSON.stringify(records[0])).toContain('used up');
  });

  it('never runs a call the person declined', async () => {
    const callTool = vi.fn();
    const { records } = await resume(callTool, false);
    expect(callTool).not.toHaveBeenCalled();
    expect(
      records.filter((record) => record.document_translation),
    ).toHaveLength(0);
  });
});
