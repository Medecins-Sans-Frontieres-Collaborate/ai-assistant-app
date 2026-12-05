import { render, screen, within } from '@testing-library/react';

import { AvailableConnector } from '@/client/hooks/settings/useAvailableConnectors';

import { AdminConnectorRow } from '@/components/Settings/Connectors/AdminConnectorRow';
import { McpServerRow } from '@/components/Settings/Connectors/McpServerRow';

import {
  McpServerConfig,
  useSettingsStore,
} from '@/client/stores/settingsStore';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Connector rows made from the shipped Databricks template: several
 * instances side by side under their own names, the maturity label of a
 * surface that is not generally available, and the line about where results
 * go. All hosts and ids are invented.
 */

vi.mock('@/client/hooks/settings/useMcpTools', () => ({
  useMcpTools: () => ({ tools: [], isLoadingTools: false, toolsError: false }),
}));

const HOST = 'adb-1234567890123456.7.azuredatabricks.net';
const WORKSPACE_ID = '1234567890123456';
const DATA_NOTICE =
  'Results returned by the workspace are sent to the chat model.';

function instance(
  id: string,
  name: string,
  surface: string,
  fields: Record<string, string> = {},
): McpServerConfig {
  return {
    id,
    name,
    url: '',
    template: {
      key: 'databricks',
      surface,
      fields: { 'workspace-host': HOST, ...fields },
    },
    authMode: 'bearer',
    authToken: 'invented-token-value',
    enabled: true,
    createdAt: '2026-12-01T00:00:00.000Z',
  };
}

const SALES_GENIE = instance('dbx-genie', 'Sales Genie', 'genie', {
  'workspace-id': WORKSPACE_ID,
});
const FINANCE_SQL = instance('dbx-sql', 'Finance SQL', 'sql', {
  'workspace-id': WORKSPACE_ID,
});
const DOCS_SEARCH = instance('dbx-search', 'Product docs', 'ai-search', {
  catalog: 'main',
  schema: 'support',
  index: 'product_docs_index',
});

function renderRows(servers: McpServerConfig[]): void {
  render(
    <ul>
      {servers.map((server) => (
        <li key={server.id} aria-label={server.name}>
          <McpServerRow server={server} onEdit={vi.fn()} onDelete={vi.fn()} />
        </li>
      ))}
    </ul>,
  );
}

describe('user-added Databricks rows', () => {
  beforeEach(() => {
    useSettingsStore.setState({
      mcpServers: [SALES_GENIE, FINANCE_SQL, DOCS_SEARCH],
    });
  });

  it('lists several instances under their own names and addresses', () => {
    renderRows([SALES_GENIE, FINANCE_SQL, DOCS_SEARCH]);

    const rows = screen.getAllByRole('listitem');
    expect(rows).toHaveLength(3);
    expect(within(rows[0]).getByText('Sales Genie')).toBeInTheDocument();
    expect(
      within(rows[0]).getByText(
        `https://${HOST}/ai-gateway/mcp-services/system.ai.genie_one_mcp?o=${WORKSPACE_ID}`,
      ),
    ).toBeInTheDocument();
    expect(
      within(rows[1]).getByText(
        `https://${HOST}/ai-gateway/mcp-services/system.ai.dbsql?o=${WORKSPACE_ID}`,
      ),
    ).toBeInTheDocument();
    expect(
      within(rows[2]).getByText(
        `https://${HOST}/api/2.0/mcp/ai-search/main/support/product_docs_index`,
      ),
    ).toBeInTheDocument();
  });

  it('labels the SQL row Beta and a preview row Preview, in words, and Genie not at all', () => {
    renderRows([SALES_GENIE, FINANCE_SQL, DOCS_SEARCH]);
    const [genie, sql, search] = screen.getAllByRole('listitem');

    expect(within(sql).getByText('Beta')).toBeInTheDocument();
    expect(within(search).getByText('Preview')).toBeInTheDocument();
    expect(within(genie).queryByText('Beta')).not.toBeInTheDocument();
    expect(within(genie).queryByText('Preview')).not.toBeInTheDocument();
    expect(
      within(genie).queryByText('Generally available'),
    ).not.toBeInTheDocument();
  });

  it('says what each instance connects, so two with the same name are told apart', () => {
    renderRows([
      { ...SALES_GENIE, name: 'Databricks' },
      { ...FINANCE_SQL, name: 'Databricks' },
    ]);
    const [genie, sql] = screen.getAllByRole('listitem');

    expect(within(genie).getByText('Databricks: Genie')).toBeInTheDocument();
    expect(within(sql).getByText('Databricks: SQL')).toBeInTheDocument();
  });

  it('names the server on its edit and disconnect buttons', () => {
    renderRows([SALES_GENIE, FINANCE_SQL]);

    expect(
      screen.getByRole('button', { name: `Edit ${SALES_GENIE.name}` }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: `Disconnect ${FINANCE_SQL.name}` }),
    ).toBeInTheDocument();
    // No two buttons in the list share a name.
    const names = screen
      .getAllByRole('button')
      .map((button) => button.getAttribute('aria-label'))
      .filter((name): name is string => name !== null);
    expect(new Set(names).size).toBe(names.length);
  });

  it('says on every instance that results go to the chat model', () => {
    renderRows([SALES_GENIE, FINANCE_SQL]);

    expect(screen.getAllByText(DATA_NOTICE)).toHaveLength(2);
  });

  it('says nothing of the kind on a server that came from no template', () => {
    renderRows([
      {
        id: 'free-1',
        name: 'My server',
        url: 'https://mcp.partner.example/mcp',
        authMode: 'none',
        enabled: true,
        createdAt: '2026-12-01T00:00:00.000Z',
      },
    ]);

    expect(screen.queryByText(DATA_NOTICE)).not.toBeInTheDocument();
    expect(screen.queryByText('Beta')).not.toBeInTheDocument();
    // No line about what it connects either: there is no template to name.
    expect(screen.queryByText(/^My server:/)).not.toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Edit My server' }),
    ).toBeInTheDocument();
  });

  it('turns one instance off for chat without touching the other', async () => {
    renderRows([SALES_GENIE, FINANCE_SQL]);
    const sql = screen.getAllByRole('listitem')[1];

    await userEvent
      .setup()
      .click(within(sql).getByRole('checkbox', { name: 'Available in chat' }));

    const stored = useSettingsStore.getState().mcpServers;
    expect(stored.find((s) => s.id === 'dbx-sql')?.enabled).toBe(false);
    expect(stored.find((s) => s.id === 'dbx-genie')?.enabled).toBe(true);
  });
});

describe('an organization connector published from the Databricks template', () => {
  function connector(surfaceKey: string): AvailableConnector {
    return {
      id: `org-dbx-${surfaceKey}`,
      name: `Company ${surfaceKey}`,
      description: 'Published by an administrator.',
      authStyle: 'bearer',
      templateKey: 'databricks',
      templateSurfaceKey: surfaceKey,
      oauthAppConfigured: false,
    };
  }

  it('carries the Beta label and the results line for SQL', () => {
    render(<AdminConnectorRow connector={connector('sql')} />);

    expect(screen.getByText('Beta')).toBeInTheDocument();
    expect(screen.getByText(DATA_NOTICE)).toBeInTheDocument();
  });

  it('carries no maturity label for Genie, and still the results line', () => {
    render(<AdminConnectorRow connector={connector('genie')} />);

    expect(screen.queryByText('Beta')).not.toBeInTheDocument();
    expect(screen.queryByText('Preview')).not.toBeInTheDocument();
    expect(screen.getByText(DATA_NOTICE)).toBeInTheDocument();
  });

  it('shows neither for a connector that names no template', () => {
    render(
      <AdminConnectorRow
        connector={{
          ...connector('sql'),
          templateKey: undefined,
          templateSurfaceKey: undefined,
        }}
      />,
    );

    expect(screen.queryByText('Beta')).not.toBeInTheDocument();
    expect(screen.queryByText(DATA_NOTICE)).not.toBeInTheDocument();
  });
});
