// Test-only arithmetic experiment. No workbook types or defaults change.
function validate(scale, precision) {
  if (!Number.isInteger(precision) || precision < 1 || precision > 38 ||
      !Number.isInteger(scale) || scale < 0 || scale > precision) {
    throw new RangeError('Invalid experimental precision or scale');
  }
}

function decimal(text) {
  if (typeof text !== 'string' || text.length > 41 || !/^-?\d+(?:\.\d+)?$/.test(text)) {
    throw new TypeError('Expected a bounded decimal string');
  }
  const [whole, fraction = ''] = text.split('.');
  // At scale = precision, the zero before the point is only a placeholder.
  const integer = whole.replace('-', '');
  const integerDigits = integer === '0' && fraction.length ? 0 : integer.length;
  validate(fraction.length, integerDigits + fraction.length);
  return { units: BigInt(whole + fraction), scale: fraction.length };
}

function scaledUnits(numerator, denominator, scale, precision, rounding) {
  if (!['half-even', 'half-away', 'exact'].includes(rounding)) throw new RangeError('Choose a rounding mode');
  if (denominator === 0n) throw new RangeError('Division by zero');
  const negative = (numerator < 0n) !== (denominator < 0n);
  const n = (numerator < 0n ? -numerator : numerator) * 10n ** BigInt(scale);
  const d = denominator < 0n ? -denominator : denominator;
  let units = n / d;
  const remainder = n % d;
  if (rounding === 'exact' && remainder) throw new RangeError('Rounding required');
  if (2n * remainder > d || (2n * remainder === d && (rounding === 'half-away' || units % 2n))) units++;
  if (units >= 10n ** BigInt(precision)) throw new RangeError('Decimal overflow');
  return negative ? -units : units;
}

function formatUnits(value, scale) {
  const units = value < 0n ? -value : value;
  const digits = String(units).padStart(scale + 1, '0');
  const sign = value < 0n ? '-' : '';
  return sign + (scale ? digits.slice(0, -scale) + '.' + digits.slice(-scale) : digits);
}

// Keep the intermediate rational exact. Round only at the requested output.
export function calculate(left, operation, right, { scale, precision, rounding }) {
  validate(scale, precision);
  const a = decimal(left);
  const b = decimal(right);
  const x = 10n ** BigInt(a.scale);
  const y = 10n ** BigInt(b.scale);
  const output = (n, d) => formatUnits(scaledUnits(n, d, scale, precision, rounding), scale);
  switch (operation) {
    case '+': return output(a.units * y + b.units * x, x * y);
    case '-': return output(a.units * y - b.units * x, x * y);
    case '*': return output(a.units * b.units, x * y);
    case '/': return output(a.units * y, x * b.units);
    case '%': return output(a.units * b.units, x * y * 100n);
    default: throw new RangeError('Unknown operation');
  }
}

// Compare allocation methods without deciding a workbook policy. Always
// require an exactly representable total, even when shares may be rounded.
export function allocate(total, entries, { scale, precision, method }) {
  validate(scale, precision);
  if (method !== 'exact' && method !== 'largest-remainder') throw new RangeError('Choose an allocation method');
  if (!Array.isArray(entries) || !entries.length) throw new TypeError('Expected allocation entries');
  const amount = decimal(total);
  const signed = scaledUnits(amount.units, 10n ** BigInt(amount.scale), scale, precision, 'exact');
  const magnitude = signed < 0n ? -signed : signed;
  const seen = new Set();
  let commonScale = 0;
  const shares = Array.from(entries, entry => {
    const key = entry?.key;
    if (typeof key !== 'string' || !key.trim() || seen.has(key)) throw new TypeError('Expected unique nonblank keys');
    seen.add(key);
    const weight = decimal(entry.weight);
    if (weight.units < 0n) throw new RangeError('Negative weight');
    commonScale = Math.max(commonScale, weight.scale);
    return { key, weight };
  });
  const weights = shares.map(({ weight }) => weight.units * 10n ** BigInt(commonScale - weight.scale));
  const sum = weights.reduce((a, b) => a + b, 0n);
  if (!sum) throw new RangeError('A positive weight is required');

  let remaining = magnitude;
  const parts = shares.map(({ key }, index) => {
    const numerator = magnitude * weights[index];
    const units = numerator / sum;
    remaining -= units;
    return { key, units, remainder: numerator % sum, adjusted: false };
  });
  if (remaining && method === 'exact') throw new RangeError('Indivisible shares');
  if (remaining) {
    // Rank a copy so results retain input order. Equal remainders use the
    // exact key in UTF-16 order, independent of locale or source position.
    const ranked = [...parts].sort((a, b) => {
      if (a.remainder !== b.remainder) return a.remainder > b.remainder ? -1 : 1;
      return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    });
    for (const part of ranked) {
      if (!remaining) break;
      part.units++;
      part.adjusted = true;
      remaining--;
    }
  }
  return parts.map(({ key, units, adjusted }) => ({
    key, amount: formatUnits(signed < 0n ? -units : units, scale), adjusted,
  }));
}
