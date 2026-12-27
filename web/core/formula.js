import { castValue, toDateIso, toNumber } from './utils.js';

const TWO_CHAR_OPERATORS = new Set(['>=', '<=', '==', '!=', '<>', '&&', '||', '**']);
const ONE_CHAR_OPERATORS = new Set(['+', '-', '*', '/', '%', '^', '>', '<', '=', '!', '&']);
const PRECEDENCE = new Map([
  ['or', 1], ['||', 1],
  ['and', 2], ['&&', 2],
  ['=', 3], ['==', 3], ['!=', 3], ['<>', 3], ['>', 3], ['<', 3], ['>=', 3], ['<=', 3],
  ['&', 4],
  ['+', 5], ['-', 5],
  ['*', 6], ['/', 6], ['%', 6],
  ['^', 7], ['**', 7],
]);

export function tokenizeFormula(expression) {
  const input = String(expression ?? '').trim().replace(/^=/, '');
  const tokens = [];
  let i = 0;
  while (i < input.length) {
    const char = input[i];
    if (/\s/.test(char)) {
      i += 1;
      continue;
    }
    if (char === '"' || char === "'") {
      const quote = char;
      let value = '';
      i += 1;
      while (i < input.length) {
        if (input[i] === '\\') {
          const next = input[i + 1];
          const escapes = { n: '\n', r: '\r', t: '\t', '\\': '\\', '"': '"', "'": "'" };
          value += escapes[next] ?? next;
          i += 2;
        } else if (input[i] === quote) {
          if (input[i + 1] === quote) {
            value += quote;
            i += 2;
          } else {
            i += 1;
            break;
          }
        } else {
          value += input[i];
          i += 1;
        }
      }
      tokens.push({ type: 'literal', value });
      continue;
    }
    if (char === '[') {
      const end = input.indexOf(']', i + 1);
      if (end < 0) throw new SyntaxError(`Unclosed column reference at position ${i + 1}`);
      tokens.push({ type: 'identifier', value: input.slice(i + 1, end).trim() });
      i = end + 1;
      continue;
    }
    const numberMatch = input.slice(i).match(/^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/);
    if (numberMatch) {
      tokens.push({ type: 'literal', value: Number(numberMatch[0]) });
      i += numberMatch[0].length;
      continue;
    }
    const identifierMatch = input.slice(i).match(/^[A-Za-z_$][A-Za-z0-9_$\.]*/);
    if (identifierMatch) {
      let raw = identifierMatch[0].trimEnd();
      const keyword = raw.toLowerCase();
      if (['true', 'false', 'null'].includes(keyword)) {
        tokens.push({ type: 'literal', value: keyword === 'null' ? null : keyword === 'true' });
      } else if (['and', 'or', 'not'].includes(keyword)) {
        tokens.push({ type: 'operator', value: keyword });
      } else {
        tokens.push({ type: 'identifier', value: raw });
      }
      i += identifierMatch[0].length;
      continue;
    }
    const pair = input.slice(i, i + 2);
    if (TWO_CHAR_OPERATORS.has(pair)) {
      tokens.push({ type: 'operator', value: pair });
      i += 2;
      continue;
    }
    if (ONE_CHAR_OPERATORS.has(char)) {
      tokens.push({ type: 'operator', value: char });
      i += 1;
      continue;
    }
    if ('(),'.includes(char)) {
      tokens.push({ type: char, value: char });
      i += 1;
      continue;
    }
    throw new SyntaxError(`Unexpected character ${JSON.stringify(char)} at position ${i + 1}`);
  }
  tokens.push({ type: 'eof', value: null });
  return tokens;
}

export function parseFormula(expression) {
  const tokens = tokenizeFormula(expression);
  let index = 0;
  const peek = () => tokens[index];
  const consume = (type, value = null) => {
    const token = tokens[index];
    if (token.type !== type || (value !== null && token.value !== value)) {
      throw new SyntaxError(`Expected ${value ?? type} but found ${token.value ?? token.type}`);
    }
    index += 1;
    return token;
  };

  function parsePrimary() {
    const token = peek();
    if (token.type === 'literal') {
      index += 1;
      return { type: 'literal', value: token.value };
    }
    if (token.type === 'identifier') {
      index += 1;
      const name = token.value;
      if (peek().type === '(') {
        consume('(');
        const args = [];
        if (peek().type !== ')') {
          while (true) {
            args.push(parseExpression(0));
            if (peek().type === ',') consume(',');
            else break;
          }
        }
        consume(')');
        return { type: 'call', name, args };
      }
      return { type: 'identifier', name };
    }
    if (token.type === '(') {
      consume('(');
      const expressionNode = parseExpression(0);
      consume(')');
      return expressionNode;
    }
    if (token.type === 'operator' && ['-', '+', '!', 'not'].includes(token.value)) {
      index += 1;
      return { type: 'unary', operator: token.value, argument: parseExpression(8) };
    }
    throw new SyntaxError(`Unexpected token ${token.value ?? token.type}`);
  }

  function parseExpression(minPrecedence) {
    let left = parsePrimary();
    while (true) {
      const token = peek();
      if (token.type !== 'operator') break;
      const precedence = PRECEDENCE.get(token.value);
      if (precedence === undefined || precedence < minPrecedence) break;
      index += 1;
      const rightAssociative = token.value === '^' || token.value === '**';
      const right = parseExpression(precedence + (rightAssociative ? 0 : 1));
      left = { type: 'binary', operator: token.value, left, right };
    }
    return left;
  }

  const ast = parseExpression(0);
  if (peek().type !== 'eof') throw new SyntaxError(`Unexpected token ${peek().value ?? peek().type}`);
  return ast;
}

export function compileFormula(expression) {
  const ast = parseFormula(expression);
  const dependencies = new Set();
  walk(ast, (node) => {
    if (node.type === 'identifier') dependencies.add(node.name);
  });
  return { expression: String(expression), ast, dependencies: [...dependencies] };
}

function walk(node, visit) {
  visit(node);
  if (node.type === 'unary') walk(node.argument, visit);
  if (node.type === 'binary') {
    walk(node.left, visit);
    walk(node.right, visit);
  }
  if (node.type === 'call') node.args.forEach((arg) => walk(arg, visit));
}

export function evaluateFormula(expressionOrCompiled, row = {}, context = {}) {
  const compiled = typeof expressionOrCompiled === 'string' ? compileFormula(expressionOrCompiled) : expressionOrCompiled;
  return evaluateNode(compiled.ast, row, normalizeContext(context));
}

export function tryEvaluateFormula(expressionOrCompiled, row = {}, context = {}) {
  try {
    return { value: evaluateFormula(expressionOrCompiled, row, context), error: null };
  } catch (error) {
    return { value: null, error: error instanceof Error ? error.message : String(error) };
  }
}

function normalizeContext(context) {
  const refreshDate = context.refreshDate ? new Date(context.refreshDate) : new Date();
  return {
    refreshDate: Number.isNaN(refreshDate.valueOf()) ? new Date() : refreshDate,
    variables: context.variables ?? {},
  };
}

function evaluateNode(node, row, context) {
  switch (node.type) {
    case 'literal':
      return node.value;
    case 'identifier':
      return resolveIdentifier(node.name, row, context);
    case 'unary':
      return applyUnary(node.operator, evaluateNode(node.argument, row, context));
    case 'binary':
      return applyBinary(node.operator, evaluateNode(node.left, row, context), () => evaluateNode(node.right, row, context));
    case 'call':
      return evaluateCall(node, row, context);
    default:
      throw new Error(`Unknown formula node: ${node.type}`);
  }
}

function resolveIdentifier(name, row, context) {
  if (Object.prototype.hasOwnProperty.call(row, name)) return row[name];
  const caseInsensitive = Object.keys(row).find((key) => key.toLowerCase() === String(name).toLowerCase());
  if (caseInsensitive !== undefined) return row[caseInsensitive];
  if (Object.prototype.hasOwnProperty.call(context.variables, name)) return context.variables[name];
  throw new Error(`Unknown column or variable: ${name}`);
}

function applyUnary(operator, value) {
  switch (operator) {
    case '-': return -numeric(value);
    case '+': return numeric(value);
    case '!':
    case 'not': return !truthy(value);
    default: throw new Error(`Unsupported unary operator: ${operator}`);
  }
}

function applyBinary(operator, left, getRight) {
  if (operator === 'and' || operator === '&&') return truthy(left) ? truthy(getRight()) : false;
  if (operator === 'or' || operator === '||') return truthy(left) ? true : truthy(getRight());
  const right = getRight();
  switch (operator) {
    case '+': return add(left, right);
    case '-': return numeric(left) - numeric(right);
    case '*': return numeric(left) * numeric(right);
    case '/': {
      const divisor = numeric(right);
      if (divisor === 0) throw new Error('Division by zero');
      return numeric(left) / divisor;
    }
    case '%': {
      const divisor = numeric(right);
      if (divisor === 0) throw new Error('Modulo by zero');
      return numeric(left) % divisor;
    }
    case '^':
    case '**': return numeric(left) ** numeric(right);
    case '&': return `${left ?? ''}${right ?? ''}`;
    case '=':
    case '==': return comparable(left) === comparable(right);
    case '!=':
    case '<>': return comparable(left) !== comparable(right);
    case '>': return compare(left, right) > 0;
    case '<': return compare(left, right) < 0;
    case '>=': return compare(left, right) >= 0;
    case '<=': return compare(left, right) <= 0;
    default: throw new Error(`Unsupported operator: ${operator}`);
  }
}

function evaluateCall(node, row, context) {
  const name = String(node.name).toUpperCase();
  if (name === 'IF') {
    if (node.args.length < 2 || node.args.length > 3) throw new Error('IF expects two or three arguments');
    return truthy(evaluateNode(node.args[0], row, context))
      ? evaluateNode(node.args[1], row, context)
      : node.args[2] ? evaluateNode(node.args[2], row, context) : null;
  }
  if (name === 'IFNULL') {
    if (node.args.length !== 2) throw new Error('IFNULL expects two arguments');
    const value = evaluateNode(node.args[0], row, context);
    return value === null || value === undefined || value === ''
      ? evaluateNode(node.args[1], row, context)
      : value;
  }
  if (name === 'COALESCE') {
    for (const argument of node.args) {
      const value = evaluateNode(argument, row, context);
      if (value !== null && value !== undefined && value !== '') return value;
    }
    return null;
  }
  return callFunction(node.name, node.args.map((argument) => evaluateNode(argument, row, context)), context);
}

function callFunction(rawName, args, context) {
  const name = String(rawName).toUpperCase();
  const fn = FUNCTIONS[name];
  if (!fn) throw new Error(`Unsupported function: ${rawName}`);
  return fn(args, context);
}

const FUNCTIONS = {
  ISNULL: ([value]) => value === null || value === undefined || value === '',
  ABS: ([value]) => Math.abs(numeric(value)),
  ROUND: ([value, digits = 0]) => round(numeric(value), numeric(digits)),
  FLOOR: ([value]) => Math.floor(numeric(value)),
  CEIL: ([value]) => Math.ceil(numeric(value)),
  MIN: (args) => Math.min(...args.map(numeric)),
  MAX: (args) => Math.max(...args.map(numeric)),
  CLAMP: ([value, minimum, maximum]) => Math.min(numeric(maximum), Math.max(numeric(minimum), numeric(value))),
  UPPER: ([value]) => String(value ?? '').toUpperCase(),
  LOWER: ([value]) => String(value ?? '').toLowerCase(),
  TRIM: ([value]) => String(value ?? '').trim(),
  LEN: ([value]) => String(value ?? '').length,
  CONCAT: (args) => args.map((value) => value ?? '').join(''),
  CONTAINS: ([value, search]) => String(value ?? '').toLowerCase().includes(String(search ?? '').toLowerCase()),
  STARTS_WITH: ([value, search]) => String(value ?? '').toLowerCase().startsWith(String(search ?? '').toLowerCase()),
  ENDS_WITH: ([value, search]) => String(value ?? '').toLowerCase().endsWith(String(search ?? '').toLowerCase()),
  REPLACE: ([value, search, replacement]) => String(value ?? '').split(String(search ?? '')).join(String(replacement ?? '')),
  NUMBER: ([value]) => {
    const result = toNumber(value);
    if (result === null) throw new Error(`Cannot convert ${JSON.stringify(value)} to number`);
    return result;
  },
  TEXT: ([value]) => String(value ?? ''),
  BOOL: ([value]) => castValue(value, 'boolean'),
  DATE: ([value]) => {
    const iso = toDateIso(value);
    if (!iso) throw new Error(`Invalid date: ${value}`);
    return iso;
  },
  YEAR: ([value]) => datePart(value, 'year'),
  MONTH: ([value]) => datePart(value, 'month'),
  DAY: ([value]) => datePart(value, 'day'),
  DAYS: ([later, earlier]) => Math.trunc((dateValue(later) - dateValue(earlier)) / 86_400_000),
  REFRESH_DATE: (_args, context) => context.refreshDate.toISOString().slice(0, 10),
  TODAY: (_args, context) => context.refreshDate.toISOString().slice(0, 10),
};

function numeric(value) {
  const number = toNumber(value);
  if (number === null) throw new Error(`Expected a number but received ${JSON.stringify(value)}`);
  return number;
}

function add(left, right) {
  if (typeof left === 'string' || typeof right === 'string') return `${left ?? ''}${right ?? ''}`;
  if (left === null || left === undefined) return numeric(right);
  if (right === null || right === undefined) return numeric(left);
  return numeric(left) + numeric(right);
}

function truthy(value) {
  if (typeof value === 'string') return value.trim() !== '' && !/^false$/i.test(value.trim());
  return Boolean(value);
}

function comparable(value) {
  if (typeof value === 'string') return value.trim().toLowerCase();
  return value;
}

function compare(left, right) {
  const leftNumber = toNumber(left);
  const rightNumber = toNumber(right);
  if (leftNumber !== null && rightNumber !== null) return leftNumber - rightNumber;
  const leftDate = Date.parse(left);
  const rightDate = Date.parse(right);
  if (!Number.isNaN(leftDate) && !Number.isNaN(rightDate)) return leftDate - rightDate;
  return String(left ?? '').localeCompare(String(right ?? ''), undefined, { numeric: true, sensitivity: 'base' });
}

function round(value, digits) {
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function dateValue(value) {
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) throw new Error(`Invalid date: ${value}`);
  return date.valueOf();
}

function datePart(value, part) {
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) throw new Error(`Invalid date: ${value}`);
  if (part === 'year') return date.getUTCFullYear();
  if (part === 'month') return date.getUTCMonth() + 1;
  return date.getUTCDate();
}
