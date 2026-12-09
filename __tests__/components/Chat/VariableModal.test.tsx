import React from 'react';

import { Prompt } from '@/types/prompt';

import { VariableModal } from '@/components/Chat/ChatInput/VariableModal';

import { fireEvent, render, screen, within } from '@/__tests__/testUtils';
import '@testing-library/jest-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The form a prompt's variables are filled in with before it goes into the
 * message box: fields named in words with the sentence each sits in, a
 * live preview, defaults left empty, and keys to move and insert.
 */
describe('VariableModal', () => {
  const onSubmit = vi.fn();
  const onClose = vi.fn();
  const model = {
    id: 'gpt-4.1' as const,
    name: 'GPT-4.1',
    maxLength: 128000,
    tokenLimit: 128000,
  };
  const FORMULA: Prompt = {
    id: 'formula',
    name: 'Explain a formula',
    description: 'Explains a formula step by step for a chosen audience',
    content:
      'Explain the formula {{formula}} step by step for {{audience:a non-specialist}}.\n\n' +
      'Define every symbol and work one example using {{example_values:realistic values}}.',
    model,
    folderId: null,
  };

  const open = (prompt: Prompt = FORMULA) =>
    render(
      <VariableModal prompt={prompt} onSubmit={onSubmit} onClose={onClose} />,
    );
  const field = (label: RegExp) => screen.getByLabelText(label);
  const preview = () => screen.getByRole('region', { name: 'Message preview' });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('is a dialog named after the prompt, with its description', () => {
    open();
    const dialog = screen.getByRole('dialog', { name: 'Explain a formula' });
    expect(dialog).toHaveTextContent(
      'Explains a formula step by step for a chosen audience',
    );
  });

  it('names each field in words and marks only the optional ones', () => {
    open();
    expect(field(/^Formula$/)).toBeInTheDocument();
    expect(field(/^Audience \(optional\)$/)).toBeInTheDocument();
    expect(field(/^Example values \(optional\)$/)).toBeInTheDocument();
  });

  it('describes each field with the sentence it sits in', () => {
    open();
    expect(field(/^Formula$/)).toHaveAccessibleDescription(
      'Explain the formula [Formula] step by step for [Audience].',
    );
    // The default is said once: the sentence names the variable instead.
    expect(field(/^Example values/)).toHaveAccessibleDescription(
      'Default: realistic values Define every symbol and work one example using [Example values].',
    );
  });

  // The sentence describes the prompt; what is typed shows in the preview.
  it('keeps every sentence as it is while values are typed', () => {
    open({
      ...FORMULA,
      content: 'Translate {{text}} from {{source}} to {{target}}.',
    });
    const sentence = 'Translate [Text] from [Source] to [Target].';
    const described = () =>
      ['Text', 'Source', 'Target'].map((name) =>
        field(new RegExp(`^${name}$`)).getAttribute('aria-describedby'),
      );
    const before = described();
    fireEvent.change(field(/^Text$/), {
      target: { value: 'a long passage of text '.repeat(6) },
    });
    expect(described()).toEqual(before);
    ['Text', 'Source', 'Target'].forEach((name) =>
      expect(field(new RegExp(`^${name}$`))).toHaveAccessibleDescription(
        sentence,
      ),
    );
  });

  it('asks for a variable written with a colon but no default', () => {
    open({ ...FORMULA, content: 'We meet at {{time:}} in the main office.' });
    expect(field(/^Time$/)).toBeInTheDocument();
    expect(screen.queryByText('(optional)')).toBeNull();
    fireEvent.click(
      screen.getByRole('button', { name: 'Insert into message' }),
    );
    expect(onSubmit).not.toHaveBeenCalled();
    // The message about it comes first in what is read out for the field.
    expect(field(/^Time$/)).toHaveAccessibleDescription(
      'Fill this in to use the prompt. We meet at [Time] in the main office.',
    );
  });

  // What an author writes after the colon is where they say what to enter.
  it('shows what the author wrote for a variable in full, under its name', () => {
    const hint =
      'who will read this, for example nurses new to the ward or the coordination team in the capital';
    open({
      ...FORMULA,
      content: `Write the summary for {{audience:${hint}}}.`,
    });
    const audience = field(/^Audience \(optional\)$/);
    const line = screen.getByText('Default:').parentElement!;
    expect(line).toHaveTextContent(`Default: ${hint}`);
    expect(audience.parentElement).toContainElement(line);
    expect(audience).toHaveAccessibleDescription(
      new RegExp(`^Default: ${hint} Write the summary for`),
    );
    // Once, readable: not also squeezed into the one-line field.
    expect(audience).not.toHaveAttribute('placeholder');
  });

  // Authors write names with spaces, and names that end like another's parts.
  it('keeps each field tied to its own lines whatever the variables are called', () => {
    open({
      ...FORMULA,
      content:
        'Write the report for {{project name:the official name}} and send the report to {{project name-default}}.',
    });
    expect(field(/^Project name \(optional\)$/)).toHaveAccessibleDescription(
      /^Default: the official name Write the report for \[Project name\] and send/,
    );
    expect(field(/^Project name default$/)).toHaveAccessibleDescription(
      /send the report to \[Project name default\]\.$/,
    );
    const ids = [...screen.getByRole('dialog').querySelectorAll('[id]')].map(
      (element) => element.id,
    );
    expect(new Set(ids).size).toBe(ids.length);
    ids.forEach((id) => expect(id).not.toMatch(/\s/));
  });

  it('shows no default line for a variable without one', () => {
    open();
    expect(screen.getAllByText('Default:')).toHaveLength(2);
    expect(field(/^Formula$/).parentElement).not.toHaveTextContent('Default:');
  });

  // A prompt laid out as a form gives each variable a "sentence" that only
  // repeats its name. One word more than the name is enough to show it.
  it('leaves out a sentence that only repeats the name of the variable', () => {
    open({
      ...FORMULA,
      content:
        '- **Audience**: {{audience:who will read it}}\nKeep it under {{limit}} words.\nTopic: {{topic}}\nMain topic: {{subject}}',
    });
    expect(field(/^Subject$/)).toHaveAccessibleDescription(
      'Main topic: [Subject]',
    );
    const audience = field(/^Audience/);
    expect(audience).toHaveAccessibleDescription('Default: who will read it');
    expect(audience.parentElement!.querySelector('[data-variable]')).toBeNull();
    expect(field(/^Limit$/)).toHaveAccessibleDescription(
      'Keep it under [Limit] words.',
    );
    const topic = field(/^Topic$/);
    expect(topic).not.toHaveAttribute('aria-describedby');
    // With no sentence to take a direction from, the whole prompt's is used.
    expect(topic.parentElement).toHaveAttribute('dir', 'ltr');
    expect(field(/^Limit$/).parentElement).toHaveAttribute('dir', 'auto');
    // The message preview still shows the whole prompt.
    expect(preview()).toHaveTextContent('- **Audience**: who will read it');
  });

  it('starts in the first field', () => {
    open();
    expect(document.activeElement).toBe(field(/^Formula$/));
  });

  it('previews the message as it is typed', () => {
    open();
    expect(preview()).toHaveTextContent(
      'Explain the formula [Formula] step by step for a non-specialist.',
    );
    fireEvent.change(field(/^Formula$/), { target: { value: 'E = mc^2' } });
    expect(preview()).toHaveTextContent(
      'Explain the formula E = mc^2 step by step for a non-specialist.',
    );
  });

  it('points at a missing value instead of inserting', () => {
    open();
    fireEvent.click(
      screen.getByRole('button', { name: 'Insert into message' }),
    );
    expect(onSubmit).not.toHaveBeenCalled();
    const formula = field(/^Formula$/);
    expect(formula).toHaveAttribute('aria-invalid', 'true');
    expect(formula).toHaveAccessibleDescription(
      expect.stringContaining('Fill this in to use the prompt.'),
    );
    expect(document.activeElement).toBe(formula);
    // Typing clears the warning.
    fireEvent.change(formula, { target: { value: 'x' } });
    expect(formula).not.toHaveAttribute('aria-invalid');
  });

  it('inserts with defaults standing in for empty fields', () => {
    open();
    fireEvent.change(field(/^Formula$/), { target: { value: 'E = mc^2' } });
    fireEvent.change(field(/^Audience/), { target: { value: 'nurses' } });
    fireEvent.click(
      screen.getByRole('button', { name: 'Insert into message' }),
    );
    expect(onSubmit).toHaveBeenCalledWith(['E = mc^2', 'nurses', ''], {
      formula: 'E = mc^2',
      audience: 'nurses',
      example_values: '',
    });
    expect(onClose).toHaveBeenCalled();
  });

  it('moves on with Enter and inserts from the last field', () => {
    open();
    const formula = field(/^Formula$/);
    fireEvent.change(formula, { target: { value: 'E = mc^2' } });
    fireEvent.keyDown(formula, { key: 'Enter' });
    expect(document.activeElement).toBe(field(/^Audience/));
    fireEvent.keyDown(field(/^Audience/), { key: 'Enter' });
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.keyDown(field(/^Example values/), { key: 'Enter' });
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('inserts from any field with Ctrl+Enter, and leaves Shift+Enter to the text', () => {
    open();
    const formula = field(/^Formula$/);
    fireEvent.change(formula, { target: { value: 'E = mc^2' } });
    expect(fireEvent.keyDown(formula, { key: 'Enter', shiftKey: true })).toBe(
      true,
    );
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.keyDown(formula, { key: 'Enter', ctrlKey: true });
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('cancels with the button and with Escape', () => {
    open();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('asks once for a variable used twice', () => {
    open({
      ...FORMULA,
      content: 'Dear {{name}}, thank you. Kind regards to {{name}}.',
    });
    expect(screen.getAllByRole('textbox')).toHaveLength(1);
    fireEvent.change(field(/^Name$/), { target: { value: 'Ada' } });
    expect(within(preview()).getAllByText('Ada', { exact: true })).toHaveLength(
      2,
    );
  });

  it('scrolls the fields of a prompt with many variables between the title and the buttons', () => {
    const names = Array.from({ length: 16 }, (_, index) => `item_${index}`);
    open({
      ...FORMULA,
      content: names.map((name) => `Include {{${name}}}.`).join(' '),
    });
    expect(screen.getAllByRole('textbox')).toHaveLength(16);
    const scrolling = screen
      .getByRole('dialog')
      .querySelector('.modal-content');
    expect(scrolling).toHaveClass('overflow-y-auto');
    expect(scrolling).toContainElement(screen.getAllByRole('textbox')[15]);
    expect(scrolling).toContainElement(preview());
    // The buttons are outside what scrolls, so they stay in view.
    expect(scrolling).not.toContainElement(
      screen.getByRole('button', { name: 'Insert into message' }),
    );
  });

  // The prompt is laid out in its own direction, whatever the UI's. The
  // browser picks it from the first letter outside a <bdi>, a field, or an
  // element with its own dir, so these hold what is set apart that way.
  describe('direction of the prompt text', () => {
    it('sets the name, the values and the UI words apart, leaving the sentence to decide', () => {
      open();
      const audience = field(/^Audience \(optional\)$/);
      const group = audience.parentElement!;
      expect(group).toHaveAttribute('dir', 'auto');
      const label = group.querySelector('label')!;
      expect(label.querySelector('bdi')).toHaveTextContent('Audience');
      expect(within(label).getByText('(optional)')).toHaveAttribute(
        'dir',
        'auto',
      );
      const defaultLine = group.querySelector('p[id$="-default"]')!;
      expect(defaultLine).not.toHaveAttribute('dir');
      expect(
        within(defaultLine as HTMLElement).getByText('Default:'),
      ).toHaveAttribute('dir', 'auto');
      expect(defaultLine.querySelector('bdi')).toHaveTextContent(
        'a non-specialist',
      );
      const sentence = group.querySelector('p[id$="-context"]')!;
      expect(sentence).not.toHaveAttribute('dir');
      sentence
        .querySelectorAll('[data-variable]')
        .forEach((variable) => expect(variable.tagName).toBe('BDI'));
      expect(sentence.querySelectorAll('[data-variable]').length).toBe(2);
    });

    it("leaves an empty field in the sentence's direction and lets a typed value set its own", () => {
      open();
      const formula = field(/^Formula$/);
      expect(formula).not.toHaveAttribute('dir');
      fireEvent.change(formula, { target: { value: 'E = mc²' } });
      expect(formula).toHaveAttribute('dir', 'auto');
      fireEvent.change(formula, { target: { value: '' } });
      expect(formula).not.toHaveAttribute('dir');
    });

    it('does not let a value turn the preview around', () => {
      open();
      fireEvent.change(field(/^Formula$/), { target: { value: 'معادلة' } });
      expect(preview().querySelector('[dir="auto"]')).toBeInTheDocument();
      preview()
        .querySelectorAll('[data-variable]')
        .forEach((variable) => expect(variable.tagName).toBe('BDI'));
    });
  });
});
