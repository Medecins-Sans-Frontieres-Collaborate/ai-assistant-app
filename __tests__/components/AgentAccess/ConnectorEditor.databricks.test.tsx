import { render, screen, waitFor, within } from '@testing-library/react';

import { ConnectorEditor } from '@/components/AgentAccess/ConnectorEditor';

import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Publishing an organization connector from the shipped Databricks template
 * in the admin editor. All hosts, ids and credentials are invented.
 */

vi.mock('react-hot-toast', () => ({
  default: { success: vi.fn() },
}));

const HOST = 'adb-1234567890123456.7.azuredatabricks.net';
const WORKSPACE_ID = '1234567890123456';
const SQL_ACKNOWLEDGEMENT =
  "I understand that statements can change data and that they use the workspace's SQL warehouse.";

const onSaved = vi.fn();
const fetchMock = vi.fn();

type User = ReturnType<typeof userEvent.setup>;

function renderEditor(): User {
  render(
    <ConnectorEditor
      existing={null}
      secretSealingAvailable
      onSaved={onSaved}
      onCancel={vi.fn()}
      onConflictReload={vi.fn()}
    />,
  );
  return userEvent.setup();
}

async function chooseDatabricks(user: User): Promise<void> {
  await user.selectOptions(
    screen.getByLabelText('Start from a template'),
    'Databricks',
  );
}

async function fillWorkspaceAndClient(user: User): Promise<void> {
  await user.type(screen.getByLabelText(/^Workspace host/), HOST);
  await user.type(screen.getByLabelText(/^Workspace ID/), WORKSPACE_ID);
  await user.type(
    screen.getByLabelText('OAuth client ID'),
    'invented-client-id',
  );
  await user.type(
    screen.getByLabelText('OAuth client secret'),
    'invented-client-secret',
  );
}

function sentBody(): Record<string, unknown> {
  return JSON.parse(fetchMock.mock.calls[0][1].body as string);
}

describe('ConnectorEditor: the Databricks template', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ success: true, data: {} }), {
        status: 200,
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('prefills Genie: name, description, sign-in, scopes and templated addresses', async () => {
    const user = renderEditor();
    await chooseDatabricks(user);

    // The name says what is connected, so Genie and SQL are told apart.
    expect(screen.getByLabelText('Name')).toHaveValue('Databricks Genie');
    expect(screen.getByLabelText('Description')).toHaveValue(
      'Ask Genie about your Databricks data, run SQL, search an index or call a function.',
    );
    expect(screen.getByLabelText('Authentication')).toHaveValue('oauth');
    expect(
      screen.getByLabelText('Scopes (space-separated, optional)'),
    ).toHaveValue('ai-gateway offline_access');
    expect(screen.getByLabelText('Server URL')).toHaveValue(
      'https://{workspace-host}/ai-gateway/mcp-services/system.ai.genie_one_mcp?o={workspace-id}',
    );
    // Placeholders left in the address block Save.
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('labels the choices with their maturity', async () => {
    const user = renderEditor();
    await chooseDatabricks(user);

    expect(
      within(screen.getByLabelText('What to connect'))
        .getAllByRole('option')
        .map((option) => option.textContent),
    ).toContain('SQL (Beta)');
  });

  it('publishes Genie without any acknowledgement, naming the surface it came from', async () => {
    const user = renderEditor();
    await chooseDatabricks(user);
    await fillWorkspaceAndClient(user);

    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    const save = screen.getByRole('button', { name: 'Save' });
    expect(save).toBeEnabled();
    await user.click(save);

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(sentBody()).toMatchObject({
      url: `https://${HOST}/ai-gateway/mcp-services/system.ai.genie_one_mcp?o=${WORKSPACE_ID}`,
      authStyle: 'oauth',
      oauthClientId: 'invented-client-id',
      oauthScopes: ['ai-gateway', 'offline_access'],
      oauthAuthorizationUrl: `https://${HOST}/oidc/v1/authorize`,
      oauthTokenUrl: `https://${HOST}/oidc/v1/token`,
      templateKey: 'databricks',
      templateSurfaceKey: 'genie',
    });
  });

  it('will not publish SQL until the warning is acknowledged', async () => {
    const user = renderEditor();
    await chooseDatabricks(user);
    await user.selectOptions(
      screen.getByLabelText('What to connect'),
      'SQL (Beta)',
    );
    await fillWorkspaceAndClient(user);

    expect(screen.getByRole('status')).toHaveTextContent(
      /SQL statements can change or delete data/,
    );
    const save = screen.getByRole('button', { name: 'Save' });
    const box = screen.getByRole('checkbox', { name: SQL_ACKNOWLEDGEMENT });
    expect(box).not.toBeChecked();
    // Save answers instead of sitting greyed out with no reason given.
    expect(save).toBeEnabled();
    await user.click(save);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Tick the box to confirm before you continue.',
    );
    expect(box).toBeInvalid();
    expect(box).toHaveFocus();
    expect(fetchMock).not.toHaveBeenCalled();

    await user.click(box);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await user.click(save);

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(sentBody()).toMatchObject({
      url: `https://${HOST}/ai-gateway/mcp-services/system.ai.dbsql?o=${WORKSPACE_ID}`,
      templateKey: 'databricks',
      templateSurfaceKey: 'sql',
    });
  });

  it('withdraws the acknowledgement when the admin changes what to connect', async () => {
    const user = renderEditor();
    await chooseDatabricks(user);
    const surface = screen.getByLabelText('What to connect');
    await user.selectOptions(surface, 'SQL (Beta)');
    await user.click(
      screen.getByRole('checkbox', { name: SQL_ACKNOWLEDGEMENT }),
    );

    await user.selectOptions(surface, 'Genie');
    await user.selectOptions(surface, 'SQL (Beta)');

    expect(
      screen.getByRole('checkbox', { name: SQL_ACKNOWLEDGEMENT }),
    ).not.toBeChecked();
  });

  it('says a lookalike workspace host is not one the template allows', async () => {
    const user = renderEditor();
    await chooseDatabricks(user);
    await user.type(
      screen.getByLabelText(/^Workspace host/),
      'adb-1.7.azuredatabricks.net.attacker.example',
    );
    // Nothing is called wrong while it is still being typed.
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await user.type(screen.getByLabelText(/^Workspace ID/), WORKSPACE_ID);

    const workspaceHost = screen.getByLabelText(/^Workspace host/);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Workspace host must end in one of: azuredatabricks.net, cloud.databricks.com, gcp.databricks.com',
    );
    expect(workspaceHost).toBeInvalid();
  });

  it('prefills the token page of the workspace cloud once the host is known', async () => {
    const user = renderEditor();
    await chooseDatabricks(user);
    await user.selectOptions(screen.getByLabelText('Authentication'), 'bearer');
    const link = screen.getByLabelText('Link to token instructions (optional)');
    expect(link).toHaveValue(
      'https://docs.databricks.com/aws/en/dev-tools/auth/pat',
    );

    await user.type(screen.getByLabelText(/^Workspace host/), HOST);
    expect(link).toHaveValue(
      'https://learn.microsoft.com/en-us/azure/databricks/dev-tools/auth/pat',
    );

    // A link the admin typed is theirs: a later change leaves it alone.
    await user.clear(link);
    await user.type(link, 'https://intranet.example/databricks-tokens');
    await user.type(screen.getByLabelText(/^Workspace ID/), WORKSPACE_ID);
    expect(link).toHaveValue('https://intranet.example/databricks-tokens');
  });
});
