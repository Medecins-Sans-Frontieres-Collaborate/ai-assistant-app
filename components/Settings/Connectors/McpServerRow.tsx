'use client';

import { IconPencil, IconPlugConnected, IconTrash } from '@tabler/icons-react';
import { FC } from 'react';

import { useTranslations } from 'next-intl';

import { useMcpTools } from '@/client/hooks/settings/useMcpTools';

import { expandConnectorTemplate } from '@/lib/utils/shared/mcp/connectorTemplate';

import { useTemplateText } from './ConnectorTemplateFields';
import { ToolCountDisclosure } from './ToolCountDisclosure';

import {
  McpServerConfig,
  useSettingsStore,
} from '@/client/stores/settingsStore';
import { getConnectorTemplate } from '@/config/mcpConnectorPresets';

interface McpServerRowProps {
  server: McpServerConfig;
  onEdit: (server: McpServerConfig) => void;
  onDelete: (id: string) => void;
}

/**
 * One user-added MCP server in the Connectors list: a free https address or
 * a template instance. A template instance stores no URL, so the address
 * shown is expanded here from its template, exactly as the server does, a
 * surface that is not generally available carries its maturity label, and
 * the template's line about where results go is repeated under the address.
 * An instance of a template with several surfaces also says which one it
 * is, so two instances on one workspace are told apart by more than a path.
 * The edit and disconnect buttons name the server they act on.
 */
export const McpServerRow: FC<McpServerRowProps> = ({
  server,
  onEdit,
  onDelete,
}) => {
  const t = useTranslations('connectors');
  const templateText = useTemplateText();
  const updateMcpServer = useSettingsStore((s) => s.updateMcpServer);
  const { tools, isLoadingTools } = useMcpTools(server);

  const template = server.template
    ? getConnectorTemplate(server.template.key)
    : undefined;
  const expansion =
    template && server.template
      ? expandConnectorTemplate(template, {
          surfaceKey: server.template.surface,
          fieldValues: server.template.fields,
          audience: 'individual',
        })
      : null;
  const address = expansion?.ok ? expansion.url : server.url;
  const maturity = expansion?.ok ? expansion.surface.maturity : 'ga';
  // What kind of instance this is: only worth a line when the template has
  // more than one thing to connect.
  const kind =
    template && expansion?.ok && template.surfaces.length > 1
      ? t('templateRowKind', {
          template: template.label,
          surface: templateText(expansion.surface.label),
        })
      : null;

  return (
    <div className="flex items-start gap-3 rounded-lg border border-gray-200 dark:border-gray-700 p-4">
      <IconPlugConnected
        size={24}
        className="mt-0.5 shrink-0 text-black dark:text-white"
      />
      <div className="min-w-0 flex-1">
        <span className="font-medium text-black dark:text-white">
          {server.name}
        </span>
        {maturity !== 'ga' && (
          <span className="ml-2 rounded-full border border-amber-300 dark:border-amber-700 px-2 py-0.5 text-xs font-medium text-amber-800 dark:text-amber-300">
            {t(`templateMaturity.${maturity}`)}
          </span>
        )}
        {kind && (
          <p className="mt-0.5 text-xs text-gray-700 dark:text-gray-300">
            {kind}
          </p>
        )}
        <p className="mt-0.5 break-all text-xs text-gray-500 dark:text-gray-400">
          {address}
        </p>
        {template?.dataNotice && (
          <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
            {templateText(template.dataNotice)}
          </p>
        )}
        <div className="mt-2 flex flex-wrap items-center gap-4">
          {!isLoadingTools && (
            <ToolCountDisclosure serverLabel={server.name} tools={tools} />
          )}
          <label className="flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              className="h-4 w-4 accent-gray-600 dark:accent-gray-400"
              checked={server.enabled}
              onChange={(e) =>
                updateMcpServer(server.id, { enabled: e.target.checked })
              }
            />
            <span className="text-sm text-black dark:text-gray-200">
              {t('enableServer')}
            </span>
          </label>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <button
          type="button"
          onClick={() => onEdit(server)}
          aria-label={t('editServerNamed', { name: server.name })}
          className="rounded-lg p-1.5 text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800"
        >
          <IconPencil size={16} />
        </button>
        <button
          type="button"
          onClick={() => onDelete(server.id)}
          aria-label={t('disconnectNamed', { name: server.name })}
          className="rounded-lg p-1.5 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20"
        >
          <IconTrash size={16} />
        </button>
      </div>
    </div>
  );
};
