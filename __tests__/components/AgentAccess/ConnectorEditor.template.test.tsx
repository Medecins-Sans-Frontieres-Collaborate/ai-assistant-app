import { render, screen, waitFor, within } from '@testing-library/react';

import { ConnectorEditor } from '@/components/AgentAccess/ConnectorEditor';

import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The admin connector editor starting from a connector template. For an
 * admin a template only fills the URL and sign-in boxes in: the boxes stay
 * editable and the admin API keeps its own host rules.
 */

vi.mock('@/config/mcpConnectorPresets', async (importOriginal) => {
  const { withTestConnectorTemplates } =
    await import('@/__tests__/fixtures/mcp/connectorTemplates');
  return withTestConnectorTemplates(
    await importOriginal<typeof import('@/config/mcpConnectorPresets')>(),
  );
});
vi.mock('react-hot-toast', () => ({
  default: { success: vi.fn() },
}));

const WORKSPACE = 'acme.lumenhall-cloud.example';
const TEMPLATED_URL = 'https://{workspace}/api/mcp/search';

const onSaved = vi.fn();
const fetchMock = vi.fn();

function renderEditor(): ReturnType<typeof userEvent.setup> {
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

async function chooseTemplate(
  user: ReturnType<typeof userEvent.setup>,
  label: string,
): Promise<void> {
  await user.selectOptions(
    screen.getByLabelText('Start from a template'),
    label,
  );
}

describe('ConnectorEditor: connector templates', () => {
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

  it('offers the templates admins may use, and not the ones only individuals may', () => {
    renderEditor();

    const options = within(
      screen.getByLabelText('Start from a template'),
    ).getAllByRole('option');
    expect(options.map((option) => option.textContent)).toEqual([
      'Start from scratch',
      'NetSuite',
      'Matomo',
      'Databricks',
      'Lumenhall',
    ]);
  });

  it('prefills NetSuite exactly as the single-placeholder preset did', async () => {
    const user = renderEditor();
    await chooseTemplate(user, 'NetSuite');

    expect(screen.getByLabelText('Name')).toHaveValue('NetSuite');
    expect(screen.getByLabelText('Description')).toHaveValue(
      'Query and update NetSuite records.',
    );
    expect(screen.getByLabelText('Server URL')).toHaveValue(
      'https://{accountid}.suitetalk.api.netsuite.com/services/mcp/v1/all',
    );
    expect(screen.getByLabelText('Authentication')).toHaveValue('oauth');
    expect(
      screen.getByLabelText('Scopes (space-separated, optional)'),
    ).toHaveValue('mcp');
    expect(screen.getByLabelText('Authorization URL (optional)')).toHaveValue(
      'https://{accountid}.app.netsuite.com/app/login/oauth2/authorize.nl',
    );
    expect(screen.getByLabelText('Token URL (optional)')).toHaveValue(
      'https://{accountid}.suitetalk.api.netsuite.com/services/rest/auth/oauth2/v1/token',
    );
    // A placeholder left in the URL still blocks saving.
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('fills the NetSuite addresses in from its labelled account field', async () => {
    const user = renderEditor();
    await chooseTemplate(user, 'NetSuite');

    const account = screen.getByLabelText(/^NetSuite account ID/);
    expect(account).toHaveAccessibleDescription(
      expect.stringContaining('1234567-sb1 for a sandbox'),
    );
    await user.type(account, '1234567-SB1');

    expect(screen.getByLabelText('Server URL')).toHaveValue(
      'https://1234567-sb1.suitetalk.api.netsuite.com/services/mcp/v1/all',
    );
    expect(screen.getByLabelText('Authorization URL (optional)')).toHaveValue(
      'https://1234567-sb1.app.netsuite.com/app/login/oauth2/authorize.nl',
    );
    expect(screen.getByLabelText('Refresh URL (optional)')).toHaveValue(
      'https://1234567-sb1.suitetalk.api.netsuite.com/services/rest/auth/oauth2/v1/token',
    );
  });

  it('prefills Matomo as a pasted-token connector on the customer host', async () => {
    const user = renderEditor();
    await chooseTemplate(user, 'Matomo');

    expect(screen.getByLabelText('Authentication')).toHaveValue('bearer');
    await user.type(
      screen.getByLabelText(/^Matomo host/),
      'analytics.example.org',
    );

    expect(screen.getByLabelText('Server URL')).toHaveValue(
      'https://analytics.example.org/index.php?module=API&method=McpServer.mcp&format=mcp',
    );
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  it('announces a malformed value, keeps the placeholder and blocks saving', async () => {
    const user = renderEditor();
    await chooseTemplate(user, 'Lumenhall');
    await user.selectOptions(screen.getByLabelText('Authentication'), 'bearer');

    // Untouched required fields are not errors yet.
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    const workspace = screen.getByLabelText(/^Workspace host/);
    await user.type(workspace, 'acme.lumenhall-cloud.example:8443');
    // Not while it is being typed: only once the admin leaves the field.
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await user.tab();

    expect(screen.getByRole('alert')).toHaveTextContent(
      'Workspace host is not in the expected format',
    );
    expect(workspace).toBeInvalid();
    expect(screen.getByLabelText('Server URL')).toHaveValue(TEMPLATED_URL);
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('announces a host the template does not list, and leaves the URL to the admin', async () => {
    const user = renderEditor();
    await chooseTemplate(user, 'Lumenhall');
    await user.selectOptions(screen.getByLabelText('Authentication'), 'bearer');
    await user.type(
      screen.getByLabelText(/^Workspace host/),
      'evil.example-lumenhall-cloud.example',
    );
    await user.tab();

    // On the host field, with the endings the template accepts.
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Workspace host must end in one of: lumenhall-cloud.example',
    );
    expect(screen.getByLabelText(/^Workspace host/)).toBeInvalid();
    const url = screen.getByLabelText('Server URL');
    expect(url).toHaveValue(TEMPLATED_URL);
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();

    // Admin connectors keep the admin host rules: the box is still theirs.
    await user.clear(url);
    await user.type(url, 'https://mcp.partner.example/mcp');
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  it('switches surface with the keyboard and saves the expanded address with its template reference', async () => {
    const user = renderEditor();
    await chooseTemplate(user, 'Lumenhall');

    const surface = screen.getByLabelText('What to connect');
    surface.focus();
    await user.selectOptions(surface, 'Notebook (Beta)');
    expect(screen.getByRole('status')).toHaveTextContent(
      'Notebook tools can change data in the workspace.',
    );
    await user.tab();
    expect(screen.getByLabelText(/^Workspace host/)).toHaveFocus();
    await user.keyboard(WORKSPACE);
    await user.tab();
    expect(screen.getByLabelText(/^Notebook ID/)).toHaveFocus();
    await user.keyboard('nb_42');
    await user.selectOptions(screen.getByLabelText('Authentication'), 'bearer');

    const expectedUrl = `https://${WORKSPACE}/api/mcp/notebooks/nb_42?view=mcp`;
    expect(screen.getByLabelText('Server URL')).toHaveValue(expectedUrl);
    expect(screen.getByLabelText('Transport')).toHaveValue('sse');

    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const [path, init] = fetchMock.mock.calls[0];
    expect(path).toBe('/api/agent-access/connectors');
    expect(JSON.parse(init.body)).toMatchObject({
      name: 'Lumenhall Notebook',
      url: expectedUrl,
      transport: 'sse',
      authStyle: 'bearer',
      templateKey: 'lumenhall',
      templateSurfaceKey: 'notebook',
    });
  });

  it('sends no template reference for a connector made from scratch', async () => {
    const user = renderEditor();
    await user.type(screen.getByLabelText('Name'), 'Partner tools');
    await user.type(
      screen.getByLabelText('Server URL'),
      'https://mcp.partner.example/mcp',
    );
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body).not.toHaveProperty('templateKey');
    expect(body).not.toHaveProperty('templateSurfaceKey');
  });
});
