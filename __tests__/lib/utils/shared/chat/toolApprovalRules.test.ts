import {
  ToolApprovalRule,
  defaultToolApproval,
  evaluateToolApprovalRules,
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
    // Writes are not auto-approved by default (they confirm every time).
    expect(defaultToolApproval('builtin-m365', 'calendar_create_event')).toBe(
      'ask',
    );
    expect(defaultToolApproval('github', 'calendar_list_events')).toBe('ask');
    expect(defaultToolApproval(null, 'mail_search')).toBe('ask');
    expect(defaultToolApproval('builtin-m365', null)).toBe('ask');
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
