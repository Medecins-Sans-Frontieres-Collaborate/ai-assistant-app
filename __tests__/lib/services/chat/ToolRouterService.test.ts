/**
 * Unit Tests for ToolRouterService
 *
 * Tests the intelligent tool routing logic that determines when web search
 * is needed for user queries.
 */
import { ToolRouterService } from '@/lib/services/chat/ToolRouterService';
import {
  DOCUMENT_TRANSLATION_CALL_TOKENS,
  DOCUMENT_TRANSLATION_DECISION_TIMEOUT_MS,
  DOCUMENT_TRANSLATION_DECISION_TOKENS,
} from '@/lib/services/chat/routing/documentTranslationIntent';

import { countTokens } from '@/lib/utils/server/tiktoken/tiktokenCache';

import { Message, MessageType } from '@/types/chat';

import { strictSchemaClient } from './strictSchemaClient';

import { beforeEach, describe, expect, it, vi } from 'vitest';

// Mock OpenTelemetry
vi.mock('@opentelemetry/api', () => ({
  SpanStatusCode: {
    OK: 1,
    ERROR: 2,
  },
  trace: {
    getTracer: () => ({
      startActiveSpan: (name: string, options: any, fn: (span: any) => any) => {
        // Create a mock span
        const mockSpan = {
          setAttribute: vi.fn(),
          setStatus: vi.fn(),
          recordException: vi.fn(),
          end: vi.fn(),
        };
        // Execute the function with the mock span
        return fn(mockSpan);
      },
    }),
  },
}));

describe('ToolRouterService', () => {
  let service: ToolRouterService;
  let mockOpenAIClient: any;

  beforeEach(() => {
    vi.clearAllMocks();

    // Create mock OpenAI client
    mockOpenAIClient = {
      chat: {
        completions: {
          create: vi.fn(),
        },
      },
    };

    service = new ToolRouterService(
      strictSchemaClient(mockOpenAIClient) as any,
    );
  });

  describe('determineTool', () => {
    describe('with forceWebSearch enabled', () => {
      it('should always return web_search tool without calling AI', async () => {
        const request = {
          messages: [
            {
              role: 'user' as const,
              content: 'What is 2+2?',
              messageType: MessageType.TEXT,
            },
          ],
          currentMessage: 'What is 2+2?',
          forceWebSearch: true,
        };

        const result = await service.determineTool(request);

        expect(result.tools).toEqual(['web_search']);
        expect(result.searchQuery).toBe('What is 2+2?');
        expect(result.reasoning).toBe('Forced tool mode');
        expect(mockOpenAIClient.chat.completions.create).not.toHaveBeenCalled();
      });

      it('should use forceWebSearch for any message type', async () => {
        const request = {
          messages: [
            {
              role: 'user' as const,
              content: 'Help me debug this code',
              messageType: MessageType.TEXT,
            },
          ],
          currentMessage: 'Help me debug this code',
          forceWebSearch: true,
        };

        const result = await service.determineTool(request);

        expect(result.tools).toEqual(['web_search']);
        expect(result.searchQuery).toBe('Help me debug this code');
        expect(mockOpenAIClient.chat.completions.create).not.toHaveBeenCalled();
      });
    });

    describe('AI decision logic', () => {
      it('should determine web search is needed for current events', async () => {
        const mockResponse = {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  needsWebSearch: true,
                  searchQuery: 'latest news about AI developments 2025',
                  reasoning: 'Query asks for current events',
                }),
              },
            },
          ],
        };

        mockOpenAIClient.chat.completions.create.mockResolvedValue(
          mockResponse,
        );

        const request = {
          messages: [
            {
              role: 'user' as const,
              content: "What's happening with AI today?",
              messageType: MessageType.TEXT,
            },
          ],
          currentMessage: "What's happening with AI today?",
          forceWebSearch: false,
        };

        const result = await service.determineTool(request);

        expect(result.tools).toEqual(['web_search']);
        expect(result.searchQuery).toBe(
          'latest news about AI developments 2025',
        );
        // The `reasoning` field was dropped from the schema (saved tokens);
        // the service returns a stable internal reason string instead.
        expect(result.reasoning).toBe('Tools recommended by AI');
        expect(mockOpenAIClient.chat.completions.create).toHaveBeenCalled();
      });

      // The schema caps additionalSearchQueries at 4 (so at most 5 queries
      // with the primary); a longer list is rejected as a whole by the
      // shared schema validation, like any other off-schema decision.
      it('maps fan-out queries: primary first, blanks/dupes dropped', async () => {
        mockOpenAIClient.chat.completions.create.mockResolvedValue({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  needsWebSearch: true,
                  searchQuery: 'france strikes 2026',
                  searchRecency: 'week',
                  searchComprehensive: true,
                  additionalSearchQueries: [
                    'germany rail dispute 2026',
                    '',
                    'france strikes 2026',
                    'italy port workers 2026',
                  ],
                }),
              },
            },
          ],
        });

        const result = await service.determineTool({
          messages: [],
          currentMessage: 'compare the european labor disputes',
        });

        expect(result.searchQuery).toBe('france strikes 2026');
        expect(result.searchQueries).toEqual([
          'france strikes 2026',
          'germany rail dispute 2026',
          'italy port workers 2026',
        ]);
      });

      it('rejects a fan-out list longer than the schema allows', async () => {
        mockOpenAIClient.chat.completions.create.mockResolvedValue({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  needsWebSearch: true,
                  searchQuery: 'france strikes 2026',
                  additionalSearchQueries: ['a', 'b', 'c', 'd', 'e'],
                }),
              },
            },
          ],
        });

        const result = await service.determineTool({
          messages: [],
          currentMessage: 'compare the european labor disputes',
        });

        expect(result.degraded).toBe(true);
      });

      it('switches to liberal fan-out wording and a larger token cap when the backend welcomes it', async () => {
        mockOpenAIClient.chat.completions.create.mockResolvedValue({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  needsWebSearch: true,
                  searchQuery: 'Sudan',
                  searchRecency: 'week',
                  searchComprehensive: true,
                  searchCategory: 'news',
                  additionalSearchQueries: [
                    'Sudan conflict RSF',
                    'Sudan humanitarian crisis',
                  ],
                }),
              },
            },
          ],
        });

        const result = await service.determineTool({
          messages: [],
          currentMessage: 'what is happening in Sudan',
          searchFanOut: true,
        });

        const args = mockOpenAIClient.chat.completions.create.mock.calls[0][0];
        expect(args.messages[0].content).toContain('0 to 4 EXTRA queries');
        expect(args.messages[0].content).not.toContain('almost always EMPTY');
        expect(args.max_completion_tokens).toBe(302);
        expect(result.searchQueries).toEqual([
          'Sudan',
          'Sudan conflict RSF',
          'Sudan humanitarian crisis',
        ]);
      });

      it('keeps the conservative one-query wording by default', async () => {
        mockOpenAIClient.chat.completions.create.mockResolvedValue({
          choices: [{ message: { content: '{"needsWebSearch":false}' } }],
        });

        await service.determineTool({ messages: [], currentMessage: 'hi' });

        const args = mockOpenAIClient.chat.completions.create.mock.calls[0][0];
        expect(args.messages[0].content).toContain('almost always EMPTY');
      });

      it('plans an already-decided search even when the model says no search is needed', async () => {
        mockOpenAIClient.chat.completions.create.mockResolvedValue({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  needsWebSearch: false,
                  searchQuery: 'recursion programming',
                  searchRecency: 'none',
                  searchComprehensive: false,
                  searchCategory: 'it',
                  additionalSearchQueries: [],
                }),
              },
            },
          ],
        });

        const result = await service.determineTool({
          messages: [],
          currentMessage: 'explain recursion',
          searchDecided: true,
          searchFanOut: true,
        });

        const args = mockOpenAIClient.chat.completions.create.mock.calls[0][0];
        expect(args.messages[0].content).toContain(
          'needsWebSearch MUST be true',
        );
        expect(result.tools).toEqual(['web_search']);
        expect(result.searchQuery).toBe('recursion programming');
        expect(result.searchCategory).toBe('it');
      });

      it('passes a valid searchCategory through and drops an unknown one', async () => {
        const respond = (searchCategory: string) =>
          mockOpenAIClient.chat.completions.create.mockResolvedValue({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    needsWebSearch: true,
                    searchQuery: 'cholera vaccine efficacy',
                    searchRecency: 'none',
                    searchComprehensive: false,
                    searchCategory,
                    additionalSearchQueries: [],
                  }),
                },
              },
            ],
          });

        respond('science');
        const science = await service.determineTool({
          messages: [],
          currentMessage: 'how effective is the oral cholera vaccine?',
        });
        expect(science.searchCategory).toBe('science');

        respond('astrology');
        const unknown = await service.determineTool({
          messages: [],
          currentMessage: 'how effective is the oral cholera vaccine?',
        });
        expect(unknown.searchCategory).toBeUndefined();
      });

      it('returns a single-entry query list when no extra aspects exist', async () => {
        mockOpenAIClient.chat.completions.create.mockResolvedValue({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  needsWebSearch: true,
                  searchQuery: 'india protests 2026',
                  searchRecency: 'week',
                  searchComprehensive: false,
                  additionalSearchQueries: [],
                }),
              },
            },
          ],
        });

        const result = await service.determineTool({
          messages: [],
          currentMessage: 'india protests?',
        });

        expect(result.searchQueries).toEqual(['india protests 2026']);
      });

      it('classifies follow-ups on prior citations independently of needsWebSearch', async () => {
        mockOpenAIClient.chat.completions.create.mockResolvedValue({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  needsWebSearch: false,
                  searchQuery: '',
                  searchRecency: 'none',
                  searchComprehensive: false,
                  searchFollowUp: true,
                }),
              },
            },
          ],
        });

        const result = await service.determineTool({
          messages: [],
          currentMessage: 'What did the Reuters article say about that?',
          hasPriorSearchCitations: true,
        });

        // No fresh search, but the follow-up flag comes back so the
        // enricher can fetch the cited articles.
        expect(result.tools).toEqual([]);
        expect(result.searchFollowUp).toBe(true);

        // The schema only carries searchFollowUp when it was offered.
        const call =
          mockOpenAIClient.chat.completions.create.mock.calls.at(-1)![0];
        expect(
          call.response_format.json_schema.schema.properties.searchFollowUp,
        ).toBeDefined();
        expect(call.messages[0].content).toContain('searchFollowUp');
      });

      it('classifies "keep looking" as a continuation of an unfinished search — and searches', async () => {
        mockOpenAIClient.chat.completions.create.mockResolvedValue({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  needsWebSearch: false,
                  searchQuery: '',
                  searchRecency: 'none',
                  searchComprehensive: false,
                  searchCategory: 'general',
                  searchLanguage: 'en',
                  additionalSearchQueries: [],
                  searchContinue: true,
                }),
              },
            },
          ],
        });

        const result = await service.determineTool({
          messages: [],
          currentMessage: 'keep searching please',
          hasPriorSearchState: true,
        });

        expect(result.searchContinue).toBe(true);
        expect(result.tools).toEqual(['web_search']);
        expect(result.searchLanguage).toBe('en');

        const call =
          mockOpenAIClient.chat.completions.create.mock.calls.at(-1)![0];
        expect(
          call.response_format.json_schema.schema.properties.searchContinue,
        ).toBeDefined();
        expect(call.messages[0].content).toContain('searchContinue');
      });

      it('never reports searchContinue without a prior search state offered, and drops a bad language', async () => {
        mockOpenAIClient.chat.completions.create.mockResolvedValue({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  needsWebSearch: true,
                  searchQuery: 'india protests',
                  searchRecency: 'week',
                  searchComprehensive: false,
                  searchCategory: 'news',
                  searchLanguage: 'English',
                  additionalSearchQueries: [],
                  searchContinue: true,
                }),
              },
            },
          ],
        });

        const result = await service.determineTool({
          messages: [],
          currentMessage: 'india protests?',
        });

        expect(result.searchContinue).toBe(false);
        expect(result.searchLanguage).toBeUndefined();
      });

      it('never reports searchFollowUp without prior citations offered', async () => {
        mockOpenAIClient.chat.completions.create.mockResolvedValue({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  needsWebSearch: true,
                  searchQuery: 'india protests',
                  searchRecency: 'week',
                  searchComprehensive: false,
                  // Hallucinated: the field was not in the schema.
                  searchFollowUp: true,
                }),
              },
            },
          ],
        });

        const result = await service.determineTool({
          messages: [],
          currentMessage: 'India protests?',
          hasPriorSearchCitations: false,
        });

        expect(result.searchFollowUp).toBe(false);
        const call =
          mockOpenAIClient.chat.completions.create.mock.calls.at(-1)![0];
        expect(
          call.response_format.json_schema.schema.properties.searchFollowUp,
        ).toBeUndefined();
      });

      it('instructs the model to default to no-search when the user provided their own content', async () => {
        mockOpenAIClient.chat.completions.create.mockResolvedValue({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  needsWebSearch: false,
                  searchQuery: '',
                  searchRecency: 'none',
                  searchComprehensive: false,
                }),
              },
            },
          ],
        });

        const result = await service.determineTool({
          messages: [],
          currentMessage:
            'Summarize this article about the 2026 election\n\n[File: article.pdf]\n...',
          hasUserProvidedContent: true,
        });

        expect(result.tools).toEqual([]);
        const call =
          mockOpenAIClient.chat.completions.create.mock.calls.at(-1)![0];
        const systemPrompt = call.messages[0].content;
        expect(systemPrompt).toContain(
          'The user supplied their own source material this turn',
        );
        expect(systemPrompt).toContain('Default to needsWebSearch=false');
        expect(systemPrompt).toContain('EXPLICITLY asks to search the web');
      });

      it('tells the classifier about Microsoft 365 lookups only when the toolset is on', async () => {
        const reply = {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  needsWebSearch: false,
                  searchQuery: '',
                  searchRecency: 'none',
                  searchComprehensive: false,
                  additionalSearchQueries: [],
                  needsCodeExecution: false,
                  codeTask: '',
                }),
              },
            },
          ],
        };
        const promptFor = async (request: {
          hasAccountTools?: boolean;
          considerCodeExecution?: boolean;
        }) => {
          mockOpenAIClient.chat.completions.create.mockResolvedValue(reply);
          await service.determineTool({
            messages: [],
            currentMessage: 'Find the deck I edited last week',
            ...request,
          });
          return mockOpenAIClient.chat.completions.create.mock.calls.at(-1)![0]
            .messages[0].content as string;
        };

        expect(await promptFor({})).not.toContain('Microsoft 365');
        const search = await promptFor({ hasAccountTools: true });
        expect(search).toContain("user's own Microsoft 365 account");
        expect(search).toContain('needsWebSearch=false.');
        expect(search).not.toContain('needsCodeExecution=false');
        const both = await promptFor({
          hasAccountTools: true,
          considerCodeExecution: true,
        });
        expect(both).toContain(
          'needsWebSearch=false and needsCodeExecution=false',
        );
      });

      it('tells the classifier about whole-file translation only when the tool is listed', async () => {
        const reply = {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  needsWebSearch: false,
                  searchQuery: '',
                  searchRecency: 'none',
                  searchComprehensive: false,
                  additionalSearchQueries: [],
                  needsCodeExecution: false,
                  codeTask: '',
                }),
              },
            },
          ],
        };
        const HINT = 'translate an attached document as a whole file';
        const promptFor = async (request: {
          hasDocumentTranslationTool?: boolean;
          considerCodeExecution?: boolean;
        }) => {
          mockOpenAIClient.chat.completions.create.mockResolvedValue(reply);
          await service.determineTool({
            messages: [],
            currentMessage: 'Translate this report into French',
            ...request,
          });
          return mockOpenAIClient.chat.completions.create.mock.calls.at(-1)![0]
            .messages[0].content as string;
        };

        // Absent and false both leave the prompt as it was.
        expect(await promptFor({})).not.toContain(HINT);
        expect(
          await promptFor({ hasDocumentTranslationTool: false }),
        ).not.toContain(HINT);
        expect(
          await promptFor({
            hasDocumentTranslationTool: false,
            considerCodeExecution: true,
          }),
        ).not.toContain(HINT);

        const search = await promptFor({ hasDocumentTranslationTool: true });
        expect(search).toContain(HINT);
        expect(search).toContain('needs NEITHER tool: needsWebSearch=false.');
        // Code execution is not being decided: it is not mentioned.
        expect(search.slice(search.indexOf(HINT))).not.toContain(
          'needsCodeExecution',
        );

        const both = await promptFor({
          hasDocumentTranslationTool: true,
          considerCodeExecution: true,
        });
        expect(both).toContain(
          'needsWebSearch=false and needsCodeExecution=false, even though the result is a file',
        );
      });

      it('still searches provided-content turns when the model reports an explicit request', async () => {
        mockOpenAIClient.chat.completions.create.mockResolvedValue({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  needsWebSearch: true,
                  searchQuery: 'fusion energy milestones 2026',
                  searchRecency: 'week',
                  searchComprehensive: false,
                  additionalSearchQueries: [],
                }),
              },
            },
          ],
        });

        const result = await service.determineTool({
          messages: [],
          currentMessage:
            'Search the web for recent fusion news and compare it with this paper\n\n[File: paper.pdf]\n...',
          hasUserProvidedContent: true,
        });

        // The instruction is a default, not a hard gate — an explicit
        // in-message search request still routes to web_search.
        expect(result.tools).toEqual(['web_search']);
        expect(result.searchQuery).toBe('fusion energy milestones 2026');
      });

      it('omits the provided-content instruction when the flag is not set', async () => {
        mockOpenAIClient.chat.completions.create.mockResolvedValue({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  needsWebSearch: false,
                  searchQuery: '',
                  searchRecency: 'none',
                  searchComprehensive: false,
                }),
              },
            },
          ],
        });

        await service.determineTool({
          messages: [],
          currentMessage: 'What is a monad?',
        });

        const call =
          mockOpenAIClient.chat.completions.create.mock.calls.at(-1)![0];
        expect(call.messages[0].content).not.toContain(
          'supplied their own source material',
        );
      });

      it('should determine web search is NOT needed for general knowledge', async () => {
        const mockResponse = {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  needsWebSearch: false,
                  searchQuery: '',
                  reasoning:
                    'General knowledge question about mathematics, no current data needed',
                }),
              },
            },
          ],
        };

        mockOpenAIClient.chat.completions.create.mockResolvedValue(
          mockResponse,
        );

        const request = {
          messages: [
            {
              role: 'user' as const,
              content: 'What is the quadratic formula?',
              messageType: MessageType.TEXT,
            },
          ],
          currentMessage: 'What is the quadratic formula?',
          forceWebSearch: false,
        };

        const result = await service.determineTool(request);

        expect(result.tools).toEqual([]);
        // `reasoning` is no longer round-tripped from the model; the service
        // returns a stable internal string instead.
        expect(result.reasoning).toBe('No tools needed');
      });

      it('should determine web search is NOT needed for code questions', async () => {
        const mockResponse = {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  needsWebSearch: false,
                  searchQuery: '',
                  reasoning: 'Code writing task, no web search required',
                }),
              },
            },
          ],
        };

        mockOpenAIClient.chat.completions.create.mockResolvedValue(
          mockResponse,
        );

        const request = {
          messages: [
            {
              role: 'user' as const,
              content: 'Write a function to sort an array',
              messageType: MessageType.TEXT,
            },
          ],
          currentMessage: 'Write a function to sort an array',
          forceWebSearch: false,
        };

        const result = await service.determineTool(request);

        expect(result.tools).toEqual([]);
      });

      it('should use conversation context for decision making', async () => {
        const mockResponse = {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  needsWebSearch: true,
                  searchQuery: 'current weather in San Francisco',
                  reasoning: 'Follow-up question requires current weather data',
                }),
              },
            },
          ],
        };

        mockOpenAIClient.chat.completions.create.mockResolvedValue(
          mockResponse,
        );

        const request = {
          messages: [
            {
              role: 'user' as const,
              content: "What's the weather like?",
              messageType: MessageType.TEXT,
            },
            {
              role: 'assistant' as const,
              content: 'Where are you located?',
              messageType: MessageType.TEXT,
            },
            {
              role: 'user' as const,
              content: 'San Francisco',
              messageType: MessageType.TEXT,
            },
          ],
          currentMessage: 'San Francisco',
          forceWebSearch: false,
        };

        const result = await service.determineTool(request);

        expect(result.tools).toEqual(['web_search']);
        expect(result.searchQuery).toBe('current weather in San Francisco');

        // Verify the AI was called with conversation context
        const callArgs = mockOpenAIClient.chat.completions.create.mock.calls[0];
        expect(callArgs[0].messages.length).toBeGreaterThan(1); // Should include context
      });

      it('should limit conversation context to last 6 messages', async () => {
        const mockResponse = {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  needsWebSearch: false,
                  searchQuery: '',
                  reasoning: 'No search needed',
                }),
              },
            },
          ],
        };

        mockOpenAIClient.chat.completions.create.mockResolvedValue(
          mockResponse,
        );

        // Create 10 messages (should only use last 6 + system prompt)
        const manyMessages: Message[] = Array.from({ length: 10 }, (_, i) => ({
          role: i % 2 === 0 ? ('user' as const) : ('assistant' as const),
          content: `Message ${i}`,
          messageType: MessageType.TEXT,
        }));

        const request = {
          messages: manyMessages,
          currentMessage: 'Latest message',
          forceWebSearch: false,
        };

        await service.determineTool(request);

        const callArgs = mockOpenAIClient.chat.completions.create.mock.calls[0];
        // Should be: 1 system prompt + max 6 recent messages = 7 total
        expect(callArgs[0].messages.length).toBeLessThanOrEqual(7);
      });
    });

    describe('complex message content handling', () => {
      it('should extract text from array content', async () => {
        const mockResponse = {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  needsWebSearch: false,
                  searchQuery: '',
                  reasoning: 'No search needed',
                }),
              },
            },
          ],
        };

        mockOpenAIClient.chat.completions.create.mockResolvedValue(
          mockResponse,
        );

        const request = {
          messages: [
            {
              role: 'user' as const,
              content: [
                { type: 'text' as const, text: 'Analyze this image' },
                {
                  type: 'image_url' as const,
                  image_url: {
                    url: 'http://example.com/img.jpg',
                    detail: 'auto' as const,
                  },
                },
              ],
              messageType: MessageType.IMAGE,
            },
          ],
          currentMessage: 'Analyze this image',
          forceWebSearch: false,
        };

        const result = await service.determineTool(request);

        expect(result).toBeDefined();
        // Verify the service was able to extract text content
        expect(mockOpenAIClient.chat.completions.create).toHaveBeenCalled();
      });

      it('should extract text from multiple text parts in array', async () => {
        const mockResponse = {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  needsWebSearch: false,
                  searchQuery: '',
                  reasoning: 'No search needed',
                }),
              },
            },
          ],
        };

        mockOpenAIClient.chat.completions.create.mockResolvedValue(
          mockResponse,
        );

        const request = {
          messages: [
            {
              role: 'user' as const,
              content: [
                { type: 'text' as const, text: 'Part 1' },
                { type: 'text' as const, text: 'Part 2' },
              ],
              messageType: MessageType.TEXT,
            },
          ],
          currentMessage: 'Part 1\nPart 2',
          forceWebSearch: false,
        };

        await service.determineTool(request);

        // Verify extraction worked by checking the call was made
        expect(mockOpenAIClient.chat.completions.create).toHaveBeenCalled();
      });
    });

    /**
     * Auxiliary outage → the user's chat model decides. Without this, a
     * non-native model in EU silently got no code interpreter (2026-11-07).
     */
    describe('chat-model fallback when the auxiliary chain fails', () => {
      const interpreterTurn = (decisionFallback?: unknown) =>
        ({
          messages: [
            {
              role: 'user' as const,
              content: 'Produce the review as a Word document',
              messageType: MessageType.TEXT,
            },
          ],
          currentMessage: 'Produce the review as a Word document',
          forceWebSearch: false,
          considerCodeExecution: true,
          decisionFallback,
        }) as any;
      const chatModel = { id: 'Mistral-Large-3' } as any;
      const decision = {
        needsWebSearch: false,
        searchQuery: '',
        searchRecency: 'none',
        searchComprehensive: false,
        searchCategory: 'general',
        searchLanguage: 'auto',
        additionalSearchQueries: [],
        needsCodeExecution: true,
        codeTask: 'Build the review .docx from the five files',
      };

      beforeEach(() => {
        mockOpenAIClient.chat.completions.create.mockRejectedValue(
          new Error('Auxiliary EU inference unavailable (residency)'),
        );
      });

      it('uses the chat model decision and records its usage', async () => {
        const onUsage = vi.fn();
        const fallback = vi.fn().mockResolvedValue({
          text: JSON.stringify(decision),
          model: chatModel,
          region: 'EU',
          usage: { promptTokens: 900, completionTokens: 40, totalTokens: 940 },
        });
        const result = await service.determineTool({
          ...interpreterTurn(fallback),
          onUsage,
        });
        expect(result.tools).toEqual(['code_interpreter']);
        expect(result.codeTask).toBe(decision.codeTask);
        expect(result.degraded).toBeUndefined();
        // Same request the auxiliary model got (messages + schema).
        const [params] = fallback.mock.calls[0];
        expect(params.response_format.json_schema.name).toBe(
          'tool_router_response',
        );
        expect(onUsage).toHaveBeenCalledWith(
          expect.objectContaining({
            totalTokens: 940,
            modelId: 'Mistral-Large-3',
          }),
          chatModel,
          'EU',
        );
      });

      it('rejects a fallback decision that breaks the schema and degrades as before', async () => {
        const fallback = vi.fn().mockResolvedValue({
          text: JSON.stringify({ needsCodeExecution: 'yes' }),
          model: chatModel,
          region: 'EU',
        });
        const result = await service.determineTool(interpreterTurn(fallback));
        expect(result.tools).toEqual([]);
        expect(result.degraded).toBe(true);
      });

      it('degrades as before when the fallback itself fails', async () => {
        const fallback = vi.fn().mockRejectedValue(new Error('429'));
        const result = await service.determineTool(interpreterTurn(fallback));
        expect(result.tools).toEqual([]);
        expect(result.degraded).toBe(true);
      });

      it('does not try the fallback once the request is aborted', async () => {
        const controller = new AbortController();
        controller.abort();
        const fallback = vi.fn();
        await service.determineTool({
          ...interpreterTurn(fallback),
          signal: controller.signal,
        });
        expect(fallback).not.toHaveBeenCalled();
      });

      it('lets the chat model classify a trim request too', async () => {
        const fallback = vi.fn().mockResolvedValue({
          text: JSON.stringify({
            lengthLimitIsForNewDeliverable: false,
            isLengthReductionRequest: true,
            isLengthIncreaseRequest: false,
            targetIsAttachedDocument: true,
            targetValue: 6000,
            targetUnit: 'words',
          }),
          model: chatModel,
          region: 'EU',
        });
        const target = await service.classifyDocumentTrim({
          messages: [
            {
              role: 'user',
              content: 'réduis ce document à 6000 mots',
              messageType: MessageType.TEXT,
            } as Message,
          ],
          currentMessage: 'réduis ce document à 6000 mots',
          documentFilename: 'manuscript.docx',
          decisionFallback: fallback,
        });
        expect(target).toEqual(
          expect.objectContaining({ unit: 'words', target: 6000 }),
        );
      });
    });

    describe('error handling', () => {
      it('should handle API errors gracefully', async () => {
        mockOpenAIClient.chat.completions.create.mockRejectedValue(
          new Error('API error'),
        );

        const request = {
          messages: [
            {
              role: 'user' as const,
              content: 'Test message',
              messageType: MessageType.TEXT,
            },
          ],
          currentMessage: 'Test message',
          forceWebSearch: false,
        };

        const result = await service.determineTool(request);

        // Should fail gracefully and return no tools
        expect(result.tools).toEqual([]);
        expect(result.reasoning).toBe(
          'Error determining tools, proceeding without search',
        );
      });

      it('should handle malformed JSON responses', async () => {
        const mockResponse = {
          choices: [
            {
              message: {
                content: 'invalid json',
              },
            },
          ],
        };

        mockOpenAIClient.chat.completions.create.mockResolvedValue(
          mockResponse,
        );

        const request = {
          messages: [
            {
              role: 'user' as const,
              content: 'Test message',
              messageType: MessageType.TEXT,
            },
          ],
          currentMessage: 'Test message',
          forceWebSearch: false,
        };

        const result = await service.determineTool(request);

        // Should handle error and return no tools
        expect(result.tools).toEqual([]);
      });

      it('should handle empty response content', async () => {
        const mockResponse = {
          choices: [
            {
              message: {
                content: null,
              },
            },
          ],
        };

        mockOpenAIClient.chat.completions.create.mockResolvedValue(
          mockResponse,
        );

        const request = {
          messages: [
            {
              role: 'user' as const,
              content: 'Test message',
              messageType: MessageType.TEXT,
            },
          ],
          currentMessage: 'Test message',
          forceWebSearch: false,
        };

        const result = await service.determineTool(request);

        // Should handle gracefully
        expect(result.tools).toEqual([]);
      });

      it('should use fallback searchQuery if AI provides empty query when search is needed', async () => {
        const mockResponse = {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  needsWebSearch: true,
                  searchQuery: '', // Empty search query
                  reasoning: 'Search needed',
                }),
              },
            },
          ],
        };

        mockOpenAIClient.chat.completions.create.mockResolvedValue(
          mockResponse,
        );

        const request = {
          messages: [
            {
              role: 'user' as const,
              content: "What's the weather?",
              messageType: MessageType.TEXT,
            },
          ],
          currentMessage: "What's the weather?",
          forceWebSearch: false,
        };

        const result = await service.determineTool(request);

        expect(result.tools).toEqual(['web_search']);
        // Should use the original message as fallback
        expect(result.searchQuery).toBe("What's the weather?");
      });
    });

    describe('model configuration', () => {
      it('should use gpt-5.6-luna model for tool routing', async () => {
        const mockResponse = {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  needsWebSearch: false,
                  searchQuery: '',
                  reasoning: 'No search needed',
                }),
              },
            },
          ],
        };

        mockOpenAIClient.chat.completions.create.mockResolvedValue(
          mockResponse,
        );

        const request = {
          messages: [
            {
              role: 'user' as const,
              content: 'Test query',
              messageType: MessageType.TEXT,
            },
          ],
          currentMessage: 'Test query',
          forceWebSearch: false,
        };

        await service.determineTool(request);

        const callArgs = mockOpenAIClient.chat.completions.create.mock.calls[0];
        expect(callArgs[0].model).toBe('gpt-5.6-luna');
      });

      it('should use structured JSON output with strict schema', async () => {
        const mockResponse = {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  needsWebSearch: false,
                  searchQuery: '',
                  reasoning: 'No search needed',
                }),
              },
            },
          ],
        };

        mockOpenAIClient.chat.completions.create.mockResolvedValue(
          mockResponse,
        );

        const request = {
          messages: [
            {
              role: 'user' as const,
              content: 'Test query',
              messageType: MessageType.TEXT,
            },
          ],
          currentMessage: 'Test query',
          forceWebSearch: false,
        };

        await service.determineTool(request);

        const callArgs = mockOpenAIClient.chat.completions.create.mock.calls[0];
        // Schema was simplified for latency: `reasoning` field was dropped
        // (it was only used for debug logging and consumed output tokens).
        expect(callArgs[0].response_format).toEqual({
          type: 'json_schema',
          json_schema: {
            name: 'tool_router_response',
            strict: true,
            schema: {
              type: 'object',
              properties: {
                needsWebSearch: {
                  type: 'boolean',
                  description: 'Whether web search is needed for this query',
                },
                searchQuery: {
                  type: 'string',
                  description:
                    'Concise search-engine query (3-8 keywords, one topic, no question words) if web search is needed, empty string otherwise',
                },
                searchRecency: {
                  type: 'string',
                  enum: ['day', 'week', 'month', 'none'],
                  description:
                    'How recent results must be when searching; "none" when age does not matter',
                },
                searchComprehensive: {
                  type: 'boolean',
                  description:
                    'Whether the question wants breadth (many sources) rather than a single fact',
                },
                searchCategory: {
                  type: 'string',
                  enum: ['general', 'news', 'science', 'it', 'humanitarian'],
                  description:
                    'Kind of source that answers best; "general" when unsure',
                },
                searchLanguage: {
                  type: 'string',
                  description:
                    'ISO 639-1 code of the language searchQuery is written in, or "auto"',
                },
                additionalSearchQueries: {
                  type: 'array',
                  items: { type: 'string' },
                  maxItems: 4,
                  description:
                    'Usually empty. Extra queries ONLY for clearly separable aspects one query cannot cover (max 4)',
                },
              },
              required: [
                'needsWebSearch',
                'searchQuery',
                'searchRecency',
                'searchComprehensive',
                'searchCategory',
                'searchLanguage',
                'additionalSearchQueries',
              ],
              additionalProperties: false,
            },
          },
        });
        // Latency-tuning params should be present.
        expect(callArgs[0].reasoning_effort).toBe('minimal');
        expect(callArgs[0].max_completion_tokens).toBe(222);
      });
    });

    describe('system prompt date anchoring', () => {
      it('injects the current date and year, with no hardcoded stale years', async () => {
        // Regression: the prompt used to hardcode "released after 2024" and
        // give a year-suffixed example, so the router appended training-era
        // years ("XYZ 2024 2025") to queries regardless of the actual date.
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-07-23T12:00:00Z'));
        try {
          mockOpenAIClient.chat.completions.create.mockResolvedValue({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    needsWebSearch: false,
                    searchQuery: '',
                    searchRecency: 'none',
                    searchComprehensive: false,
                    additionalSearchQueries: [],
                  }),
                },
              },
            ],
          });

          await service.determineTool({
            messages: [],
            currentMessage: 'hello',
          });

          const systemPrompt =
            mockOpenAIClient.chat.completions.create.mock.calls[0][0]
              .messages[0].content;
          expect(systemPrompt).toContain("Today's date is 2026-07-23");
          expect(systemPrompt).toContain('current year is 2026');
          expect(systemPrompt).toContain('released after 2025');
          expect(systemPrompt).not.toContain('released after 2024');
          expect(systemPrompt).toContain('India protests 2026');
          expect(systemPrompt).toContain('do NOT append a year by default');
        } finally {
          vi.useRealTimers();
        }
      });
    });

    describe('classifyDocumentTrim', () => {
      function mockClassification(payload: unknown) {
        mockOpenAIClient.chat.completions.create.mockResolvedValue({
          choices: [{ message: { content: JSON.stringify(payload) } }],
        });
      }

      const baseRequest = {
        messages: [
          {
            role: 'user',
            content: 'réduis ce document à 6000 mots',
            messageType: MessageType.TEXT,
          } as Message,
        ],
        currentMessage:
          'réduis ce document à 6000 mots\n\n[Files attached to the current message: manuscript.docx]',
        documentFilename: 'manuscript.docx',
      };

      it('maps a word-count classification to an absolute target', async () => {
        mockClassification({
          isLengthReductionRequest: true,
          targetIsAttachedDocument: true,
          targetValue: 6000,
          targetUnit: 'words',
        });

        const target = await service.classifyDocumentTrim(baseRequest);

        expect(target).toEqual({
          kind: 'absolute',
          unit: 'words',
          target: 6000,
          approx: false,
        });
        // The classifier receives the enriched currentMessage as the last
        // message and the filename in the system prompt — meaning-based,
        // works in any language.
        const call = mockOpenAIClient.chat.completions.create.mock.calls[0][0];
        expect(call.messages[0].content).toContain('manuscript.docx');
        expect(call.messages[0].content).toContain('ANY language');
        expect(call.messages[call.messages.length - 1].content).toBe(
          baseRequest.currentMessage,
        );
        expect(call.response_format.json_schema.name).toBe(
          'document_trim_classification',
        );
      });

      it('never trims when the length limits a NEW deliverable (Tongolo review)', async () => {
        // The classifier's other fields can still look like a trim — the
        // deliverable flag vetoes deterministically.
        mockClassification({
          lengthLimitIsForNewDeliverable: true,
          isLengthReductionRequest: true,
          targetIsAttachedDocument: true,
          targetValue: 4,
          targetUnit: 'pages',
        });
        expect(await service.classifyDocumentTrim(baseRequest)).toBeNull();
        const call = mockOpenAIClient.chat.completions.create.mock.calls[0][0];
        expect(call.messages[0].content).toContain('NEW deliverable');
        expect(call.response_format.json_schema.schema.required[0]).toBe(
          'lengthLimitIsForNewDeliverable',
        );
      });

      it('still trims when the deliverable flag is false', async () => {
        mockClassification({
          lengthLimitIsForNewDeliverable: false,
          isLengthReductionRequest: true,
          targetIsAttachedDocument: true,
          targetValue: 6000,
          targetUnit: 'words',
        });
        expect(await service.classifyDocumentTrim(baseRequest)).toEqual(
          expect.objectContaining({ unit: 'words', target: 6000 }),
        );
      });

      it('maps pages to approximate words', async () => {
        mockClassification({
          isLengthReductionRequest: true,
          targetIsAttachedDocument: true,
          targetValue: 5,
          targetUnit: 'pages',
        });
        expect(await service.classifyDocumentTrim(baseRequest)).toEqual({
          kind: 'absolute',
          unit: 'words',
          target: 2500,
          approx: true,
        });
      });

      it('maps a lengthening request to an expand target', async () => {
        mockClassification({
          lengthLimitIsForNewDeliverable: false,
          isLengthReductionRequest: false,
          isLengthIncreaseRequest: true,
          targetIsAttachedDocument: true,
          targetValue: 3000,
          targetUnit: 'words',
        });
        expect(await service.classifyDocumentTrim(baseRequest)).toEqual({
          kind: 'absolute',
          unit: 'words',
          target: 3000,
          approx: false,
          direction: 'expand',
        });
      });

      it('treats contradictory direction flags as no length request', async () => {
        mockClassification({
          isLengthReductionRequest: true,
          isLengthIncreaseRequest: true,
          targetIsAttachedDocument: true,
          targetValue: 3000,
          targetUnit: 'words',
        });
        expect(await service.classifyDocumentTrim(baseRequest)).toBeNull();
      });

      it('requires percent below 100 to reduce and above 100 to expand', async () => {
        const percent = (value: number, increase: boolean) =>
          mockClassification({
            isLengthReductionRequest: !increase,
            isLengthIncreaseRequest: increase,
            targetIsAttachedDocument: true,
            targetValue: value,
            targetUnit: 'percent_to_keep',
          });
        percent(100, false);
        expect(await service.classifyDocumentTrim(baseRequest)).toBeNull();
        percent(100, true);
        expect(await service.classifyDocumentTrim(baseRequest)).toBeNull();
        percent(80, true);
        expect(await service.classifyDocumentTrim(baseRequest)).toBeNull();
        percent(200, true);
        expect(await service.classifyDocumentTrim(baseRequest)).toEqual({
          kind: 'ratio',
          keep: 2,
          approx: true,
          direction: 'expand',
        });
      });

      it('maps percent_to_keep to a ratio target', async () => {
        mockClassification({
          isLengthReductionRequest: true,
          targetIsAttachedDocument: true,
          targetValue: 50,
          targetUnit: 'percent_to_keep',
        });
        expect(await service.classifyDocumentTrim(baseRequest)).toEqual({
          kind: 'ratio',
          keep: 0.5,
          approx: true,
        });
      });

      it.each([
        [
          'not a reduction request',
          {
            isLengthReductionRequest: false,
            targetIsAttachedDocument: false,
            targetValue: 0,
            targetUnit: 'none',
          },
        ],
        [
          'zero target',
          {
            isLengthReductionRequest: true,
            targetIsAttachedDocument: true,
            targetValue: 0,
            targetUnit: 'words',
          },
        ],
        [
          'percent >= 100',
          {
            isLengthReductionRequest: true,
            targetIsAttachedDocument: true,
            targetValue: 120,
            targetUnit: 'percent_to_keep',
          },
        ],
        [
          // A trimmable file sits earlier in the conversation, but the user
          // is shortening text they pasted into the chat — the file pipeline
          // (and its code-interpreter round-trip) must not hijack the turn.
          'a length target aimed at chat text, not the attached document',
          {
            isLengthReductionRequest: true,
            targetIsAttachedDocument: false,
            targetValue: 200,
            targetUnit: 'words',
          },
        ],
      ])('returns null for %s', async (_label, payload) => {
        mockClassification(payload);
        expect(await service.classifyDocumentTrim(baseRequest)).toBeNull();
      });

      it('returns null (degrades) when the call fails', async () => {
        mockOpenAIClient.chat.completions.create.mockRejectedValue(
          new Error('API error'),
        );
        expect(await service.classifyDocumentTrim(baseRequest)).toBeNull();
      });

      it('returns null on malformed classifier output', async () => {
        mockOpenAIClient.chat.completions.create.mockResolvedValue({
          choices: [{ message: { content: 'not json' } }],
        });
        expect(await service.classifyDocumentTrim(baseRequest)).toBeNull();
      });
    });

    /**
     * "Does this turn ask for an attached file to be translated as a whole
     * file?" is asked only when the request names candidate files. The
     * same field and wording serve the combined decision and the one-field
     * call. Requests are written in several languages on purpose: nothing
     * here may depend on a keyword.
     */
    describe('whole-file translation decision', () => {
      const INTENT_FIELD = 'wantsDocumentTranslation';
      const CANDIDATES = ['Rapport annuel 2026.docx', 'Budget 2026.xlsx'];
      const userTurn = (text: string) => ({
        messages: [
          {
            role: 'user' as const,
            content: text,
            messageType: MessageType.TEXT,
          },
        ],
        currentMessage: text,
      });
      const reply = (payload: unknown) =>
        mockOpenAIClient.chat.completions.create.mockResolvedValue({
          choices: [{ message: { content: JSON.stringify(payload) } }],
        });
      const sentParams = () =>
        mockOpenAIClient.chat.completions.create.mock.calls[0][0];
      const sentSchema = () => sentParams().response_format.json_schema.schema;

      describe('inside the tool router decision (determineTool)', () => {
        it('asks the extra field, names the files, and returns a yes', async () => {
          reply({ [INTENT_FIELD]: true, needsWebSearch: false });

          const result = await service.determineTool({
            ...userTurn(
              'Traduis ce rapport en arabe en gardant la mise en page',
            ),
            documentTranslationCandidates: CANDIDATES,
          });

          expect(result.wantsDocumentTranslation).toBe(true);
          expect(result.tools).toEqual([]);
          // One model call carried both decisions.
          expect(
            mockOpenAIClient.chat.completions.create,
          ).toHaveBeenCalledTimes(1);
          const prompt = sentParams().messages[0].content as string;
          expect(prompt).toContain(`Decide ${INTENT_FIELD}`);
          for (const name of CANDIDATES) expect(prompt).toContain(name);
          expect(sentSchema().properties[INTENT_FIELD]).toMatchObject({
            type: 'boolean',
          });
          expect(sentSchema().required).toContain(INTENT_FIELD);
        });

        it('returns a no next to a search decision of the same call', async () => {
          reply({
            [INTENT_FIELD]: false,
            needsWebSearch: true,
            searchQuery: 'cholera outbreak Sudan',
          });

          const result = await service.determineTool({
            ...userTurn('¿Qué dice este informe sobre el brote de cólera?'),
            documentTranslationCandidates: CANDIDATES,
          });

          expect(result.wantsDocumentTranslation).toBe(false);
          expect(result.tools).toEqual(['web_search']);
        });

        it('leaves the prompt and the schema untouched when no file is named', async () => {
          for (const candidates of [undefined, []]) {
            mockOpenAIClient.chat.completions.create.mockClear();
            reply({ needsWebSearch: false });

            const result = await service.determineTool({
              ...userTurn('Translate "bonjour" into English'),
              documentTranslationCandidates: candidates,
            });

            expect(result).not.toHaveProperty(INTENT_FIELD);
            expect(sentParams().messages[0].content).not.toContain(
              INTENT_FIELD,
            );
            expect(sentSchema().properties).not.toHaveProperty(INTENT_FIELD);
            expect(sentSchema().required).not.toContain(INTENT_FIELD);
          }
        });

        it('does not ask when the tool is listed anyway', async () => {
          reply({ needsWebSearch: false });

          await service.determineTool({
            ...userTurn('Translate this report into French'),
            hasDocumentTranslationTool: true,
          });

          expect(sentSchema().properties).not.toHaveProperty(INTENT_FIELD);
          expect(sentParams().messages[0].content).not.toContain(INTENT_FIELD);
        });

        it("adds the field's tokens to the output cap only when it asks", async () => {
          reply({ needsWebSearch: false });
          await service.determineTool(userTurn('Übersetze den Bericht'));
          const withoutField = sentParams().max_completion_tokens;

          mockOpenAIClient.chat.completions.create.mockClear();
          reply({ [INTENT_FIELD]: true, needsWebSearch: false });
          await service.determineTool({
            ...userTurn('Übersetze den Bericht'),
            documentTranslationCandidates: CANDIDATES,
          });

          expect(sentParams().max_completion_tokens).toBeGreaterThan(
            withoutField,
          );
        });

        it('carries no answer when the router call fails: degraded, not "no"', async () => {
          mockOpenAIClient.chat.completions.create.mockRejectedValue(
            new Error('Request timed out'),
          );

          const result = await service.determineTool({
            ...userTurn('この報告書をフランス語に翻訳してください'),
            documentTranslationCandidates: CANDIDATES,
          });

          expect(result.degraded).toBe(true);
          expect(result.wantsDocumentTranslation).toBeUndefined();
          expect(result.tools).toEqual([]);
        });

        it('rejects a reply whose field is not a boolean', async () => {
          reply({ [INTENT_FIELD]: 'yes', needsWebSearch: false });

          const result = await service.determineTool({
            ...userTurn('Translate this deck'),
            documentTranslationCandidates: CANDIDATES,
          });

          expect(result.degraded).toBe(true);
          expect(result.wantsDocumentTranslation).toBeUndefined();
        });

        /**
         * A helper model outside strict mode (json_object plus a schema
         * instruction) can leave the extra boolean out. The client here
         * returns the reply as written, with nothing filled in.
         */
        describe('a reply that leaves the field out', () => {
          const searchDecision = {
            needsWebSearch: true,
            searchQuery: 'cholera outbreak Sudan',
            searchRecency: 'none',
            searchComprehensive: false,
            searchCategory: 'general',
            searchLanguage: 'es',
            additionalSearchQueries: [],
          };
          const ask = () =>
            new ToolRouterService(mockOpenAIClient).determineTool({
              ...userTurn('¿Qué dice este informe sobre el brote de cólera?'),
              documentTranslationCandidates: CANDIDATES,
            });

          it('keeps the search decision and carries no translation answer', async () => {
            reply(searchDecision);

            const result = await ask();

            expect(result.degraded).toBeUndefined();
            expect(result.tools).toEqual(['web_search']);
            expect(result.searchQuery).toBe('cholera outbreak Sudan');
            expect(result.wantsDocumentTranslation).toBeUndefined();
          });

          it('still rejects a reply that leaves out the search decision', async () => {
            const { needsWebSearch: _omitted, ...withoutSearch } =
              searchDecision;
            reply({ ...withoutSearch, [INTENT_FIELD]: false });

            const result = await ask();

            expect(result.degraded).toBe(true);
            expect(result.tools).toEqual([]);
          });
        });
      });

      describe('as its own call (classifyDocumentTranslation)', () => {
        const ask = (
          text: string,
          candidates: readonly string[] = CANDIDATES,
        ) =>
          service.classifyDocumentTranslation({
            ...userTurn(text),
            candidates,
          });

        it("returns the model's yes and its no", async () => {
          reply({ [INTENT_FIELD]: true });
          expect(await ask('ترجم هذا الملف إلى الإنجليزية')).toBe(true);

          reply({ [INTENT_FIELD]: false });
          expect(await ask('Résume ce rapport en deux phrases')).toBe(false);
        });

        it('asks exactly one field, with the wording of the combined decision', async () => {
          reply({ [INTENT_FIELD]: true });
          await ask('Translate this report into French');

          expect(sentSchema().required).toEqual([INTENT_FIELD]);
          expect(Object.keys(sentSchema().properties)).toEqual([INTENT_FIELD]);
          const prompt = sentParams().messages[0].content as string;
          expect(prompt).toContain(`Decide ${INTENT_FIELD}`);
          for (const name of CANDIDATES) expect(prompt).toContain(name);
          // Nothing about the decisions this call does not make.
          expect(prompt).not.toContain('needsWebSearch');
          expect(prompt).not.toContain('needsCodeExecution');
          // The user's message is the last one sent.
          expect(sentParams().messages.at(-1).content).toBe(
            'Translate this report into French',
          );
        });

        it('makes no call when there is no file to ask about', async () => {
          expect(await ask('Translate this report into French', [])).toBeNull();
          expect(
            mockOpenAIClient.chat.completions.create,
          ).not.toHaveBeenCalled();
        });

        it('returns null, never throws, when the call fails, and logs no user content', async () => {
          const secret = 'Tradúceme el contrato de Okonkwo al francés';
          mockOpenAIClient.chat.completions.create.mockRejectedValue(
            new Error(`Request timed out while sending: ${secret}`),
          );
          const logged = vi
            .spyOn(console, 'error')
            .mockImplementation(() => {});

          expect(await ask(secret)).toBeNull();

          const lines = logged.mock.calls.map((call) => call.join(' '));
          expect(
            lines.some((line) =>
              line.includes('Whole-file translation decision unavailable'),
            ),
          ).toBe(true);
          for (const line of lines) {
            expect(line).not.toContain('Okonkwo');
            for (const name of CANDIDATES) expect(line).not.toContain(name);
          }
          logged.mockRestore();
        });

        it('returns null for a reply that is not the asked boolean', async () => {
          reply({ [INTENT_FIELD]: 'maybe' });
          vi.spyOn(console, 'error').mockImplementation(() => {});
          expect(await ask('Translate this report into French')).toBeNull();
        });

        it('returns null for a reply that leaves its one field out', async () => {
          // The client returns the reply as written, nothing filled in.
          reply({});
          vi.spyOn(console, 'error').mockImplementation(() => {});

          expect(
            await new ToolRouterService(
              mockOpenAIClient,
            ).classifyDocumentTranslation({
              ...userTurn('Translate this report into French'),
              candidates: CANDIDATES,
            }),
          ).toBeNull();
        });

        it('has its own output budget, with room beyond the bare answer', async () => {
          reply({ [INTENT_FIELD]: false });
          await ask('Résume ce rapport en deux phrases');

          // The answer as a model may write it outside strict mode: spaced,
          // on several lines, inside a code fence.
          const padded = `\`\`\`json\n${JSON.stringify({ [INTENT_FIELD]: false }, null, 2)}\n\`\`\``;
          expect(sentParams().max_completion_tokens).toBe(
            DOCUMENT_TRANSLATION_CALL_TOKENS,
          );
          expect(DOCUMENT_TRANSLATION_CALL_TOKENS).toBeGreaterThanOrEqual(
            2 * (await countTokens(padded)),
          );
          // What the field adds to the combined decision stays small.
          expect(DOCUMENT_TRANSLATION_DECISION_TOKENS).toBeLessThan(
            DOCUMENT_TRANSLATION_CALL_TOKENS,
          );
        });

        it('is a short best-effort call: its own deadline and no second chance', async () => {
          reply({ [INTENT_FIELD]: true });
          await ask('Translate this report into French');

          const options =
            mockOpenAIClient.chat.completions.create.mock.calls[0][1];
          expect(options.timeout).toBe(
            DOCUMENT_TRANSLATION_DECISION_TIMEOUT_MS,
          );

          // The tool router's own decision keeps the full routing deadline.
          mockOpenAIClient.chat.completions.create.mockClear();
          reply({ needsWebSearch: false });
          await service.determineTool(userTurn('Translate this report'));
          const routerOptions =
            mockOpenAIClient.chat.completions.create.mock.calls[0][1];
          expect(DOCUMENT_TRANSLATION_DECISION_TIMEOUT_MS).toBeLessThan(
            routerOptions.timeout,
          );
        });
      });
    });

    describe('classifier input construction', () => {
      it('sends the enriched currentMessage as the last message, not the raw text', async () => {
        // Regression: the enricher builds `currentMessage` with file
        // excerpts and the attachment manifest, but the classifier call used
        // to map the raw conversation messages instead — so the router LLM
        // saw "trim this to 6k words" with no evidence a file existed and
        // classified document-transformation requests as pure text tasks.
        mockOpenAIClient.chat.completions.create.mockResolvedValue({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  needsWebSearch: false,
                  searchQuery: '',
                  searchRecency: 'none',
                  searchComprehensive: false,
                  additionalSearchQueries: [],
                  needsCodeExecution: true,
                  codeTask: 'Trim manuscript.docx to 6000 words',
                }),
              },
            },
          ],
        });

        const enriched =
          'please trim this to 6k words\n\n' +
          '[File excerpt: manuscript.docx]\nSome text…\n\n' +
          '[Files attached to the current message: manuscript.docx]';
        const result = await service.determineTool({
          messages: [
            {
              role: 'user',
              content: 'please trim this to 6k words',
              messageType: MessageType.TEXT,
            } as Message,
          ],
          currentMessage: enriched,
          considerCodeExecution: true,
        });

        const sentMessages =
          mockOpenAIClient.chat.completions.create.mock.calls[0][0].messages;
        expect(sentMessages[sentMessages.length - 1].content).toBe(enriched);
        expect(result.tools).toContain('code_interpreter');
        expect(result.codeTask).toBe('Trim manuscript.docx to 6000 words');
      });
    });

    describe('real-world scenarios', () => {
      it('should recognize need for real-time stock price data', async () => {
        const mockResponse = {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  needsWebSearch: true,
                  searchQuery: 'AAPL stock price today',
                  reasoning: 'Query requires current stock market data',
                }),
              },
            },
          ],
        };

        mockOpenAIClient.chat.completions.create.mockResolvedValue(
          mockResponse,
        );

        const request = {
          messages: [
            {
              role: 'user' as const,
              content: "What's the current price of AAPL stock?",
              messageType: MessageType.TEXT,
            },
          ],
          currentMessage: "What's the current price of AAPL stock?",
          forceWebSearch: false,
        };

        const result = await service.determineTool(request);

        expect(result.tools).toEqual(['web_search']);
        expect(result.searchQuery).toBeTruthy();
      });

      it('should not search for creative writing tasks', async () => {
        const mockResponse = {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  needsWebSearch: false,
                  searchQuery: '',
                  reasoning: 'Creative writing task, no external data needed',
                }),
              },
            },
          ],
        };

        mockOpenAIClient.chat.completions.create.mockResolvedValue(
          mockResponse,
        );

        const request = {
          messages: [
            {
              role: 'user' as const,
              content: 'Write a short story about a robot',
              messageType: MessageType.TEXT,
            },
          ],
          currentMessage: 'Write a short story about a robot',
          forceWebSearch: false,
        };

        const result = await service.determineTool(request);

        expect(result.tools).toEqual([]);
      });

      it('should not search for questions about uploaded files', async () => {
        const mockResponse = {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  needsWebSearch: false,
                  searchQuery: '',
                  reasoning:
                    'Question about uploaded file, no web search needed',
                }),
              },
            },
          ],
        };

        mockOpenAIClient.chat.completions.create.mockResolvedValue(
          mockResponse,
        );

        const request = {
          messages: [
            {
              role: 'user' as const,
              content: [
                { type: 'text' as const, text: 'Summarize this document' },
                {
                  type: 'file_url' as const,
                  url: 'https://example.com/doc.pdf',
                  originalFilename: 'doc.pdf',
                },
              ],
              messageType: MessageType.FILE,
            },
          ],
          currentMessage: 'Summarize this document',
          forceWebSearch: false,
        };

        const result = await service.determineTool(request);

        expect(result.tools).toEqual([]);
      });
    });

    describe('agent guidance (owner rules + knowledge search)', () => {
      const answerWith = (decision: Record<string, unknown>) =>
        mockOpenAIClient.chat.completions.create.mockResolvedValue({
          choices: [{ message: { content: JSON.stringify(decision) } }],
        });
      const baseDecision = {
        instructionsAllowSearch: true,
        needsWebSearch: true,
        searchQuery: 'Uganda entry vaccinations',
        searchRecency: 'none',
        searchComprehensive: false,
        searchCategory: 'general',
        searchLanguage: 'en',
        additionalSearchQueries: [],
      };
      const request = {
        messages: [
          {
            role: 'user' as const,
            content: 'Which vaccinations for Uganda?',
            messageType: MessageType.TEXT,
          },
        ],
        currentMessage: 'Which vaccinations for Uganda?',
      };
      const guidance = {
        agentName: 'Field HR',
        instructions: 'If the documents lack it, search who.int and cdc.gov.',
        knowledge: {
          status: 'searched' as const,
          passages: [{ title: 'Leave.pdf', text: '30 days of leave' }],
        },
      };
      const sentParams = () =>
        mockOpenAIClient.chat.completions.create.mock.calls[0][0];

      it('shows the router the instructions and passages and asks for the verdict first', async () => {
        answerWith({
          knowledgeBaseAnswers: false,
          ...baseDecision,
          searchSites: [],
        });

        const result = await service.determineTool({
          ...request,
          agentGuidance: guidance,
        });

        const params = sentParams();
        const systemPrompt = params.messages[0].content as string;
        expect(systemPrompt).toContain(guidance.instructions);
        expect(systemPrompt).toContain('30 days of leave');
        const schema = params.response_format.json_schema.schema;
        expect(Object.keys(schema.properties)[0]).toBe('knowledgeBaseAnswers');
        expect(schema.required).toEqual(
          expect.arrayContaining(['knowledgeBaseAnswers', 'searchSites']),
        );
        expect(result.knowledgeBaseAnswers).toBe(false);
        expect(result.tools).toEqual(['web_search']);
        expect(result.searchSites).toBeUndefined();
        expect(result.searchQueries).toEqual(['Uganda entry vaccinations']);
      });

      describe("the owner's topic limit", () => {
        // The model asks for a search in both cases; only its reading of
        // the topic differs.
        const decide = (instructionsAllowSearch: boolean) => {
          answerWith({
            knowledgeBaseAnswers: false,
            ...baseDecision,
            instructionsAllowSearch,
            searchSites: [],
          });
          return service.determineTool({ ...request, agentGuidance: guidance });
        };

        it('overrules a search on a topic the instructions do not allow', async () => {
          expect((await decide(false)).tools).toEqual([]);
        });

        it('lets the search run on an allowed topic', async () => {
          expect((await decide(true)).tools).toEqual(['web_search']);
        });

        it('asks for the topic verdict before the search decision', async () => {
          await decide(true);

          const schema = sentParams().response_format.json_schema.schema;
          const keys = Object.keys(schema.properties);
          expect(keys.indexOf('instructionsAllowSearch')).toBeLessThan(
            keys.indexOf('needsWebSearch'),
          );
          expect(schema.required).toContain('instructionsAllowSearch');
        });
      });

      describe('a document search that could not run', () => {
        const failed = {
          ...guidance,
          knowledge: { status: 'failed' as const, passages: [] },
        };
        // The model is made to ask for a search in every case below.
        const modelWantsSearch = () =>
          answerWith({
            knowledgeBaseAnswers: false,
            ...baseDecision,
            searchSites: ['who.int'],
          });

        it('never falls back to the web, even when the model decides to', async () => {
          modelWantsSearch();

          const result = await service.determineTool({
            ...request,
            agentGuidance: failed,
          });

          expect(result.tools).toEqual([]);
        });

        it('leaves the same decision alone when the search ran', async () => {
          modelWantsSearch();

          const result = await service.determineTool({
            ...request,
            agentGuidance: guidance,
          });

          expect(result.tools).toEqual(['web_search']);
        });

        it('still runs a search the user switched on', async () => {
          modelWantsSearch();

          const result = await service.determineTool({
            ...request,
            agentGuidance: failed,
            searchDecided: true,
          });

          expect(result.tools).toEqual(['web_search']);
        });
      });

      it('restricts every planned query to the websites the rules name', async () => {
        answerWith({
          knowledgeBaseAnswers: false,
          ...baseDecision,
          searchSites: ['https://www.who.int/', 'cdc.gov', 'not a site'],
        });

        const result = await service.determineTool({
          ...request,
          agentGuidance: guidance,
        });

        expect(result.searchSites).toEqual(['who.int', 'cdc.gov']);
        expect(result.searchQueries).toEqual([
          'Uganda entry vaccinations site:who.int',
          'Uganda entry vaccinations site:cdc.gov',
        ]);
        expect(result.searchQuery).toBe(
          'Uganda entry vaccinations site:who.int',
        );
      });

      it('reports the verdict on a no-search decision too', async () => {
        answerWith({
          knowledgeBaseAnswers: true,
          ...baseDecision,
          needsWebSearch: false,
          searchQuery: '',
          searchSites: ['who.int'],
        });

        const result = await service.determineTool({
          ...request,
          agentGuidance: guidance,
        });

        expect(result.tools).toEqual([]);
        expect(result.knowledgeBaseAnswers).toBe(true);
        expect(result.searchSites).toBeUndefined();
      });

      it('asks for no knowledge verdict when the agent has no knowledge search', async () => {
        answerWith({ ...baseDecision, searchSites: [] });

        const result = await service.determineTool({
          ...request,
          agentGuidance: {
            agentName: guidance.agentName,
            instructions: guidance.instructions,
          },
        });

        const schema = sentParams().response_format.json_schema.schema;
        expect(schema.properties.knowledgeBaseAnswers).toBeUndefined();
        expect(schema.properties.searchSites).toBeDefined();
        expect(result.knowledgeBaseAnswers).toBeUndefined();
      });

      it('leaves the prompt and schema untouched without guidance', async () => {
        answerWith(baseDecision);

        const result = await service.determineTool(request);

        const params = sentParams();
        expect(params.messages[0].content).not.toContain('AGENT RULES');
        const schema = params.response_format.json_schema.schema;
        expect(schema.properties.knowledgeBaseAnswers).toBeUndefined();
        expect(schema.properties.searchSites).toBeUndefined();
        expect(result.knowledgeBaseAnswers).toBeUndefined();
        expect(result.searchQueries).toEqual(['Uganda entry vaccinations']);
      });
    });
  });
});
