"""Compare the isolated allocation experiment with exact rational shares."""
from fractions import Fraction
import json
from pathlib import Path
import random
import subprocess
import unittest

ROOT = Path(__file__).resolve().parents[1]
DRIVER = """
import { allocate } from './experiments/decimal.mjs';
import { readFileSync } from 'node:fs';
const cases = JSON.parse(readFileSync(0, 'utf8'));
const results = cases.map(([total, rows, scale]) => {
  const options = { precision: 38, scale, method: 'largest-remainder' };
  const parts = allocate(total, rows, options);
  try {
    return [parts, allocate(total, rows, { ...options, method: 'exact' })];
  } catch (error) {
    if (!(error instanceof RangeError) || error.message !== 'Indivisible shares') throw error;
    return [parts, null];
  }
});
process.stdout.write(JSON.stringify(results));
"""


def decimal_text(units, scale):
    digits = str(abs(units)).zfill(scale + 1)
    value = digits[:-scale] + "." + digits[-scale:] if scale else digits
    return ("-" if units < 0 else "") + value


def reference(total, rows, scale):
    units = abs(Fraction(total)) * 10**scale
    weights = [Fraction(row["weight"]) for row in rows]
    denominator = sum(weights)
    quotas = [units * weight / denominator for weight in weights]
    order = sorted(range(len(rows)), key=lambda i: (-(quotas[i] % 1), rows[i]["key"]))
    extra = set(order[:int(units) - sum(map(int, quotas))])
    sign = -1 if Fraction(total) < 0 else 1
    result = [{"key": row["key"], "amount": decimal_text(sign * (int(quotas[i]) + (i in extra)), scale),
               "adjusted": i in extra} for i, row in enumerate(rows)]
    return [result, None if extra else result]


class AllocationComparison(unittest.TestCase):
    def test_weighted_amounts_and_credits(self):
        rng = random.Random(1514090424)
        cases = []
        for trial in range(500):
            scale = rng.choice([0, 2, 6, 18, 38])
            amount = rng.randrange(10 ** rng.choice([1, 4, 18, 38]))
            rows = [{"key": f"invoice-{i:02}", "weight": decimal_text(
                rng.randrange(10**8), rng.randrange(9))} for i in range(rng.randrange(1, 13))]
            rows[0]["weight"] = "1"
            if trial % 3 == 0:
                for row in rows:
                    row["weight"] = "1.0"
            elif len(rows) > 1:
                rows[-1]["weight"] = "0"
            rng.shuffle(rows)
            for signed in (amount, -amount):
                for order in (rows, rows[::-1]):
                    cases.append([decimal_text(signed, scale), order, scale])
        run = subprocess.run(["node", "--input-type=module", "-e", DRIVER], cwd=ROOT,
                             input=json.dumps(cases), text=True, capture_output=True, timeout=60)
        self.assertEqual(run.returncode, 0, run.stderr)
        results = json.loads(run.stdout)
        self.assertEqual(len(cases), len(results))
        for index, (case, observed) in enumerate(zip(cases, results)):
            with self.subTest(case=index):
                self.assertEqual(observed, reference(*case))
                self.assertEqual(sum(Fraction(row["amount"]) for row in observed[0]), Fraction(case[0]))


if __name__ == "__main__":
    unittest.main()
