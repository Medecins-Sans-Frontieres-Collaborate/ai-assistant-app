import {
  PromptSegment,
  VariableDefinition,
  contextExplains,
  contextWords,
  getVariableDefinitions,
  humanizeVariableName,
  parseVariableDefinition,
  parseVariables,
  promptDirection,
  promptSegments,
  replaceVariables,
  replaceVariablesWithMap,
  variableContext,
  variablePlaceholder,
} from '@/lib/utils/shared/chat/variables';

import { describe, expect, it } from 'vitest';

describe('Variable Parsing and Replacement', () => {
  describe('parseVariableDefinition', () => {
    it('parses required variable without default', () => {
      const result = parseVariableDefinition('recipient');
      expect(result).toEqual({
        name: 'recipient',
        defaultValue: undefined,
        isOptional: false,
      });
    });

    it('parses optional variable with default value', () => {
      const result = parseVariableDefinition('language:English');
      expect(result).toEqual({
        name: 'language',
        defaultValue: 'English',
        isOptional: true,
      });
    });

    it('parses variable with default containing spaces', () => {
      const result = parseVariableDefinition('tone:very professional');
      expect(result).toEqual({
        name: 'tone',
        defaultValue: 'very professional',
        isOptional: true,
      });
    });

    it('handles variable with colon in default value', () => {
      const result = parseVariableDefinition('time:12:30 PM');
      expect(result).toEqual({
        name: 'time',
        defaultValue: '12:30 PM',
        isOptional: true,
      });
    });

    it('trims whitespace from name and default value', () => {
      const result = parseVariableDefinition('  name  :  John Doe  ');
      expect(result).toEqual({
        name: 'name',
        defaultValue: 'John Doe',
        isOptional: true,
      });
    });

    it('handles boolean-like defaults', () => {
      const result = parseVariableDefinition('includeGreeting:true');
      expect(result).toEqual({
        name: 'includeGreeting',
        defaultValue: 'true',
        isOptional: true,
      });
    });
  });

  describe('parseVariables', () => {
    it('extracts variable names from content', () => {
      const content = 'Hello {{name}}, welcome to {{place}}!';
      const result = parseVariables(content);
      expect(result).toEqual(['name', 'place']);
    });

    it('extracts variable names ignoring defaults', () => {
      const content = 'Hello {{name}}, language is {{lang:English}}!';
      const result = parseVariables(content);
      expect(result).toEqual(['name', 'lang']);
    });

    it('handles duplicate variables', () => {
      const content = '{{name}} and {{age}}, {{name}} again';
      const result = parseVariables(content);
      expect(result).toEqual(['name', 'age', 'name']); // parseVariables doesn't deduplicate
    });

    it('returns empty array for content without variables', () => {
      const content = 'Hello world!';
      const result = parseVariables(content);
      expect(result).toEqual([]);
    });

    it('handles multiple variables with defaults', () => {
      const content =
        'Email to {{recipient}} in {{language:English}} with {{tone:professional}} tone';
      const result = parseVariables(content);
      expect(result).toEqual(['recipient', 'language', 'tone']);
    });
  });

  describe('getVariableDefinitions', () => {
    it('extracts variable definitions with defaults', () => {
      const content = 'Hello {{name}}, language is {{lang:English}}!';
      const result = getVariableDefinitions(content);
      expect(result).toEqual([
        {
          name: 'name',
          defaultValue: undefined,
          isOptional: false,
        },
        {
          name: 'lang',
          defaultValue: 'English',
          isOptional: true,
        },
      ]);
    });

    it('deduplicates variables', () => {
      const content = '{{name}} and {{age}}, {{name}} again';
      const result = getVariableDefinitions(content);
      expect(result).toHaveLength(2);
      expect(result.map((v) => v.name)).toEqual(['name', 'age']);
    });

    it('handles complex content with multiple variable types', () => {
      const content = `
        Write a {{tone:professional}} email to {{recipient}} about {{topic}}.
        Use {{language:English}} language and {{includeGreeting:true}} for greeting.
        CC: {{ccRecipient}}
      `;
      const result = getVariableDefinitions(content);
      expect(result).toHaveLength(6);

      const toneVar = result.find((v) => v.name === 'tone');
      expect(toneVar).toEqual({
        name: 'tone',
        defaultValue: 'professional',
        isOptional: true,
      });

      const recipientVar = result.find((v) => v.name === 'recipient');
      expect(recipientVar).toEqual({
        name: 'recipient',
        defaultValue: undefined,
        isOptional: false,
      });
    });

    it('returns empty array for content without variables', () => {
      const content = 'Plain text without any variables';
      const result = getVariableDefinitions(content);
      expect(result).toEqual([]);
    });
  });

  describe('replaceVariables (array-based)', () => {
    it('replaces required variables with provided values', () => {
      const content = 'Hello {{name}}, you are {{age}} years old';
      const variables = ['name', 'age'];
      const values = ['Alice', '25'];
      const result = replaceVariables(content, variables, values);
      expect(result).toBe('Hello Alice, you are 25 years old');
    });

    it('uses default value when value is empty', () => {
      const content = 'Language: {{language:English}}';
      const variables = ['language'];
      const values = [''];
      const result = replaceVariables(content, variables, values);
      expect(result).toBe('Language: English');
    });

    it('overrides default value when value is provided', () => {
      const content = 'Language: {{language:English}}';
      const variables = ['language'];
      const values = ['Spanish'];
      const result = replaceVariables(content, variables, values);
      expect(result).toBe('Language: Spanish');
    });

    it('keeps variable unchanged if no value and no default', () => {
      const content = 'Hello {{name}}';
      const variables = ['other'];
      const values = ['value'];
      const result = replaceVariables(content, variables, values);
      expect(result).toBe('Hello {{name}}');
    });

    it('handles mixed required and optional variables', () => {
      const content =
        'Email {{recipient}} in {{language:English}} with {{tone:professional}} tone';
      const variables = ['recipient', 'language', 'tone'];
      const values = ['john@example.com', '', 'casual'];
      const result = replaceVariables(content, variables, values);
      expect(result).toBe('Email john@example.com in English with casual tone');
    });

    it('handles multiple occurrences of same variable', () => {
      const content = '{{name}} is great! I really like {{name}}.';
      const variables = ['name'];
      const values = ['Alice'];
      const result = replaceVariables(content, variables, values);
      expect(result).toBe('Alice is great! I really like Alice.');
    });
  });

  describe('replaceVariablesWithMap (map-based)', () => {
    it('replaces variables using variable map', () => {
      const content = 'Hello {{name}}, you are {{age}} years old';
      const variableMap = { name: 'Alice', age: '25' };
      const result = replaceVariablesWithMap(content, variableMap);
      expect(result).toBe('Hello Alice, you are 25 years old');
    });

    it('uses default value when variable not in map', () => {
      const content = 'Language: {{language:English}}';
      const variableMap = {};
      const result = replaceVariablesWithMap(content, variableMap);
      expect(result).toBe('Language: English');
    });

    it('uses default value when value is empty string', () => {
      const content = 'Language: {{language:English}}';
      const variableMap = { language: '' };
      const result = replaceVariablesWithMap(content, variableMap);
      expect(result).toBe('Language: English');
    });

    it('overrides default with provided value', () => {
      const content = 'Language: {{language:English}}';
      const variableMap = { language: 'French' };
      const result = replaceVariablesWithMap(content, variableMap);
      expect(result).toBe('Language: French');
    });

    it('keeps variable unchanged if no value and no default', () => {
      const content = 'Hello {{name}}';
      const variableMap = {};
      const result = replaceVariablesWithMap(content, variableMap);
      expect(result).toBe('Hello {{name}}');
    });

    it('handles complex email template scenario', () => {
      const content = `Dear {{recipient}},

Thank you for your {{donationAmount:$100}} donation on {{donationDate}}.

Your generosity supports our work in {{region:global operations}}.

Language: {{language:English}}
Tone: {{tone:professional}}

Best regards,
{{sender:The Team}}`;

      const variableMap = {
        recipient: 'John Doe',
        donationAmount: '$500',
        donationDate: '2025-01-15',
        region: '', // Empty - should use default
        language: 'Spanish', // Override default
        // tone: not provided - should use default
        // sender: not provided - should use default
      };

      const result = replaceVariablesWithMap(content, variableMap);
      expect(result).toContain('Dear John Doe');
      expect(result).toContain('$500 donation');
      expect(result).toContain('2025-01-15');
      expect(result).toContain('global operations'); // default used
      expect(result).toContain('Language: Spanish'); // override
      expect(result).toContain('Tone: professional'); // default used
      expect(result).toContain('The Team'); // default used
    });

    it('handles variables with special characters in defaults', () => {
      const content = 'Format: {{format:JSON {"key": "value"}}}';
      const variableMap = {};
      const result = replaceVariablesWithMap(content, variableMap);
      expect(result).toBe('Format: JSON {"key": "value"}');
    });

    it('handles boolean-like default values', () => {
      const content =
        'Include greeting: {{includeGreeting:true}}, Include signature: {{includeSignature:false}}';
      const variableMap = { includeGreeting: 'false' };
      const result = replaceVariablesWithMap(content, variableMap);
      expect(result).toBe('Include greeting: false, Include signature: false');
    });
  });

  describe('Real-world scenario: Donation email template', () => {
    const donationEmailTemplate = `Dear {{donorName}},

Thank you for your generous donation of {{donationAmount}} {{currencySymbol:$}} on {{donationDate}}.

Your gift of type: {{giftType:one-time}} has been designated as: {{designation:unrestricted}}.

This donation supports our work in {{countryOrRegion:global operations}}, specifically focusing on {{operationsFocus:emergency medical care}}.

We operate in {{countriesCount:70+}} countries, guided by our core values: {{brandValues:humanity, independence, impartiality}}.

Language: {{language:English}}
Format: {{includeHTML:false}}
Length: {{length:standard}}

Best regards,
The Team`;

    it('handles all required variables filled', () => {
      const variableMap = {
        donorName: 'Jane Smith',
        donationAmount: '250',
        donationDate: '2025-11-04',
      };

      const result = replaceVariablesWithMap(
        donationEmailTemplate,
        variableMap,
      );

      expect(result).toContain('Dear Jane Smith');
      expect(result).toContain('donation of 250 $'); // default currency
      expect(result).toContain('2025-11-04');
      expect(result).toContain('type: one-time'); // default
      expect(result).toContain('global operations'); // default
      expect(result).toContain('emergency medical care'); // default
      expect(result).toContain('70+ countries'); // default
      expect(result).toContain('humanity, independence, impartiality'); // default
      expect(result).toContain('Language: English'); // default
    });

    it('handles mixed required and optional with overrides', () => {
      const variableMap = {
        donorName: 'John Doe',
        donationAmount: '1000',
        currencySymbol: '€',
        donationDate: '2025-11-04',
        giftType: 'monthly',
        designation: 'restricted Medical Supplies Program',
        countryOrRegion: 'Sub-Saharan Africa',
        language: 'French',
        includeHTML: 'true',
      };

      const result = replaceVariablesWithMap(
        donationEmailTemplate,
        variableMap,
      );

      expect(result).toContain('Dear John Doe');
      expect(result).toContain('donation of 1000 €'); // overridden
      expect(result).toContain('type: monthly'); // overridden
      expect(result).toContain('restricted Medical Supplies Program'); // overridden
      expect(result).toContain('Sub-Saharan Africa'); // overridden
      expect(result).toContain('emergency medical care'); // default (not overridden)
      expect(result).toContain('Language: French'); // overridden
      expect(result).toContain('Format: true'); // overridden
      expect(result).toContain('Length: standard'); // default
    });

    it('handles missing required variables gracefully', () => {
      const variableMap = {
        donationAmount: '100',
        // donorName missing
        // donationDate missing
      };

      const result = replaceVariablesWithMap(
        donationEmailTemplate,
        variableMap,
      );

      // Required variables without values should remain as-is
      expect(result).toContain('{{donorName}}');
      expect(result).toContain('{{donationDate}}');
      // But provided values should work
      expect(result).toContain('donation of 100');
      // And defaults should still apply
      expect(result).toContain('$'); // default currency
    });

    it('extracts correct variable definitions from template', () => {
      const definitions = getVariableDefinitions(donationEmailTemplate);

      // Check we have the right number of variables
      expect(definitions.length).toBeGreaterThan(0);

      // Check required variables
      const requiredVars = definitions.filter((v) => !v.isOptional);
      expect(requiredVars.map((v) => v.name)).toContain('donorName');
      expect(requiredVars.map((v) => v.name)).toContain('donationAmount');
      expect(requiredVars.map((v) => v.name)).toContain('donationDate');

      // Check optional variables with defaults
      const optionalVars = definitions.filter((v) => v.isOptional);
      expect(optionalVars.length).toBeGreaterThan(0);

      const currencyVar = optionalVars.find((v) => v.name === 'currencySymbol');
      expect(currencyVar?.defaultValue).toBe('$');

      const languageVar = optionalVars.find((v) => v.name === 'language');
      expect(languageVar?.defaultValue).toBe('English');

      const giftTypeVar = optionalVars.find((v) => v.name === 'giftType');
      expect(giftTypeVar?.defaultValue).toBe('one-time');
    });
  });
});

describe('prompt variables as a person fills them in', () => {
  const FORMULA =
    'Explain the formula {{formula}} step by step for {{audience:a non-specialist}}.\n\n' +
    'Define every symbol, work one example using {{example_values:realistic values}}, ' +
    'and finish with one sentence on when the formula does not apply.';
  /** Segments as text, a variable as [name=text], `!` when missing. */
  const read = (segments: PromptSegment[]) =>
    segments
      .map((segment) =>
        segment.kind === 'text'
          ? segment.text
          : `[${segment.name}=${segment.text}${segment.missing ? '!' : ''}]`,
      )
      .join('');

  describe('humanizeVariableName', () => {
    it('reads snake, camel and kebab case as words', () => {
      expect(humanizeVariableName('example_values')).toBe('Example values');
      expect(humanizeVariableName('exampleValues')).toBe('Example values');
      expect(humanizeVariableName('example-values')).toBe('Example values');
      expect(humanizeVariableName('formula')).toBe('Formula');
    });

    it('keeps a name with nothing to split', () => {
      expect(humanizeVariableName('x1')).toBe('X1');
      expect(humanizeVariableName('__')).toBe('__');
    });
  });

  describe('promptSegments', () => {
    it('fills values, falls back to defaults and marks what is missing', () => {
      const segments = promptSegments(FORMULA, { audience: 'nurses' });
      expect(read(segments)).toContain('[formula=!]');
      expect(read(segments)).toContain('[audience=nurses]');
      expect(read(segments)).toContain('[example_values=realistic values]');
      const example = segments.find(
        (segment) =>
          segment.kind === 'variable' && segment.name === 'example_values',
      );
      expect(example).toMatchObject({ usesDefault: true, missing: false });
    });

    it('joins to the message replaceVariablesWithMap makes', () => {
      const values = { formula: 'E = mc^2', audience: '' };
      expect(
        promptSegments(FORMULA, values)
          .map((segment) => segment.text)
          .join(''),
      ).toBe(replaceVariablesWithMap(FORMULA, values));
    });
  });

  describe('promptDirection', () => {
    it('is that of the first letter outside the variables', () => {
      expect(promptDirection('Topic: {{topic}}')).toBe('ltr');
      expect(promptDirection('الموضوع: {{topic}}')).toBe('rtl');
      expect(promptDirection('נושא: {{topic}}')).toBe('rtl');
      // A Latin variable name or default does not decide for an Arabic prompt.
      expect(promptDirection('{{name:Guest}} مرحبا')).toBe('rtl');
      expect(promptDirection('{{الاسم}} welcome')).toBe('ltr');
      // Digits and punctuation have no direction of their own.
      expect(promptDirection('1. — {{a}} مرحبا')).toBe('rtl');
    });

    it('is undefined for a prompt with no letters of its own', () => {
      expect(promptDirection('{{first}} {{second}}')).toBeUndefined();
      expect(promptDirection('{{a}}: 123 / {{b}}')).toBeUndefined();
    });
  });

  /** A context as the form shows it: every variable as its name in brackets. */
  const shown = (content: string, name: string) =>
    variableContext(content, name)
      .map((segment) =>
        segment.kind === 'text'
          ? segment.text
          : variablePlaceholder(segment.name),
      )
      .join('');
  const explains = (content: string, name: string) =>
    contextExplains(variableContext(content, name), name);

  describe('contextExplains', () => {
    it('is false when the sentence only repeats the name, true from one word more', () => {
      expect(explains('Audience: {{audience}}', 'audience')).toBe(false);
      expect(explains('Target audience: {{audience}}', 'audience')).toBe(true);
      expect(
        contextWords(
          variableContext('Target audience: {{audience}}', 'audience'),
          'audience',
        ),
      ).toEqual(['target']);
    });

    it('compares with the name as it is read, whatever its spelling', () => {
      expect(explains('Project name: {{project_name}}', 'project_name')).toBe(
        false,
      );
      expect(explains('PROJECT NAME: {{projectName}}', 'projectName')).toBe(
        false,
      );
    });

    it('keeps a short instruction: it says what the name does not', () => {
      expect(explains('Translate to {{language}}.', 'language')).toBe(true);
      expect(explains('You are {{role}}.', 'role')).toBe(true);
    });

    it('does not count other variables, punctuation or Markdown as words', () => {
      expect(explains('{{a}} - {{b:one two three}} / {{c}}', 'b')).toBe(false);
      expect(explains('- **Topic**: {{topic}} ... !!!', 'topic')).toBe(false);
    });

    it('counts words in a language written without spaces', () => {
      expect(explains('{{topic}}：', 'topic')).toBe(false);
      expect(explains('{{topic}}について', 'topic')).toBe(true);
    });

    it('is false for a variable the prompt does not use', () => {
      expect(explains('Write to {{who}} about the visit.', 'other')).toBe(
        false,
      );
    });
  });

  describe('variableContext', () => {
    it('gives the sentence a variable sits in, variables to be shown by name', () => {
      const sentence =
        'Explain the formula [Formula] step by step for [Audience].';
      expect(shown(FORMULA, 'formula')).toBe(sentence);
      expect(shown(FORMULA, 'audience')).toBe(sentence);
    });

    it('starts at the sentence, not the start of the prompt', () => {
      expect(shown('Hello there. Write to {{who}}. Be brief.', 'who')).toBe(
        'Write to [Who].',
      );
      expect(shown('What is {{term}}? Explain it simply.', 'term')).toBe(
        'What is [Term]?',
      );
    });

    it('ends sentences at the marks of other scripts', () => {
      expect(shown('ما هو {{term}}؟ اشرح ذلك ببساطة.', 'term')).toBe(
        'ما هو [Term]؟',
      );
      expect(
        shown(
          '次の文章を{{language}}に翻訳してください。丁寧に書いてください。',
          'language',
        ),
      ).toBe('次の文章を[Language]に翻訳してください。');
    });

    // A stop after an abbreviation is not the end of the sentence. Each case
    // sits beside the one that must still be cut.
    it('does not cut at an abbreviation', () => {
      expect(
        shown(
          'Write a report for the donor (e.g. {{donor}}) about it.',
          'donor',
        ),
      ).toBe('Write a report for the donor (e.g. [Donor]) about it.');
      expect(
        shown('Cover water, etc. for {{place}} this month.', 'place'),
      ).toBe('Cover water, etc. for [Place] this month.');
      expect(shown('Translate {{text}} into approx. 200 words.', 'text')).toBe(
        'Translate [Text] into approx. 200 words.',
      );
      expect(shown('Écris à M. {{nom}} au sujet de la visite.', 'nom')).toBe(
        'Écris à M. [Nom] au sujet de la visite.',
      );
      expect(
        shown('Send {{file}} to Dr. Smith at the office today.', 'file'),
      ).toBe('Send [File] to Dr. Smith at the office today.');
    });

    it('still cuts where a new sentence starts', () => {
      expect(
        shown('Send {{file}} to the doctor. Smith will reply.', 'file'),
      ).toBe('Send [File] to the doctor.');
      expect(shown('Report to the UN. Send {{file}} today.', 'file')).toBe(
        'Send [File] today.',
      );
      expect(
        shown('The deadline is 5 p.m. Send it to {{who}} then.', 'who'),
      ).toBe('Send it to [Who] then.');
    });

    it('takes the use of a variable whose sentence says the most', () => {
      const content =
        'Dear {{name}},\n\nWe will send the documents to {{name}} at the address on file.';
      expect(shown(content, 'name')).toBe(
        'We will send the documents to [Name] at the address on file.',
      );
      // The first of equals.
      expect(shown('Ask {{who}} first. Tell {{who}} after.', 'who')).toBe(
        'Ask [Who] first.',
      );
    });

    it('gives a variable alone on its line the line above, when that introduces it', () => {
      expect(shown('Here is the text to summarise:\n{{text}}', 'text')).toBe(
        'Here is the text to summarise: [Text]',
      );
      // A line that does not end with a colon introduces nothing.
      expect(shown('Some background.\n{{text}}', 'text')).toBe('[Text]');
    });

    it('removes the Markdown that opens a line or marks emphasis', () => {
      expect(shown('- **Target audience**: {{who}}', 'who')).toBe(
        'Target audience: [Who]',
      );
      expect(shown('## Report for {{project}} in the field', 'project')).toBe(
        'Report for [Project] in the field',
      );
      expect(shown('2) List the risks in {{country}}', 'country')).toBe(
        'List the risks in [Country]',
      );
    });

    it('shortens a long side at a word, with an ellipsis', () => {
      expect(shown(FORMULA, 'example_values')).toBe(
        'Define every symbol, work one example using [Example values], ' +
          'and finish with one sentence on when the formula does not…',
      );
      const long =
        'This is a very long opening that goes on and on without any stop at all ' +
        'for quite a while and then {{x}} appears and the text keeps going for a ' +
        'long long time without stopping anywhere soon';
      expect(shown(long, 'x')).toBe(
        '…and on without any stop at all for quite a while and then [X] ' +
          'appears and the text keeps going for a long long time…',
      );
    });

    it('shortens text written without spaces mid-text, keeping what is nearest', () => {
      const before = 'あ'.repeat(70);
      const after = 'い'.repeat(70);
      const context = shown(`${before}{{reader}}${after}`, 'reader');
      expect(context).toBe(`…${'あ'.repeat(60)}[Reader]${'い'.repeat(60)}…`);
    });

    it('marks a side with an ellipsis when a whole variable is dropped from it', () => {
      const content = `Compare {{first_item}} ${'and so on '.repeat(7)}with {{x}}.`;
      const context = shown(content, 'x');
      expect(context.startsWith('…')).toBe(true);
      expect(context).not.toContain('[First item]');
      expect(context.endsWith('with [X].')).toBe(true);
    });

    // What is typed, and how long a default is, must not move the sentence.
    it('is the same whatever the defaults are', () => {
      const hint =
        'who will read this, for example nurses new to the ward or the coordination team';
      expect(
        shown(`Write for {{audience:${hint}}} about {{topic}}.`, 'topic'),
      ).toBe('Write for [Audience] about [Topic].');
    });

    it('is empty for a variable the prompt does not use', () => {
      expect(variableContext(FORMULA, 'nothing')).toEqual([]);
    });
  });
});
