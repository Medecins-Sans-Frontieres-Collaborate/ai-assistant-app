/**
 * The pre-model decision that lists `translate_document` on an Azure
 * Responses-API model: there the tool moves the turn onto the tool loop,
 * so the enricher asks the tool router whether the turn wants a whole-file
 * translation, inside the router's own call when it runs and with one
 * small call of its own when it does not.
 *
 * Each case sits next to its opposite: the model that needs the answer and
 * the one that does not, the router's yes and its no, the call that works
 * and the one that fails.
 */
import {
  createTestChatContext,
  createTestMessage,
} from '@/__tests__/lib/services/chat/testUtils';
import { ToolRouterEnricher } from '@/lib/services/chat/enrichers/ToolRouterEnricher';
import { INTERPRETER_UNAVAILABLE_NOTICE } from '@/lib/services/chat/enrichers/interpreterCapability';
import type { ChatContext } from '@/lib/services/chat/pipeline/ChatContext';
import { DOCUMENT_TRANSLATION_AVAILABLE_NOTICE } from '@/lib/services/chat/routing/documentTranslationIntent';
import { documentTranslationToolAvailable } from '@/lib/services/chat/tools/documentTranslationAccess';

import { InterpreterMode } from '@/types/interpreterMode';
import { SearchMode } from '@/types/searchMode';

import { env } from '@/config/environment';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

vi.mock('@/lib/services/chat/tools/citedSourceReader', () => ({
  readCitedSources: vi.fn(),
}));
vi.mock('@/lib/services/chat/tools/documentTrim/DocumentTrimPipeline', () => ({
  runDocumentTrim: vi.fn(),
}));
vi.mock('@/lib/services/limits/toolBudget', () => ({
  consumeToolBudget: vi.fn().mockResolvedValue(true),
}));
// The native interpreter stages the attachment's bytes from blob storage.
const blobGetMock = vi.fn();
vi.mock('@/lib/services/blobStorageFactory', () => ({
  createBlobStorageClient: () => ({ get: blobGetMock }),
}));

/** An Azure Responses-API model with the native code interpreter. */
const RESPONSES_MODEL = {
  id: 'gpt-5.2',
  sdk: 'azure-openai',
  supportsCodeInterpreter: true,
  supportsResponsesApi: true,
  supportsTools: true,
};
/** A tool-capable model that is not on the Responses path. */
const OTHER_MODEL = {
  id: 'claude-sonnet-5',
  sdk: 'anthropic-foundry',
  supportsTools: true,
};

const REPORT = {
  name: 'Rapport annuel 2026.docx',
  url: `/api/file/${'a'.repeat(64)}.docx`,
};
const REQUEST_TEXT =
  'Traduis ce rapport en anglais en gardant la mise en forme';
const CONNECTOR = { mcpServers: [{ id: 'builtin-m365', builtin: true }] };

interface TurnOptions {
  model?: Record<string, unknown>;
  searchMode?: SearchMode;
  interpreterMode?: InterpreterMode;
  /** Attach the report (default) or send text only. */
  withFile?: boolean;
  /** Spread on last: createTestChatContext drops what it does not map. */
  extra?: Partial<ChatContext>;
}

const turn = ({
  model = RESPONSES_MODEL,
  searchMode = SearchMode.OFF,
  interpreterMode = InterpreterMode.OFF,
  withFile = true,
  extra = {},
}: TurnOptions = {}): ChatContext => ({
  ...createTestChatContext({
    model: model as never,
    searchMode,
    interpreterMode,
    messages: [
      createTestMessage({
        content: withFile
          ? [
              { type: 'text', text: REQUEST_TEXT },
              {
                type: 'file_url',
                url: REPORT.url,
                originalFilename: REPORT.name,
              },
            ]
          : REQUEST_TEXT,
      }),
    ],
  }),
  ...extra,
});

describe('ToolRouterEnricher: whole-file translation on the Responses path', () => {
  let enricher: ToolRouterEnricher;
  let router: {
    determineTool: ReturnType<typeof vi.fn>;
    classifyDocumentTrim: ReturnType<typeof vi.fn>;
    classifyDocumentTranslation: ReturnType<typeof vi.fn>;
  };
  const priorEnabled = env.CODE_INTERPRETER_ENABLED;
  const priorProvider = env.WEB_SEARCH_PROVIDER;

  beforeAll(() => {
    (env as { CODE_INTERPRETER_ENABLED: boolean }).CODE_INTERPRETER_ENABLED =
      true;
    // The Bing path: a forced search is not planned by the router.
    (env as { WEB_SEARCH_PROVIDER: string }).WEB_SEARCH_PROVIDER = 'bing';
  });
  afterAll(() => {
    (env as { CODE_INTERPRETER_ENABLED: boolean }).CODE_INTERPRETER_ENABLED =
      priorEnabled;
    (env as { WEB_SEARCH_PROVIDER: string }).WEB_SEARCH_PROVIDER =
      priorProvider;
  });

  beforeEach(() => {
    vi.clearAllMocks();
    blobGetMock.mockResolvedValue(Buffer.from('docx bytes'));
    router = {
      determineTool: vi.fn().mockResolvedValue({ tools: [] }),
      classifyDocumentTrim: vi.fn().mockResolvedValue(null),
      classifyDocumentTranslation: vi.fn().mockResolvedValue(false),
    };
    enricher = new ToolRouterEnricher(router as never);
    // No real search or code run in these tests.
    const internals = enricher as unknown as Record<string, unknown>;
    internals.webSearchTool = {
      execute: vi.fn().mockResolvedValue({ text: '', citations: [] }),
    };
    internals.codeInterpreterTool = { execute: vi.fn() };
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const routerRequest = () => router.determineTool.mock.calls[0][0];

  describe('when the tool router runs anyway (search on auto)', () => {
    const routed = (extra: TurnOptions = {}) =>
      turn({ searchMode: SearchMode.INTELLIGENT, ...extra });

    it('asks in the same call and lists the tool on a yes', async () => {
      router.determineTool.mockResolvedValue({
        tools: [],
        wantsDocumentTranslation: true,
      });

      const result = await enricher.execute(routed());

      expect(routerRequest()).toMatchObject({
        hasDocumentTranslationTool: false,
        documentTranslationCandidates: [REPORT.name],
      });
      // No extra model call.
      expect(router.determineTool).toHaveBeenCalledTimes(1);
      expect(router.classifyDocumentTranslation).not.toHaveBeenCalled();
      expect(result.documentTranslationRequested).toBe(true);
      expect(documentTranslationToolAvailable(result)).toBe(true);
    });

    it('keeps the tool off, and the turn as it was, on a no', async () => {
      router.determineTool.mockResolvedValue({
        tools: [],
        wantsDocumentTranslation: false,
      });
      const before = routed();

      const result = await enricher.execute(before);

      expect(router.classifyDocumentTranslation).not.toHaveBeenCalled();
      expect(result.documentTranslationRequested).toBe(false);
      expect(documentTranslationToolAvailable(result)).toBe(false);
      expect(result.systemPrompt).toBe(before.systemPrompt);
    });

    it('asks with its own call when the router answered without the field', async () => {
      // The router accepts a reply that leaves the field out; that is an
      // open question, not a no.
      router.determineTool.mockResolvedValue({ tools: [] });
      router.classifyDocumentTranslation.mockResolvedValue(true);

      const result = await enricher.execute(routed());

      expect(router.determineTool).toHaveBeenCalledTimes(1);
      expect(router.classifyDocumentTranslation).toHaveBeenCalledTimes(1);
      expect(result.documentTranslationRequested).toBe(true);
      expect(documentTranslationToolAvailable(result)).toBe(true);
    });

    it('keeps the tool off when both the router and the own call leave it unanswered', async () => {
      router.determineTool.mockResolvedValue({ tools: [] });
      router.classifyDocumentTranslation.mockResolvedValue(null);
      vi.spyOn(console, 'warn').mockImplementation(() => {});

      const result = await enricher.execute(routed());

      expect(router.classifyDocumentTranslation).toHaveBeenCalledTimes(1);
      expect(result.documentTranslationRequested).toBe(false);
      expect(documentTranslationToolAvailable(result)).toBe(false);
    });

    it('keeps the tool off when the router call failed, without asking twice', async () => {
      router.determineTool.mockResolvedValue({
        tools: [],
        degraded: true,
        degradedReason: 'timeout',
      });
      const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const result = await enricher.execute(routed());

      expect(router.classifyDocumentTranslation).not.toHaveBeenCalled();
      expect(result.documentTranslationRequested).toBe(false);
      expect(documentTranslationToolAvailable(result)).toBe(false);
      const lines = warned.mock.calls.map((call) => call.join(' '));
      expect(
        lines.some((line) =>
          line.includes('Whole-file translation decision unavailable'),
        ),
      ).toBe(true);
      // The failure is visible without the message or the file's name.
      for (const line of lines) {
        expect(line).not.toContain('Traduis');
        expect(line).not.toContain(REPORT.name);
      }
    });

    it('does not ask once the turn is on the tool loop for a connector', async () => {
      const result = await enricher.execute(routed({ extra: CONNECTOR }));

      expect(routerRequest().hasDocumentTranslationTool).toBe(true);
      expect(routerRequest().documentTranslationCandidates).toBeUndefined();
      expect(result.documentTranslationRequested).toBeUndefined();
      expect(documentTranslationToolAvailable(result)).toBe(true);
    });

    it('does not ask for a model that is not on the Responses path', async () => {
      const result = await enricher.execute(routed({ model: OTHER_MODEL }));

      expect(routerRequest().hasDocumentTranslationTool).toBe(true);
      expect(routerRequest().documentTranslationCandidates).toBeUndefined();
      expect(result.documentTranslationRequested).toBeUndefined();
      expect(documentTranslationToolAvailable(result)).toBe(true);
    });

    it('does not ask when no translatable file is in reach', async () => {
      const result = await enricher.execute(routed({ withFile: false }));

      expect(routerRequest().hasDocumentTranslationTool).toBe(false);
      expect(routerRequest().documentTranslationCandidates).toBeUndefined();
      expect(result.documentTranslationRequested).toBeUndefined();
    });
  });

  describe('when the tool router does not run', () => {
    it('runs for that one decision with search and code execution off', async () => {
      router.classifyDocumentTranslation.mockResolvedValue(true);
      const context = turn();

      expect(enricher.shouldRun(context)).toBe(true);
      const result = await enricher.execute(context);

      expect(router.determineTool).not.toHaveBeenCalled();
      expect(router.classifyDocumentTranslation).toHaveBeenCalledTimes(1);
      expect(router.classifyDocumentTranslation.mock.calls[0][0]).toMatchObject(
        { currentMessage: REQUEST_TEXT, candidates: [REPORT.name] },
      );
      expect(result.documentTranslationRequested).toBe(true);
      expect(documentTranslationToolAvailable(result)).toBe(true);
    });

    it('still does not run at all without a translatable file, or where the tool needs no answer', () => {
      expect(enricher.shouldRun(turn({ withFile: false }))).toBe(false);
      expect(enricher.shouldRun(turn({ model: OTHER_MODEL }))).toBe(false);
      expect(enricher.shouldRun(turn({ extra: CONNECTOR }))).toBe(false);
    });

    it('keeps the tool off on a no', async () => {
      const result = await enricher.execute(turn());

      expect(result.documentTranslationRequested).toBe(false);
      expect(documentTranslationToolAvailable(result)).toBe(false);
    });

    it('keeps the tool off when the call fails, and only logs it', async () => {
      router.classifyDocumentTranslation.mockResolvedValue(null);
      const emitActivity = vi.fn();
      const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const result = await enricher.execute(turn({ extra: { emitActivity } }));

      expect(result.documentTranslationRequested).toBe(false);
      expect(documentTranslationToolAvailable(result)).toBe(false);
      // The person switched every tool off: a failed side question is not
      // shown to them as "tool routing unavailable".
      expect(emitActivity).not.toHaveBeenCalled();
      const lines = warned.mock.calls.map((call) => call.join(' '));
      expect(
        lines.some((line) =>
          line.includes('Whole-file translation decision unavailable'),
        ),
      ).toBe(true);
      for (const line of lines) {
        expect(line).not.toContain('Traduis');
        expect(line).not.toContain(REPORT.name);
      }
    });

    it('shows a failed tool router call, which decides the search too', async () => {
      router.determineTool.mockResolvedValue({
        tools: [],
        degraded: true,
        degradedReason: 'timeout',
      });
      const emitActivity = vi.fn();
      vi.spyOn(console, 'warn').mockImplementation(() => {});

      await enricher.execute(
        turn({
          searchMode: SearchMode.INTELLIGENT,
          extra: { emitActivity },
        }),
      );

      expect(emitActivity).toHaveBeenCalledWith(
        'chat.activity.toolRoutingUnavailable',
      );
    });

    it("never spends the user's chat model on the one-field call", async () => {
      // With a chat-model second chance wired in, as in production.
      const decisionProvider = { completeStructuredDecision: vi.fn() };
      const withFallback = new ToolRouterEnricher(
        router as never,
        undefined,
        decisionProvider as never,
      );

      await withFallback.execute(turn());
      expect(router.classifyDocumentTranslation).toHaveBeenCalledTimes(1);
      expect(
        router.classifyDocumentTranslation.mock.calls[0][0],
      ).not.toHaveProperty('decisionFallback');

      // The tool router's own call keeps its second chance.
      await withFallback.execute(turn({ searchMode: SearchMode.INTELLIGENT }));
      expect(routerRequest().decisionFallback).toBeTypeOf('function');
      expect(
        decisionProvider.completeStructuredDecision,
      ).not.toHaveBeenCalled();
    });

    it('does not run for a structured extraction, which lists no tool', () => {
      const extraction = {
        recipeIds: ['recipe-report-facts'],
        recipes: [
          {
            id: 'recipe-report-facts',
            name: 'Report facts',
            fields: [],
            createdAt: '2026-11-20T10:00:00.000Z',
            updatedAt: '2026-11-20T10:00:00.000Z',
          },
        ],
      };

      expect(enricher.shouldRun(turn({ extra: { extraction } }))).toBe(false);
      expect(enricher.shouldRun(turn())).toBe(true);
    });

    it('asks with its own call when the search is forced, and still searches', async () => {
      router.classifyDocumentTranslation.mockResolvedValue(true);

      const result = await enricher.execute(
        turn({ searchMode: SearchMode.ALWAYS }),
      );

      expect(router.determineTool).not.toHaveBeenCalled();
      expect(router.classifyDocumentTranslation).toHaveBeenCalledTimes(1);
      // The user's words, not the search results merged in front of them.
      expect(
        router.classifyDocumentTranslation.mock.calls[0][0].currentMessage,
      ).toBe(REQUEST_TEXT);
      expect(result.documentTranslationRequested).toBe(true);
      const internals = enricher as unknown as {
        webSearchTool: { execute: ReturnType<typeof vi.fn> };
      };
      expect(internals.webSearchTool.execute).toHaveBeenCalledTimes(1);
    });

    describe('on a native code interpreter turn', () => {
      const nativeTurn = (extra: TurnOptions = {}) =>
        turn({ interpreterMode: InterpreterMode.INTELLIGENT, ...extra });

      it('gives up the interpreter for the tool on a yes, and says what the turn can still do', async () => {
        router.classifyDocumentTranslation.mockResolvedValue(true);

        const result = await enricher.execute(nativeTurn());

        expect(router.determineTool).not.toHaveBeenCalled();
        expect(documentTranslationToolAvailable(result)).toBe(true);
        expect(result.nativeCodeInterpreter).toBeUndefined();
        expect(result.systemPrompt).toContain(INTERPRETER_UNAVAILABLE_NOTICE);
        expect(result.systemPrompt).toContain(
          DOCUMENT_TRANSLATION_AVAILABLE_NOTICE,
        );
      });

      it('keeps the interpreter and the Responses path on a no', async () => {
        const before = nativeTurn();

        const result = await enricher.execute(before);

        expect(router.classifyDocumentTranslation).toHaveBeenCalledTimes(1);
        expect(documentTranslationToolAvailable(result)).toBe(false);
        expect(result.nativeCodeInterpreter).toMatchObject({ forced: false });
        expect(result.nativeCodeInterpreter?.inputFiles).toHaveLength(1);
        expect(result.systemPrompt).toBe(before.systemPrompt);
      });

      it('drops the sandbox notes with the interpreter, and keeps them without the tool', async () => {
        // The file cannot be staged: the turn carries a note about it.
        blobGetMock.mockRejectedValue(new Error('BlobNotFound'));
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const lastText = (context: ChatContext): string =>
          JSON.stringify(
            (context.enrichedMessages ?? context.messages).at(-1)?.content,
          );
        const sandboxNote = 'could not be loaded into the code interpreter';

        const kept = await enricher.execute(nativeTurn());
        expect(lastText(kept)).toContain(sandboxNote);

        router.classifyDocumentTranslation.mockResolvedValue(true);
        const moved = await enricher.execute(nativeTurn());
        expect(lastText(moved)).not.toContain(sandboxNote);
        expect(moved.nativeInterpreterNotes).toBeUndefined();
      });

      it('does not ask on a turn the person forced to run code', async () => {
        const result = await enricher.execute(
          nativeTurn({ interpreterMode: InterpreterMode.ALWAYS }),
        );

        expect(router.classifyDocumentTranslation).not.toHaveBeenCalled();
        expect(result.nativeCodeInterpreter).toMatchObject({ forced: true });
        expect(documentTranslationToolAvailable(result)).toBe(false);
      });

      it('does not ask after the document-trim pipeline ran on the file', async () => {
        router.classifyDocumentTrim.mockResolvedValue({
          kind: 'absolute',
          unit: 'words',
          target: 3000,
          approx: false,
        });
        const internals = enricher as unknown as Record<string, unknown>;
        internals.executeDocumentTrim = vi.fn(async (context: ChatContext) => ({
          ...context,
        }));

        const result = await enricher.execute(nativeTurn());

        expect(result.codeInterpreterAttempted).toBe(true);
        expect(router.classifyDocumentTranslation).not.toHaveBeenCalled();
        expect(documentTranslationToolAvailable(result)).toBe(false);
      });
    });
  });

  describe('a request that resumes a held translation', () => {
    const heldTranslation = {
      id: 'call_Yb3Held0Translation',
      serverId: 'builtin-translation',
      toolName: 'translate_document',
      argumentsJson: JSON.stringify({
        file: REPORT.name,
        language: 'en',
        file_ref: REPORT.url,
      }),
    };
    /** The paused round's reply follows the user's message on a resume. */
    const resumed = (options: TurnOptions = {}): ChatContext => {
      const context = turn(options);
      return {
        ...context,
        messages: [
          ...context.messages,
          createTestMessage({
            role: 'assistant',
            content: 'I will translate the report.',
          }),
        ],
        mcpPendingToolCalls: [heldTranslation],
      };
    };

    it('finds the tool without any decision call', async () => {
      const context = resumed();

      // Nothing to route and nothing to ask: the stage does not run.
      expect(enricher.shouldRun(context)).toBe(false);
      const result = await enricher.execute(context);

      expect(router.determineTool).not.toHaveBeenCalled();
      expect(router.classifyDocumentTranslation).not.toHaveBeenCalled();
      expect(documentTranslationToolAvailable(result)).toBe(true);
    });

    it('runs without the native interpreter, and never stages its files', async () => {
      const result = await enricher.execute(
        resumed({ interpreterMode: InterpreterMode.INTELLIGENT }),
      );

      expect(router.classifyDocumentTranslation).not.toHaveBeenCalled();
      expect(documentTranslationToolAvailable(result)).toBe(true);
      expect(result.nativeCodeInterpreter).toBeUndefined();
      expect(blobGetMock).not.toHaveBeenCalled();
    });

    it('tells the model the translated file is the one file it can hand over', async () => {
      // The round that reports the translation: code execution is still
      // withdrawn, and the tool's file must not be disowned with it.
      for (const searchMode of [SearchMode.OFF, SearchMode.INTELLIGENT]) {
        const result = await enricher.execute(
          resumed({ searchMode, interpreterMode: InterpreterMode.INTELLIGENT }),
        );

        expect(result.systemPrompt).toContain(INTERPRETER_UNAVAILABLE_NOTICE);
        expect(result.systemPrompt).toContain(
          DOCUMENT_TRANSLATION_AVAILABLE_NOTICE,
        );
      }
    });

    it("routes nothing from the assistant's message: no router call, no search, no staging", async () => {
      // If asked, the router would send this round to the web.
      router.determineTool.mockResolvedValue({
        tools: ['web_search'],
        searchQuery: 'translate annual report',
      });
      const defaults = {
        searchMode: SearchMode.INTELLIGENT,
        interpreterMode: InterpreterMode.INTELLIGENT,
      };
      const internals = enricher as unknown as {
        webSearchTool: { execute: ReturnType<typeof vi.fn> };
      };
      const context = resumed(defaults);

      const result = await enricher.execute(context);

      expect(router.determineTool).not.toHaveBeenCalled();
      expect(router.classifyDocumentTrim).not.toHaveBeenCalled();
      expect(internals.webSearchTool.execute).not.toHaveBeenCalled();
      expect(blobGetMock).not.toHaveBeenCalled();
      // The assistant's message goes back exactly as it was sent.
      expect((result.enrichedMessages ?? result.messages).at(-1)).toEqual(
        context.messages.at(-1),
      );
      expect(documentTranslationToolAvailable(result)).toBe(true);

      // The first round of the same turn is routed as before.
      await enricher.execute(turn(defaults));
      expect(router.determineTool).toHaveBeenCalledTimes(1);
      expect(internals.webSearchTool.execute).toHaveBeenCalledTimes(1);
    });

    it('routes nothing on the resume of any other held tool call either', async () => {
      const internals = enricher as unknown as {
        webSearchTool: { execute: ReturnType<typeof vi.fn> };
      };
      const context: ChatContext = {
        ...resumed({ model: OTHER_MODEL, searchMode: SearchMode.ALWAYS }),
        ...CONNECTOR,
        mcpPendingToolCalls: [
          {
            id: 'toolu_01HeldMailSend',
            serverId: 'builtin-m365',
            toolName: 'mail_send',
            argumentsJson: '{}',
          },
        ],
      };

      const result = await enricher.execute(context);

      // A forced search would otherwise run on the assistant's sentence.
      expect(internals.webSearchTool.execute).not.toHaveBeenCalled();
      expect((result.enrichedMessages ?? result.messages).at(-1)).toEqual(
        context.messages.at(-1),
      );
    });
  });

  describe('where the tool is listed without a decision', () => {
    it('says the same on a model that was never on the Responses path', async () => {
      // Interpreter mode on, no code run: the notice withdraws file
      // generation, next to a listed tool that hands over a file.
      const result = await enricher.execute(
        turn({
          model: OTHER_MODEL,
          interpreterMode: InterpreterMode.INTELLIGENT,
        }),
      );

      expect(documentTranslationToolAvailable(result)).toBe(true);
      expect(result.systemPrompt).toContain(INTERPRETER_UNAVAILABLE_NOTICE);
      expect(result.systemPrompt).toContain(
        DOCUMENT_TRANSLATION_AVAILABLE_NOTICE,
      );
    });

    it('does not mention the tool on a turn that does not list it', async () => {
      const result = await enricher.execute(
        turn({
          model: OTHER_MODEL,
          interpreterMode: InterpreterMode.INTELLIGENT,
          withFile: false,
        }),
      );

      expect(result.systemPrompt).toContain(INTERPRETER_UNAVAILABLE_NOTICE);
      expect(result.systemPrompt).not.toContain(
        DOCUMENT_TRANSLATION_AVAILABLE_NOTICE,
      );
    });
  });
});
