/**
 * Shared wire types for native MCP (Model Context Protocol) support.
 *
 * These shapes travel in the /api/chat and /api/mcp/tools request bodies.
 * They deliberately exclude everything server-resolved (catalog URLs,
 * transports) so a tampered client payload can't redirect a token — see
 * resolveMcpServers in config/mcpCatalog.ts.
 */

/** Client-stable id: also used as the tool-name prefix sent to the model. */
export const MCP_SERVER_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

/**
 * A connector made from a template (config/mcpConnectorPresets.ts): which
 * template, which of its surfaces, and the values the user typed.
 *
 * This is ALL the client says about where such a server lives. The server
 * rebuilds the URL, the OAuth endpoints and the scopes from the template and
 * validates every value, so nothing here can point a credential at a host
 * the template does not allow.
 */
export interface McpTemplateReference {
  /** McpConnectorTemplate.key */
  key: string;
  /** McpConnectorTemplateSurface.key */
  surface: string;
  /** Field key to the value the user entered. Untrusted. */
  fields: Record<string, string>;
}

/**
 * One MCP server entry as sent by the client with a chat request.
 *
 * For curated servers `catalogKey` is set and `url` is ignored server-side
 * (the catalog is authoritative). For arbitrary servers `url` is required
 * and must be https; the server additionally gates these behind
 * MCP_CUSTOM_SERVERS_ENABLED and an SSRF guard.
 *
 * `authToken` is the user's credential (PAT or OAuth access token). It
 * lives on-device (in-memory + the encrypted credential vault), rides only
 * in request bodies, and is used in-memory server-side — never persisted or
 * logged.
 */
export interface McpServerRequestEntry {
  id: string;
  name: string;
  catalogKey?: string;
  /**
   * Admin-authored connector id (`connector-<hex>`). Like `catalogKey`, the
   * url/transport/auth are resolved server-side and any client-sent `url` is
   * ignored — but unlike the catalog, the resolution ALSO evaluates this
   * user's access rules and fails closed. A client holding a stale entry for
   * a connector it is no longer entitled to gets nothing back.
   */
  connectorId?: string;
  url?: string;
  /**
   * Present for a server the user made from a connector template. Like
   * `catalogKey`, any client-sent `url` is then ignored: the server derives
   * the address from the template. Still a user-added server, so it stays
   * behind the same gates as an arbitrary URL.
   */
  template?: McpTemplateReference;
  authToken?: string;
  /**
   * First-party builtin toolset marker (currently only the Microsoft 365
   * toolset, id `builtin-m365`). Builtin entries carry no url/token — the
   * server constructs the synthetic ResolvedMcpServer itself and executes
   * tools in-process, so a tampered entry can never point anywhere.
   */
  builtin?: boolean;
}

/**
 * A tool call the model requested in a previous round, echoed back by the
 * client together with the user's approvalResponses so the (stateless)
 * server can reconstruct the transcript and execute approved calls.
 *
 * NOTE: this round-trips through the client and is therefore user-tamperable.
 * That is acceptable by design — the user is the principal (their token,
 * their consent, their MCP server) — but the server still size-caps and
 * JSON-parses `argumentsJson` defensively.
 */
export interface McpPendingToolCall {
  /**
   * Provider tool-call id (`call_…` for OpenAI, `toolu_…` for Anthropic),
   * doubles as approval_request_id. Opaque end-to-end.
   */
  id: string;
  /** McpServerRequestEntry.id of the server that owns the tool. */
  serverId: string;
  /** Raw MCP tool name (no server prefix). */
  toolName: string;
  /** Arguments exactly as the model emitted them. */
  argumentsJson: string;
  /**
   * The approval card's server-signed continuation token, echoed back so the
   * limits middleware can tell a genuine resume from a hand-crafted
   * "round 1" request. Absent → the round is metered as a new message.
   */
  continuationToken?: string;
}

/** Tool definition as returned by /api/mcp/tools for the settings UI. */
export interface McpToolSummary {
  name: string;
  description?: string;
}

/** Bounds for McpPlan payloads (validated on the echo path). */
export const MAX_PLAN_STEPS = 6;
export const MAX_PLAN_STEP_DESCRIPTION_CHARS = 300;
export const MAX_PLAN_STEP_TOOLS = 10;

/**
 * One step of the turn plan the server produced before entering the tool
 * loop. `description` is user-facing (written in the user's language) and
 * drives the loader text ("Step 2/3: search open PRs…").
 */
export interface McpPlanStep {
  description: string;
  /** Raw MCP tool names (unprefixed) recommended for this step. */
  tools: string[];
  /** Whether this step already consumed its single empty-result retry. */
  retried?: boolean;
}

/**
 * The turn plan for a native-MCP conversation turn. Like
 * `McpPendingToolCall`, this round-trips through the client across approval
 * pauses (the server is stateless) and is therefore user-tamperable — which
 * is acceptable: it only steers the user's own tool loop. The server
 * re-validates shape and bounds on every echo.
 */
export interface McpPlan {
  steps: McpPlanStep[];
  /** 0-based index of the step currently in progress. */
  currentStep: number;
}
