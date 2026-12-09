import { createTestChatContext } from '@/__tests__/lib/services/chat/testUtils';
import type { ChatContext } from '@/lib/services/chat/pipeline/ChatContext';
import {
  MAX_TRANSLATION_CANDIDATES,
  TRANSLATION_FILE_RECENT_USER_MESSAGES,
  documentTranslationOffer,
  documentTranslationRouterHint,
  documentTranslationToolAvailable,
  heldTranslationFileRefs,
  translatableAttachments,
} from '@/lib/services/chat/tools/documentTranslationAccess';

import { ActiveFile, Message, MessageType } from '@/types/chat';
import { InterpreterMode } from '@/types/interpreterMode';

import { env } from '@/config/environment';
import { DOCUMENT_TRANSLATION_EXTENSIONS } from '@/lib/constants/fileTypes';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * The one gate of the translate_document tool: which files it can take and
 * on which turns it is listed. Every case brackets a boundary: the file
 * that counts next to the one that must not, the model that can run tools
 * next to the one that cannot.
 */

const CLAUDE = {
  id: 'claude-sonnet-5',
  sdk: 'anthropic-foundry',
  supportsTools: true,
};
/** No tool support: the loop never runs for it. */
const MISTRAL = { id: 'Mistral-Large-3', sdk: 'openai' };
/** An Azure Responses-API model with the native code interpreter. */
const LUNA = {
  id: 'gpt-5.6-luna',
  sdk: 'azure-openai',
  supportsCodeInterpreter: true,
  supportsResponsesApi: true,
  supportsTools: true,
};

/** An upload address as the app makes them: a SHA-256 and the extension. */
const uploadUrl = (seed: string, extension: string): string =>
  `/api/file/${seed.repeat(64).slice(0, 64)}.${extension}`;

const fileMessage = (
  files: Array<{ name?: string; url: string }>,
  text = 'Translate this into French',
): Message => ({
  role: 'user',
  messageType: MessageType.FILE,
  content: [
    { type: 'text', text },
    ...files.map((file) => ({
      type: 'file_url' as const,
      url: file.url,
      ...(file.name ? { originalFilename: file.name } : {}),
    })),
  ],
});

const textMessage = (role: 'user' | 'assistant', content: string): Message => ({
  role,
  content,
  messageType: MessageType.TEXT,
});

const activeFile = (name: string, url: string): ActiveFile => ({
  id: `active-${name}`,
  url,
  originalFilename: name,
  addedAt: '2026-12-01T09:00:00.000Z',
  sourceMessageId: 'message-1',
  status: 'ready',
});

/**
 * A turn's context. createTestChatContext drops what it does not map
 * (mcpServers, activeFiles), so those are spread on afterwards.
 */
const turn = (
  model: Record<string, unknown>,
  messages: Message[],
  extra: Partial<ChatContext> = {},
): ChatContext => ({
  ...createTestChatContext({
    model,
    messages,
    interpreterMode: InterpreterMode.OFF,
  } as never),
  ...extra,
});

const REPORT = { name: 'Annual report 2026.docx', url: uploadUrl('a', 'docx') };

/** A reply whose tool call generated a file (the code interpreter's record). */
const replyThatGenerated = (name: string, url: string): Message => ({
  role: 'assistant',
  content: 'Here is the file.',
  messageType: MessageType.TEXT,
  toolCalls: [
    {
      id: 'call_9fK2mQ7xLp',
      name: 'code_interpreter',
      generated_files: [
        {
          url,
          filename: name,
          mime_type:
            'application/vnd.openxmlformats-officedocument.presentationml.presentation',
          is_image: false,
        },
      ],
    },
  ],
});

/**
 * A conversation whose file arrived `userMessagesAgo` user messages before
 * the current one (0 = attached to the current message).
 */
const conversationWithFileFrom = (userMessagesAgo: number): Message[] => [
  fileMessage([REPORT], 'What is this about?'),
  textMessage('assistant', 'It is the annual report.'),
  ...Array.from({ length: userMessagesAgo }, (_, index) => [
    textMessage('user', `Unrelated question ${index + 1}`),
    textMessage('assistant', `Answer ${index + 1}`),
  ])
    .flat()
    .slice(0, -1),
];

describe('translatableAttachments', () => {
  it.each(DOCUMENT_TRANSLATION_EXTENSIONS)('takes a %s file', (extension) => {
    const type = extension.slice(1);
    const files = translatableAttachments({
      messages: [
        fileMessage([{ name: `file.${type}`, url: uploadUrl('b', type) }]),
      ],
    });
    expect(files).toEqual([
      { number: 1, filename: `file.${type}`, url: uploadUrl('b', type) },
    ]);
  });

  it.each(['zip', 'png', 'mp3', 'json', 'md', 'doc', 'xls'])(
    'leaves out a .%s file',
    (type) => {
      expect(
        translatableAttachments({
          messages: [
            fileMessage([{ name: `file.${type}`, url: uploadUrl('c', type) }]),
          ],
        }),
      ).toEqual([]);
    },
  );

  it('ignores the case of the extension', () => {
    const files = translatableAttachments({
      messages: [
        fileMessage([{ name: 'SLIDES.PPTX', url: uploadUrl('d', 'pptx') }]),
      ],
    });
    expect(files.map((file) => file.filename)).toEqual(['SLIDES.PPTX']);
  });

  it('leaves out a file with no extension at all', () => {
    expect(
      translatableAttachments({
        messages: [
          fileMessage([{ name: 'README', url: uploadUrl('e', 'txt') }]),
        ],
      }),
    ).toEqual([]);
  });

  it('finds the file of an earlier turn when the current message has none', () => {
    const files = translatableAttachments({
      messages: [
        fileMessage([REPORT], 'What is this about?'),
        textMessage('assistant', 'It is the annual report.'),
        textMessage('user', 'Now give it to me in Spanish'),
      ],
    });
    expect(files).toEqual([
      { number: 1, ...{ filename: REPORT.name, url: REPORT.url } },
    ]);
  });

  it('takes the most recent message with files, not an older one', () => {
    const older = { name: 'old.docx', url: uploadUrl('f', 'docx') };
    const files = translatableAttachments({
      messages: [
        fileMessage([older]),
        textMessage('assistant', 'Done.'),
        fileMessage([REPORT]),
      ],
    });
    expect(files.map((file) => file.filename)).toEqual([REPORT.name]);
  });

  it('does not read files off an assistant message', () => {
    const assistantWithFile = {
      ...fileMessage([REPORT]),
      role: 'assistant',
    } as Message;
    expect(translatableAttachments({ messages: [assistantWithFile] })).toEqual(
      [],
    );
  });

  it('adds the recently attached active files after the newest message files, each file once', () => {
    const deck = activeFile('Board deck.pptx', uploadUrl('1', 'pptx'));
    const files = translatableAttachments({
      messages: [
        fileMessage([{ name: deck.originalFilename, url: deck.url }]),
        textMessage('assistant', 'Got the deck.'),
        fileMessage([REPORT]),
      ],
      activeFiles: [activeFile(REPORT.name, REPORT.url), deck],
    });
    expect(files).toEqual([
      { number: 1, filename: REPORT.name, url: REPORT.url },
      { number: 2, filename: 'Board deck.pptx', url: deck.url },
    ]);
  });

  it('finds an active file a recent reply generated, with no attachment at all', () => {
    const url = uploadUrl('2', 'pptx');
    const files = translatableAttachments({
      messages: [
        textMessage('user', 'Make me a deck about the launch'),
        replyThatGenerated('Launch.pptx', url),
        textMessage('user', 'Now translate the deck into German'),
      ],
      activeFiles: [activeFile('Launch.pptx', url)],
    });
    expect(files).toEqual([{ number: 1, filename: 'Launch.pptx', url }]);
  });

  it('leaves out an active file nothing recent attached or generated', () => {
    // The file is still active in the conversation, but the message that
    // brought it is no longer among the recent ones (or in the window).
    expect(
      translatableAttachments({
        messages: [textMessage('user', 'Translate the contract into German')],
        activeFiles: [activeFile('Contract.pdf', uploadUrl('2', 'pdf'))],
      }),
    ).toEqual([]);
  });

  it('leaves an older active file out even when a newer file is in reach', () => {
    const files = translatableAttachments({
      messages: [fileMessage([REPORT])],
      activeFiles: [
        activeFile(REPORT.name, REPORT.url),
        activeFile('Board deck.pptx', uploadUrl('1', 'pptx')),
      ],
    });
    expect(files.map((file) => file.filename)).toEqual([REPORT.name]);
  });

  describe('how far back a file may have arrived', () => {
    const lastTurnInReach = TRANSLATION_FILE_RECENT_USER_MESSAGES - 1;

    it('keeps a file attached on the oldest recent user message', () => {
      const messages = conversationWithFileFrom(lastTurnInReach);
      expect(messages.filter((m) => m.role === 'user')).toHaveLength(
        TRANSLATION_FILE_RECENT_USER_MESSAGES,
      );
      expect(
        translatableAttachments({ messages }).map((file) => file.url),
      ).toEqual([REPORT.url]);
    });

    it('drops it one user message later', () => {
      expect(
        translatableAttachments({
          messages: conversationWithFileFrom(lastTurnInReach + 1),
          activeFiles: [activeFile(REPORT.name, REPORT.url)],
        }),
      ).toEqual([]);
    });

    it('drops it thirty user messages later', () => {
      expect(
        translatableAttachments({
          messages: conversationWithFileFrom(30),
          activeFiles: [activeFile(REPORT.name, REPORT.url)],
        }),
      ).toEqual([]);
    });

    it('does not count the replies of a resumed turn as user messages', () => {
      // The request that resumes an approval pause ends with the paused
      // reply; the file is exactly as recent as it was before the pause.
      const messages = [
        ...conversationWithFileFrom(lastTurnInReach),
        textMessage('assistant', 'One moment.'),
      ];
      expect(translatableAttachments({ messages })).toHaveLength(1);
    });
  });

  it('numbers only what it keeps, so a skipped file leaves no gap', () => {
    const files = translatableAttachments({
      messages: [
        fileMessage([
          { name: 'photo.png', url: uploadUrl('3', 'png') },
          REPORT,
          { name: 'notes.txt', url: uploadUrl('4', 'txt') },
        ]),
      ],
    });
    expect(files.map((file) => [file.number, file.filename])).toEqual([
      [1, REPORT.name],
      [2, 'notes.txt'],
    ]);
  });

  it('falls back to the name in the address when the message sent none', () => {
    const url = uploadUrl('5', 'xlsx');
    const files = translatableAttachments({
      messages: [fileMessage([{ url }])],
    });
    expect(files).toEqual([{ number: 1, filename: url.split('/').pop(), url }]);
  });

  it('leaves out a translatable name whose address is not an upload', () => {
    // The tool reads the person's own uploads and nothing else.
    expect(
      translatableAttachments({
        messages: [
          fileMessage([
            {
              name: 'report.docx',
              url: 'https://files.example.org/shared/report.docx',
            },
          ]),
        ],
      }),
    ).toEqual([]);
  });

  it('keeps at most MAX_TRANSLATION_CANDIDATES files', () => {
    const many = Array.from(
      { length: MAX_TRANSLATION_CANDIDATES + 1 },
      (_, index) => ({
        name: `chapter-${index + 1}.docx`,
        url: uploadUrl(index.toString(16), 'docx'),
      }),
    );
    const files = translatableAttachments({ messages: [fileMessage(many)] });
    expect(files).toHaveLength(MAX_TRANSLATION_CANDIDATES);
    expect(files.at(-1)?.filename).toBe(
      `chapter-${MAX_TRANSLATION_CANDIDATES}.docx`,
    );
  });

  it('is empty for a conversation with no files', () => {
    expect(
      translatableAttachments({
        messages: [textMessage('user', 'Translate "bonjour" into English')],
      }),
    ).toEqual([]);
  });
});

describe('documentTranslationToolAvailable', () => {
  const prior = env.CODE_INTERPRETER_ENABLED;
  beforeAll(() => {
    (env as { CODE_INTERPRETER_ENABLED: boolean }).CODE_INTERPRETER_ENABLED =
      true;
  });
  afterAll(() => {
    (env as { CODE_INTERPRETER_ENABLED: boolean }).CODE_INTERPRETER_ENABLED =
      prior;
  });

  const withReport = [fileMessage([REPORT])];

  it('is on for a tool-capable model with a translatable file', () => {
    expect(documentTranslationToolAvailable(turn(CLAUDE, withReport))).toBe(
      true,
    );
  });

  it('is on when the file came on an earlier turn', () => {
    const messages = [
      ...withReport,
      textMessage('assistant', 'It is the annual report.'),
      textMessage('user', 'Translate it into Spanish'),
    ];
    expect(documentTranslationToolAvailable(turn(CLAUDE, messages))).toBe(true);
  });

  it('is on when only a recently generated active file is translatable', () => {
    const url = uploadUrl('1', 'pptx');
    const context = turn(
      CLAUDE,
      [
        textMessage('user', 'Make me a board deck'),
        replyThatGenerated('Board deck.pptx', url),
        textMessage('user', 'Translate the deck'),
      ],
      { activeFiles: [activeFile('Board deck.pptx', url)] },
    );
    expect(documentTranslationToolAvailable(context)).toBe(true);
  });

  it('is off once the file is no longer recent: later turns do not carry the tool', () => {
    const recent = turn(
      CLAUDE,
      conversationWithFileFrom(TRANSLATION_FILE_RECENT_USER_MESSAGES - 1),
      { activeFiles: [activeFile(REPORT.name, REPORT.url)] },
    );
    const later = turn(
      CLAUDE,
      conversationWithFileFrom(TRANSLATION_FILE_RECENT_USER_MESSAGES),
      { activeFiles: [activeFile(REPORT.name, REPORT.url)] },
    );
    expect(documentTranslationToolAvailable(recent)).toBe(true);
    expect(documentTranslationToolAvailable(later)).toBe(false);
  });

  describe('a request that resumes a held translation', () => {
    const heldCall = (argumentsJson: string) => ({
      id: 'toolu_01HeldTranslation',
      serverId: 'builtin-translation',
      toolName: 'translate_document',
      argumentsJson,
    });
    const noFilesInReach = [textMessage('user', 'Translate the contract')];

    it('keeps the tool when the held call names its file by address', () => {
      const context = turn(CLAUDE, noFilesInReach, {
        mcpPendingToolCalls: [
          heldCall(
            JSON.stringify({
              file: 'Contract.pdf',
              language: 'fr',
              file_ref: uploadUrl('2', 'pdf'),
            }),
          ),
        ],
      });
      expect(translatableAttachments(context)).toEqual([]);
      expect(documentTranslationToolAvailable(context)).toBe(true);
    });

    it.each([
      ['no address', { file: 'Contract.pdf', language: 'fr' }],
      [
        'an address that is not an upload',
        {
          file: 'Contract.pdf',
          language: 'fr',
          file_ref: 'https://files.example.org/Contract.pdf',
        },
      ],
    ])('does not for a held call with %s', (_label, args) => {
      const context = turn(CLAUDE, noFilesInReach, {
        mcpPendingToolCalls: [heldCall(JSON.stringify(args))],
      });
      expect(documentTranslationToolAvailable(context)).toBe(false);
    });

    it('does not for a held call of another server', () => {
      const context = turn(CLAUDE, noFilesInReach, {
        mcpPendingToolCalls: [
          {
            ...heldCall(JSON.stringify({ file_ref: uploadUrl('2', 'pdf') })),
            serverId: 'github',
          },
        ],
      });
      expect(documentTranslationToolAvailable(context)).toBe(false);
    });

    it('still needs a model that can run the tool', () => {
      const context = turn(MISTRAL, noFilesInReach, {
        mcpPendingToolCalls: [
          heldCall(JSON.stringify({ file_ref: uploadUrl('2', 'pdf') })),
        ],
      });
      expect(documentTranslationToolAvailable(context)).toBe(false);
    });
  });

  it('is off with no files', () => {
    expect(
      documentTranslationToolAvailable(
        turn(CLAUDE, [textMessage('user', 'Translate "bonjour"')]),
      ),
    ).toBe(false);
  });

  it('is off when the only file is not translatable', () => {
    const messages = [
      fileMessage([{ name: 'photo.png', url: uploadUrl('3', 'png') }]),
    ];
    expect(documentTranslationToolAvailable(turn(CLAUDE, messages))).toBe(
      false,
    );
  });

  it('is off for a model without tools', () => {
    expect(documentTranslationToolAvailable(turn(MISTRAL, withReport))).toBe(
      false,
    );
  });

  it('is off for a non-streaming turn', () => {
    const context = { ...turn(CLAUDE, withReport), stream: false };
    expect(documentTranslationToolAvailable(context)).toBe(false);
  });

  it('is off for a custom-source model', () => {
    expect(
      documentTranslationToolAvailable(
        turn({ ...CLAUDE, isCustomSourceModel: true }, withReport),
      ),
    ).toBe(false);
  });

  it('is off for an Azure Responses model that would leave its path only for this tool', () => {
    expect(documentTranslationToolAvailable(turn(LUNA, withReport))).toBe(
      false,
    );
  });

  it('is on for that same model once the turn is on the tool loop anyway', () => {
    const context = turn(LUNA, withReport, {
      mcpServers: [{ id: 'builtin-m365', builtin: true }],
    });
    expect(documentTranslationToolAvailable(context)).toBe(true);
  });

  it('is off on a native code interpreter turn', () => {
    const context = {
      ...turn(LUNA, withReport),
      interpreterMode: InterpreterMode.INTELLIGENT,
    };
    expect(documentTranslationToolAvailable(context)).toBe(false);
  });

  it('is off for a turn handed to a Foundry agent', () => {
    const context = turn(
      { ...CLAUDE, agentId: 'asst_4kPq81ZbQ0yVn2Lw7dTgHc3M' },
      [
        fileMessage(
          [{ name: 'Board deck.pptx', url: uploadUrl('1', 'pptx') }],
          'Translate the deck',
        ),
      ],
      { agentMode: true },
    );
    expect(documentTranslationToolAvailable(context)).toBe(false);
    // The same turn without agent mode is answered by the standard handler.
    expect(
      documentTranslationToolAvailable({ ...context, agentMode: false }),
    ).toBe(true);
  });
});

/**
 * The same file on an Azure Responses-API model. Listing the tool there
 * moves the turn onto the tool loop, so the tool is listed only when the
 * pre-model router found that the turn asks for a whole-file translation.
 * Every case sits next to the one on the other side of its boundary.
 */
describe('documentTranslationOffer: a model on the Responses path', () => {
  const prior = env.CODE_INTERPRETER_ENABLED;
  beforeAll(() => {
    (env as { CODE_INTERPRETER_ENABLED: boolean }).CODE_INTERPRETER_ENABLED =
      true;
  });
  afterAll(() => {
    (env as { CODE_INTERPRETER_ENABLED: boolean }).CODE_INTERPRETER_ENABLED =
      prior;
  });

  const withReport = [fileMessage([REPORT])];
  const CONNECTOR = { mcpServers: [{ id: 'builtin-m365', builtin: true }] };
  const heldTranslation = {
    id: 'call_Yb3Held0Translation',
    serverId: 'builtin-translation',
    toolName: 'translate_document',
    argumentsJson: JSON.stringify({
      file: 'Contract.pdf',
      language: 'fr',
      file_ref: uploadUrl('2', 'pdf'),
    }),
  };

  describe('with no connector on the turn', () => {
    it('is listed on request, and off until the router has answered', () => {
      const context = turn(LUNA, withReport);
      expect(documentTranslationOffer(context)).toBe('on-request');
      // Router absent: no decision on the context.
      expect(context.documentTranslationRequested).toBeUndefined();
      expect(documentTranslationToolAvailable(context)).toBe(false);
    });

    it('is on when the router said the turn asks for a whole-file translation', () => {
      const context = turn(LUNA, withReport, {
        documentTranslationRequested: true,
      });
      expect(documentTranslationToolAvailable(context)).toBe(true);
    });

    it('is off when the router said no, or failed (recorded as not requested)', () => {
      const context = turn(LUNA, withReport, {
        documentTranslationRequested: false,
      });
      expect(documentTranslationOffer(context)).toBe('on-request');
      expect(documentTranslationToolAvailable(context)).toBe(false);
    });

    it('is the same on a native code interpreter turn', () => {
      const native = {
        ...turn(LUNA, withReport),
        interpreterMode: InterpreterMode.INTELLIGENT,
      };
      expect(documentTranslationOffer(native)).toBe('on-request');
      expect(documentTranslationToolAvailable(native)).toBe(false);
      expect(
        documentTranslationToolAvailable({
          ...native,
          documentTranslationRequested: true,
        }),
      ).toBe(true);
    });

    it('is never listed on a turn the person forced to run code, whatever the router says', () => {
      const forced = {
        ...turn(LUNA, withReport, { documentTranslationRequested: true }),
        interpreterMode: InterpreterMode.ALWAYS,
      };
      expect(documentTranslationOffer(forced)).toBe('never');
      expect(documentTranslationToolAvailable(forced)).toBe(false);
      // The same forced mode with a connector is not a native interpreter
      // turn: the tool is listed as before.
      expect(documentTranslationOffer({ ...forced, ...CONNECTOR })).toBe(
        'always',
      );
    });

    it('needs a translatable file in reach even when the router said yes', () => {
      const noFile = turn(LUNA, [textMessage('user', 'Translate "bonjour"')], {
        documentTranslationRequested: true,
      });
      expect(documentTranslationOffer(noFile)).toBe('never');
      expect(documentTranslationToolAvailable(noFile)).toBe(false);
    });

    it("is never listed on a resumed round whose last message is not the user's", () => {
      const resumed = turn(
        LUNA,
        [...withReport, textMessage('assistant', 'Working on it.')],
        { documentTranslationRequested: true },
      );
      expect(documentTranslationOffer(resumed)).toBe('never');
    });

    it('still needs a model and a turn that can run the tool', () => {
      const requested = { documentTranslationRequested: true };
      expect(
        documentTranslationOffer({
          ...turn(LUNA, withReport, requested),
          stream: false,
        }),
      ).toBe('never');
      expect(
        documentTranslationOffer(
          turn({ ...LUNA, supportsTools: false }, withReport, requested),
        ),
      ).toBe('never');
      expect(
        documentTranslationOffer(
          turn({ ...LUNA, isCustomSourceModel: true }, withReport, requested),
        ),
      ).toBe('never');
    });
  });

  describe('a request that resumes a held translation', () => {
    it('always finds the tool, with no router decision and no file in reach', () => {
      const resumed = turn(
        LUNA,
        [
          textMessage('user', 'Translate the contract'),
          textMessage('assistant', 'I will translate Contract.pdf.'),
        ],
        { mcpPendingToolCalls: [heldTranslation] },
      );
      expect(translatableAttachments(resumed)).toEqual([]);
      expect(resumed.documentTranslationRequested).toBeUndefined();
      expect(documentTranslationOffer(resumed)).toBe('always');
      expect(documentTranslationToolAvailable(resumed)).toBe(true);
    });

    it('finds it on a native interpreter turn and on a forced code run too', () => {
      for (const interpreterMode of [
        InterpreterMode.INTELLIGENT,
        InterpreterMode.ALWAYS,
      ]) {
        const resumed = {
          ...turn(LUNA, [textMessage('user', 'Translate the contract')], {
            mcpPendingToolCalls: [heldTranslation],
          }),
          interpreterMode,
        };
        expect(documentTranslationToolAvailable(resumed)).toBe(true);
      }
    });

    it('does not for a held call of another server', () => {
      const resumed = turn(
        LUNA,
        [textMessage('user', 'Translate the contract')],
        { mcpPendingToolCalls: [{ ...heldTranslation, serverId: 'github' }] },
      );
      expect(documentTranslationOffer(resumed)).toBe('never');
    });

    /**
     * An agent-shaped model answers a message with a file on the standard
     * handler, so the tool can pause there. The resumed request ends with
     * the assistant's message: content analysis sees no file on it
     * (hasFiles is read off the last message), and only the file kept the
     * turn off the agent path.
     */
    it('finds it on an agent-shaped model, whose resumed request ends without a file', () => {
      const agentModel = {
        ...CLAUDE,
        id: 'org-field-reports',
        agentId: 'asst_4kPq81ZbQ0yVn2Lw7dTgHc3M',
      };
      const firstRound = turn(agentModel, withReport, {
        agentMode: true,
        hasFiles: true,
      });
      expect(documentTranslationOffer(firstRound)).toBe('always');

      const resumed = turn(
        agentModel,
        [...withReport, textMessage('assistant', 'I will translate it.')],
        {
          agentMode: true,
          hasFiles: false,
          mcpPendingToolCalls: [heldTranslation],
        },
      );
      expect(documentTranslationOffer(resumed)).toBe('always');
      // The same request with nothing held is an agent turn: no tool.
      expect(
        documentTranslationOffer({ ...resumed, mcpPendingToolCalls: [] }),
      ).toBe('never');
    });
  });

  describe('a structured-extraction turn', () => {
    /** The handler answers it with one JSON call: no tool is ever listed. */
    const extraction = {
      recipeIds: ['recipe-invoice-fields'],
      recipes: [
        {
          id: 'recipe-invoice-fields',
          name: 'Invoice fields',
          fields: [],
          createdAt: '2026-11-20T10:00:00.000Z',
          updatedAt: '2026-11-20T10:00:00.000Z',
        },
      ],
    };

    it('is never listed, and never asked about, on the Responses path', () => {
      const context = turn(LUNA, withReport, { extraction });
      expect(documentTranslationOffer(context)).toBe('never');
      expect(
        documentTranslationToolAvailable({
          ...context,
          documentTranslationRequested: true,
        }),
      ).toBe(false);
      expect(
        documentTranslationRouterHint(context).documentTranslationCandidates,
      ).toBeUndefined();
      // The same turn without the extraction is asked about.
      expect(documentTranslationOffer(turn(LUNA, withReport))).toBe(
        'on-request',
      );
    });

    it('is never listed where the tool is otherwise always on', () => {
      expect(
        documentTranslationOffer(turn(CLAUDE, withReport, { extraction })),
      ).toBe('never');
      expect(documentTranslationOffer(turn(CLAUDE, withReport))).toBe('always');
    });

    it('is never listed on a resumed request either', () => {
      const resumed = turn(LUNA, withReport, {
        extraction,
        mcpPendingToolCalls: [heldTranslation],
      });
      expect(documentTranslationOffer(resumed)).toBe('never');
    });
  });

  describe('where listing the tool moves nothing (unchanged)', () => {
    it('is listed without the router on that model once a connector is on', () => {
      const context = turn(LUNA, withReport, CONNECTOR);
      expect(documentTranslationOffer(context)).toBe('always');
      // A "no" recorded for some other reason does not withdraw it.
      expect(
        documentTranslationToolAvailable({
          ...context,
          documentTranslationRequested: false,
        }),
      ).toBe(true);
    });

    it('is listed without the router on a model that is not on the Responses path', () => {
      const context = turn(CLAUDE, withReport);
      expect(documentTranslationOffer(context)).toBe('always');
      expect(
        documentTranslationToolAvailable({
          ...context,
          documentTranslationRequested: false,
        }),
      ).toBe(true);
    });

    it('is on the Responses path only for an Azure OpenAI model that declares it', () => {
      const otherSdk = turn({ ...LUNA, sdk: 'openai' }, withReport);
      expect(documentTranslationOffer(otherSdk)).toBe('always');
    });
  });
});

describe('documentTranslationRouterHint', () => {
  const withReport = [fileMessage([REPORT])];

  it('tells the router the tool is listed, and asks nothing, where it always is', () => {
    expect(documentTranslationRouterHint(turn(CLAUDE, withReport))).toEqual({
      hasDocumentTranslationTool: true,
    });
  });

  it('asks the router, naming the files, where the tool is listed on request', () => {
    const context = turn(LUNA, [
      fileMessage([
        REPORT,
        { name: 'photo.png', url: uploadUrl('3', 'png') },
        { name: 'Budget "v2"\n2026.xlsx', url: uploadUrl('4', 'xlsx') },
      ]),
    ]);
    expect(documentTranslationRouterHint(context)).toEqual({
      hasDocumentTranslationTool: false,
      // Only the translatable files, and names made safe for a prompt.
      documentTranslationCandidates: [REPORT.name, 'Budget v2 2026.xlsx'],
    });
  });

  it('says nothing about translation where the tool is never listed', () => {
    for (const context of [
      turn(LUNA, [textMessage('user', 'Translate "bonjour"')]),
      turn(MISTRAL, withReport),
    ]) {
      expect(documentTranslationRouterHint(context)).toEqual({
        hasDocumentTranslationTool: false,
      });
    }
  });

  it('agrees with the handler on every kind of turn', () => {
    const turns = [
      turn(CLAUDE, withReport),
      turn(MISTRAL, withReport),
      turn(LUNA, withReport),
      turn(LUNA, withReport, { documentTranslationRequested: true }),
      turn(LUNA, withReport, { documentTranslationRequested: false }),
      turn(LUNA, withReport, {
        mcpServers: [{ id: 'builtin-m365', builtin: true }],
      }),
    ];
    for (const context of turns) {
      const hint = documentTranslationRouterHint(context);
      const asked = (hint.documentTranslationCandidates?.length ?? 0) > 0;
      // Told "listed" only when the handler lists it without asking; asked
      // only when the handler waits for the answer; never both.
      expect(hint.hasDocumentTranslationTool).toBe(
        documentTranslationOffer(context) === 'always',
      );
      expect(asked).toBe(documentTranslationOffer(context) === 'on-request');
      if (!asked && !hint.hasDocumentTranslationTool) {
        expect(documentTranslationToolAvailable(context)).toBe(false);
      }
    }
  });
});

describe('heldTranslationFileRefs', () => {
  const call = (
    args: Record<string, unknown>,
    overrides: Record<string, string> = {},
  ) => ({
    id: 'toolu_01HeldTranslation',
    serverId: 'builtin-translation',
    toolName: 'translate_document',
    argumentsJson: JSON.stringify(args),
    ...overrides,
  });

  it('reads each held address once, in call order', () => {
    const first = uploadUrl('7', 'pdf');
    const second = uploadUrl('8', 'pptx');
    expect(
      heldTranslationFileRefs([
        call({ file: 'A.pdf', language: 'fr', file_ref: first }),
        call({ file: 'B.pptx', language: 'fr', file_ref: second }),
        call({ file: 'A.pdf', language: 'de', file_ref: first }),
      ]),
    ).toEqual([first, second]);
  });

  it('is empty with no pending calls', () => {
    expect(heldTranslationFileRefs(undefined)).toEqual([]);
    expect(heldTranslationFileRefs([])).toEqual([]);
  });

  it('ignores other tools, other servers, bad JSON and addresses that are not uploads', () => {
    const url = uploadUrl('7', 'pdf');
    expect(
      heldTranslationFileRefs([
        call({ file_ref: url }, { toolName: 'something_else' }),
        call({ file_ref: url }, { serverId: 'builtin-m365' }),
        call({ file_ref: '/api/file/../../etc/passwd' }),
        call({ file_ref: 'https://files.example.org/x.pdf' }),
        call({ file_ref: 42 }),
        { ...call({}), argumentsJson: '{not json' },
      ]),
    ).toEqual([]);
  });
});
