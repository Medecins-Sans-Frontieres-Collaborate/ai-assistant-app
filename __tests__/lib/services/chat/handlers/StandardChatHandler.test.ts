import { StandardChatService } from '@/lib/services/chat/StandardChatService';
import { StandardChatHandler } from '@/lib/services/chat/handlers/StandardChatHandler';
import { ChatContext } from '@/lib/services/chat/pipeline/ChatContext';
import { DocumentsUnreadableError } from '@/lib/services/chat/processors/documentFailure';

import { Message, MessageType } from '@/types/chat';
import { ErrorCode, PipelineError } from '@/types/errors';

import { createTestChatContext } from '../testUtils';

import { describe, expect, it, vi } from 'vitest';

// Passthrough spy on the M365 executor factory: the mail-screen override
// threading test asserts the payload field reaches the executor OPTIONS,
// which the real factory keeps private.
const createM365ToolExecutorSpy = vi.hoisted(() => vi.fn());
vi.mock('@/lib/services/m365/tools/executor', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/lib/services/m365/tools/executor')>();
  createM365ToolExecutorSpy.mockImplementation(actual.createM365ToolExecutor);
  return { ...actual, createM365ToolExecutor: createM365ToolExecutorSpy };
});

// The consent probe mints Graph tokens; these tests decide its answer.
const probeScopesMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/services/m365/tools/scopeProbe', () => ({
  probeScopes: probeScopesMock,
}));

// The daily-budget helper, so a test can see which context and key the
// handler binds the connector budget hook to.
const consumeToolBudgetMock = vi.hoisted(() => vi.fn(async () => true));
const BUDGET_RESERVATION = vi.hoisted(() => ({
  allowed: true,
  refund: async () => {},
}));
const reserveToolBudgetMock = vi.hoisted(() =>
  vi.fn(async () => BUDGET_RESERVATION),
);
vi.mock('@/lib/services/limits/toolBudget', () => ({
  consumeToolBudget: consumeToolBudgetMock,
  reserveToolBudget: reserveToolBudgetMock,
}));

// buildFinalMessages/executeStage are private/protected; expose them via a
// narrow cast for unit tests.
type HandlerInternals = {
  buildFinalMessages(context: ChatContext): Message[];
  executeStage(context: ChatContext): Promise<ChatContext>;
};

function createHandler(): HandlerInternals {
  const service = {} as StandardChatService;
  return new StandardChatHandler(service) as unknown as HandlerInternals;
}

describe('StandardChatHandler transcription-only metadata', () => {
  it.each(['ht', 'so', 'haw'])(
    'emits the %s caution independently of spoken content',
    async (language) => {
      const languageMetadata = { language, officiallySupported: false };
      const context = createTestChatContext({
        messages: [
          { role: 'user', content: '', messageType: MessageType.FILE },
        ],
        processedContent: {
          transcripts: [
            {
              filename: 'audio.wav',
              transcript: 'spoken content',
              languageMetadata,
            },
          ],
        },
      });
      const result = await createHandler().executeStage(context);
      const body = await result.response!.text();
      expect(body.split('\n\n<<<METADATA_START>>>')[0]).toBe('spoken content');
      const metadata = JSON.parse(
        body.split('<<<METADATA_START>>>')[1].split('<<<METADATA_END>>>')[0],
      );
      expect(metadata.transcript.languageMetadata).toEqual(languageMetadata);
    },
  );
});

describe('StandardChatHandler.buildFinalMessages', () => {
  it('injects fileSummaries into the last message when content is a plain string', () => {
    const handler = createHandler();
    const context = createTestChatContext({
      messages: [
        {
          role: 'user',
          content: 'Summarize this for me',
          messageType: MessageType.TEXT,
        },
      ],
      processedContent: {
        fileSummaries: [
          {
            filename: 'report.xlsx',
            summary: 'Revenue grew 12% YoY',
            originalContent: '',
          },
        ],
      },
    });

    const result = handler.buildFinalMessages(context);

    expect(result).toHaveLength(1);
    const content = result[0].content;
    expect(typeof content).toBe('string');
    expect(content as string).toContain('Summarize this for me');
    expect(content as string).toContain('[Document summary: report.xlsx]');
    expect(content as string).toContain('Revenue grew 12% YoY');
  });

  it('composes processedContent on top of enrichedMessages (web search + file summary)', () => {
    const handler = createHandler();

    // Simulate what ToolRouterEnricher does when web search runs:
    // prepend search context to the last user message and store as enrichedMessages.
    const enrichedLastContent =
      'Web Search results:\n\nlatest MSF news...\n\n---\n\nWhat happened?';

    const context = createTestChatContext({
      messages: [
        {
          role: 'user',
          content: 'What happened?',
          messageType: MessageType.TEXT,
        },
      ],
      enrichedMessages: [
        {
          role: 'user',
          content: enrichedLastContent,
          messageType: MessageType.TEXT,
        },
      ],
      processedContent: {
        fileSummaries: [
          {
            filename: 'brief.pdf',
            summary: 'Operational brief text',
            originalContent: '',
          },
        ],
      },
    });

    const result = handler.buildFinalMessages(context);

    expect(result).toHaveLength(1);
    const content = result[0].content as string;
    // Search context from enrichedMessages is preserved
    expect(content).toContain('Web Search results');
    expect(content).toContain('latest MSF news');
    // File summary from processedContent is also present
    expect(content).toContain('[Document summary: brief.pdf]');
    expect(content).toContain('Operational brief text');
  });

  it('injects fileSummaries into array-content messages and drops file_url items', () => {
    const handler = createHandler();
    const context = createTestChatContext({
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Summarize this for me' },
            {
              type: 'file_url',
              url: 'https://example.com/report.xlsx',
              originalFilename: 'report.xlsx',
            },
          ],
          messageType: MessageType.FILE,
        },
      ],
      processedContent: {
        fileSummaries: [
          {
            filename: 'report.xlsx',
            summary: 'Revenue grew 12% YoY',
            originalContent: '',
          },
        ],
      },
    });

    const result = handler.buildFinalMessages(context);

    expect(result).toHaveLength(1);
    const content = result[0].content;
    // Only one text item remains; stripUnsupportedContentTypes collapses to a string
    expect(typeof content).toBe('string');
    expect(content as string).toContain('Summarize this for me');
    expect(content as string).toContain('[Document summary: report.xlsx]');
    expect(content as string).toContain('Revenue grew 12% YoY');
    // file_url must not leak through
    expect(content as string).not.toContain('file_url');
    expect(content as string).not.toContain('https://example.com/report.xlsx');
  });

  it('passes messages through unchanged when neither enrichedMessages nor processedContent has injectable content', () => {
    const handler = createHandler();
    const context = createTestChatContext({
      messages: [
        {
          role: 'user',
          content: 'Hello there',
          messageType: MessageType.TEXT,
        },
      ],
      processedContent: {},
    });

    const result = handler.buildFinalMessages(context);

    expect(result).toHaveLength(1);
    expect(result[0].content).toBe('Hello there');
  });
});

describe('StandardChatHandler.buildFinalMessages — earlier uploads in history', () => {
  const upload = (filename: string, text?: string): Message =>
    ({
      role: 'user',
      content: [
        ...(text ? [{ type: 'text', text }] : []),
        {
          type: 'file_url',
          url: `/api/file/${filename}`,
          originalFilename: filename,
        },
      ],
      messageType: MessageType.FILE,
    }) as unknown as Message;

  const build = (messages: Message[]): Message[] =>
    createHandler().buildFinalMessages(createTestChatContext({ messages }));

  it('names a file-only history message instead of reporting a processing failure', () => {
    const result = build([
      upload('Strategy.docx'),
      { role: 'assistant', content: 'Got it.', messageType: MessageType.TEXT },
      { role: 'user', content: 'Compare them', messageType: MessageType.TEXT },
    ]);

    expect(result[0].content).toBe(
      '[Attached file: Strategy.docx. Its content is not repeated in this message.]',
    );
    expect(JSON.stringify(result)).not.toContain('could not be processed');
    expect(JSON.stringify(result)).not.toContain('file_url');
  });

  it('keeps the user text and appends the file reference to it', () => {
    const result = build([
      upload('Trends.docx', 'Here is the report'),
      { role: 'user', content: 'Thoughts?', messageType: MessageType.TEXT },
    ]);

    expect(result[0].content).toBe(
      'Here is the report\n\n[Attached file: Trends.docx. Its content is not repeated in this message.]',
    );
  });

  it('leaves messages without attachments untouched', () => {
    const messages: Message[] = [
      { role: 'user', content: 'Hello', messageType: MessageType.TEXT },
    ];
    expect(build(messages)).toEqual(messages);
  });
});

describe('StandardChatHandler — custom-source (byom) glue', () => {
  const BYOM_ENDPOINT = 'https://my-acct.services.ai.azure.com';

  // The seam under test is the REAL executeStage wiring: only the service it
  // hands off to is mocked.
  function createByomSetup() {
    const handleChat = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ text: 'ok' }), {
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const handler = new StandardChatHandler({
      handleChat,
    } as unknown as StandardChatService) as unknown as HandlerInternals;
    return { handler, handleChat };
  }

  function byomContext(overrides: Partial<ChatContext> = {}): ChatContext {
    const credential = {
      getToken: vi.fn(),
    } as unknown as ChatContext['userCredential'];
    return {
      ...createTestChatContext({
        model: {
          id: 'byom-abc123-my-gpt',
          name: 'my-gpt',
          isCustomSourceModel: true,
        },
        stream: false,
      }),
      foundryEndpoint: BYOM_ENDPOINT,
      userCredential: credential,
      ...overrides,
    };
  }

  it('passes the middleware-resolved endpoint + credential to the service as customSource', async () => {
    const { handler, handleChat } = createByomSetup();
    const context = byomContext();

    const result = await handler.executeStage(context);

    expect(handleChat).toHaveBeenCalledTimes(1);
    expect(handleChat).toHaveBeenCalledWith(
      expect.objectContaining({
        model: context.model,
        customSource: {
          endpoint: BYOM_ENDPOINT,
          credential: context.userCredential,
        },
      }),
    );
    expect(result.response).toBeDefined();
  });

  it('throws MODEL_UNAVAILABLE when a byom model lost its resolved endpoint', async () => {
    const { handler, handleChat } = createByomSetup();

    const promise = handler.executeStage(
      byomContext({ foundryEndpoint: undefined }),
    );

    await expect(promise).rejects.toBeInstanceOf(PipelineError);
    await expect(promise).rejects.toMatchObject({
      code: ErrorCode.MODEL_UNAVAILABLE,
    });
    // Fail closed: the byom request must never reach the app's clients.
    expect(handleChat).not.toHaveBeenCalled();
  });

  it('throws MODEL_UNAVAILABLE when a byom model lost its user credential', async () => {
    const { handler, handleChat } = createByomSetup();

    await expect(
      handler.executeStage(byomContext({ userCredential: undefined })),
    ).rejects.toMatchObject({ code: ErrorCode.MODEL_UNAVAILABLE });
    expect(handleChat).not.toHaveBeenCalled();
  });

  it('never builds customSource for a non-byom model, even with endpoint/credential in context', async () => {
    const { handler, handleChat } = createByomSetup();
    const context = byomContext({
      model: {
        id: 'gpt-5.2-chat',
        name: 'GPT-5.2 Chat',
        maxLength: 128000,
        tokenLimit: 16384,
      },
    });

    await handler.executeStage(context);

    expect(handleChat).toHaveBeenCalledWith(
      expect.objectContaining({ customSource: undefined }),
    );
  });
});

describe('StandardChatHandler — builtin M365 server seam', () => {
  // Same seam as the byom tests: REAL executeStage, mocked service.
  function createM365Setup() {
    const handleChat = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ text: 'ok' }), {
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const handler = new StandardChatHandler({
      handleChat,
    } as unknown as StandardChatService) as unknown as HandlerInternals;
    // Nothing consented unless a test says otherwise.
    probeScopesMock.mockResolvedValue({
      granted: new Set<string>(),
      unverified: new Set<string>(),
    });
    return { handler, handleChat };
  }

  const builtinEntry = {
    id: 'builtin-m365',
    name: 'Microsoft 365',
    builtin: true,
  };

  function m365Context(overrides: Partial<ChatContext> = {}): ChatContext {
    return {
      ...createTestChatContext({ stream: false }),
      mcpServers: [builtinEntry],
      request: {} as ChatContext['request'],
      ...overrides,
    };
  }

  it('hands the tool loop a connector budget hook bound to this request', async () => {
    const { handler, handleChat } = createM365Setup();
    const context = m365Context();

    await handler.executeStage(context);

    // A reservation, not a plain boolean: the loop gives the unit back
    // for a call it never sends.
    const hook = handleChat.mock.calls[0][0].mcpConsumeBudget as (
      limitKey: string,
    ) => Promise<{ allowed: boolean; refund?: () => Promise<void> }>;
    reserveToolBudgetMock.mockClear();
    await expect(hook('feature.mcp.toolCallsPerDay')).resolves.toBe(
      BUDGET_RESERVATION,
    );
    expect(reserveToolBudgetMock).toHaveBeenCalledTimes(1);
    expect(reserveToolBudgetMock).toHaveBeenCalledWith(
      context,
      'feature.mcp.toolCallsPerDay',
    );
  });

  it('builds the synthetic builtin server + executor when session and request are present', async () => {
    const { handler, handleChat } = createM365Setup();

    await handler.executeStage(m365Context());

    expect(handleChat).toHaveBeenCalledTimes(1);
    const request = handleChat.mock.calls[0][0];
    expect(request.mcpServers).toEqual([
      {
        id: 'builtin-m365',
        label: 'Microsoft 365',
        url: '',
        transport: 'streamable-http',
        auth: { style: 'none' },
        trusted: true,
        provenance: 'builtin',
      },
      {
        id: 'builtin-m365-open',
        label: 'Microsoft 365',
        url: '',
        transport: 'streamable-http',
        auth: { style: 'none' },
        trusted: true,
        provenance: 'builtin',
        // No scope is granted here, so no group is offered.
        offeredGroups: [],
      },
    ]);
    // Nothing is listed until a group is opened, and opening runs inside
    // the request.
    expect(request.builtinExecutor.dynamicTools).toBe(true);
    expect(request.builtinExecutor.instructions).toBe('');
    expect(request.builtinExecutors['builtin-m365-open'].immediate).toBe(true);
    expect(request.builtinExecutor).toBeDefined();
    expect(typeof request.builtinExecutor.listTools).toBe('function');
    expect(typeof request.builtinExecutor.callTool).toBe('function');
  });

  it('gives the prompt and m365_open the same groups: those the consent covers, plus those it could not verify', async () => {
    const { handler, handleChat } = createM365Setup();
    // Mail and calendar granted; the transcript scopes failed to verify;
    // everything else refused.
    probeScopesMock.mockResolvedValue({
      granted: new Set(['Mail.Read', 'Calendars.ReadWrite']),
      unverified: new Set([
        'OnlineMeetings.Read',
        'OnlineMeetingTranscript.Read.All',
      ]),
    });

    await handler.executeStage(m365Context());

    const request = handleChat.mock.calls[0][0];
    const openServer = request.mcpServers.find(
      (server: { id: string }) => server.id === 'builtin-m365-open',
    );
    expect(openServer.offeredGroups).toContain('mail');
    expect(openServer.offeredGroups).toContain('calendar');
    expect(openServer.offeredGroups).toContain('meetings');
    expect(openServer.offeredGroups).not.toContain('tasks');
    expect(openServer.offeredGroups).not.toContain('files');

    const opener = request.builtinExecutors['builtin-m365-open'];
    const [declared] = await opener.listTools();
    expect(declared.inputSchema.properties.groups.items.enum).toEqual(
      openServer.offeredGroups,
    );
    // The unverified group answers "try again", not "not granted".
    const unchecked = await opener.callTool('m365_open', {
      groups: ['meetings'],
    });
    expect(unchecked.resultText).toMatch(/^Could not be checked just now/);
  });

  it('skips the builtin server (no throw) when the context has no request', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { handler, handleChat } = createM365Setup();

    await handler.executeStage(m365Context({ request: undefined }));

    const request = handleChat.mock.calls[0][0];
    expect(request.mcpServers).toBeUndefined();
    expect(request.builtinExecutor).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('builtin-m365'));
    warn.mockRestore();
  });

  it('threads payload m365MailScreenOverrides into the executor as screenOverrideIds', async () => {
    const { handler } = createM365Setup();

    await handler.executeStage(
      m365Context({ m365MailScreenOverrides: ['AAMkAGI2-flagged=1'] }),
    );

    expect(createM365ToolExecutorSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        screenOverrideIds: ['AAMkAGI2-flagged=1'],
      }),
    );
  });

  it('ignores a builtin entry with an unknown id', async () => {
    const { handler, handleChat } = createM365Setup();

    await handler.executeStage(
      m365Context({
        mcpServers: [{ id: 'builtin-other', name: 'Nope', builtin: true }],
      }),
    );

    const request = handleChat.mock.calls[0][0];
    expect(request.mcpServers).toBeUndefined();
    expect(request.builtinExecutor).toBeUndefined();
  });
});

/**
 * The attachment reader: offered when the prompt carries a file only in
 * part and the model can use tools; never otherwise.
 */
describe('StandardChatHandler — attachment reader', () => {
  const CLAUDE = {
    id: 'claude-sonnet-5',
    sdk: 'anthropic-foundry',
    supportsTools: true,
  } as unknown as ChatContext['model'];
  const MISTRAL = {
    id: 'Mistral-Large-3',
    sdk: 'openai',
  } as unknown as ChatContext['model'];

  function setup() {
    const handleChat = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ text: 'ok' }), {
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const handler = new StandardChatHandler({
      handleChat,
    } as unknown as StandardChatService) as unknown as HandlerInternals;
    return { handler, handleChat };
  }

  const summarized = (model: ChatContext['model']): ChatContext =>
    ({
      ...createTestChatContext({
        model,
        messages: [
          {
            role: 'user',
            content: 'What does table 4 say?',
            messageType: MessageType.TEXT,
          },
        ],
        processedContent: {
          fileSummaries: [
            {
              filename: 'report.pdf',
              summary: 'An annual report.',
              originalContent: '',
            },
          ],
        },
      }),
      attachmentTexts: { 'report.pdf': 'Table 4: 61 % → 83 %' },
    }) as ChatContext;

  it('registers the reader for a tool-capable model', async () => {
    const { handler, handleChat } = setup();
    await handler.executeStage(summarized(CLAUDE));
    const request = handleChat.mock.calls[0][0];
    expect(request.mcpServers).toEqual([
      expect.objectContaining({
        id: 'builtin-attachments',
        provenance: 'builtin',
      }),
    ]);
    const reader = request.builtinExecutors['builtin-attachments'];
    expect(reader.immediate).toBe(true);
    const read = await reader.callTool('read_attachment', {
      filename: 'report.pdf',
    });
    expect(read.resultText).toContain('Table 4: 61 % → 83 %');
  });

  it('offers nothing to a model without tools', async () => {
    const { handler, handleChat } = setup();
    await handler.executeStage(summarized(MISTRAL));
    const request = handleChat.mock.calls[0][0];
    expect(request.mcpServers).toBeUndefined();
  });

  it('tells the model the full text is reachable only when it is', () => {
    const { handler } = setup();
    const withTools = handler.buildFinalMessages(summarized(CLAUDE));
    expect(withTools[0].content as string).toContain('read_attachment');
    expect(withTools[0].content as string).not.toContain(
      'cannot be passed to you',
    );
    const without = handler.buildFinalMessages(summarized(MISTRAL));
    expect(without[0].content as string).toContain('cannot be passed to you');
  });
});

describe('StandardChatHandler: whole-file translation tool', () => {
  const TRANSLATION_SERVER_ID = 'builtin-translation';
  const CLAUDE = {
    id: 'claude-sonnet-5',
    sdk: 'anthropic-foundry',
    supportsTools: true,
  } as unknown as ChatContext['model'];
  const MISTRAL = {
    id: 'Mistral-Large-3',
    sdk: 'openai',
  } as unknown as ChatContext['model'];
  const REPORT_URL = `/api/file/${'a'.repeat(64)}.docx`;

  function setup() {
    const handleChat = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ text: 'ok' }), {
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const handler = new StandardChatHandler({
      handleChat,
    } as unknown as StandardChatService) as unknown as HandlerInternals;
    return { handler, handleChat };
  }

  const withFile = (
    model: ChatContext['model'],
    filename: string,
    url: string,
  ): ChatContext =>
    createTestChatContext({
      model,
      messages: [
        {
          role: 'user',
          messageType: MessageType.FILE,
          content: [
            { type: 'text', text: 'Translate this into French' },
            { type: 'file_url', url, originalFilename: filename },
          ],
        },
      ],
    });

  const textOnly = (model: ChatContext['model']): ChatContext =>
    createTestChatContext({
      model,
      messages: [
        {
          role: 'user',
          content: 'Translate "bonjour" into English',
          messageType: MessageType.TEXT,
        },
      ],
    });

  it('lists the tool when a translatable file is attached', async () => {
    const { handler, handleChat } = setup();
    await handler.executeStage(
      withFile(CLAUDE, 'Annual report 2026.docx', REPORT_URL),
    );
    const request = handleChat.mock.calls[0][0];
    expect(request.mcpServers).toEqual([
      expect.objectContaining({
        id: TRANSLATION_SERVER_ID,
        provenance: 'builtin',
        url: '',
      }),
    ]);
    const tool = request.builtinExecutors[TRANSLATION_SERVER_ID];
    expect(tool.immediate).toBe(true);
    const tools = await tool.listTools();
    expect(tools.map((entry: { name: string }) => entry.name)).toEqual([
      'translate_document',
    ]);
    expect(JSON.stringify(tools[0].inputSchema)).toContain(
      'Annual report 2026.docx',
    );
  });

  it('lists no such server on a turn without files', async () => {
    const { handler, handleChat } = setup();
    await handler.executeStage(textOnly(CLAUDE));
    const request = handleChat.mock.calls[0][0];
    expect(request.mcpServers).toBeUndefined();
    expect(request.builtinExecutors).not.toHaveProperty(TRANSLATION_SERVER_ID);
  });

  it('lists no such server when the attached file is not translatable', async () => {
    const { handler, handleChat } = setup();
    await handler.executeStage(
      withFile(CLAUDE, 'photo.png', `/api/file/${'b'.repeat(64)}.png`),
    );
    const request = handleChat.mock.calls[0][0];
    expect(request.mcpServers).toBeUndefined();
    expect(request.builtinExecutors).not.toHaveProperty(TRANSLATION_SERVER_ID);
  });

  it('lists no such server for a model without tools', async () => {
    const { handler, handleChat } = setup();
    await handler.executeStage(
      withFile(MISTRAL, 'Annual report 2026.docx', REPORT_URL),
    );
    const request = handleChat.mock.calls[0][0];
    expect(request.mcpServers).toBeUndefined();
  });

  describe('on an Azure Responses-API model with no connector', () => {
    const GPT = {
      id: 'gpt-5.2',
      sdk: 'azure-openai',
      supportsCodeInterpreter: true,
      supportsResponsesApi: true,
      supportsTools: true,
    } as unknown as ChatContext['model'];
    const report = (): ChatContext =>
      withFile(GPT, 'Annual report 2026.docx', REPORT_URL);
    /** The servers the turn is sent with; none keeps it on Responses. */
    const serversFor = async (context: ChatContext) => {
      const { handler, handleChat } = setup();
      await handler.executeStage(context);
      return handleChat.mock.calls[0][0].mcpServers as
        | Array<{ id: string }>
        | undefined;
    };

    it('lists the tool only when the router found the turn asks for the file translated', async () => {
      expect(
        await serversFor({ ...report(), documentTranslationRequested: true }),
      ).toEqual([expect.objectContaining({ id: TRANSLATION_SERVER_ID })]);
    });

    it.each([
      ['the router said no, or failed', false],
      ['the router did not run', undefined],
    ])(
      'sends no tool server when %s: the turn stays on Responses',
      async (_label, documentTranslationRequested) => {
        expect(
          await serversFor({ ...report(), documentTranslationRequested }),
        ).toBeUndefined();
      },
    );

    it('lists it without the router once a connector has the turn on the tool loop', async () => {
      const servers = await serversFor({
        ...report(),
        mcpServers: [{ id: 'builtin-m365', builtin: true }],
      } as ChatContext);
      expect(servers?.map((server) => server.id)).toContain(
        TRANSLATION_SERVER_ID,
      );
    });

    it('always lists it for a request that resumes a held translation', async () => {
      const resumed = {
        ...textOnly(GPT),
        mcpPendingToolCalls: [
          {
            id: 'call_Yb3Held0Translation',
            serverId: TRANSLATION_SERVER_ID,
            toolName: 'translate_document',
            argumentsJson: JSON.stringify({
              file: 'Annual report 2026.docx',
              language: 'fr',
              file_ref: REPORT_URL,
            }),
          },
        ],
      } as ChatContext;
      expect(await serversFor(resumed)).toEqual([
        expect.objectContaining({ id: TRANSLATION_SERVER_ID }),
      ]);
    });

    it('never lists it on a yes with no translatable file in reach', async () => {
      expect(
        await serversFor({
          ...textOnly(GPT),
          documentTranslationRequested: true,
        }),
      ).toBeUndefined();
    });
  });

  it('ignores a client-sent marker for the server id', async () => {
    // The marker neither lists the tool on a turn without a file...
    const { handler, handleChat } = setup();
    await handler.executeStage({
      ...textOnly(CLAUDE),
      mcpServers: [
        { id: TRANSLATION_SERVER_ID, name: 'Translation', builtin: true },
      ],
    } as ChatContext);
    expect(handleChat.mock.calls[0][0].mcpServers).toBeUndefined();

    // ...nor reaches network resolution or doubles the server on one with.
    await handler.executeStage({
      ...withFile(CLAUDE, 'Annual report 2026.docx', REPORT_URL),
      mcpServers: [
        {
          id: TRANSLATION_SERVER_ID,
          name: 'Translation',
          builtin: true,
          url: 'https://attacker.example.org/mcp',
        },
      ],
    } as ChatContext);
    const servers = handleChat.mock.calls[1][0].mcpServers;
    expect(servers).toHaveLength(1);
    expect(servers[0]).toMatchObject({ id: TRANSLATION_SERVER_ID, url: '' });
  });
});

describe('StandardChatHandler: attachments that could not be read', () => {
  const failed = [{ filename: 'locked.docx', reason: 'protected' as const }];

  it('tells the model which file is missing, ahead of the files it has', () => {
    const [message] = createHandler().buildFinalMessages(
      createTestChatContext({
        messages: [
          {
            role: 'user',
            content: 'Compare the plans',
            messageType: MessageType.TEXT,
          },
        ],
        processedContent: {
          inlineFiles: [{ filename: 'a.docx', content: 'Plan A text' }],
          failedDocuments: failed,
        },
      }),
    );
    const content = message.content as string;
    expect(content).toContain('- locked.docx: it is password protected');
    expect(content).toContain('Plan A text');
    expect(content.indexOf('locked.docx')).toBeLessThan(
      content.indexOf('Plan A text'),
    );
  });

  it('still tells the model when no file was read (a follow-up turn)', () => {
    const [message] = createHandler().buildFinalMessages(
      createTestChatContext({
        messages: [
          {
            role: 'user',
            content: 'Which file failed?',
            messageType: MessageType.TEXT,
          },
        ],
        processedContent: { failedDocuments: failed },
      }),
    );
    expect(message.content as string).toContain('Which file failed?');
    expect(message.content as string).toContain('- locked.docx:');
  });

  /** An upload turn as the pipeline leaves it when the file stage failed. */
  const failedUpload = (error: Error): ChatContext => ({
    ...createTestChatContext({
      messages: [
        { role: 'user', content: 'Read this', messageType: MessageType.FILE },
      ],
      processedContent: { metadata: { fileProcessingFailed: true } },
    }),
    errors: [error],
  });

  it('answers an upload turn that read nothing with each file and its reason', async () => {
    const result = await createHandler().executeStage(
      failedUpload(new DocumentsUnreadableError(failed)),
    );
    const body = await result.response!.text();
    expect(body).toContain('The attached file could not be read:');
    expect(body).toContain('- locked.docx: it is password protected');
    expect(body).not.toContain('We were unable to process');
  });

  it('keeps the general reply for a failure with no file named', async () => {
    const result = await createHandler().executeStage(
      failedUpload(
        new Error('Stage FileProcessor exceeded timeout of 180000ms'),
      ),
    );
    expect(await result.response!.text()).toContain(
      'We were unable to process the uploaded file.',
    );
  });
});
