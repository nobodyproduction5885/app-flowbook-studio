import test from 'node:test';
import assert from 'node:assert/strict';
import { describeStep, formatFlow, operationTemplate, parseFlow, splitArgs } from '../web/core/flow.js';

test('parses and formats a multiline Flow query', () => {
  const text = `from "source_1"\n|> rename("Invoice No.", "invoice_id")\n|> cast("amount", "number")\n|> derive(\n  "open_amount",\n  "[amount] - [paid]"\n)\n|> filter("[open_amount] > 0")\n|> key(["invoice_id"])`;
  const parsed = parseFlow(text);
  assert.equal(parsed.valid, true);
  assert.equal(parsed.sourceRef, 'source_1');
  assert.deepEqual(parsed.steps.map((step) => step.op), ['rename', 'cast', 'derive', 'filter', 'key']);
  const roundTrip = parseFlow(formatFlow(parsed.sourceRef, parsed.steps));
  assert.equal(roundTrip.valid, true);
  assert.equal(roundTrip.steps.length, 5);
});

test('reports malformed and unknown operations', () => {
  const malformed = parseFlow('|> filter("[a] > 1")');
  assert.equal(malformed.valid, false);
  assert.match(malformed.diagnostics[0].message, /must start/i);
  const unknown = parseFlow('from "x"\n|> invent("a")');
  assert.equal(unknown.valid, true);
  assert.equal(unknown.diagnostics[0].severity, 'warning');
});

test('argument parser preserves nested arrays and formula strings', () => {
  assert.deepEqual(splitArgs('["a", "b"], "[amount] - [paid]", 10'), ['["a", "b"]', '"[amount] - [paid]"', '10']);
});

test('operation templates and descriptions are usable by the visual editor', () => {
  const template = operationTemplate('group_sum', ['vendor', 'amount']);
  assert.deepEqual(template.args, ['vendor', 'amount', 'total_amount']);
  assert.match(describeStep({ op: 'group_sum', args: template.args }), /Group by vendor/i);
});
