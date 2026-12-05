import {
  ToolApprovalRule,
  defaultToolApproval,
  evaluateToolApprovalRules,
  isAlwaysConfirmTool,
  resolveToolApproval,
} from '@/lib/utils/shared/chat/toolApprovalRules';

import { describe, expect, it } from 'vitest';

function rule(overrides: Partial<ToolApprovalRule>): ToolApprovalRule {
  return {
    id: 'r1',
    toolName: 'create_issue',
    action: 'approve',
    createdAt: '2026-07-21T00:00:00.000Z',
    ...overrides,
  };
}

describe('evaluateToolApprovalRules', () => {
  it('returns null when no rule matches', () => {
    expect(
      evaluateToolApprovalRules(
        [rule({ toolName: 'other_tool' })],
        'create_issue',
        'GitHub',
      ),
    ).toBeNull();
  });

  it('matches an unscoped rule against any server', () => {
    expect(
      evaluateToolApprovalRules([rule({})], 'create_issue', 'GitHub'),
    ).toBe('approve');
    expect(evaluateToolApprovalRules([rule({})], 'create_issue', null)).toBe(
      'approve',
    );
  });

  it('scoped rules match their server label case-insensitively', () => {
    const scoped = [rule({ serverLabel: 'GitHub' })];
    expect(evaluateToolApprovalRules(scoped, 'create_issue', 'github ')).toBe(
      'approve',
    );
    expect(
      evaluateToolApprovalRules(scoped, 'create_issue', 'NetSuite'),
    ).toBeNull();
    // A scoped rule cannot match a request with no label at all.
    expect(evaluateToolApprovalRules(scoped, 'create_issue', null)).toBeNull();
  });

  it('tool names match exactly (MCP identifiers are case-sensitive)', () => {
    expect(
      evaluateToolApprovalRules([rule({})], 'Create_Issue', 'GitHub'),
    ).toBeNull();
  });

  it('REJECT wins when both an approve and a reject rule match', () => {
    // "Never run this" is a safety decision; a convenience approval must
    // not override it regardless of rule order.
    const rules = [
      rule({ id: 'a', action: 'approve' }),
      rule({ id: 'b', action: 'reject', serverLabel: 'GitHub' }),
    ];
    expect(evaluateToolApprovalRules(rules, 'create_issue', 'GitHub')).toBe(
      'reject',
    );
    expect(
      evaluateToolApprovalRules(rules.reverse(), 'create_issue', 'GitHub'),
    ).toBe('reject');
  });

  it('returns null for a nameless prompt — never auto-decide blind', () => {
    expect(evaluateToolApprovalRules([rule({})], null, 'GitHub')).toBeNull();
  });
});

describe('what a tool does with no rule', () => {
  it('lets Microsoft 365 read tools run, and asks for everything else', () => {
    expect(defaultToolApproval('builtin-m365', 'calendar_list_events')).toBe(
      'approve',
    );
    expect(defaultToolApproval('builtin-m365', 'mail_search')).toBe('approve');
    // The meeting tools only read: no card for finding or reading one.
    expect(defaultToolApproval('builtin-m365', 'meetings_find')).toBe(
      'approve',
    );
    expect(defaultToolApproval('builtin-m365', 'meetings_transcript')).toBe(
      'approve',
    );
    // Writes are not auto-approved by default (they confirm every time).
    expect(defaultToolApproval('builtin-m365', 'calendar_create_event')).toBe(
      'ask',
    );
    expect(defaultToolApproval('github', 'calendar_list_events')).toBe('ask');
    expect(defaultToolApproval(null, 'mail_search')).toBe('ask');
    expect(defaultToolApproval('builtin-m365', null)).toBe('ask');
  });

  it('asks before a Microsoft 365 tool that spends an allowance, but lets a rule silence it', () => {
    // files_translate writes nothing to Microsoft 365, yet it is not a
    // plain read: it spends the daily translation allowance.
    expect(defaultToolApproval('builtin-m365', 'files_translate')).toBe('ask');
    // Its read-only neighbours are unaffected.
    expect(defaultToolApproval('builtin-m365', 'files_read')).toBe('approve');
    expect(defaultToolApproval('builtin-m365', 'files_search')).toBe('approve');
    // The name alone decides nothing on another connector.
    expect(defaultToolApproval('github', 'files_translate')).toBe('ask');

    const call = {
      serverId: 'builtin-m365',
      toolName: 'files_translate',
      serverLabel: 'Microsoft 365',
    };
    expect(resolveToolApproval([], call)).toBe('ask');
    // Unlike an always-confirm write, the user's own rule applies.
    expect(isAlwaysConfirmTool('builtin-m365', 'files_translate')).toBe(false);
    expect(
      resolveToolApproval(
        [rule({ toolName: 'files_translate', action: 'approve' })],
        call,
      ),
    ).toBe('approve');
    expect(
      resolveToolApproval(
        [rule({ toolName: 'files_translate', action: 'reject' })],
        call,
      ),
    ).toBe('reject');
  });
});

describe('resolveToolApproval', () => {
  const read = {
    serverId: 'builtin-m365',
    toolName: 'mail_search',
    serverLabel: 'Microsoft 365',
  };
  const rule = (action: 'approve' | 'reject' | 'ask', serverLabel?: string) =>
    ({
      id: action,
      toolName: 'mail_search',
      action,
      serverLabel,
      createdAt: '2026-01-01',
    }) as const;

  it('uses the default when the user has no rule', () => {
    expect(resolveToolApproval([], read)).toBe('approve');
    expect(resolveToolApproval([], { ...read, serverId: 'github' })).toBe(
      'ask',
    );
  });

  it('lets the user ask for a prompt on a tool that would otherwise run', () => {
    expect(resolveToolApproval([rule('ask', 'Microsoft 365')], read)).toBe(
      'ask',
    );
  });

  it('takes the more cautious of two matching rules', () => {
    expect(resolveToolApproval([rule('approve'), rule('ask')], read)).toBe(
      'ask',
    );
    expect(resolveToolApproval([rule('ask'), rule('approve')], read)).toBe(
      'ask',
    );
    expect(resolveToolApproval([rule('ask'), rule('reject')], read)).toBe(
      'reject',
    );
  });
});

describe('tools of a connector template instance', () => {
  // A user's instance is an ordinary remote connector: its id is the random
  // one the form made, and nothing about its template changes the policy.
  const INSTANCE_ID = '7b0c9a52-3f1e-4c8d-9a6b-2d5e8f1a4c37';
  const DATABRICKS_TOOLS = [
    'genie_ask',
    'genie_poll_response',
    'genie_get_query_result',
    'genie_cancel_response',
    'execute_sql',
    'execute_sql_read_only',
    'poll_sql_result',
  ];

  it.each(DATABRICKS_TOOLS)('%s asks by default', (toolName) => {
    expect(defaultToolApproval(INSTANCE_ID, toolName)).toBe('ask');
    expect(
      resolveToolApproval([], {
        serverId: INSTANCE_ID,
        toolName,
        serverLabel: 'Finance SQL',
      }),
    ).toBe('ask');
  });

  it.each(DATABRICKS_TOOLS)(
    '%s has no always-confirm status: the user own rule decides',
    (toolName) => {
      expect(isAlwaysConfirmTool(INSTANCE_ID, toolName)).toBe(false);
      const call = {
        serverId: INSTANCE_ID,
        toolName,
        serverLabel: 'Finance SQL',
      };
      expect(
        resolveToolApproval([rule({ toolName, action: 'approve' })], call),
      ).toBe('approve');
      expect(
        resolveToolApproval([rule({ toolName, action: 'reject' })], call),
      ).toBe('reject');
    },
  );

  it('does not inherit the Microsoft 365 read default', () => {
    // The control: the same read-shaped name runs unprompted only there.
    expect(defaultToolApproval('builtin-m365', 'mail_search')).toBe('approve');
    expect(defaultToolApproval(INSTANCE_ID, 'mail_search')).toBe('ask');
  });
});
