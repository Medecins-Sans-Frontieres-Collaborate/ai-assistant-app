import { render, screen, waitFor, within } from '@testing-library/react';

import { connectMcpOauth } from '@/client/services/mcp/mcpOauth';

import { McpServerForm } from '@/components/Settings/Connectors/McpServerForm';
import { validateMcpServer } from '@/components/Settings/Connectors/validateMcpServer';

import { McpServerConfig } from '@/client/stores/settingsStore';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Adding a Databricks instance through the user's form, with the SHIPPED
 * template: choose what to connect, fill the fields, see the address, sign
 * in. Every host, id and credential here is invented.
 */

vi.mock('@/client/services/mcp/mcpOauth', () => ({
  connectMcpOauth: vi.fn(),
}));
vi.mock('@/components/Settings/Connectors/validateMcpServer', () => ({
  validateMcpServer: vi.fn(),
}));

const HOST = 'adb-1234567890123456.7.azuredatabricks.net';
const WORKSPACE_ID = '1234567890123456';
const SQL_WARNING =
  "SQL statements can change or delete data unless the workspace blocks writes. They run on the workspace's SQL warehouse, at the workspace's cost. Each statement asks for your approval and is shown in full first, unless you choose to always approve the tool.";
const SQL_ACKNOWLEDGEMENT =
  "I understand that statements can change data and that they use the workspace's SQL warehouse.";
const ACKNOWLEDGEMENT_REQUIRED = 'Tick the box to confirm before you continue.';
const CLIENT_ID_REQUIRED =
  'This connector needs a client ID from an app registered with the provider. Enter your own OAuth app below, or ask your administrator to set one up.';

const onSave = vi.fn<(server: McpServerConfig) => void>();
const onClose = vi.fn();

type User = ReturnType<typeof userEvent.setup>;

function renderForm(
  props: Partial<Parameters<typeof McpServerForm>[0]> = {},
): User {
  render(<McpServerForm onSave={onSave} onClose={onClose} {...props} />);
  return userEvent.setup();
}

async function chooseDatabricks(user: User): Promise<void> {
  await user.selectOptions(
    screen.getByLabelText('Connector type'),
    'Databricks',
  );
}

async function fillWorkspace(user: User): Promise<void> {
  await user.type(screen.getByLabelText(/^Workspace host/), HOST);
  await user.type(screen.getByLabelText(/^Workspace ID/), WORKSPACE_ID);
}

async function pasteToken(user: User): Promise<void> {
  await user.selectOptions(
    screen.getByLabelText('Authentication'),
    'Access token',
  );
  await user.type(
    screen.getByLabelText(/^Access token/),
    'invented-token-value',
  );
}

describe('McpServerForm: adding a Databricks instance', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(validateMcpServer).mockResolvedValue({
      ok: true,
      toolCount: 4,
      tools: [],
    });
    vi.mocked(connectMcpOauth).mockResolvedValue({
      accessToken: 'invented-access',
      clientId: 'invented-client-id',
      needsReauth: false,
    });
  });

  it('offers the six things to connect, Genie first, with their maturity', async () => {
    const user = renderForm();
    await chooseDatabricks(user);

    const surface = screen.getByLabelText('What to connect');
    expect(
      within(surface)
        .getAllByRole('option')
        .map((option) => option.textContent),
    ).toEqual([
      'Genie',
      'One Genie agent (Preview)',
      'SQL (Beta)',
      'AI Search index (Preview)',
      'Unity Catalog function (Preview)',
      'Another MCP server on the workspace',
    ]);
    expect(surface).toHaveValue('genie');
    // What the choice is, tied to the choice itself.
    expect(surface).toHaveAccessibleDescription(
      'Ask questions in plain language across the workspace. People need EXECUTE on system.ai.genie_one_mcp.',
    );
  });

  it('says what must be registered first, whose permissions apply and where results go', async () => {
    const user = renderForm();
    await chooseDatabricks(user);

    expect(
      screen.getByText(/a Databricks account admin must add an OAuth app/),
    ).toHaveTextContent("this site's address followed by /mcp-oauth-callback");
    expect(
      screen.getByText(/their own Unity Catalog permissions decide/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        'Results returned by the workspace are sent to the chat model.',
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        'Access scopes this option needs: ai-gateway offline_access',
      ),
    ).toBeInTheDocument();
  });

  it('asks each choice only for its own fields and names its scopes', async () => {
    const user = renderForm();
    await chooseDatabricks(user);
    const surface = screen.getByLabelText('What to connect');

    // Optional: a per-workspace address identifies the workspace by itself.
    const workspaceId = screen.getByLabelText(/^Workspace ID/);
    expect(workspaceId).not.toBeRequired();
    expect(workspaceId).toHaveAccessibleDescription(
      expect.stringContaining('Leave it blank if the address has no o=.'),
    );
    expect(screen.getByLabelText(/^Workspace host/)).toBeRequired();
    expect(screen.queryByLabelText(/^Catalog/)).not.toBeInTheDocument();

    await user.selectOptions(surface, 'Unity Catalog function (Preview)');
    expect(screen.queryByLabelText(/^Workspace ID/)).not.toBeInTheDocument();
    expect(screen.getByLabelText(/^Catalog/)).toBeRequired();
    expect(screen.getByLabelText(/^Schema/)).toBeRequired();
    expect(screen.getByLabelText(/^Function name/)).toBeRequired();
    expect(
      screen.getByText(
        'Access scopes this option needs: unity-catalog offline_access',
      ),
    ).toBeInTheDocument();

    await user.selectOptions(surface, 'One Genie agent (Preview)');
    expect(screen.getByLabelText(/^Genie agent ID/)).toBeRequired();
    expect(screen.queryByLabelText(/^Catalog/)).not.toBeInTheDocument();
  });

  it('shows the address before saving, and sends only the reference', async () => {
    const user = renderForm();
    await chooseDatabricks(user);

    expect(screen.queryByText(/^Connects to/)).not.toBeInTheDocument();
    await fillWorkspace(user);
    expect(
      screen.getByText(
        `Connects to https://${HOST}/ai-gateway/mcp-services/system.ai.genie_one_mcp?o=${WORKSPACE_ID}`,
      ),
    ).toBeInTheDocument();

    await user.clear(screen.getByLabelText(/^Name/));
    await user.type(screen.getByLabelText(/^Name/), 'Sales Genie');
    await pasteToken(user);
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    const reference = {
      key: 'databricks',
      surface: 'genie',
      fields: { 'workspace-host': HOST, 'workspace-id': WORKSPACE_ID },
    };
    const sent = vi.mocked(validateMcpServer).mock.calls[0][0];
    expect(sent.template).toEqual(reference);
    expect(sent).not.toHaveProperty('url');
    expect(onSave.mock.calls[0][0]).toMatchObject({
      name: 'Sales Genie',
      url: '',
      template: reference,
      authMode: 'bearer',
    });
  });

  it('judges a value when the person leaves the field, and clears it on edit', async () => {
    const user = renderForm();
    await chooseDatabricks(user);
    const workspaceId = screen.getByLabelText(/^Workspace ID/);

    await user.type(workspaceId, '12345abc');
    expect(workspaceId).toBeValid();
    await user.tab();

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Workspace ID is not in the expected format',
    );
    expect(workspaceId).toBeInvalid();
    expect(workspaceId).toHaveAccessibleDescription(
      expect.stringContaining('Workspace ID is not in the expected format'),
    );

    await user.clear(workspaceId);
    await user.type(workspaceId, WORKSPACE_ID);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(workspaceId).toBeValid();
  });

  it('does not call an untouched required field wrong before Save', async () => {
    const user = renderForm();
    await chooseDatabricks(user);

    await user.click(screen.getByLabelText(/^Workspace host/));
    await user.tab();

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it.each([
    'adb-1234567890123456.7.azuredatabricks.net.attacker.example',
    'accounts.databricks.com',
  ])('refuses the host %s and contacts nothing', async (host) => {
    const user = renderForm();
    await chooseDatabricks(user);
    await user.type(screen.getByLabelText(/^Workspace host/), host);
    await user.type(screen.getByLabelText(/^Workspace ID/), WORKSPACE_ID);
    await pasteToken(user);
    await user.click(screen.getByRole('button', { name: 'Save' }));

    // On the host field, naming the endings that are accepted.
    const message =
      'Workspace host must end in one of: azuredatabricks.net, cloud.databricks.com, gcp.databricks.com';
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    const workspaceHost = screen.getByLabelText(/^Workspace host/);
    expect(workspaceHost).toBeInvalid();
    expect(workspaceHost).toHaveAccessibleDescription(
      expect.stringContaining(message),
    );
    expect(workspaceHost).toHaveFocus();
    expect(validateMcpServer).not.toHaveBeenCalled();
    expect(connectMcpOauth).not.toHaveBeenCalled();
    expect(onSave).not.toHaveBeenCalled();
  });

  it('takes the workspace address as it is copied from the browser', async () => {
    const user = renderForm();
    await chooseDatabricks(user);
    const workspaceHost = screen.getByLabelText(/^Workspace host/);

    await user.click(workspaceHost);
    await user.paste(`https://${HOST}/?o=${WORKSPACE_ID}`);
    await user.tab();

    expect(workspaceHost).toHaveValue(HOST);
    expect(screen.getByLabelText(/^Workspace ID/)).toHaveValue(WORKSPACE_ID);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(
      screen.getByText(
        `Connects to https://${HOST}/ai-gateway/mcp-services/system.ai.genie_one_mcp?o=${WORKSPACE_ID}`,
      ),
    ).toBeInTheDocument();
  });

  it('adds an instance whose address shows no o=, leaving the workspace ID blank', async () => {
    const awsHost = 'dbc-a1b2c3d4-e5f6.cloud.databricks.com';
    const user = renderForm();
    await chooseDatabricks(user);
    await user.type(screen.getByLabelText(/^Workspace host/), awsHost);
    expect(
      screen.getByText(
        `Connects to https://${awsHost}/ai-gateway/mcp-services/system.ai.genie_one_mcp`,
      ),
    ).toBeInTheDocument();
    await pasteToken(user);
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(screen.queryByText('Workspace ID is required')).toBeNull();
  });

  it('names the vendor, not the instance, where the app is registered, and promises no built-in app', async () => {
    const user = renderForm();
    await chooseDatabricks(user);

    expect(
      screen.getByText(/Register an OAuth app in your Databricks account/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/built-in app/)).not.toBeInTheDocument();
  });

  it('says once, in either sign-in style, where access keys are kept', async () => {
    const user = renderForm();
    await chooseDatabricks(user);

    expect(screen.getAllByText(/stored only on this device/)).toHaveLength(1);
    await user.selectOptions(
      screen.getByLabelText('Authentication'),
      'Access token',
    );
    expect(screen.getAllByText(/stored only on this device/)).toHaveLength(1);
  });

  it('offers a name that says what is connected', async () => {
    const user = renderForm();
    await chooseDatabricks(user);
    const name = screen.getByLabelText(/^Name/);
    expect(name).toHaveValue('Databricks Genie');

    await user.selectOptions(
      screen.getByLabelText('What to connect'),
      'SQL (Beta)',
    );
    expect(name).toHaveValue('Databricks SQL');
  });

  it('sends the custom choice to the SQL choice when its path is the SQL service', async () => {
    const user = renderForm();
    await chooseDatabricks(user);
    await user.selectOptions(
      screen.getByLabelText('What to connect'),
      'Another MCP server on the workspace',
    );
    await fillWorkspace(user);
    const path = screen.getByLabelText(/^Server path/);
    await user.type(path, 'ai-gateway/mcp-services/system.ai.dbsql');
    await pasteToken(user);
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Server path is the address of “SQL (Beta)”. Choose that under “What to connect” instead.',
    );
    expect(path).toBeInvalid();
    // No connector was made that would carry no Beta label or warning.
    expect(validateMcpServer).not.toHaveBeenCalled();
    expect(onSave).not.toHaveBeenCalled();
  });

  it('refuses a blank token instead of contacting the workspace without one', async () => {
    const user = renderForm();
    await chooseDatabricks(user);
    await fillWorkspace(user);
    await user.selectOptions(
      screen.getByLabelText('Authentication'),
      'Access token',
    );
    const token = screen.getByLabelText(/^Access token/);
    expect(token).toBeRequired();
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'A token is required',
    );
    expect(token).toHaveFocus();
    expect(validateMcpServer).not.toHaveBeenCalled();
  });

  it('links to the token page of the workspace cloud', async () => {
    const user = renderForm();
    await chooseDatabricks(user);
    await user.selectOptions(
      screen.getByLabelText('Authentication'),
      'Access token',
    );
    const link = (): HTMLElement =>
      screen.getByRole('link', { name: 'Create a token' });
    // Before a host is typed: the general page.
    expect(link()).toHaveAttribute(
      'href',
      'https://docs.databricks.com/aws/en/dev-tools/auth/pat',
    );

    await user.type(screen.getByLabelText(/^Workspace host/), HOST);
    expect(link()).toHaveAttribute(
      'href',
      'https://learn.microsoft.com/en-us/azure/databricks/dev-tools/auth/pat',
    );
  });

  it('notes that a pasted token is long-lived, tied to the token box', async () => {
    const user = renderForm();
    await chooseDatabricks(user);

    expect(screen.queryByText(/is long-lived/)).not.toBeInTheDocument();
    await user.selectOptions(
      screen.getByLabelText('Authentication'),
      'Access token',
    );

    expect(screen.getByLabelText(/^Access token/)).toHaveAccessibleDescription(
      expect.stringContaining(
        'A Databricks personal access token is long-lived',
      ),
    );
  });

  describe('the Beta SQL choice', () => {
    async function chooseSql(user: User): Promise<void> {
      await chooseDatabricks(user);
      await user.selectOptions(
        screen.getByLabelText('What to connect'),
        'SQL (Beta)',
      );
      await fillWorkspace(user);
      await pasteToken(user);
    }

    it('shows the warning and an unticked acknowledgement', async () => {
      const user = renderForm();
      await chooseSql(user);

      expect(screen.getByRole('status')).toHaveTextContent(SQL_WARNING);
      const box = screen.getByRole('checkbox', { name: SQL_ACKNOWLEDGEMENT });
      expect(box).not.toBeChecked();
      expect(box).toBeRequired();
    });

    it('refuses to add the instance until the warning is acknowledged', async () => {
      const user = renderForm();
      await chooseSql(user);
      await user.click(screen.getByRole('button', { name: 'Save' }));

      expect(await screen.findByRole('alert')).toHaveTextContent(
        ACKNOWLEDGEMENT_REQUIRED,
      );
      const box = screen.getByRole('checkbox', { name: SQL_ACKNOWLEDGEMENT });
      expect(box).toBeInvalid();
      // Read with the box: the warning it confirms, then what is missing.
      expect(box).toHaveAccessibleDescription(
        `${SQL_WARNING} ${ACKNOWLEDGEMENT_REQUIRED}`,
      );
      // Save is at the bottom of a long form and the box near the top:
      // focus goes to the box, which brings it into view.
      expect(box).toHaveFocus();
      expect(validateMcpServer).not.toHaveBeenCalled();
      expect(onSave).not.toHaveBeenCalled();
    });

    it('shows a missing field and the missing acknowledgement on the same Save', async () => {
      const user = renderForm();
      await chooseDatabricks(user);
      await user.selectOptions(
        screen.getByLabelText('What to connect'),
        'SQL (Beta)',
      );
      await pasteToken(user);
      await user.click(screen.getByRole('button', { name: 'Save' }));

      const alerts = (await screen.findAllByRole('alert')).map(
        (alert) => alert.textContent,
      );
      expect(alerts).toEqual([
        ACKNOWLEDGEMENT_REQUIRED,
        'Workspace host is required',
      ]);
      // The first control that is wrong, in reading order.
      expect(
        screen.getByRole('checkbox', { name: SQL_ACKNOWLEDGEMENT }),
      ).toHaveFocus();
    });

    it('ties the warning to the choice and to the box, so it is read with either', async () => {
      const user = renderForm();
      await chooseSql(user);

      expect(
        screen.getByLabelText('What to connect'),
      ).toHaveAccessibleDescription(expect.stringContaining(SQL_WARNING));
      expect(
        screen.getByRole('checkbox', { name: SQL_ACKNOWLEDGEMENT }),
      ).toHaveAccessibleDescription(SQL_WARNING);
    });

    it('adds the instance once acknowledged, from the keyboard', async () => {
      const user = renderForm();
      await chooseSql(user);
      const box = screen.getByRole('checkbox', { name: SQL_ACKNOWLEDGEMENT });

      box.focus();
      await user.keyboard(' ');
      expect(box).toBeChecked();
      await user.click(screen.getByRole('button', { name: 'Save' }));

      await waitFor(() => expect(onSave).toHaveBeenCalled());
      expect(onSave.mock.calls[0][0].template).toEqual({
        key: 'databricks',
        surface: 'sql',
        fields: { 'workspace-host': HOST, 'workspace-id': WORKSPACE_ID },
      });
      expect(screen.queryByText(ACKNOWLEDGEMENT_REQUIRED)).toBeNull();
    });

    it('asks nothing of the kind for Genie', async () => {
      const user = renderForm();
      await chooseDatabricks(user);
      await fillWorkspace(user);
      await pasteToken(user);

      expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(onSave).toHaveBeenCalled());
    });

    it('keeps an acknowledgement given for SQL while the form stays open', async () => {
      const user = renderForm();
      await chooseSql(user);
      await user.click(
        screen.getByRole('checkbox', { name: SQL_ACKNOWLEDGEMENT }),
      );
      const surface = screen.getByLabelText('What to connect');

      await user.selectOptions(surface, 'Genie');
      await user.selectOptions(surface, 'SQL (Beta)');

      // Ticked for SQL once in this form: it stays given for SQL.
      expect(
        screen.getByRole('checkbox', { name: SQL_ACKNOWLEDGEMENT }),
      ).toBeChecked();
    });

    it('does not ask again when a saved SQL instance is edited', () => {
      renderForm({
        existingServer: {
          id: 'dbx-sql',
          name: 'Finance SQL',
          url: '',
          template: {
            key: 'databricks',
            surface: 'sql',
            fields: { 'workspace-host': HOST, 'workspace-id': WORKSPACE_ID },
          },
          authMode: 'bearer',
          authToken: 'invented-token-value',
          enabled: true,
          createdAt: '2026-12-01T00:00:00.000Z',
        },
      });

      expect(
        screen.getByRole('checkbox', { name: SQL_ACKNOWLEDGEMENT }),
      ).toBeChecked();
    });

    it('asks when a saved Genie instance is changed to SQL', async () => {
      const user = renderForm({
        existingServer: {
          id: 'dbx-genie',
          name: 'Sales Genie',
          url: '',
          template: {
            key: 'databricks',
            surface: 'genie',
            fields: { 'workspace-host': HOST, 'workspace-id': WORKSPACE_ID },
          },
          authMode: 'bearer',
          authToken: 'invented-token-value',
          enabled: true,
          createdAt: '2026-12-01T00:00:00.000Z',
        },
      });
      await user.selectOptions(
        screen.getByLabelText('What to connect'),
        'SQL (Beta)',
      );

      expect(
        screen.getByRole('checkbox', { name: SQL_ACKNOWLEDGEMENT }),
      ).not.toBeChecked();
      await user.click(screen.getByRole('button', { name: 'Save' }));
      expect(await screen.findByRole('alert')).toHaveTextContent(
        ACKNOWLEDGEMENT_REQUIRED,
      );
      expect(onSave).not.toHaveBeenCalled();
    });
  });

  describe('sign-in', () => {
    it('says a client id is needed, and opens no window, when none is available', async () => {
      const user = renderForm({ isOauthAppAvailable: () => false });
      await chooseDatabricks(user);
      await fillWorkspace(user);

      expect(screen.getByLabelText('Authentication')).toHaveValue('oauth');
      await user.click(screen.getByRole('button', { name: 'Save & sign in' }));

      expect(await screen.findByRole('alert')).toHaveTextContent(
        CLIENT_ID_REQUIRED,
      );
      expect(connectMcpOauth).not.toHaveBeenCalled();
      expect(onSave).not.toHaveBeenCalled();
    });

    it('signs in with the client id the person registered', async () => {
      const user = renderForm({ isOauthAppAvailable: () => false });
      await chooseDatabricks(user);
      await fillWorkspace(user);
      await user.type(screen.getByLabelText('Client ID'), 'invented-client-id');
      await user.click(screen.getByRole('button', { name: 'Save & sign in' }));

      await waitFor(() => expect(onSave).toHaveBeenCalled());
      const [entry, clientId] = vi.mocked(connectMcpOauth).mock.calls[0];
      expect(clientId).toBe('invented-client-id');
      expect(entry).toMatchObject({
        template: { key: 'databricks', surface: 'genie' },
      });
      expect(entry).not.toHaveProperty('url');
      expect(onSave.mock.calls[0][0]).toMatchObject({ authMode: 'oauth' });
    });

    it.each([
      ['oauth_denied', 'Access was denied by the provider.'],
      ['oauth_cancelled', 'Sign-in was cancelled.'],
      ['oauth_timeout', 'Sign-in timed out. Try again.'],
      ['anything else', 'Sign-in failed. Try again.'],
    ])('announces a sign-in that ends in %s', async (reason, message) => {
      vi.mocked(connectMcpOauth).mockRejectedValue(new Error(reason));
      const user = renderForm({ isOauthAppAvailable: () => true });
      await chooseDatabricks(user);
      await fillWorkspace(user);
      await user.click(screen.getByRole('button', { name: 'Save & sign in' }));

      expect(await screen.findByRole('alert')).toHaveTextContent(message);
      expect(onSave).not.toHaveBeenCalled();
    });

    it('announces a workspace that cannot be reached after sign-in', async () => {
      vi.mocked(validateMcpServer).mockResolvedValue({
        ok: false,
        toolCount: 0,
        tools: [],
        errorKind: 'unreachable',
      });
      const user = renderForm({ isOauthAppAvailable: () => true });
      await chooseDatabricks(user);
      await fillWorkspace(user);
      await user.click(screen.getByRole('button', { name: 'Save & sign in' }));

      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Could not connect. Check the address and try again.',
      );
      expect(onSave).not.toHaveBeenCalled();
    });

    it('announces a token the workspace rejects', async () => {
      vi.mocked(validateMcpServer).mockResolvedValue({
        ok: false,
        toolCount: 0,
        tools: [],
        errorKind: 'auth',
      });
      const user = renderForm();
      await chooseDatabricks(user);
      await fillWorkspace(user);
      await pasteToken(user);
      await user.click(screen.getByRole('button', { name: 'Save' }));

      expect(await screen.findByRole('alert')).toHaveTextContent(
        'The server rejected the token. Check it and try again.',
      );
      expect(onSave).not.toHaveBeenCalled();
    });
  });
});
