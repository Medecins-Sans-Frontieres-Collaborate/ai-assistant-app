import { z } from 'zod';

/**
 * Wire shape of a template instance reference (`McpTemplateReference` in
 * types/mcp.ts), shared by every route that accepts an MCP server entry so
 * the bounds cannot drift between them.
 *
 * This only bounds the payload. Whether the keys exist and the values are
 * acceptable is decided by the template itself, server-side, in
 * `resolveTemplateInstance` (config/mcpCatalog.ts).
 */

/** Template, surface and field keys: the same alphabet as server ids. */
const TEMPLATE_KEY_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
/** Longest field value accepted on the wire (a hostname is at most 253). */
const MAX_TEMPLATE_FIELD_VALUE_LENGTH = 512;
/** Most field values one reference may carry. */
const MAX_TEMPLATE_FIELDS = 16;

export const mcpTemplateReferenceSchema = z
  .object({
    key: z.string().regex(TEMPLATE_KEY_PATTERN),
    surface: z.string().regex(TEMPLATE_KEY_PATTERN),
    fields: z
      .record(
        z.string().regex(TEMPLATE_KEY_PATTERN),
        z.string().max(MAX_TEMPLATE_FIELD_VALUE_LENGTH),
      )
      .refine((fields) => Object.keys(fields).length <= MAX_TEMPLATE_FIELDS, {
        message: 'Too many template fields',
      }),
  })
  .strict();
