import {
  M365_ALWAYS_CONFIRM_TOOLS,
  M365_ASK_BY_DEFAULT_TOOLS,
  M365_BUILTIN_SERVER_ID,
} from '@/lib/services/m365/tools/toolCatalog';

/** `SKILL_SERVER_ID` (lib/services/skills/skillTools.ts is server-only). */
const SKILL_SERVER_ID = 'builtin-skills';

/**
 * Global (cross-conversation) MCP tool approval rules.
 *
 * Layering: these rules are the USER-level policy, evaluated alongside the
 * per-conversation `alwaysApproveTools` / `alwaysApproveAllTools` fields.
 * A `reject` rule always wins — over global approvals AND over every
 * per-conversation auto-approve — because "never run this" is a safety
 * decision that a convenience toggle must not override.
 *
 * Rules can be created from a consent card ("always/never for this tool")
 * or hand-authored in Settings → Connectors for tools the user has not
 * encountered yet — which is why matching is by NAME, not by anything only
 * a live consent request would carry.
 */
/** What happens when the assistant wants to run a tool. */
export type ToolApprovalAction = 'approve' | 'reject' | 'ask';

export interface ToolApprovalRule {
  /** Client-generated; only used for list management in the settings UI. */
  id: string;
  /** Exact tool name (MCP tool identifiers are case-sensitive). */
  toolName: string;
  /**
   * Connector display label this rule is scoped to; undefined = any
   * connector. Matched case-insensitively on the trimmed label, since the
   * label is presentation data echoed back by stream markers.
   */
  serverLabel?: string;
  /**
   * `ask` is an explicit choice to be prompted, for a tool that would
   * otherwise run without one (see defaultToolApproval).
   */
  action: ToolApprovalAction;
  createdAt: string;
}

function labelMatches(
  ruleLabel: string | undefined,
  requestLabel: string | null | undefined,
): boolean {
  if (!ruleLabel) return true;
  if (!requestLabel) return false;
  return ruleLabel.trim().toLowerCase() === requestLabel.trim().toLowerCase();
}

/**
 * Resolves the global policy for one tool-approval prompt. Returns null
 * when no rule matches (the prompt surfaces as usual). When both an
 * approve and a reject rule match the same call, reject wins.
 */
/**
 * First-party M365 write tools confirm on EVERY call (fourth-pass B3):
 * reject rules still win as usual, but approve rules and per-conversation
 * "always approve" preferences must be IGNORED for them — the consent card
 * with the concrete payload shows every time. Matches on the native-MCP
 * `server_id` plus the RAW (un-namespaced) tool name, exactly as carried by
 * the consent payload.
 */
export function isAlwaysConfirmTool(
  serverId: string | null | undefined,
  toolName: string | null | undefined,
): boolean {
  // Consent-gated skills (docs/SKILLS_DESIGN.md §5.5) ask EVERY time the
  // model wants one: an admin marked them "ask before applying", so no
  // standing approval may silence the question.
  if (serverId === SKILL_SERVER_ID) return toolName === 'load_skill';
  return (
    serverId === M365_BUILTIN_SERVER_ID &&
    !!toolName &&
    M365_ALWAYS_CONFIRM_TOOLS.has(toolName)
  );
}

export function evaluateToolApprovalRules(
  rules: ToolApprovalRule[],
  toolName: string | null | undefined,
  serverLabel: string | null | undefined,
): ToolApprovalAction | null {
  if (!toolName) return null;
  // The more cautious matching rule wins: reject, then ask, then approve.
  let decision: ToolApprovalAction | null = null;
  for (const rule of rules) {
    if (rule.toolName !== toolName) continue;
    if (!labelMatches(rule.serverLabel, serverLabel)) continue;
    if (rule.action === 'reject') return 'reject';
    if (rule.action === 'ask' || decision === null) decision = rule.action;
  }
  return decision;
}

/**
 * What a tool does when the user has made no rule for it.
 *
 * Microsoft 365 tools that only read run without a prompt: they see
 * nothing beyond the user's own account, and a card on every lookup is
 * what kept Microsoft 365 out of ordinary conversation. Its write tools
 * are not covered here; they confirm on every call (isAlwaysConfirmTool).
 * Every other connector's tools ask.
 *
 * A Microsoft 365 tool marked `askByDefault` in the catalog also asks:
 * `files_translate` writes nothing to Microsoft 365, but it spends the
 * user's daily translation allowance. The rule is decided by tool name
 * alone (this function never sees a call's arguments), so it cannot ask
 * only for the formats charged by the page, as `translate_document` does
 * for attachments; asking for every file is the safer of the two. The
 * user's own "always approve" rule still silences it.
 *
 * @param serverId - The call's `server_id`.
 * @param toolName - The call's raw tool name.
 * @returns 'approve' for a Microsoft 365 read tool, otherwise 'ask'.
 */
export function defaultToolApproval(
  serverId: string | null | undefined,
  toolName: string | null | undefined,
): 'approve' | 'ask' {
  return serverId === M365_BUILTIN_SERVER_ID &&
    !!toolName &&
    !M365_ALWAYS_CONFIRM_TOOLS.has(toolName) &&
    !M365_ASK_BY_DEFAULT_TOOLS.has(toolName)
    ? 'approve'
    : 'ask';
}

/**
 * The policy in force for one tool: the user's rule when one matches,
 * otherwise the tool's default.
 */
export function resolveToolApproval(
  rules: ToolApprovalRule[],
  call: {
    serverId: string | null | undefined;
    toolName: string | null | undefined;
    serverLabel: string | null | undefined;
  },
): ToolApprovalAction {
  return (
    evaluateToolApprovalRules(rules, call.toolName, call.serverLabel) ??
    defaultToolApproval(call.serverId, call.toolName)
  );
}
