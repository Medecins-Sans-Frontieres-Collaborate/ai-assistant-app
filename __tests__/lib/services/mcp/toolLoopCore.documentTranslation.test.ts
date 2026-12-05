import type { Session } from 'next-auth';

import type { TranslatableAttachment } from '@/lib/services/chat/tools/documentTranslationAccess';
import { heldTranslationFileRefs } from '@/lib/services/chat/tools/documentTranslationAccess';
import {
  createDocumentTranslationTool,
  restoreCompletedTranslations,
} from '@/lib/services/chat/tools/documentTranslationTool';
import type { BuiltinExecutor } from '@/lib/services/mcp/builtinExecutor';
import {
  ExecutedToolResult,
  ToolLoopProviderStrategy,
  runToolLoopCore,
} from '@/lib/services/mcp/toolLoopCore';
import { toModelToolName } from '@/lib/services/mcp/toolNameMapping';

import { StreamParser } from '@/lib/utils/shared/chat/streamParser';

import type {
  DocumentTranslationPendingReference,
  DocumentTranslationReference,
} from '@/types/documentTranslation';
import type { McpPendingToolCall } from '@/types/mcp';

import { ResolvedMcpServer } from '@/config/mcpCatalog';
import { scanStreamEvents } from '@/lib/streamMarkers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A built-in tool's translation reference on its way to the browser: the
 * loop must copy `documentTranslation` from the tool's result onto the
 * TOOL_CALL_RECORD on BOTH ways a call runs (inside the request, and
 * resumed after an approval pause), and never into the model's text.
 * Both provider loops (OpenAI and Anthropic) run this one core.
 */

vi.mock('@/lib/services/mcp/McpClientService', () => ({
  connectMcp: vi.fn(),
  isMcpAuthError: () => false,
}));

// For the cases that run the REAL tool through the loop: the translation
// service and the person's uploads are played, nothing else.
const mockStartDocumentTranslation = vi.hoisted(() => vi.fn());
const mockReadUploadedFile = vi.hoisted(() => vi.fn());
vi.mock(
  '@/lib/services/documentTranslation/startDocumentTranslation',
  async (importOriginal) => ({
    ...(await importOriginal<object>()),
    startDocumentTranslation: mockStartDocumentTranslation,
  }),
);
vi.mock('@/lib/services/documents/sources/documentSources', () => ({
  readUploadedFile: mockReadUploadedFile,
}));
vi.mock('@/lib/services/observability', () => ({
  getAzureMonitorLogger: () => ({
    logTranslationSuccess: vi.fn(),
    logTranslationError: vi.fn(),
  }),
}));

const SERVER_ID = 'builtin-translation';
const TOOL = 'translate_document';
const server: ResolvedMcpServer = {
  id: SERVER_ID,
  label: 'Document translation',
  url: '',
  transport: 'streamable-http',
  auth: { style: 'none' },
  trusted: true,
  provenance: 'builtin',
};

const JOB_ID = '5b0c1d7e-9a42-4f3b-8c6d-1e2f3a4b5c6d';
const USER_ID = '7c1d2f0a-4b3e-4c8d-9a6f-2e5b8d1c0f37';

const FINISHED: DocumentTranslationReference = {
  originalFilename: 'Annual report 2026.docx',
  originalFileUrl: `/api/document-translation/content/${JOB_ID}?filename=Annual%20report%202026.docx&ext=docx&original=true`,
  translatedFilename: 'Annual report 2026_fr.docx',
  jobId: JOB_ID,
  blobPath: `${USER_ID}/translations/${JOB_ID}.docx`,
  expiresAt: '2026-12-11T10:15:00.000Z',
  targetLanguage: 'fr',
  targetLanguageName: 'French',
  fileExtension: 'docx',
};

const PENDING: DocumentTranslationPendingReference = {
  async: true,
  jobId: JOB_ID,
  originalFilename: 'Contract.pdf',
  originalFileUrl: `/api/document-translation/content/${JOB_ID}?filename=Contract.pdf&ext=pdf&original=true`,
  translatedFilename: 'Contract_fr.pdf',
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

const definition = { name: TOOL, inputSchema: { type: 'object' } };

/** A strategy whose first round calls the tool and whose second answers. */
function callingStrategy(
  argumentsJson: string,
  fed: ExecutedToolResult[][],
): ToolLoopProviderStrategy<string> {
  let round = 0;
  return {
    reconstructTranscript: (messages) => messages,
    appendToolResults: (messages, results) => {
      fed.push(results);
      return messages;
    },
    runModelRound: async (_messages, _servers, _allow, write, started) => {
      started?.();
      round += 1;
      if (round === 1) {
        return {
          finishedWithToolUse: true,
          calls: [
            {
              id: 'call_translate_1',
              name: toModelToolName(SERVER_ID, TOOL),
              argumentsJson,
            },
          ],
          usage: null,
        };
      }
      write('Your translated file is ready below.');
      return { finishedWithToolUse: false, calls: [], usage: null };
    },
  };
}

/** The tool-call records the browser's parser ends up with. */
function recordsOf(body: string) {
  const parser = new StreamParser();
  parser.processChunk(new TextEncoder().encode(body));
  return parser.getToolCallRecords();
}

beforeEach(() => vi.clearAllMocks());

describe('a call that runs inside the request', () => {
  it('puts the finished reference on the record and only the text in the transcript', async () => {
    const fed: ExecutedToolResult[][] = [];
    const executor: BuiltinExecutor = {
      immediate: true,
      instructions: '',
      listTools: async () => [definition],
      requiresApproval: () => false,
      callTool: vi.fn(async () => ({
        resultText: '"Annual report 2026.docx" was translated into French.',
        isError: false,
        documentTranslation: FINISHED,
      })),
    };

    const response = await runToolLoopCore<string>({
      strategy: callingStrategy(
        '{"file":"Annual report 2026.docx","language":"French"}',
        fed,
      ),
      preparedMessages: ['translate it'],
      servers: [server],
      builtinExecutors: { [SERVER_ID]: executor },
      loopRound: 0,
      userId: USER_ID,
      usage,
    });
    const body = await response.text();

    const { events } = scanStreamEvents(body, 0);
    expect(events.some((event) => event.type === 'consent_request')).toBe(
      false,
    );
    const records = recordsOf(body);
    expect(records).toHaveLength(1);
    // Everything the card uses, and not the storage path: it starts with
    // the person's directory id and the browser has no use for it.
    const { blobPath, ...forCard } = FINISHED;
    expect(blobPath).toContain(USER_ID);
    expect(records[0]).toMatchObject({
      id: 'call_translate_1',
      name: TOOL,
      status: 'completed',
    });
    expect(records[0].document_translation).toEqual(forCard);
    expect(body).not.toContain(USER_ID);
    // The model is fed the sentence, never the reference.
    expect(fed).toHaveLength(1);
    expect(fed[0][0].text).toBe(
      '"Annual report 2026.docx" was translated into French.',
    );
    expect(JSON.stringify(fed)).not.toContain(JOB_ID);
  });

  it('puts no reference on the record of a failed call', async () => {
    const executor: BuiltinExecutor = {
      immediate: true,
      instructions: '',
      listTools: async () => [definition],
      callTool: async () => ({
        resultText: 'Unknown file. Available: 1. "Annual report 2026.docx".',
        isError: true,
      }),
    };
    const response = await runToolLoopCore<string>({
      strategy: callingStrategy('{"file":"x.docx","language":"French"}', []),
      preparedMessages: ['translate it'],
      servers: [server],
      builtinExecutors: { [SERVER_ID]: executor },
      loopRound: 0,
      userId: USER_ID,
      usage,
    });
    const [record] = recordsOf(await response.text());
    expect(record.status).toBe('failed');
    expect(record).not.toHaveProperty('document_translation');
  });
});

describe('a call that pauses for approval', () => {
  const executorFor = (
    callTool: BuiltinExecutor['callTool'],
  ): BuiltinExecutor => ({
    immediate: true,
    instructions: '',
    listTools: async () => [definition],
    requiresApproval: (_name, args) =>
      String((args as { file?: string } | null)?.file).endsWith('.pdf'),
    callTool,
  });

  it('asks first: a consent card, and the tool has not run', async () => {
    vi.stubEnv('AUTH_SECRET', 'test-secret');
    const callTool = vi.fn();
    const response = await runToolLoopCore<string>({
      strategy: callingStrategy(
        '{"file":"Contract.pdf","language":"French"}',
        [],
      ),
      preparedMessages: ['translate it'],
      servers: [server],
      builtinExecutors: { [SERVER_ID]: executorFor(callTool) },
      loopRound: 0,
      userId: USER_ID,
      usage,
    });
    const body = await response.text();
    vi.unstubAllEnvs();

    const { events } = scanStreamEvents(body, 0);
    const consent = events.filter((event) => event.type === 'consent_request');
    expect(consent).toHaveLength(1);
    expect(consent[0].payload).toMatchObject({
      kind: 'approval',
      approval_request_id: 'call_translate_1',
      server_id: SERVER_ID,
      server_label: 'Document translation',
      tool_name: TOOL,
      tool_arguments: '{"file":"Contract.pdf","language":"French"}',
    });
    expect(callTool).not.toHaveBeenCalled();
    expect(recordsOf(body)).toEqual([]);
  });

  it('once approved, runs on the resume path and puts the pending reference on the record', async () => {
    const fed: ExecutedToolResult[][] = [];
    const callTool = vi.fn(async () => ({
      resultText: 'The translation of "Contract.pdf" into French has started.',
      isError: false,
      documentTranslation: PENDING,
    }));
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
      preparedMessages: ['translate it', 'One moment.'],
      servers: [server],
      builtinExecutors: { [SERVER_ID]: executorFor(callTool) },
      pendingToolCalls: [
        {
          id: 'call_translate_1',
          serverId: SERVER_ID,
          toolName: TOOL,
          argumentsJson: '{"file":"Contract.pdf","language":"French"}',
        },
      ],
      approvalResponses: [
        { approval_request_id: 'call_translate_1', approve: true },
      ],
      loopRound: 1,
      userId: USER_ID,
      usage,
    });
    const records = recordsOf(await response.text());

    expect(callTool).toHaveBeenCalledOnce();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      id: 'call_translate_1',
      status: 'completed',
      document_translation: PENDING,
    });
    expect(fed[0][0].text).toBe(
      'The translation of "Contract.pdf" into French has started.',
    );
    expect(JSON.stringify(fed)).not.toContain(JOB_ID);
  });

  it('once denied, never runs and leaves no reference', async () => {
    const callTool = vi.fn();
    const strategy: ToolLoopProviderStrategy<string> = {
      reconstructTranscript: (messages) => messages,
      appendToolResults: (messages) => messages,
      runModelRound: async (_messages, _servers, _allow, write, started) => {
        started?.();
        write('Understood, I will not translate it.');
        return { finishedWithToolUse: false, calls: [], usage: null };
      },
    };
    const response = await runToolLoopCore<string>({
      strategy,
      preparedMessages: ['translate it', 'One moment.'],
      servers: [server],
      builtinExecutors: { [SERVER_ID]: executorFor(callTool) },
      pendingToolCalls: [
        {
          id: 'call_translate_1',
          serverId: SERVER_ID,
          toolName: TOOL,
          argumentsJson: '{"file":"Contract.pdf","language":"French"}',
        },
      ],
      approvalResponses: [
        { approval_request_id: 'call_translate_1', approve: false },
      ],
      loopRound: 1,
      userId: USER_ID,
      usage,
    });
    const body = await response.text();
    expect(callTool).not.toHaveBeenCalled();
    expect(body).not.toContain('document_translation');
  });
});

/**
 * The failure this guards against: "translate both into French" with a Word
 * file and a PDF. The Word file is translated at once; the PDF pauses for
 * approval and ends the request. The request that resumes it is rebuilt
 * from the browser's transcript plus ONLY the held call, so the model no
 * longer sees that the Word file is done and asks for it again. That second
 * call must not translate (and charge) the file a second time.
 *
 * Run with the real tool, so the loop, the signed continuation token and
 * the tool are exercised together.
 */
describe('a round that mixes a call run at once with a call held for approval', () => {
  const SESSION = {
    user: { id: USER_ID, displayName: 'Test Person' },
    expires: '2099-01-01T00:00:00.000Z',
  } as unknown as Session;
  const uploadUrl = (seed: string, extension: string): string =>
    `/api/file/${seed.repeat(64).slice(0, 64)}.${extension}`;
  const REPORT: TranslatableAttachment = {
    number: 1,
    filename: 'Annual report 2026.docx',
    url: uploadUrl('a', 'docx'),
  };
  const CONTRACT: TranslatableAttachment = {
    number: 2,
    filename: 'Contract.pdf',
    url: uploadUrl('b', 'pdf'),
  };
  const toolName = toModelToolName(SERVER_ID, TOOL);

  /** A strategy that plays the given rounds of tool calls, then answers. */
  function scripted(
    rounds: Array<Array<{ id: string; argumentsJson: string }>>,
    fed: ExecutedToolResult[][],
  ): ToolLoopProviderStrategy<string> {
    let round = 0;
    return {
      reconstructTranscript: (messages) => messages,
      appendToolResults: (messages, results) => {
        fed.push(results);
        return messages;
      },
      runModelRound: async (_messages, _servers, _allow, write, started) => {
        started?.();
        const calls = rounds[round] ?? [];
        round += 1;
        if (calls.length === 0) {
          write('Both files are translated.');
          return { finishedWithToolUse: false, calls: [], usage: null };
        }
        return {
          finishedWithToolUse: true,
          calls: calls.map((call) => ({ ...call, name: toolName })),
          usage: null,
        };
      },
    };
  }

  /** The files startDocumentTranslation was asked to translate, in order. */
  const translatedFiles = (): string[] =>
    mockStartDocumentTranslation.mock.calls.map(
      ([input]) =>
        (input as { document: { filename: string } }).document.filename,
    );

  beforeEach(() => {
    vi.stubEnv('AUTH_SECRET', 'test-secret');
    mockReadUploadedFile.mockImplementation(async (_session, url: string) => ({
      data: Buffer.from(`bytes of ${url}`),
      type: url.split('.').pop(),
    }));
    mockStartDocumentTranslation.mockImplementation(
      async (input: { document: { filename: string } }) =>
        input.document.filename.endsWith('.pdf') ? PENDING : FINISHED,
    );
  });
  afterEach(() => vi.unstubAllEnvs());

  /** Runs the paused request and returns what the browser would echo back. */
  async function pausedRequest(
    calls: Array<Array<{ id: string; argumentsJson: string }>>,
  ): Promise<{ pending: McpPendingToolCall[]; body: string }> {
    const tool = createDocumentTranslationTool({
      session: SESSION,
      candidates: [REPORT, CONTRACT],
    })!;
    const response = await runToolLoopCore<string>({
      strategy: scripted(calls, []),
      preparedMessages: ['translate both into French'],
      servers: [server],
      builtinExecutors: { [SERVER_ID]: tool },
      loopRound: 0,
      userId: USER_ID,
      usage,
    });
    const body = await response.text();
    const consents = scanStreamEvents(body, 0).events.filter(
      (event) => event.type === 'consent_request',
    );
    return {
      body,
      pending: consents.map((event) => {
        const payload = event.payload as {
          approval_request_id: string;
          server_id: string;
          tool_name: string;
          tool_arguments: string;
          continuation_token?: string;
        };
        return {
          id: payload.approval_request_id,
          serverId: payload.server_id,
          toolName: payload.tool_name,
          argumentsJson: payload.tool_arguments,
          continuationToken: payload.continuation_token,
        };
      }),
    };
  }

  /**
   * Runs the request that resumes an approved pause, with the tool built
   * the way the chat handler builds it, on a model that asks for the Word
   * file AGAIN (it cannot see that it was done).
   */
  async function resumedRequest(
    pending: McpPendingToolCall[],
    candidates: TranslatableAttachment[],
  ) {
    const fed: ExecutedToolResult[][] = [];
    const tool = createDocumentTranslationTool({
      session: SESSION,
      candidates,
      heldFileRefs: heldTranslationFileRefs(pending),
      completed: restoreCompletedTranslations(USER_ID, pending),
    })!;
    const response = await runToolLoopCore<string>({
      strategy: scripted(
        [
          [
            {
              id: 'call_report_again',
              argumentsJson:
                '{"file":"Annual report 2026.docx","language":"French"}',
            },
          ],
        ],
        fed,
      ),
      preparedMessages: ['translate both into French', 'One moment.'],
      servers: [server],
      builtinExecutors: { [SERVER_ID]: tool },
      pendingToolCalls: pending,
      approvalResponses: pending.map((call) => ({
        approval_request_id: call.id,
        approve: true,
      })),
      loopRound: 1,
      userId: USER_ID,
      usage,
    });
    return { fed, records: recordsOf(await response.text()) };
  }

  const BOTH_IN_ONE_ROUND = [
    [
      {
        id: 'call_report',
        argumentsJson: '{"file":"Annual report 2026.docx","language":"French"}',
      },
      // By number, as the tool's description allows.
      { id: 'call_contract', argumentsJson: '{"file":2,"language":"French"}' },
    ],
  ];

  it('translates the Word file at once and holds the PDF, self-described', async () => {
    const { pending, body } = await pausedRequest(BOTH_IN_ONE_ROUND);

    expect(translatedFiles()).toEqual(['Annual report 2026.docx']);
    expect(recordsOf(body).map((record) => record.id)).toEqual(['call_report']);
    expect(pending).toHaveLength(1);
    // The held call names its file, not "2": the card can show the name and
    // the resumed request does not depend on this request's numbering.
    expect(JSON.parse(pending[0].argumentsJson)).toEqual({
      file: 'Contract.pdf',
      language: 'fr',
      file_ref: CONTRACT.url,
    });
    expect(pending[0].continuationToken).toMatch(/^v2\./);
  });

  it('signs no state into the token when nothing was translated before the pause', async () => {
    const { pending } = await pausedRequest([[BOTH_IN_ONE_ROUND[0][1]]]);
    expect(translatedFiles()).toEqual([]);
    expect(pending).toHaveLength(1);
    // The plain token: the state-carrying form is only used when needed.
    expect(pending[0].continuationToken).toMatch(/^v1\./);
  });

  it('translates each file exactly once when the resumed model asks for the Word file again', async () => {
    const { pending } = await pausedRequest(BOTH_IN_ONE_ROUND);
    const { fed, records } = await resumedRequest(pending, [REPORT, CONTRACT]);

    expect(translatedFiles()).toEqual([
      'Annual report 2026.docx',
      'Contract.pdf',
    ]);
    // The approved PDF's result tells the model what was done before.
    expect(fed[0][0].text).toContain(
      '(do not translate these again): "Annual report 2026.docx" into French.',
    );
    // The repeat is answered, with no second card.
    expect(fed[1][0].text).toMatch(/^Already translated into French/);
    const repeat = records.find((record) => record.id === 'call_report_again');
    expect(repeat?.status).toBe('completed');
    expect(repeat).not.toHaveProperty('document_translation');
    expect(
      records.filter((record) => record.document_translation),
    ).toHaveLength(1);
  });

  it('does the same when the Word file was translated one round before the PDF was held', async () => {
    const { pending } = await pausedRequest([
      [BOTH_IN_ONE_ROUND[0][0]],
      [BOTH_IN_ONE_ROUND[0][1]],
    ]);
    expect(pending).toHaveLength(1);
    await resumedRequest(pending, [REPORT, CONTRACT]);
    expect(translatedFiles()).toEqual([
      'Annual report 2026.docx',
      'Contract.pdf',
    ]);
  });

  it('translates the approved PDF when the resumed request lists the files in another order', async () => {
    const { pending } = await pausedRequest(BOTH_IN_ONE_ROUND);
    // The message window slid: what was number 2 is now number 1.
    await resumedRequest(pending, [
      { ...CONTRACT, number: 1 },
      { ...REPORT, number: 2 },
    ]);
    expect(translatedFiles()).toEqual([
      'Annual report 2026.docx',
      'Contract.pdf',
    ]);
  });

  it('translates the Word file again when the token does not verify (no proof it was done)', async () => {
    // The boundary: without the signed state there is nothing to go by.
    const { pending } = await pausedRequest(BOTH_IN_ONE_ROUND);
    const unsigned = pending.map((call) => ({
      ...call,
      continuationToken: undefined,
    }));
    await resumedRequest(unsigned, [REPORT, CONTRACT]);
    expect(translatedFiles()).toEqual([
      'Annual report 2026.docx',
      'Contract.pdf',
      'Annual report 2026.docx',
    ]);
  });
});
