import { McpServerRequestEntry } from '@/types/mcp';

/** The parts of a stored server that say WHERE it is. */
export type McpServerLocatorSource = Pick<
  McpServerRequestEntry,
  'catalogKey' | 'connectorId' | 'template' | 'url'
>;

/**
 * The single "where is this server" part of a request entry, in the server's
 * own order of precedence: a catalog key, then an admin connector id, then a
 * template reference, then a free URL.
 *
 * Exactly one locator is ever sent. A URL in particular is only sent for a
 * free-URL server: for the other three the server derives the address itself
 * and would ignore one, so leaving it out keeps the spoof-proofing visible
 * at every call site.
 *
 * @param server - A stored server config (or any object with its locators).
 * @returns An object to spread into the request entry.
 */
export function mcpServerLocator(
  server: McpServerLocatorSource,
): McpServerLocatorSource {
  if (server.catalogKey) return { catalogKey: server.catalogKey };
  if (server.connectorId) return { connectorId: server.connectorId };
  if (server.template) return { template: server.template };
  return { url: server.url || undefined };
}
