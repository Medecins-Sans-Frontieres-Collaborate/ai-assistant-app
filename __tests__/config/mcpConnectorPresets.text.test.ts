import {
  MCP_CONNECTOR_TEMPLATES,
  McpTemplateText,
} from '@/config/mcpConnectorPresets';
import englishMessages from '@/messages/en.json';
import { describe, expect, it } from 'vitest';

/** One sentence a template shows to a person, with where it was declared. */
interface DeclaredText {
  where: string;
  text: McpTemplateText;
}

/** Characters that copy in this app does not use. */
const EM_DASH = '—';

/**
 * Collects every sentence of a shipped template: its description, setup
 * text, notes and notices, and the help, warning and acknowledgement of its
 * surfaces, and the help of its fields. Labels are left out: a label may be a product name,
 * which is the same in every language.
 */
function sentencesOfShippedTemplates(): DeclaredText[] {
  const sentences: DeclaredText[] = [];
  const add = (where: string, text: McpTemplateText | undefined): void => {
    if (text !== undefined) sentences.push({ where, text });
  };
  for (const template of MCP_CONNECTOR_TEMPLATES) {
    add(`${template.key}.description`, template.description);
    add(`${template.key}.setupHint`, template.setupHint);
    add(`${template.key}.dataNotice`, template.dataNotice);
    add(`${template.key}.bearerNote`, template.bearerNote);
    template.notes?.forEach((note, index) =>
      add(`${template.key}.notes[${index}]`, note),
    );
    for (const field of template.fields) {
      add(`${template.key}.${field.key}.help`, field.help);
    }
    for (const surface of template.surfaces) {
      const at = `${template.key}.${surface.key}`;
      add(`${at}.help`, surface.help);
      add(`${at}.warning`, surface.warning);
      add(`${at}.acknowledgement`, surface.acknowledgement);
    }
  }
  return sentences;
}

/** Reads a dotted key out of the English messages, or undefined. */
function englishMessage(messageKey: string): unknown {
  return messageKey
    .split('.')
    .reduce<unknown>(
      (node, part) =>
        node !== null && typeof node === 'object'
          ? (node as Record<string, unknown>)[part]
          : undefined,
      englishMessages,
    );
}

describe('the text of shipped connector templates', () => {
  const sentences = sentencesOfShippedTemplates();

  it('covers every shipped template, NetSuite and Matomo included', () => {
    const keys = MCP_CONNECTOR_TEMPLATES.map((template) => template.key);
    expect(keys).toEqual(expect.arrayContaining(['netsuite', 'matomo']));
    for (const key of keys) {
      expect(sentences.map((sentence) => sentence.where)).toEqual(
        expect.arrayContaining([`${key}.description`, `${key}.setupHint`]),
      );
    }
  });

  it('declares every sentence as a message key, never as literal English', () => {
    const literal = sentences
      .filter((sentence) => typeof sentence.text === 'string')
      .map((sentence) => sentence.where);
    expect(literal).toEqual([]);
  });

  it('resolves every key to English text without an em dash', () => {
    const problems: string[] = [];
    for (const { where, text } of sentences) {
      if (typeof text === 'string') continue;
      const message = englishMessage(text.messageKey);
      if (typeof message !== 'string' || message.trim() === '') {
        problems.push(
          `${where}: ${text.messageKey} is not in messages/en.json`,
        );
      } else if (message.includes(EM_DASH)) {
        problems.push(`${where}: ${text.messageKey} holds an em dash`);
      }
    }
    expect(problems).toEqual([]);
  });
});
