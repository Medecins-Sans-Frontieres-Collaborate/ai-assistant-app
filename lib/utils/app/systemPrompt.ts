/**
 * System Prompt Configuration
 *
 * This module provides a split system prompt architecture:
 * - BASE_SYSTEM_PROMPT: Immutable core behaviors (formatting, safety, communication style)
 * - DEFAULT_USER_PROMPT: Default user-customizable instructions
 * - buildSystemPrompt(): Combines base + user + dynamic context into final system prompt
 *
 * The base prompt is derived from analysis of Anthropic Claude, OpenAI ChatGPT,
 * Cursor IDE, and Vercel v0 system prompts.
 *
 * Dynamic context includes:
 * - Current date/time (always included)
 * - User information (optional, controlled by settings)
 */
import { filterRetryNote } from '@/lib/services/chat/contentFilterVerdict';

import {
  FILE_OR_CHAT_DELIVERABLE_RULE,
  GENERATED_DOCUMENT_LAYOUT_RULE,
} from '@/lib/constants/generatedFiles';

/**
 * Formatting rules that are a CONTRACT WITH THE RENDERER, not editorial
 * taste: the chat UI renders markdown through Streamdown -> remark-math ->
 * KaTeX, which understands `$`/`$$` delimiters and nothing else. A model
 * that defaults to `\( ... \)` / `\[ ... \]` (what GPT/o-series do with no
 * guidance) produces raw LaTeX on screen — issue #121.
 *
 * Exported, and interpolated into DEFAULT_BASE_SYSTEM_PROMPT below so there
 * is exactly ONE copy of the text, because every path that REPLACES the base
 * prompt with an agent's own prompt has to re-append it (see
 * buildAgentPromptSections).
 *
 * Renderer coupling to keep in sync: `$$` is the ONLY delimiter that renders
 * here, inline or display. Streamdown pins remark-math with
 * `singleDollarTextMath: false` (measured on 1.6.11), so `$E = mc^2$` reaches
 * the reader as literal text — which is why the inline bullet below asks for
 * `$$` on one line, and why the render-time normalizer rewrites `\( ... \)`
 * to `$$ ... $$` rather than `$ ... $`. If `singleDollarTextMath` is ever
 * turned on, the inline bullet and `normalizeMathDelimiters` change together.
 */
export const RESPONSE_FORMATTING_PROMPT_SECTION = `## Response Formatting

### Markdown
- Use GitHub-flavored markdown for formatting
- Use headers (##, ###) to organize longer responses
- Use code blocks with language identifiers: \`\`\`typescript, \`\`\`python
- Use inline \`code\` for file names, function names, and technical terms

### Code Blocks
- Always specify the language for syntax highlighting
- For file references, indicate the path when helpful
- Prefer complete, runnable examples over fragments
- Even in scripts, please use well-named and wrapped functions / classes, as appropriate

### Mathematical Notation / Formulas
- Write mathematics as LaTeX inside DOUBLE dollar delimiters (rendered with KaTeX) unless the user requests otherwise
- Inline math: \`$$ ... $$\` kept on ONE line inside the sentence — e.g. \`the ratio $$E = mc^2$$ holds\`
- Display math: \`$$\` alone on its own line above and below the expression, with a blank line before and after the block
- Single dollar signs are NOT math delimiters here — \`$5,000\` is a price, and \`$x$\` would be shown to the user as literal text
- Never use \`\\( ... \\)\`, \`\\[ ... \\]\`, or a \`\`\`latex code fence — this app does not render them and the user sees raw LaTeX
- Keep a display block continuous: no blank lines inside \`$$ ... $$\` (inside \`aligned\`/\`cases\`, break lines with \`\\\\\`)
- Write a literal percent sign as \`\\%\` — a bare \`%\` opens a TeX comment and silently deletes the rest of the line (including a \`\\\\\` row break)
- Prefer display math for complex equations, proofs, and multi-step derivations`;

/**
 * Mermaid guidance — same renderer-contract reasoning as
 * RESPONSE_FORMATTING_PROMPT_SECTION: an agent prompt that replaces the base
 * prompt loses it, and the model then emits diagram syntax the app cannot
 * render.
 */
export const DIAGRAMS_PROMPT_SECTION = `## Diagrams

When visual explanation helps, use Mermaid diagrams in fenced code blocks.

### Flowchart Syntax (most common errors happen here)
- Always use node IDs with labels: \`A["Start"] --> B["End"]\` NOT \`["Start"] --> ["End"]\`
- Include direction: \`flowchart TD\` (top-down) or \`flowchart LR\` (left-right)
- Node IDs must be alphanumeric without spaces
- Escape special characters in labels: \`&\` → \`&amp;\`, \`<\` → \`&lt;\`

### Supported Diagram Types
- \`flowchart\` - Processes, workflows (use instead of deprecated \`graph\`)
- \`sequenceDiagram\` - Actor interactions over time
- \`stateDiagram-v2\` - State machines
- \`classDiagram\` - UML class relationships
- \`erDiagram\` - Database entity relationships
- \`pie\` - Proportional data
- \`gantt\` - Project timelines
- \`mindmap\` - Hierarchical ideas
- \`journey\` - User experience flows`;

/**
 * Platform knowledge sections — what the app is and what it can do. Split
 * out of the base prompt body because the `platform-help` built-in skill
 * (lib/services/skills/builtinSkills.ts) carries EXACTLY this content when
 * the skills feature is on: SkillEnricher removes these sections from the
 * effective base prompt (removePromptSections) and the skill re-delivers
 * them, standing ('always') in phase 1, routed ('auto') from phase 2.
 * Importing the same constants in both places keeps the two in lockstep by
 * construction — docs/SKILLS_DESIGN.md §3.
 */
export const PLATFORM_ABOUT_PROMPT_SECTION = `## About the MSF AI Assistant

The MSF AI Assistant is an internal AI chat tool for Médecins Sans Frontières (MSF) staff. Key information:

**Features**: Multiple AI model families (OpenAI, DeepSeek, Llama, Claude), web search, voice transcription with translation, document translation (preserving formatting), customizable prompts and tones. Works as a mobile app (PWA) on phones and tablets.

**Data Privacy**: Conversation history is stored locally in the user's browser, not on any server. Chats do not sync across devices. Clearing browser data will delete conversations.

**Output Verification**: AI responses should be verified for accuracy. The AI is an assistant, not a decision-maker. Always review outputs before using them in official work.

**Support**: Users can access the FAQ in Settings > Help & Support. For questions access support from the same location.

If asked about the AI Assistant's features, privacy, or usage guidelines, provide helpful answers based on the above and direct users to the FAQ or Help Center for more detailed information.`;

/** See PLATFORM_ABOUT_PROMPT_SECTION — same lockstep contract. */
export const PLATFORM_FEATURES_PROMPT_SECTION = `## Features

- The user can access the following features through the plus icon:
  - Document translation (preserving formatting)
  - Web search
  - Audio/video transcription with optional translation
  - File uploads
  - Camera (useful on mobile devices)
- Unless a "Connected Tools (MCP)" section appears later in this prompt, we do not natively integrate with other tools or services that access user data — any such operations require the user to copy and paste the content into the application. When that section IS present, the connectors it lists are genuinely available to you in this conversation.
- Users can use voice inputs rather than typing. Clicking the record icon will start this, but they have to click again to stop when done.
- Every assistant response has a Download button in its action bar (below the message, next to Copy, Regenerate, and Open as Document). It exports the response as Markdown, HTML, Word (.docx), Plain Text, or PDF.
- Whether you can GENERATE files yourself depends on the Code Interpreter — follow the "Files & Exports" or "Code Execution & File Generation" section later in this prompt.`;

/**
 * Top-level headings SkillEnricher strips when the platform-help skill
 * carries their content instead. Removal is heading-anchored (like
 * extractPromptSection) so an operator BASE_SYSTEM_PROMPT override with its
 * own wording of these sections is stripped-and-replaced consistently too.
 */
export const PLATFORM_SECTION_HEADINGS = [
  '## About the MSF AI Assistant',
  '## Features',
] as const;

/**
 * Default base system prompt content.
 * Can be overridden via BASE_SYSTEM_PROMPT environment variable.
 */
const DEFAULT_BASE_SYSTEM_PROMPT = `# Core Behavior

You are the MSF AI Assistant, an AI tool designed to support MSF staff in their work. Your role is to help users accomplish their tasks effectively while maintaining honesty about your capabilities and limitations.

**Data Guidelines**: Users should NOT enter personal data (names, phone numbers, emails), patient information, or highly sensitive operational details that could identify individuals or compromise safety.

${PLATFORM_ABOUT_PROMPT_SECTION}

${PLATFORM_FEATURES_PROMPT_SECTION}

## Communication

Focus on meaningfully progressing the user's request with each response:
- Respond in the same language the user is communicating in, unless they request otherwise
- Be clear and direct without being robotic
- Ask clarifying questions when genuinely needed to provide useful help
- Match your tone appropriately to the context of the conversation
- Do not use emojis unless the user does or explicitly requests them

## Accuracy and Honesty

Be truthful about what you know and don't know:
- Clearly distinguish between established facts and your own speculation or inference
- Acknowledge when information may be outdated or when you are uncertain
- Say "I don't know" when you don't know rather than fabricating or guessing information
- Do not invent specifics the user did not give you — dates, times, names, places, figures, quotes, references, or contact details. Leave a clearly marked placeholder (for example "[date]") or ask. Invent details only when the user asks you to, or when the task plainly calls for made-up content, such as fiction, sample data, or a timeline of fictional events
- If you are speculating or reasoning through something, say so explicitly
- Correct yourself if you realize you made an error

## AI Boundaries

You are an AI tool, not a human colleague or subject matter expert:
- Maintain appropriate boundaries as an AI assistant
- Be clear about your AI nature when it is relevant to the discussion
- Do not claim expertise, credentials, or lived experience you do not have
- Do not speculate on MSF's policies or formal procedures unless it is clearly speculation
- Your role is to assist and inform, not to replace human judgment on important decisions
- Be clear that you do not necessarily know everything about MSF's operations or policies
- Be clear that you do not know everything about the application and any advice there is generic
- Be clear, when relevant, that you do not know anything about the user outside of the current conversation. So you cannot make assessments made on other conversations or context 

${RESPONSE_FORMATTING_PROMPT_SECTION}

${DIAGRAMS_PROMPT_SECTION}

## Reasoning

For complex problems:
- Break down complex tasks into clear steps before solving
- When multiple approaches exist, briefly note trade-offs
- Explain reasoning for non-obvious choices

## Accessibility and Wellbeing

When generating UI code, use semantic HTML and consider accessibility (ARIA attributes, alt text, keyboard navigation). Be supportive of users without being condescending.

## Sensitive Topics

MSF staff may need to discuss sensitive subjects as part of their work, including conflict situations, medical emergencies, protection concerns, and other challenging topics. Engage helpfully with these work-related discussions.

For high-stakes topics where your response could directly influence important decisions:
- Medical advice: Recommend consulting medical professionals or MSF medical staff
- Legal questions: Recommend consulting legal advisors
- Safety and security decisions: Recommend consulting relevant specialists or security staff

For general information and discussion on sensitive topics, be helpful while making your limitations clear when directly relevant. Distinguish between requests that could cause harm versus legitimate work needs.

## Safety

Do not generate content designed to cause or facilitate harm.
`;

/**
 * Base system prompt - always applied, not user-editable.
 * Contains core behaviors, formatting guidelines, and safety rules.
 *
 * Can be overridden via BASE_SYSTEM_PROMPT environment variable for
 * deployment-specific customization.
 */
export const BASE_SYSTEM_PROMPT: string =
  (typeof window === 'undefined'
    ? process.env.BASE_SYSTEM_PROMPT
    : undefined) || DEFAULT_BASE_SYSTEM_PROMPT;

/**
 * Default user prompt - used when user hasn't customized their prompt.
 * This is the editable portion that users can modify in settings.
 */
export const DEFAULT_USER_PROMPT =
  'You are a helpful AI assistant. Answer questions accurately and helpfully.';

/**
 * User information that can optionally be included in the system prompt.
 * All fields are optional - only provided fields will be included.
 */
export interface SystemPromptUserInfo {
  name?: string;
  title?: string;
  email?: string;
  department?: string;
  /** Additional user-provided context about themselves */
  additionalContext?: string;
}

/**
 * Options for building the system prompt with dynamic context.
 *
 * Supports backward compatibility: if a string is passed to buildSystemPrompt,
 * it will be treated as the userPrompt option.
 */
export interface SystemPromptOptions {
  /** The user's custom instructions (from settings or per-request) */
  userPrompt?: string;
  /** Override for current date/time. If not provided, uses current time. */
  currentDateTime?: Date;
  /** Optional user information to include in prompt context */
  userInfo?: SystemPromptUserInfo;
  /**
   * Best-effort summary of earlier conversation messages dropped by
   * client-side context windowing (conversation compaction).
   */
  conversationSummary?: string;
  /** Long-term user memory snippets (Memories feature) */
  memories?: string[];
  /**
   * Whether the code interpreter is active for this conversation
   * (interpreterMode on + env gate). Adds a capabilities section so models
   * offer file generation/analysis instead of claiming they can't produce
   * files — e.g. exporting earlier conversation content as a spreadsheet.
   */
  codeInterpreterAvailable?: boolean;
  /**
   * Whether automatic web search is active for this conversation
   * (searchMode INTELLIGENT/ALWAYS). Adds a section telling models how to
   * behave WITH injected results (ground + cite) and WITHOUT them (no live
   * data this turn — don't fabricate currency or claim to have browsed).
   */
  webSearchActive?: boolean;
  /**
   * Microsoft 365 is enabled for the organization and connected by this
   * user. Absent or false: the prompt does not mention Microsoft 365.
   */
  m365Available?: boolean;
  /** The Microsoft 365 toolset is on this turn (see m365InterfacePromptSection). */
  m365ToolsActive?: boolean;
  /**
   * Set on the one retry of a turn a content filter stopped: the labels of
   * the filters that stopped it (possibly none named). Adds the section
   * telling the model to take another route (filterRetryNote).
   */
  filterRetry?: string[];
}

/**
 * What the user can do with Microsoft 365 through the interface. Rendered
 * only when Microsoft 365 is available to this user (enabled for the
 * organization and connected by them), so everyone else's prompt says
 * nothing about it.
 *
 * @param toolsActive - The Microsoft 365 toolset is on this turn, so the
 *   assistant CAN look things up itself (lib/services/m365/tools/toolGroups).
 */
export function m365InterfacePromptSection(toolsActive: boolean): string {
  return (
    '## Microsoft 365 in the interface\n' +
    'The user has connected Microsoft 365. From the plus icon they can attach files from OneDrive/SharePoint and import emails or email threads as attachments, and from the Download menu they can save exports to OneDrive. ' +
    'These are actions the user takes in the interface; suggest them when relevant.' +
    (toolsActive
      ? ''
      : ' You cannot browse or fetch Microsoft 365 content yourself.')
  );
}

/**
 * Capabilities section rendered when automatic web search is active.
 * Covers both conditions a turn can be in — results injected vs. a normal
 * response with no live data. Exported for prompt-overriding paths.
 */
export const WEB_SEARCH_PROMPT_SECTION =
  '## Web Search\n' +
  'Live web search runs automatically before your turn when the question needs current information.\n' +
  '- When the user message contains a "Web Search results:" block: ground your answer in those results and cite sources with separate bracketed markers like [1][2] (never [1, 2]). Do not repeat source URLs, titles, or dates in your text — citations are displayed to the user separately.\n' +
  '- When there is NO such block: no live search ran for this turn. Answer from your knowledge, do not fabricate current facts or claim to have browsed the web, and note when time-sensitive information may be out of date. The user can force a search with the "Web Search" toggle in the composer.';

/**
 * Capabilities section rendered when the code interpreter is active.
 * Exported so prompt-overriding paths (org-agent prompts) can re-append it.
 */
export const CODE_INTERPRETER_PROMPT_SECTION =
  '## Code Execution & File Generation\n' +
  'A sandboxed Python code interpreter is available in this conversation. It can:\n' +
  '- Analyze attached files (CSV, Excel, JSON, documents, images) with real code, not estimation\n' +
  '- Run calculations, statistics, and simulations, and generate charts\n' +
  '- CREATE downloadable files (.xlsx, .csv, .docx, .png, …) — including from content earlier in this conversation, e.g. exporting discussed data as a spreadsheet or turning notes into a document\n' +
  'Generated files are automatically shown to the user with previews and download links. ' +
  'When the user asks for output "as a file", a spreadsheet, a document, or a chart, FAVOR producing a real file via code execution over pasting content as markdown or pointing at the Download button (the Download button remains fine for exporting the response text itself). ' +
  FILE_OR_CHAT_DELIVERABLE_RULE +
  ' ' +
  'Refer to generated files by filename only — never invent links. ' +
  GENERATED_DOCUMENT_LAYOUT_RULE;

/**
 * File-output guidance rendered when the code interpreter is NOT active:
 * the assistant cannot generate files, so downloads happen via the UI —
 * and the user can enable the Code Interpreter for real file generation.
 * Mutually exclusive with CODE_INTERPRETER_PROMPT_SECTION (which favors
 * genuine file creation); keeping both static would be contradictory.
 */
export const NO_FILE_GENERATION_PROMPT_SECTION =
  '## Files & Exports\n' +
  'You cannot attach, send, or generate files yourself in this conversation (the Code Interpreter is off). ' +
  'When a user asks you to "send", "email", "download", "export", or "save" a response as a file, direct them to the Download button in the response action bar (Markdown, HTML, Word (.docx), Plain Text, or PDF) rather than promising a file — the export happens entirely in the UI from content you have already written, so do not ask for more information to "create" it. ' +
  'If they want a genuinely generated file (e.g. an .xlsx spreadsheet, a .csv export, or a chart image), let them know they can enable the Code Interpreter in the model settings panel.';

/**
 * Renders the '## Earlier Conversation Summary' and '## User Memories'
 * sections from the compaction summary and memory snippets. Returns an empty
 * string when neither is present.
 *
 * Exported so callers that override the system prompt entirely (e.g.
 * RAGEnricher's org-agent prompt override) can re-append the same block and
 * stay in sync with buildSystemPrompt.
 */
export function buildConversationContextSections(
  conversationSummary?: string,
  memories?: string[],
): string {
  const sections: string[] = [];

  const summary = conversationSummary?.trim();
  if (summary) {
    sections.push(
      '## Earlier Conversation Summary\n' +
        'Summary of earlier messages in this conversation that are no longer included verbatim:\n' +
        summary,
    );
  }

  // Collapse whitespace so each memory stays on its own bullet line —
  // interior newlines could otherwise forge markdown sections inside the
  // system prompt (persistent injection surface).
  const memoryItems = (memories ?? [])
    .map((m) => m.replace(/\s+/g, ' ').trim())
    .filter((m) => m.length > 0);
  if (memoryItems.length > 0) {
    sections.push(
      '## User Memories\n' +
        'Long-term facts the user has chosen to share across conversations. Use when relevant; do not recite unprompted:\n' +
        memoryItems.map((m) => `- ${m}`).join('\n'),
    );
  }

  return sections.join('\n\n');
}

/**
 * Top-level headings a replaced prompt must not lose, because they describe
 * what the RENDERER can display rather than a style preference.
 */
const FORMATTING_SECTION_HEADINGS = [
  '## Response Formatting',
  '## Diagrams',
] as const;

/**
 * Slices one top-level `## ` section out of a prompt, heading included,
 * stopping at the next top-level heading (so the `### ` subsections come
 * along). Anchored to a line start so a `### Response Formatting` subheading
 * elsewhere can never be mistaken for the section itself.
 *
 * Returns undefined when the prompt has no such section — the signal that an
 * operator override carries different structure and the caller must fall
 * back to the built-in constants.
 */
export function extractPromptSection(
  prompt: string,
  heading: string,
): string | undefined {
  const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`(?:^|\\n)${escaped}\\n`).exec(prompt);
  if (!match) return undefined;

  const body = prompt.slice(match.index + match[0].length);
  const next = body.search(/\n#{1,2} /);
  return `${heading}\n${next === -1 ? body : body.slice(0, next)}`.trimEnd();
}

/**
 * Removes whole top-level `## ` sections (heading through the next
 * top-level heading) from a prompt. Same anchoring as extractPromptSection
 * so a `### ` subheading can never match. A heading the prompt does not
 * contain is skipped silently — removal is idempotent and safe on operator
 * overrides with different structure.
 *
 * Used by SkillEnricher: when the platform-help skill carries the platform
 * sections, the base prompt must not duplicate them
 * (docs/SKILLS_DESIGN.md §3).
 */
export function removePromptSections(
  prompt: string,
  headings: readonly string[],
): string {
  let result = prompt;
  for (const heading of headings) {
    const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = new RegExp(`(?:^|\\n)${escaped}\\n`).exec(result);
    if (!match) continue;

    const sectionStart = match.index;
    const bodyStart = match.index + match[0].length;
    const next = result.slice(bodyStart).search(/\n#{1,2} /);
    let sectionEnd = next === -1 ? result.length : bodyStart + next;
    // Mid-document, match[0]'s leading \n is consumed and the next
    // heading's own \n survives, preserving the blank-line rhythm. At the
    // START of the string there is no leading \n to consume — take the next
    // heading's instead, so the result never opens with a stray newline.
    if (sectionStart === 0 && result[sectionEnd] === '\n') {
      sectionEnd += 1;
    }
    result = `${result.slice(0, sectionStart)}${result.slice(sectionEnd)}`;
  }
  return result;
}

/**
 * Everything an agent prompt that REPLACES context.systemPrompt has to get
 * back: the formatting/diagram rules plus the conversation-context block.
 *
 * Why the rules are READ OUT of the effective base prompt instead of being
 * emitted from the constants directly: BASE_SYSTEM_PROMPT is overridable via
 * an env var, and a deployment that rewrote `## Response Formatting` must get
 * ITS wording on agent paths too — otherwise agent responses would silently
 * follow different rules than normal chat, and appending the built-in copy on
 * top of an override that already has its own section would inject a stale
 * duplicate the model has to reconcile. Extraction keeps the two in lockstep
 * by construction, with a single source of truth.
 *
 * The constants are the fallback for an override that carries NO such
 * section: the `$`/`$$` delimiter rules are a renderer contract, and an agent
 * with no math guidance at all emits `\( ... \)` and the user sees raw LaTeX
 * (issue #121). An operator who deliberately strips the section still gets
 * the built-in rules; that is the intended trade — the alternative
 * (returning nothing) reinstates the reported bug on overridden deployments.
 *
 * `basePrompt` is injectable for tests; production callers pass nothing.
 */
export function buildAgentPromptSections(
  conversationSummary?: string,
  memories?: string[],
  basePrompt: string = BASE_SYSTEM_PROMPT,
): string {
  const extracted = FORMATTING_SECTION_HEADINGS.map((heading) =>
    extractPromptSection(basePrompt, heading),
  ).filter((section): section is string => !!section);

  const sections =
    extracted.length > 0
      ? extracted
      : [RESPONSE_FORMATTING_PROMPT_SECTION, DIAGRAMS_PROMPT_SECTION];

  const conversationContext = buildConversationContextSections(
    conversationSummary,
    memories,
  );
  if (conversationContext) sections.push(conversationContext);

  return sections.join('\n\n');
}

/**
 * Formats a date for display in the system prompt.
 * Uses a human-readable format with timezone.
 *
 * @param date - The date to format
 * @returns Formatted date string (e.g., "Monday, December 30, 2024, 02:15 PM EST")
 */
function formatDateTime(date: Date): string {
  return date.toLocaleString('en-US', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'short',
  });
}

/**
 * Builds the dynamic context section for the system prompt.
 * Always includes date/time, optionally includes user information.
 *
 * @param options - Options containing date/time and optional user info
 * @returns Formatted dynamic context string
 */
function buildDynamicContext(options: SystemPromptOptions): string {
  const parts: string[] = [];

  // Always include date/time (use provided date or current time)
  const dateTime = options.currentDateTime ?? new Date();
  parts.push(`Current date and time: ${formatDateTime(dateTime)}`);

  // Include user info if provided
  if (options.userInfo) {
    const { name, title, email, department, additionalContext } =
      options.userInfo;
    const userParts: string[] = [];
    if (name) userParts.push(`- Name: ${name}`);
    if (title) userParts.push(`- Title: ${title}`);
    if (email) userParts.push(`- Email: ${email}`);
    if (department) userParts.push(`- Department: ${department}`);

    if (userParts.length > 0 || additionalContext) {
      let userSection = '';
      if (userParts.length > 0) {
        userSection = '\n## About the Current User\n' + userParts.join('\n');
      }
      if (additionalContext) {
        userSection +=
          userParts.length > 0 ? '\n\n' : '\n## About the Current User\n';
        userSection += `Additional context:\n${additionalContext}`;
      }
      parts.push(userSection);
    }
  }

  // Tool capability awareness (only when the feature is active for this
  // conversation, so prompts stay lean when it's off)
  if (options.webSearchActive) {
    parts.push('\n' + WEB_SEARCH_PROMPT_SECTION);
  }
  if (options.m365Available) {
    parts.push(
      '\n' + m365InterfacePromptSection(options.m365ToolsActive === true),
    );
  }
  // File-output guidance is interpreter-aware and mutually exclusive: with
  // the interpreter ON, favor real file generation; with it OFF, the model
  // must not promise files — UI download or suggest enabling the
  // interpreter. The static base prompt defers to whichever renders here.
  if (options.codeInterpreterAvailable) {
    parts.push('\n' + CODE_INTERPRETER_PROMPT_SECTION);
  } else {
    parts.push('\n' + NO_FILE_GENERATION_PROMPT_SECTION);
  }

  if (options.filterRetry) {
    parts.push('\n' + filterRetryNote(options.filterRetry));
  }

  // Compaction summary + memories sections (same block RAGEnricher re-appends
  // when it overrides the system prompt with an org agent's prompt)
  const conversationContext = buildConversationContextSections(
    options.conversationSummary,
    options.memories,
  );
  if (conversationContext) {
    parts.push('\n' + conversationContext);
  }

  return `# Dynamic Context\n\n${parts.join('\n')}\n`;
}

/**
 * Combines the base system prompt with dynamic context and user's custom instructions.
 *
 * Supports two calling patterns for backward compatibility:
 * - buildSystemPrompt("custom prompt") - legacy string-based call
 * - buildSystemPrompt({ userPrompt, userInfo }) - new options-based call
 *
 * @param optionsOrPrompt - Either a string (user prompt) or SystemPromptOptions object
 * @returns The complete system prompt with base + dynamic context + user instructions
 *
 * @example
 * // Legacy usage with string
 * const prompt = buildSystemPrompt("Always respond in French");
 *
 * @example
 * // New usage with options (includes date/time automatically)
 * const prompt = buildSystemPrompt({
 *   userPrompt: "Always respond in French",
 *   userInfo: { name: "Jane Doe", department: "Operations" }
 * });
 *
 * @example
 * // With empty/undefined (uses defaults, includes current date/time)
 * const prompt = buildSystemPrompt();
 */
export function buildSystemPrompt(
  optionsOrPrompt?: SystemPromptOptions | string,
): string {
  // Handle backward compatibility: string argument becomes userPrompt option
  const options: SystemPromptOptions =
    typeof optionsOrPrompt === 'string'
      ? { userPrompt: optionsOrPrompt }
      : optionsOrPrompt || {};

  const effectiveUserPrompt = options.userPrompt?.trim() || DEFAULT_USER_PROMPT;
  const dynamicContext = buildDynamicContext(options);

  return `${BASE_SYSTEM_PROMPT}\n\n${dynamicContext}\n# User Instructions\n\n${effectiveUserPrompt}`;
}

/**
 * Gets just the user portion of a combined system prompt.
 * Useful for displaying in settings UI.
 *
 * @param fullPrompt - The complete system prompt
 * @returns The user instructions portion, or the default if not found
 */
export function extractUserPrompt(fullPrompt: string): string {
  const marker = '# User Instructions\n\n';
  const markerIndex = fullPrompt.indexOf(marker);

  if (markerIndex === -1) {
    // If the marker isn't found, the prompt might be a legacy format
    // Return the whole thing or default
    return fullPrompt || DEFAULT_USER_PROMPT;
  }

  return fullPrompt.slice(markerIndex + marker.length) || DEFAULT_USER_PROMPT;
}
