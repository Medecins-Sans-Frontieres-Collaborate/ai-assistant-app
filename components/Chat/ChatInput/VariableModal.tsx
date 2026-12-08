'use client';

import {
  FC,
  KeyboardEvent,
  ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';

import { useTranslations } from 'next-intl';

import {
  PromptSegment,
  contextExplains,
  getVariableDefinitions,
  humanizeVariableName,
  promptDirection,
  promptSegments,
  variableContext,
  variablePlaceholder,
} from '@/lib/utils/shared/chat/variables';

import { Prompt } from '@/types/prompt';

import Modal from '@/components/UI/Modal';

interface Props {
  prompt: Prompt;
  /**
   * Called with every variable's value, in the order the prompt first uses
   * them, and the same values by name. An empty value means "use the
   * default" (see replaceVariablesWithMap).
   */
  onSubmit: (
    updatedVariables: string[],
    variableMap: { [key: string]: string },
  ) => void;
  onClose: () => void;
}

/** Rows a value's field grows to before it scrolls. */
const MAX_FIELD_ROWS = 6;

/**
 * Fills in a prompt's variables before it goes into the message box.
 *
 * Each field is named in words ("Example values" for {{example_values}}).
 * Under the name, what the prompt's author wrote for it after the colon
 * ({{audience:who will read this}}), in full: it is what an empty field
 * sends, and it is where authors say what to enter. Then the sentence of
 * the prompt the variable sits in, variables shown by name, when it says
 * something the name does not (contextExplains); it does not change while
 * typing. Below the fields, the message as it will read, which does.
 *
 * Keys: Enter moves to the next field and, in the last one, inserts the
 * prompt; Shift+Enter starts a new line; Ctrl/Cmd+Enter inserts from any
 * field; Escape cancels. A missing value is pointed out at its field.
 */
export const VariableModal: FC<Props> = ({ prompt, onSubmit, onClose }) => {
  const t = useTranslations();
  const formId = useId();
  const definitions = useMemo(
    () => getVariableDefinitions(prompt.content),
    [prompt.content],
  );
  // Each variable's sentence, and whether to show it: fixed by the prompt.
  const contexts = useMemo(
    () =>
      Object.fromEntries(
        definitions.map(({ name }) => {
          const context = variableContext(prompt.content, name);
          return [name, contextExplains(context, name) ? context : null];
        }),
      ),
    [definitions, prompt.content],
  );
  const direction = useMemo(
    () => promptDirection(prompt.content),
    [prompt.content],
  );
  const [values, setValues] = useState<Record<string, string>>({});
  const [missing, setMissing] = useState<string[]>([]);
  const [active, setActive] = useState<string | null>(
    definitions[0]?.name ?? null,
  );
  const fields = useRef<Record<string, HTMLTextAreaElement | null>>({});
  const firstField = useRef<HTMLTextAreaElement | null>(null);
  const groups = useRef<Record<string, HTMLDivElement | null>>({});

  // A field is read with its name and sentence above it and any message
  // below it. Focus alone brings only the field into view, and does so
  // before a message under it exists, so the whole group follows here.
  useEffect(() => {
    if (active) groups.current[active]?.scrollIntoView?.({ block: 'nearest' });
  }, [active, missing]);
  const typedSomething = Object.values(values).some((value) => value.trim());

  const setValue = (name: string, value: string) => {
    setValues((current) => ({ ...current, [name]: value }));
    if (value.trim()) {
      setMissing((current) => current.filter((other) => other !== name));
    }
  };

  const submit = () => {
    const empty = definitions
      // "{{name:}}" has a colon but no default: nothing would fill it.
      .filter((definition) => !definition.defaultValue)
      .map((definition) => definition.name)
      .filter((name) => !values[name]?.trim());
    if (empty.length > 0) {
      setMissing(empty);
      fields.current[empty[0]]?.focus();
      return;
    }
    const variableMap = Object.fromEntries(
      definitions.map((definition) => [
        definition.name,
        values[definition.name] ?? '',
      ]),
    );
    onSubmit(
      definitions.map((definition) => variableMap[definition.name]),
      variableMap,
    );
    onClose();
  };

  const onFieldKeyDown = (
    event: KeyboardEvent<HTMLTextAreaElement>,
    index: number,
  ) => {
    if (event.key !== 'Enter' || event.shiftKey) return;
    if (event.nativeEvent.isComposing) return;
    event.preventDefault();
    const next = definitions[index + 1];
    if (event.ctrlKey || event.metaKey || !next) submit();
    else fields.current[next.name]?.focus();
  };

  const preview = promptSegments(prompt.content, values);

  return (
    <Modal
      isOpen
      onClose={onClose}
      title={prompt.name}
      size="lg"
      initialFocusRef={firstField}
      // Typed values are not thrown away by a stray click beside the dialog.
      preventOutsideClick={typedSomething}
      closeWithButton={false}
      // A prompt can have any number of variables: the fields scroll
      // between the title and the buttons, which stay in view.
      scrollBody
      footer={
        <div className="flex flex-wrap items-center justify-end gap-x-4 gap-y-2">
          <p className="me-auto text-xs text-gray-500 dark:text-gray-400">
            {t('variableModal.keysHint')}
          </p>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800"
          >
            {t('variableModal.cancel')}
          </button>
          <button
            type="submit"
            form={formId}
            className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700"
          >
            {t('variableModal.insert')}
          </button>
        </div>
      }
    >
      {prompt.description && (
        <p dir="auto" className="mb-4 text-sm text-gray-600 dark:text-gray-400">
          {prompt.description}
        </p>
      )}
      <form
        id={formId}
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
        className="flex flex-col gap-5"
      >
        {definitions.map((definition, index) => {
          const { name } = definition;
          // By position, not by name: a name may hold spaces, which split
          // an aria-describedby list, or end like one of the suffixes below.
          const fieldId = `${formId}-field-${index}`;
          const contextId = `${fieldId}-context`;
          const defaultId = `${fieldId}-default`;
          const errorId = `${fieldId}-error`;
          const isMissing = missing.includes(name);
          const value = values[name] ?? '';
          const context = contexts[name];
          const showContext = context !== null;
          const describedBy = [
            isMissing ? errorId : null,
            definition.defaultValue ? defaultId : null,
            showContext ? contextId : null,
          ]
            .filter(Boolean)
            .join(' ');
          return (
            // The prompt is the person's own text, in whatever language they
            // wrote it, so a field is laid out in the prompt's direction,
            // not the UI's. dir="auto" takes it from the first letter it
            // finds, and skips <bdi>, fields and anything with its own dir:
            // with the name, the values and the UI's own words set apart
            // that way, the letter it finds is the sentence's. A field shown
            // without its sentence takes the direction of the whole prompt.
            <div
              key={name}
              ref={(element) => {
                groups.current[name] = element;
              }}
              dir={showContext ? 'auto' : direction}
              className="flex flex-col gap-1.5"
            >
              <label
                htmlFor={fieldId}
                className="text-sm font-medium text-gray-900 dark:text-gray-100"
              >
                <bdi>{humanizeVariableName(name)}</bdi>
                {definition.defaultValue && (
                  // A real space, so the name reads "Audience (optional)";
                  // outside the span, so it stays between the two whichever
                  // way each runs.
                  <>
                    {' '}
                    <span
                      dir="auto"
                      className="font-normal text-gray-500 dark:text-gray-400"
                    >
                      {t('variableModal.optionalSuffix')}
                    </span>
                  </>
                )}
              </label>
              {definition.defaultValue && (
                <p
                  id={defaultId}
                  className="break-words text-sm leading-relaxed text-gray-700 dark:text-gray-300"
                >
                  <span dir="auto" className="text-gray-500 dark:text-gray-400">
                    {t('variableModal.default')}
                  </span>{' '}
                  <bdi>{definition.defaultValue}</bdi>
                </p>
              )}
              {showContext && (
                <p
                  id={contextId}
                  className="break-words text-xs leading-relaxed text-gray-500 dark:text-gray-400"
                >
                  <PromptText segments={context} active={name} byName />
                </p>
              )}
              <textarea
                id={fieldId}
                // What is typed sets its own direction; an empty field
                // waits in the sentence's.
                dir={value ? 'auto' : undefined}
                ref={(element) => {
                  fields.current[name] = element;
                  if (index === 0) firstField.current = element;
                }}
                value={value}
                rows={Math.min(
                  MAX_FIELD_ROWS,
                  Math.max(1, value.split('\n').length),
                )}
                aria-invalid={isMissing || undefined}
                aria-describedby={describedBy || undefined}
                onChange={(event) => setValue(name, event.target.value)}
                onFocus={() => setActive(name)}
                onKeyDown={(event) => onFieldKeyDown(event, index)}
                className={`w-full resize-y rounded-lg border bg-white px-3 py-2 text-sm text-gray-900 placeholder:text-gray-400 focus:outline-none focus:ring-2 dark:bg-surface-dark-elevated dark:text-gray-100 dark:placeholder:text-gray-500 ${
                  isMissing
                    ? 'border-red-500 focus:ring-red-500/30'
                    : 'border-gray-300 focus:border-blue-500 focus:ring-blue-500/20 dark:border-gray-600'
                }`}
              />
              {isMissing && (
                <p
                  id={errorId}
                  dir="auto"
                  role="alert"
                  className="text-xs text-red-600 dark:text-red-400"
                >
                  {t('variableModal.missing')}
                </p>
              )}
            </div>
          );
        })}

        <section aria-labelledby={`${formId}-preview`}>
          <h4
            id={`${formId}-preview`}
            className="mb-1.5 text-xs font-medium text-gray-700 dark:text-gray-300"
          >
            {t('variableModal.preview')}
          </h4>
          <div
            dir="auto"
            className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-gray-50 px-3 py-2 text-sm leading-relaxed text-gray-800 dark:bg-gray-800/60 dark:text-gray-200"
          >
            <PromptText segments={preview} active={active} />
          </div>
        </section>
      </form>
    </Modal>
  );
};

/**
 * Prompt text with its variables marked: the one being filled (`active`)
 * highlighted, a value or default as typed, and a variable still to fill
 * as its name in brackets. With `byName` every variable is its name in
 * brackets, whatever fills it. Each variable is a <bdi>: what fills it may
 * run the other way from the sentence, and must not turn the sentence
 * around.
 */
function PromptText({
  segments,
  active,
  byName = false,
}: {
  segments: PromptSegment[];
  active: string | null;
  byName?: boolean;
}): ReactNode {
  return segments.map((segment, index) => {
    if (segment.kind === 'text') return segment.text;
    const isActive = segment.name === active;
    const named = byName || segment.missing;
    const shown = named ? variablePlaceholder(segment.name) : segment.text;
    const look = isActive
      ? 'rounded bg-blue-100 px-0.5 text-blue-900 dark:bg-blue-900/50 dark:text-blue-100'
      : named
        ? 'text-gray-500 dark:text-gray-400'
        : segment.usesDefault
          ? 'italic'
          : 'font-medium text-gray-900 dark:text-gray-100';
    return (
      <bdi key={index} data-variable={segment.name} className={look}>
        {shown}
      </bdi>
    );
  });
}
