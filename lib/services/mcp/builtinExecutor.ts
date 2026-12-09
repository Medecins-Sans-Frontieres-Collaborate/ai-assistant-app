/** Provider-neutral contract for request-bound in-process tools. */
export interface BuiltinToolDefinition {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}
export interface BuiltinToolResult {
  resultText: string;
  isError: boolean;
  /**
   * A whole-file translation the call started or finished. Never shown to
   * the model: the loop copies it onto the browser's TOOL_CALL_RECORD
   * (`document_translation`), where the chat renders its card.
   */
  documentTranslation?: import('@/types/documentTranslation').DocumentTranslationResultReference;
}
export interface BuiltinExecutor {
  listTools(): Promise<BuiltinToolDefinition[]>;
  callTool(
    name: string,
    args: unknown,
    context?: { emitActivity?: (detail: string) => void },
  ): Promise<BuiltinToolResult>;
  readonly instructions: string;
  /** Read-only tools allowed to execute inside a request instead of pausing. */
  readonly immediate?: boolean;
  /**
   * The listing can change within a request (tools opened by an earlier
   * call), so the loop lists again before every model round.
   */
  readonly dynamicTools?: boolean;
  /**
   * Per-call override of `immediate`: when true the call pauses for the
   * user's approval like a connector tool (skills with the "ask" effect).
   */
  requiresApproval?(name: string, args: unknown): boolean;
  /**
   * The arguments a call is HELD with while it waits for approval, in place
   * of the model's own. The consent card shows them and the resumed request
   * runs them, so they must mean the same thing in a later request: a
   * reference that depends on this request's state (the number of a file
   * in a list) is replaced by what it stands for. Undefined keeps the
   * model's arguments.
   */
  approvalArguments?(
    name: string,
    args: unknown,
  ): Record<string, unknown> | undefined;
  /**
   * Browser-facing summary of a result. The model still receives the full
   * text; the TOOL_CALL_RECORD carries this instead, so large or sensitive
   * payloads (skill instruction bodies) never reach the client.
   */
  recordOutput?(name: string, args: unknown, result: BuiltinToolResult): string;
  remainingRounds?(): number;
  completeRound?(): void;
  /** Declarations needed only for providers validating historical tool blocks. */
  transcriptTools?(): BuiltinToolDefinition[];
  /** Provider-independent, explicitly requested preloads. Not model invocations. */
  preload?(): Promise<
    { toolName: string; argumentsJson: string; result: BuiltinToolResult }[]
  >;
  /**
   * Snapshot carried only inside a server-signed continuation token.
   * Undefined when there is nothing to carry (the token then stays small).
   */
  continuationState?(): Record<string, unknown> | undefined;
  /** Mutable citations/quote corpus emitted at the terminal metadata block. */
  metadata?(): {
    citations: import('@/types/rag').Citation[];
    citationQuoteSources: Record<string, string>;
  };
}
