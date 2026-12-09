import { render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';

import { connectMcpOauth } from '@/client/services/mcp/mcpOauth';

import { McpServerForm } from '@/components/Settings/Connectors/McpServerForm';
import { validateMcpServer } from '@/components/Settings/Connectors/validateMcpServer';

import { McpServerConfig } from '@/client/stores/settingsStore';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The user's "add a server" form in TEMPLATE mode: a person picks a
 * connector type, a surface and fills in named fields, and what leaves the
 * form is the template reference, never an address.
 */

vi.mock('@/config/mcpConnectorPresets', async (importOriginal) => {
  const { withTestConnectorTemplates } =
    await import('@/__tests__/fixtures/mcp/connectorTemplates');
  return withTestConnectorTemplates(
    await importOriginal<typeof import('@/config/mcpConnectorPresets')>(),
  );
});
vi.mock('@/client/services/mcp/mcpOauth', () => ({
  connectMcpOauth: vi.fn(),
}));
vi.mock('@/components/Settings/Connectors/validateMcpServer', () => ({
  validateMcpServer: vi.fn(),
}));

const WORKSPACE = 'acme.lumenhall-cloud.example';
const CLIENT_ID_REQUIRED =
  'This connector needs a client ID from an app registered with the provider. Enter your own OAuth app below, or ask your administrator to set one up.';

const onSave = vi.fn<(server: McpServerConfig) => void>();
const onClose = vi.fn();

function renderForm(
  props: Partial<Parameters<typeof McpServerForm>[0]> = {},
): ReturnType<typeof userEvent.setup> {
  render(<McpServerForm onSave={onSave} onClose={onClose} {...props} />);
  return userEvent.setup();
}

async function chooseLumenhall(
  user: ReturnType<typeof userEvent.setup>,
): Promise<void> {
  await user.selectOptions(
    screen.getByLabelText('Connector type'),
    'Lumenhall',
  );
}

describe('McpServerForm: connector templates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(validateMcpServer).mockResolvedValue({
      ok: true,
      toolCount: 3,
      tools: [],
    });
    vi.mocked(connectMcpOauth).mockResolvedValue({
      accessToken: 'invented-access',
      clientId: 'users-own-client',
      needsReauth: false,
    });
  });

  it('is a labelled dialog that starts on a free address', () => {
    renderForm();

    expect(
      screen.getByRole('dialog', { name: 'Add MCP server' }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText('Connector type')).toHaveValue('');
    // The free-address fields are all reachable by their labels.
    expect(screen.getByLabelText(/^Name/)).toBeInTheDocument();
    expect(screen.getByLabelText(/^Server URL/)).toBeInTheDocument();
    expect(screen.getByLabelText('Authentication')).toBeInTheDocument();
  });

  it('still saves a free address with its url', async () => {
    const user = renderForm();

    await user.type(screen.getByLabelText(/^Name/), 'My server');
    await user.type(
      screen.getByLabelText(/^Server URL/),
      'https://mcp.partner.example/mcp',
    );
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    const sent = vi.mocked(validateMcpServer).mock.calls[0][0];
    expect(sent.url).toBe('https://mcp.partner.example/mcp');
    expect(sent).not.toHaveProperty('template');
    expect(onSave.mock.calls[0][0]).not.toHaveProperty('template');
  });

  it('swaps the address box for the template fields, with help tied to its input', async () => {
    const user = renderForm();
    await chooseLumenhall(user);

    expect(screen.queryByLabelText(/^Server URL/)).not.toBeInTheDocument();
    const workspace = screen.getByLabelText(/^Workspace host/);
    expect(workspace).toBeRequired();
    expect(workspace).toHaveAccessibleDescription(
      'The host of your workspace, without https://.',
    );
    // The name is prefilled from the template, and only its auth styles show.
    // (This template has several things to connect, so the name says which.)
    expect(screen.getByLabelText(/^Name/)).toHaveValue('Lumenhall Search');
    const authOptions = within(
      screen.getByLabelText('Authentication'),
    ).getAllByRole('option');
    expect(authOptions.map((option) => option.textContent)).toEqual([
      'Sign in with the provider (OAuth)',
      'Access token',
    ]);
  });

  it('labels a beta surface, shows its warning and asks for its extra fields', async () => {
    const user = renderForm();
    await chooseLumenhall(user);

    const surface = screen.getByLabelText('What to connect');
    expect(
      within(surface)
        .getAllByRole('option')
        .map((option) => option.textContent),
    ).toEqual(['Search', 'Notebook (Beta)']);
    expect(screen.queryByLabelText(/^Notebook ID/)).not.toBeInTheDocument();

    await user.selectOptions(surface, 'Notebook (Beta)');

    expect(screen.getByRole('status')).toHaveTextContent(
      'Notebook tools can change data in the workspace.',
    );
    expect(screen.getByLabelText(/^Notebook ID/)).toBeRequired();
    expect(screen.getByLabelText(/^Tenant number/)).not.toBeRequired();
  });

  it('can be completed with the keyboard alone, and sends the reference, not an address', async () => {
    const user = renderForm();

    // The dialog opens on its first field; then name, then the fields.
    expect(screen.getByLabelText('Connector type')).toHaveFocus();
    await user.selectOptions(
      screen.getByLabelText('Connector type'),
      'Lumenhall',
    );
    await user.tab();
    expect(screen.getByLabelText(/^Name/)).toHaveFocus();
    await user.tab();
    expect(screen.getByLabelText('What to connect')).toHaveFocus();
    await user.tab();
    expect(screen.getByLabelText(/^Workspace host/)).toHaveFocus();
    await user.keyboard('ACME.Lumenhall-Cloud.Example');
    await user.tab();
    expect(screen.getByLabelText('Authentication')).toHaveFocus();
    await user.selectOptions(
      screen.getByLabelText('Authentication'),
      'Access token',
    );
    await user.tab();
    expect(screen.getByLabelText(/^Access token/)).toHaveFocus();
    await user.keyboard('invented-token-value{Enter}');

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    const reference = {
      key: 'lumenhall',
      surface: 'search',
      fields: { workspace: WORKSPACE },
    };
    const sent = vi.mocked(validateMcpServer).mock.calls[0][0];
    expect(sent.template).toEqual(reference);
    expect(sent).not.toHaveProperty('url');
    expect(sent.authToken).toBe('invented-token-value');
    expect(onSave.mock.calls[0][0]).toMatchObject({
      name: 'Lumenhall Search',
      url: '',
      template: reference,
      authMode: 'bearer',
      authToken: 'invented-token-value',
    });
  });

  it('shows the address the values lead to once they are valid', async () => {
    const user = renderForm();
    await chooseLumenhall(user);

    expect(screen.queryByText(/^Connects to/)).not.toBeInTheDocument();
    await user.type(screen.getByLabelText(/^Workspace host/), WORKSPACE);

    expect(
      screen.getByText(`Connects to https://${WORKSPACE}/api/mcp/search`),
    ).toBeInTheDocument();
  });

  it('announces a missing required field and contacts nothing', async () => {
    const user = renderForm();
    await chooseLumenhall(user);
    await user.selectOptions(
      screen.getByLabelText('Authentication'),
      'Access token',
    );
    await user.type(screen.getByLabelText(/^Access token/), 'invented-token');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Workspace host is required');
    const workspace = screen.getByLabelText(/^Workspace host/);
    expect(workspace).toBeInvalid();
    expect(workspace).toHaveAccessibleDescription(
      expect.stringContaining('Workspace host is required'),
    );
    expect(validateMcpServer).not.toHaveBeenCalled();
    expect(onSave).not.toHaveBeenCalled();
  });

  it.each([
    'acme.lumenhall-cloud.example:8443',
    'user@acme.lumenhall-cloud.example',
    'https://user@acme.lumenhall-cloud.example/',
    'acme lumenhall-cloud.example',
  ])(
    'announces the malformed value %s and clears the error on edit',
    async (value) => {
      const user = renderForm();
      await chooseLumenhall(user);
      await user.selectOptions(
        screen.getByLabelText('Authentication'),
        'Access token',
      );
      await user.type(screen.getByLabelText(/^Access token/), 'invented-token');
      const workspace = screen.getByLabelText(/^Workspace host/);
      await user.type(workspace, value);
      await user.click(screen.getByRole('button', { name: 'Save' }));

      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Workspace host is not in the expected format',
      );
      expect(workspace).toBeInvalid();
      expect(validateMcpServer).not.toHaveBeenCalled();

      await user.type(workspace, 'x');
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(workspace).toBeValid();
    },
  );

  it.each([
    'evil-lumenhall-cloud.example',
    'evil.example-lumenhall-cloud.example',
  ])('announces that the lookalike host %s is not allowed', async (value) => {
    const user = renderForm();
    await chooseLumenhall(user);
    await user.selectOptions(
      screen.getByLabelText('Authentication'),
      'Access token',
    );
    await user.type(screen.getByLabelText(/^Access token/), 'invented-token');
    const workspace = screen.getByLabelText(/^Workspace host/);
    await user.type(workspace, value);
    await user.click(screen.getByRole('button', { name: 'Save' }));

    // Said on the field that names the host, with what is accepted.
    const message =
      'Workspace host must end in one of: lumenhall-cloud.example';
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(workspace).toBeInvalid();
    expect(workspace).toHaveAccessibleDescription(
      expect.stringContaining(message),
    );
    expect(workspace).toHaveFocus();
    expect(validateMcpServer).not.toHaveBeenCalled();
    expect(onSave).not.toHaveBeenCalled();

    // And it goes as soon as the person starts correcting the host.
    await user.type(workspace, 'x');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('says a host is not accepted when the person leaves the field, before Save', async () => {
    const user = renderForm();
    await chooseLumenhall(user);
    const workspace = screen.getByLabelText(/^Workspace host/);

    await user.type(workspace, 'acme.lumenhall.example');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await user.tab();

    expect(screen.getByRole('alert')).toHaveTextContent(
      'Workspace host must end in one of: lumenhall-cloud.example',
    );
    // The accepted host right next to it raises nothing.
    await user.clear(workspace);
    await user.type(workspace, WORKSPACE);
    await user.tab();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  describe('a pasted address', () => {
    it.each([
      `https://${WORKSPACE}`,
      `https://${WORKSPACE}/`,
      `${WORKSPACE}/browse?view=all`,
    ])(
      'is reduced to its host name on leaving the field: %s',
      async (pasted) => {
        const user = renderForm();
        await chooseLumenhall(user);
        const workspace = screen.getByLabelText(/^Workspace host/);

        await user.click(workspace);
        await user.paste(pasted);
        await user.tab();

        expect(workspace).toHaveValue(WORKSPACE);
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        expect(
          screen.getByText(`Connects to https://${WORKSPACE}/api/mcp/search`),
        ).toBeInTheDocument();
      },
    );

    it('fills the field that reads a query parameter, and is sent reduced when saved with Enter', async () => {
      const user = renderForm();
      await chooseLumenhall(user);
      await user.selectOptions(
        screen.getByLabelText('What to connect'),
        'Notebook (Beta)',
      );
      await user.selectOptions(
        screen.getByLabelText('Authentication'),
        'Access token',
      );
      await user.type(screen.getByLabelText(/^Access token/), 'invented-token');
      await user.type(screen.getByLabelText(/^Notebook ID/), 'nb_42');
      await user.click(screen.getByLabelText(/^Workspace host/));
      await user.paste(`https://${WORKSPACE}/?t=42`);
      // Enter submits without the field ever losing focus.
      await user.keyboard('{Enter}');

      await waitFor(() => expect(onSave).toHaveBeenCalled());
      expect(vi.mocked(validateMcpServer).mock.calls[0][0].template).toEqual({
        key: 'lumenhall',
        surface: 'notebook',
        fields: { workspace: WORKSPACE, notebook: 'nb_42', tenant: '42' },
      });
      expect(screen.getByLabelText(/^Tenant number/)).toHaveValue('42');
    });

    it('does not turn a host the template refuses into an accepted one', async () => {
      const user = renderForm();
      await chooseLumenhall(user);
      const workspace = screen.getByLabelText(/^Workspace host/);

      await user.click(workspace);
      await user.paste('https://attacker.example/acme.lumenhall-cloud.example');
      await user.tab();

      expect(workspace).toHaveValue('attacker.example');
      expect(screen.getByRole('alert')).toHaveTextContent(
        'Workspace host must end in one of: lumenhall-cloud.example',
      );
    });
  });

  describe('everything wrong is shown at once', () => {
    it('marks the name, the field and the token together, and moves focus to the first', async () => {
      const user = renderForm();
      await chooseLumenhall(user);
      await user.selectOptions(
        screen.getByLabelText('Authentication'),
        'Access token',
      );
      await user.clear(screen.getByLabelText(/^Name/));
      await user.click(screen.getByRole('button', { name: 'Save' }));

      const alerts = (await screen.findAllByRole('alert')).map(
        (alert) => alert.textContent,
      );
      expect(alerts).toEqual([
        'Name is required',
        'Workspace host is required',
        'A token is required',
      ]);
      expect(screen.getByLabelText(/^Name/)).toHaveFocus();
      expect(validateMcpServer).not.toHaveBeenCalled();
    });

    it('moves focus to the token box when that is the only thing wrong', async () => {
      const user = renderForm();
      await chooseLumenhall(user);
      await user.type(screen.getByLabelText(/^Workspace host/), WORKSPACE);
      await user.selectOptions(
        screen.getByLabelText('Authentication'),
        'Access token',
      );
      await user.click(screen.getByRole('button', { name: 'Save' }));

      const token = screen.getByLabelText(/^Access token/);
      expect(token).toBeInvalid();
      expect(token).toHaveFocus();
      expect(token).toHaveAccessibleDescription(
        expect.stringContaining('A token is required'),
      );
    });

    it('moves focus to the banner when the connection fails', async () => {
      vi.mocked(validateMcpServer).mockResolvedValue({
        ok: false,
        errorKind: 'network',
      } as Awaited<ReturnType<typeof validateMcpServer>>);
      const user = renderForm();
      await chooseLumenhall(user);
      await user.type(screen.getByLabelText(/^Workspace host/), WORKSPACE);
      await user.selectOptions(
        screen.getByLabelText('Authentication'),
        'Access token',
      );
      await user.type(screen.getByLabelText(/^Access token/), 'invented-token');
      await user.click(screen.getByRole('button', { name: 'Save' }));

      const banner = await screen.findByRole('alert');
      expect(banner).toHaveTextContent('Could not connect.');
      await waitFor(() => expect(banner).toHaveFocus());
    });
  });

  describe('the token', () => {
    it('is required for a template that does not offer "no authentication"', async () => {
      const user = renderForm();
      await chooseLumenhall(user);
      await user.type(screen.getByLabelText(/^Workspace host/), WORKSPACE);
      await user.selectOptions(
        screen.getByLabelText('Authentication'),
        'Access token',
      );

      const token = screen.getByLabelText(/^Access token/);
      expect(token).toBeRequired();
      expect(
        screen.queryByLabelText('Access token (optional)'),
      ).not.toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Save' }));

      expect(await screen.findByRole('alert')).toHaveTextContent(
        'A token is required',
      );
      // Nothing was sent without a credential.
      expect(validateMcpServer).not.toHaveBeenCalled();
      expect(onSave).not.toHaveBeenCalled();
    });

    it('stays optional for a free address, which may need none', async () => {
      const user = renderForm();
      await user.type(screen.getByLabelText(/^Name/), 'Partner tools');
      await user.type(
        screen.getByLabelText(/^Server URL/),
        'https://mcp.partner.example/mcp',
      );
      await user.selectOptions(
        screen.getByLabelText('Authentication'),
        'Access token',
      );
      expect(
        screen.getByLabelText('Access token (optional)'),
      ).not.toBeRequired();
      await user.click(screen.getByRole('button', { name: 'Save' }));

      await waitFor(() => expect(onSave).toHaveBeenCalled());
      expect(onSave.mock.calls[0][0].authMode).toBe('none');
    });

    it('links to where a token is created, for the host typed', async () => {
      const user = renderForm();
      await chooseLumenhall(user);
      await user.selectOptions(
        screen.getByLabelText('Authentication'),
        'Access token',
      );
      const link = screen.getByRole('link', { name: 'Create a token' });
      expect(link).toHaveAttribute(
        'href',
        'https://docs.lumenhall-cloud.example/tokens',
      );
      expect(link).toHaveAttribute('rel', 'noopener noreferrer');

      await user.type(
        screen.getByLabelText(/^Workspace host/),
        'acme.east.lumenhall-cloud.example',
      );
      expect(
        screen.getByRole('link', { name: 'Create a token' }),
      ).toHaveAttribute(
        'href',
        'https://docs.lumenhall-cloud.example/east/tokens',
      );
    });
  });

  describe('what the form says about the chosen surface', () => {
    it('offers a name that follows the choice until the person types their own', async () => {
      const user = renderForm();
      await chooseLumenhall(user);
      const name = screen.getByLabelText(/^Name/);
      expect(name).toHaveValue('Lumenhall Search');

      await user.selectOptions(
        screen.getByLabelText('What to connect'),
        'Notebook (Beta)',
      );
      expect(name).toHaveValue('Lumenhall Notebook');

      await user.clear(name);
      await user.type(name, 'Team notebook');
      await user.selectOptions(
        screen.getByLabelText('What to connect'),
        'Search',
      );
      expect(name).toHaveValue('Team notebook');
    });

    it('lists access scopes only while sign-in is the chosen authentication', async () => {
      const user = renderForm();
      await chooseLumenhall(user);
      expect(
        screen.getByText('Access scopes this option needs: search.read'),
      ).toBeInTheDocument();

      await user.selectOptions(
        screen.getByLabelText('Authentication'),
        'Access token',
      );
      expect(
        screen.queryByText(/^Access scopes this option needs/),
      ).not.toBeInTheDocument();
    });

    it('announces a warning through a region that was already there, and ties it to the choice', async () => {
      const user = renderForm();
      await chooseLumenhall(user);
      // Mounted, and empty, before any warning exists.
      const region = screen.getByRole('status');
      expect(region).toBeEmptyDOMElement();

      const surface = screen.getByLabelText('What to connect');
      await user.selectOptions(surface, 'Notebook (Beta)');

      expect(screen.getByRole('status')).toBe(region);
      expect(region).toHaveTextContent(
        'Notebook tools can change data in the workspace.',
      );
      expect(surface).toHaveAccessibleDescription(
        expect.stringContaining(
          'Notebook tools can change data in the workspace.',
        ),
      );
    });

    it('points to the dedicated choice when a free path is its address', async () => {
      const user = renderForm();
      await user.selectOptions(
        screen.getByLabelText('Connector type'),
        'Lumenhall Regional',
      );
      await user.selectOptions(
        screen.getByLabelText('What to connect'),
        'Hosted app',
      );
      await user.type(screen.getByLabelText(/^Tenant name/), 'acme');
      const path = screen.getByLabelText(/^App path/);
      await user.type(path, 'mcp');
      await user.click(screen.getByRole('button', { name: 'Save & sign in' }));

      expect(await screen.findByRole('alert')).toHaveTextContent(
        'App path is the address of “Tenant tools (Preview)”. Choose that under “What to connect” instead.',
      );
      expect(path).toHaveFocus();
      expect(connectMcpOauth).not.toHaveBeenCalled();
    });
  });

  describe('sign-in', () => {
    async function fillForSignIn(
      user: ReturnType<typeof userEvent.setup>,
    ): Promise<void> {
      await chooseLumenhall(user);
      await user.type(screen.getByLabelText(/^Workspace host/), WORKSPACE);
    }

    it('says a client id is needed and opens nothing when the deployment has no app', async () => {
      const user = renderForm({ isOauthAppAvailable: () => false });
      await fillForSignIn(user);

      // The hint under the sign-in choice already says why.
      expect(
        screen.getByText(/does not register apps automatically/),
      ).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Save & sign in' }));

      expect(await screen.findByRole('alert')).toHaveTextContent(
        CLIENT_ID_REQUIRED,
      );
      expect(connectMcpOauth).not.toHaveBeenCalled();
      expect(onSave).not.toHaveBeenCalled();
    });

    it('starts sign-in when the deployment has an app, sending only the reference', async () => {
      const user = renderForm({ isOauthAppAvailable: () => true });
      await fillForSignIn(user);
      await user.click(screen.getByRole('button', { name: 'Save & sign in' }));

      await waitFor(() => expect(onSave).toHaveBeenCalled());
      const [entry, clientId] = vi.mocked(connectMcpOauth).mock.calls[0];
      expect(entry).toEqual({
        id: expect.any(String),
        name: 'Lumenhall Search',
        template: {
          key: 'lumenhall',
          surface: 'search',
          fields: { workspace: WORKSPACE },
        },
      });
      expect(clientId).toBeUndefined();
      expect(onSave.mock.calls[0][0]).toMatchObject({
        url: '',
        authMode: 'oauth',
        template: { key: 'lumenhall', surface: 'search' },
      });
    });

    it('starts sign-in with the user own client id when the deployment has no app', async () => {
      const user = renderForm({ isOauthAppAvailable: () => false });
      await fillForSignIn(user);
      await user.type(screen.getByLabelText('Client ID'), 'users-own-client');
      await user.click(screen.getByRole('button', { name: 'Save & sign in' }));

      await waitFor(() => expect(onSave).toHaveBeenCalled());
      expect(vi.mocked(connectMcpOauth).mock.calls[0][1]).toBe(
        'users-own-client',
      );
      expect(onSave.mock.calls[0][0].oauthApp).toEqual({
        clientId: 'users-own-client',
      });
    });

    it('shows the server reason when the server is the one to refuse', async () => {
      // Availability unknown (the form fails open): the server decides.
      vi.mocked(connectMcpOauth).mockRejectedValue(
        new Error('oauth_client_id_required'),
      );
      const user = renderForm();
      await fillForSignIn(user);
      await user.click(screen.getByRole('button', { name: 'Save & sign in' }));

      expect(await screen.findByRole('alert')).toHaveTextContent(
        CLIENT_ID_REQUIRED,
      );
      expect(onSave).not.toHaveBeenCalled();
    });
  });

  it('reopens a saved template instance on its fields, with no type choice', () => {
    renderForm({
      existingServer: {
        id: 'lumen1',
        name: 'Team notebook',
        url: '',
        template: {
          key: 'lumenhall',
          surface: 'notebook',
          fields: { workspace: WORKSPACE, notebook: 'nb_42' },
        },
        authMode: 'bearer',
        authToken: 'invented-token-value',
        enabled: true,
        createdAt: '2026-12-01T00:00:00.000Z',
      },
    });

    expect(
      screen.getByRole('dialog', { name: 'Edit MCP server' }),
    ).toBeInTheDocument();
    expect(screen.queryByLabelText('Connector type')).not.toBeInTheDocument();
    expect(screen.getByLabelText('What to connect')).toHaveValue('notebook');
    expect(screen.getByLabelText(/^Workspace host/)).toHaveValue(WORKSPACE);
    expect(screen.getByLabelText(/^Notebook ID/)).toHaveValue('nb_42');
    // The stored token is never echoed back into the field.
    const token = screen.getByLabelText(/^Access token/);
    expect(token).toHaveValue('');
    // It is kept for the unchanged workspace, so the box may stay blank.
    expect(token).not.toBeRequired();
    expect(token).toHaveAttribute(
      'placeholder',
      'Leave blank to keep the current token',
    );
  });

  describe('a saved credential stays with its host', () => {
    const SAVED_TOKEN = 'invented-saved-token';
    const savedInstance: McpServerConfig = {
      id: 'lumen1',
      name: 'Team search',
      url: '',
      template: {
        key: 'lumenhall',
        surface: 'search',
        fields: { workspace: WORKSPACE },
      },
      authMode: 'bearer',
      authToken: SAVED_TOKEN,
      enabled: true,
      createdAt: '2026-12-01T00:00:00.000Z',
    };
    const savedFreeUrl: McpServerConfig = {
      id: 'free1',
      name: 'Partner tools',
      url: 'https://mcp.partner.example/mcp',
      authMode: 'bearer',
      authToken: SAVED_TOKEN,
      enabled: true,
      createdAt: '2026-12-01T00:00:00.000Z',
    };
    const everythingSent = (): string =>
      JSON.stringify([
        vi.mocked(validateMcpServer).mock.calls,
        vi.mocked(connectMcpOauth).mock.calls,
        onSave.mock.calls,
      ]);

    it('keeps the token when the instance is saved on the same host', async () => {
      const user = renderForm({ existingServer: savedInstance });
      await user.click(screen.getByRole('button', { name: 'Save' }));

      await waitFor(() => expect(onSave).toHaveBeenCalled());
      expect(vi.mocked(validateMcpServer).mock.calls[0][0].authToken).toBe(
        SAVED_TOKEN,
      );
    });

    it('keeps it when only what is connected changes, on the same host', async () => {
      const user = renderForm({ existingServer: savedInstance });
      await user.selectOptions(
        screen.getByLabelText('What to connect'),
        'Notebook (Beta)',
      );
      await user.type(screen.getByLabelText(/^Notebook ID/), 'nb_42');
      await user.click(screen.getByRole('button', { name: 'Save' }));

      await waitFor(() => expect(onSave).toHaveBeenCalled());
      expect(vi.mocked(validateMcpServer).mock.calls[0][0].authToken).toBe(
        SAVED_TOKEN,
      );
    });

    it('sends no token when the workspace host changed and the box is blank', async () => {
      const user = renderForm({ existingServer: savedInstance });
      const workspace = screen.getByLabelText(/^Workspace host/);
      await user.clear(workspace);
      await user.type(workspace, 'other.lumenhall-cloud.example');

      const token = screen.getByLabelText(/^Access token/);
      expect(token).not.toHaveAttribute(
        'placeholder',
        'Leave blank to keep the current token',
      );
      expect(token).toBeRequired();
      expect(token).toHaveAccessibleDescription(
        expect.stringContaining(
          'The saved token belongs to the previous address',
        ),
      );
      await user.click(screen.getByRole('button', { name: 'Save' }));

      expect(await screen.findByRole('alert')).toHaveTextContent(
        'A token is required',
      );
      expect(validateMcpServer).not.toHaveBeenCalled();
      expect(onSave).not.toHaveBeenCalled();
      expect(everythingSent()).not.toContain(SAVED_TOKEN);
    });

    it('uses a token entered for the new host, and only that one', async () => {
      const user = renderForm({ existingServer: savedInstance });
      const workspace = screen.getByLabelText(/^Workspace host/);
      await user.clear(workspace);
      await user.type(workspace, 'other.lumenhall-cloud.example');
      await user.type(
        screen.getByLabelText(/^Access token/),
        'invented-new-token',
      );
      await user.click(screen.getByRole('button', { name: 'Save' }));

      await waitFor(() => expect(onSave).toHaveBeenCalled());
      expect(onSave.mock.calls[0][0].authToken).toBe('invented-new-token');
      expect(everythingSent()).not.toContain(SAVED_TOKEN);
    });

    it('sends no token when a free address moves to another host', async () => {
      const user = renderForm({ existingServer: savedFreeUrl });
      const url = screen.getByLabelText(/^Server URL/);
      await user.clear(url);
      await user.type(url, 'https://other.example/mcp');
      await user.click(screen.getByRole('button', { name: 'Save' }));

      await waitFor(() => expect(onSave).toHaveBeenCalled());
      expect(vi.mocked(validateMcpServer).mock.calls[0][0]).not.toHaveProperty(
        'authToken',
      );
      expect(onSave.mock.calls[0][0]).toMatchObject({
        url: 'https://other.example/mcp',
        authMode: 'none',
      });
      expect(everythingSent()).not.toContain(SAVED_TOKEN);
    });

    it('keeps the token of a free address whose path changed on the same host', async () => {
      const user = renderForm({ existingServer: savedFreeUrl });
      const url = screen.getByLabelText(/^Server URL/);
      await user.clear(url);
      await user.type(url, 'https://mcp.partner.example/v2/mcp');
      await user.click(screen.getByRole('button', { name: 'Save' }));

      await waitFor(() => expect(onSave).toHaveBeenCalled());
      expect(vi.mocked(validateMcpServer).mock.calls[0][0].authToken).toBe(
        SAVED_TOKEN,
      );
    });

    it('sends no token when the template of a saved instance is no longer offered', async () => {
      // The form then reopens as a free address with the token still held.
      const user = renderForm({
        existingServer: {
          ...savedInstance,
          template: {
            key: 'withdrawn-template',
            surface: 'search',
            fields: { workspace: WORKSPACE },
          },
        },
      });
      await user.type(
        screen.getByLabelText(/^Server URL/),
        'https://other.example/mcp',
      );
      await user.click(screen.getByRole('button', { name: 'Save' }));

      await waitFor(() => expect(onSave).toHaveBeenCalled());
      expect(everythingSent()).not.toContain(SAVED_TOKEN);
    });

    it('does not reuse a saved OAuth client or its secret on another host', async () => {
      const user = renderForm({
        isOauthAppAvailable: () => true,
        existingServer: {
          ...savedInstance,
          authMode: 'oauth',
          authToken: undefined,
          oauth: {
            accessToken: 'invented-old-access',
            clientId: 'invented-saved-client',
            clientSecret: 'invented-saved-secret',
            needsReauth: false,
          },
        },
      });
      const workspace = screen.getByLabelText(/^Workspace host/);
      await user.clear(workspace);
      await user.type(workspace, 'other.lumenhall-cloud.example');
      await user.click(screen.getByRole('button', { name: 'Save & sign in' }));

      await waitFor(() => expect(connectMcpOauth).toHaveBeenCalled());
      const [, clientId, clientSecret] =
        vi.mocked(connectMcpOauth).mock.calls[0];
      expect(clientId).toBeUndefined();
      expect(clientSecret).toBeUndefined();
    });

    it('does reuse them while the host is the same', async () => {
      const user = renderForm({
        isOauthAppAvailable: () => true,
        existingServer: {
          ...savedInstance,
          authMode: 'oauth',
          authToken: undefined,
          oauth: {
            accessToken: 'invented-old-access',
            clientId: 'invented-saved-client',
            clientSecret: 'invented-saved-secret',
            needsReauth: false,
          },
        },
      });
      await user.click(screen.getByRole('button', { name: 'Save & sign in' }));

      await waitFor(() => expect(connectMcpOauth).toHaveBeenCalled());
      const [, clientId, clientSecret] =
        vi.mocked(connectMcpOauth).mock.calls[0];
      expect(clientId).toBe('invented-saved-client');
      expect(clientSecret).toBe('invented-saved-secret');
    });
  });

  describe('as a dialog', () => {
    /** Renders the form the way the settings page does: from a button. */
    function OpenedFromButton(): React.ReactElement {
      const [isOpen, setIsOpen] = React.useState(false);
      return (
        <>
          <button type="button" onClick={() => setIsOpen(true)}>
            Add MCP server
          </button>
          <button type="button">Elsewhere on the page</button>
          {isOpen && (
            <McpServerForm onSave={onSave} onClose={() => setIsOpen(false)} />
          )}
        </>
      );
    }

    it('carries the dialog role on a wrapper, not on the form element', () => {
      renderForm();
      const dialog = screen.getByRole('dialog', { name: 'Add MCP server' });
      expect(dialog.tagName).toBe('DIV');
      expect(dialog).toHaveAttribute('aria-modal', 'true');
      expect(dialog.querySelector('form')).not.toHaveAttribute('role');
    });

    it('takes focus when it opens and gives it back to the opener on Escape', async () => {
      const user = userEvent.setup();
      render(<OpenedFromButton />);
      const opener = screen.getByRole('button', { name: 'Add MCP server' });
      await user.click(opener);

      expect(screen.getByLabelText('Connector type')).toHaveFocus();
      await user.keyboard('{Escape}');

      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(opener).toHaveFocus();
    });

    it('keeps Tab inside the dialog in both directions', async () => {
      const user = userEvent.setup();
      render(<OpenedFromButton />);
      await user.click(screen.getByRole('button', { name: 'Add MCP server' }));
      const dialog = screen.getByRole('dialog');
      const save = within(dialog).getByRole('button', { name: 'Save' });
      const close = within(dialog).getByRole('button', { name: 'Close' });

      save.focus();
      await user.tab();
      expect(close).toHaveFocus();
      await user.tab({ shift: true });
      expect(save).toHaveFocus();
      expect(
        screen.getByRole('button', { name: 'Elsewhere on the page' }),
      ).not.toHaveFocus();
    });

    it('closes on Escape', async () => {
      const user = renderForm();
      await user.click(screen.getByLabelText(/^Name/));
      await user.keyboard('{Escape}');

      expect(onClose).toHaveBeenCalledTimes(1);
    });

    // The settings dialog closes on a press outside its own element unless
    // the target sits in a subtree carrying this mark (SettingDialog.tsx).
    // The form is portaled to the body, so without the mark a mouse press on
    // Save closed Settings and the form with it.
    it('is marked as a child of the settings dialog, backdrop included', () => {
      renderForm();

      const dialog = screen.getByRole('dialog');
      expect(dialog.closest('[data-settings-portal]')).not.toBeNull();
      expect(dialog.parentElement).toHaveAttribute('data-settings-portal');
    });
  });
});
