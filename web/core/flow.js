const KNOWN_OPERATIONS = new Set([
  'select', 'remove', 'rename', 'cast', 'filter', 'sort', 'limit', 'distinct', 'derive',
  'trim', 'upper', 'lower', 'replace', 'fill_down', 'fill_up', 'group_sum', 'group_count',
  'unpivot', 'key', 'validate_not_null', 'validate_unique', 'remove_blank_rows', 'remove_repeated_headers',
]);

export function parseFlow(text) {
  const sourceText = String(text ?? '').replace(/\r\n/g, '\n');
  const logicalLines = joinMultilineCalls(sourceText.split('\n'));
  let sourceRef = null;
  const steps = [];
  const diagnostics = [];

  logicalLines.forEach(({ text: raw, line }) => {
    const cleaned = stripComment(raw).trim();
    if (!cleaned) return;
    if (/^from\s+/i.test(cleaned)) {
      const match = cleaned.match(/^from\s+(?:source\s*\()?\s*(["'])(.*?)\1\s*\)?\s*$/i);
      if (!match) diagnostics.push(diag(line, 1, 'Invalid from declaration. Use: from "source-id"'));
      else sourceRef = match[2];
      return;
    }
    const callText = cleaned.replace(/^\|>\s*/, '');
    try {
      const step = parseCall(callText);
      step.line = line;
      if (!KNOWN_OPERATIONS.has(step.op)) diagnostics.push(diag(line, 1, `Unknown operation: ${step.op}`, 'warning'));
      steps.push(step);
    } catch (error) {
      diagnostics.push(diag(line, 1, error instanceof Error ? error.message : String(error)));
    }
  });

  if (!sourceRef) diagnostics.push(diag(1, 1, 'A Flow query must start with: from "source-id"'));
  return { sourceRef, steps, diagnostics, valid: !diagnostics.some((item) => item.severity === 'error') };
}

function joinMultilineCalls(lines) {
  const result = [];
  let buffer = '';
  let startLine = 1;
  let depth = 0;
  let quote = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!buffer) startLine = i + 1;
    buffer += `${buffer ? '\n' : ''}${line}`;
    for (let j = 0; j < line.length; j += 1) {
      const char = line[j];
      if (quote) {
        if (char === '\\') j += 1;
        else if (char === quote) quote = null;
      } else if (char === '"' || char === "'") quote = char;
      else if (char === '(' || char === '[' || char === '{') depth += 1;
      else if (char === ')' || char === ']' || char === '}') depth -= 1;
    }
    if (depth <= 0 && !quote) {
      result.push({ text: buffer, line: startLine });
      buffer = '';
      depth = 0;
    }
  }
  if (buffer) result.push({ text: buffer, line: startLine });
  return result;
}

function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (quote) {
      if (char === '\\') i += 1;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === '#') return line.slice(0, i);
    else if (char === '/' && line[i + 1] === '/') return line.slice(0, i);
  }
  return line;
}

function parseCall(text) {
  const match = text.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)\s*\((.*)\)\s*$/s);
  if (!match) throw new SyntaxError(`Expected a transformation call, received: ${text.trim()}`);
  const op = match[1].toLowerCase();
  const args = splitArgs(match[2]).map(parseArgument);
  return { id: `${op}_${Math.random().toString(36).slice(2, 10)}`, op, args };
}

export function splitArgs(text) {
  const input = String(text ?? '').trim();
  if (!input) return [];
  const args = [];
  let buffer = '';
  let quote = null;
  let depth = 0;
  for (let i = 0; i < input.length; i += 1) {
    const char = input[i];
    if (quote) {
      buffer += char;
      if (char === '\\') {
        buffer += input[i + 1] ?? '';
        i += 1;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      buffer += char;
    } else if (char === '[' || char === '{' || char === '(') {
      depth += 1;
      buffer += char;
    } else if (char === ']' || char === '}' || char === ')') {
      depth -= 1;
      buffer += char;
    } else if (char === ',' && depth === 0) {
      args.push(buffer.trim());
      buffer = '';
    } else {
      buffer += char;
    }
  }
  if (quote) throw new SyntaxError('Unclosed string in transformation arguments');
  if (depth !== 0) throw new SyntaxError('Unbalanced brackets in transformation arguments');
  args.push(buffer.trim());
  return args;
}

function parseArgument(raw) {
  const value = raw.trim();
  if (!value) return '';
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    return parseQuoted(value);
  }
  if (/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(value)) return Number(value);
  if (/^(true|false)$/i.test(value)) return value.toLowerCase() === 'true';
  if (/^null$/i.test(value)) return null;
  if ((value.startsWith('[') && value.endsWith(']')) || (value.startsWith('{') && value.endsWith('}'))) {
    try {
      return JSON.parse(value.replace(/'/g, '"'));
    } catch {
      throw new SyntaxError(`Invalid array or object argument: ${value}`);
    }
  }
  return value;
}

function parseQuoted(value) {
  const quote = value[0];
  let result = '';
  for (let i = 1; i < value.length - 1; i += 1) {
    const char = value[i];
    if (char === '\\') {
      const next = value[i + 1];
      const escapes = { n: '\n', r: '\r', t: '\t', '\\': '\\', '"': '"', "'": "'" };
      result += escapes[next] ?? next;
      i += 1;
    } else if (char === quote && value[i + 1] === quote) {
      result += quote;
      i += 1;
    } else {
      result += char;
    }
  }
  return result;
}

export function formatFlow(sourceRef, steps = []) {
  const lines = [`from ${quote(sourceRef ?? 'source')}`];
  for (const step of steps) {
    const args = (step.args ?? []).map(formatArgument).join(', ');
    lines.push(`|> ${step.op}(${args})`);
  }
  return lines.join('\n');
}

function formatArgument(value) {
  if (typeof value === 'string') return quote(value);
  if (value === undefined) return 'null';
  return JSON.stringify(value);
}

function quote(value) {
  return `"${String(value ?? '').replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n')}"`;
}

function diag(line, column, message, severity = 'error') {
  return { line, column, message, severity };
}

export function describeStep(step) {
  const a = step.args ?? [];
  switch (step.op) {
    case 'select': return `Keep ${a.flat().join(', ')}`;
    case 'remove': return `Remove ${a.flat().join(', ')}`;
    case 'rename': return `Rename ${a[0]} → ${a[1]}`;
    case 'cast': return `Convert ${a[0]} to ${a[1]}`;
    case 'filter': return `Keep rows where ${a[0]}`;
    case 'sort': return `Sort ${a[0]} ${a[1] ?? 'asc'}`;
    case 'limit': return `Keep first ${a[0]} rows`;
    case 'distinct': return `Remove duplicates by ${a.flat().join(', ') || 'all columns'}`;
    case 'derive': return `Calculate ${a[0]} = ${a[1]}`;
    case 'trim': return `Trim ${a.flat().join(', ')}`;
    case 'upper': return `Uppercase ${a.flat().join(', ')}`;
    case 'lower': return `Lowercase ${a.flat().join(', ')}`;
    case 'replace': return `Replace ${a[1]} with ${a[2]} in ${a[0]}`;
    case 'fill_down': return `Fill down ${a[0]}`;
    case 'fill_up': return `Fill up ${a[0]}`;
    case 'group_sum': return `Group by ${a[0]} and sum ${a[1]}`;
    case 'group_count': return `Count rows by ${a[0]}`;
    case 'unpivot': return `Unpivot ${Array.isArray(a[0]) ? a[0].join(', ') : a[0]}`;
    case 'key': return `Stable row key: ${a.flat().join(' + ')}`;
    case 'validate_not_null': return `Require ${a[0]}`;
    case 'validate_unique': return `Require unique ${a.flat().join(' + ')}`;
    case 'remove_blank_rows': return 'Remove blank rows';
    case 'remove_repeated_headers': return 'Remove repeated header rows';
    default: return `${step.op}(${a.map(String).join(', ')})`;
  }
}

export function operationTemplate(op, columns = []) {
  const first = columns[0] ?? 'column';
  const second = columns[1] ?? 'other_column';
  switch (op) {
    case 'select': return { op, args: [[first, second]] };
    case 'remove': return { op, args: [[first]] };
    case 'rename': return { op, args: [first, `${first}_renamed`] };
    case 'cast': return { op, args: [first, 'number'] };
    case 'filter': return { op, args: [`[${first}] != null`] };
    case 'sort': return { op, args: [first, 'asc'] };
    case 'limit': return { op, args: [1000] };
    case 'distinct': return { op, args: [[first]] };
    case 'derive': return { op, args: ['calculated_value', `[${first}]`] };
    case 'trim': return { op, args: [[first]] };
    case 'upper': return { op, args: [[first]] };
    case 'lower': return { op, args: [[first]] };
    case 'replace': return { op, args: [first, 'old', 'new'] };
    case 'fill_down': return { op, args: [first] };
    case 'fill_up': return { op, args: [first] };
    case 'group_sum': return { op, args: [first, second, `total_${second}`] };
    case 'group_count': return { op, args: [first, 'row_count'] };
    case 'unpivot': return { op, args: [[first, second], 'attribute', 'value'] };
    case 'key': return { op, args: [[first]] };
    case 'validate_not_null': return { op, args: [first] };
    case 'validate_unique': return { op, args: [[first]] };
    case 'remove_blank_rows':
    case 'remove_repeated_headers': return { op, args: [] };
    default: return { op, args: [] };
  }
}

export const operationCatalog = [
  ['select', 'Select columns'], ['remove', 'Remove columns'], ['rename', 'Rename column'], ['cast', 'Change type'],
  ['filter', 'Filter rows'], ['sort', 'Sort rows'], ['limit', 'Limit rows'], ['distinct', 'Remove duplicates'],
  ['derive', 'Calculated query column'], ['trim', 'Trim text'], ['upper', 'Uppercase'], ['lower', 'Lowercase'],
  ['replace', 'Replace text'], ['fill_down', 'Fill down'], ['fill_up', 'Fill up'], ['group_sum', 'Group and sum'],
  ['group_count', 'Group and count'], ['unpivot', 'Unpivot columns'], ['key', 'Set stable key'],
  ['validate_not_null', 'Validate not null'], ['validate_unique', 'Validate unique'],
  ['remove_blank_rows', 'Remove blank rows'], ['remove_repeated_headers', 'Remove repeated headers'],
].map(([op, label]) => ({ op, label }));
