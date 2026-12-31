// Test-only arithmetic experiment. No workbook types or defaults change.
function validate(scale, precision) {
  if (!Number.isInteger(precision) || precision < 1 || precision > 38 ||
      !Number.isInteger(scale) || scale < 0 || scale > precision) {
    throw new RangeError('Invalid experimental precision or scale');
  }
}

function decimal(text) {
  if (typeof text !== 'string' || text.length > 40 || !/^-?\d+(?:\.\d+)?$/.test(text)) {
    throw new TypeError('Expected a bounded decimal string');
  }
  const [whole, fraction = ''] = text.split('.');
  validate(fraction.length, whole.replace('-', '').length + fraction.length);
  return { units: BigInt(whole + fraction), scale: fraction.length };
}

function render(numerator, denominator, scale, precision, rounding) {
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
  const digits = String(units).padStart(scale + 1, '0');
  const sign = negative && units ? '-' : '';
  return sign + (scale ? digits.slice(0, -scale) + '.' + digits.slice(-scale) : digits);
}

// Keep the intermediate rational exact. Round only at the requested output.
export function calculate(left, operation, right, { scale, precision, rounding }) {
  validate(scale, precision);
  const a = decimal(left);
  const b = decimal(right);
  const x = 10n ** BigInt(a.scale);
  const y = 10n ** BigInt(b.scale);
  const output = (n, d) => render(n, d, scale, precision, rounding);
  switch (operation) {
    case '+': return output(a.units * y + b.units * x, x * y);
    case '-': return output(a.units * y - b.units * x, x * y);
    case '*': return output(a.units * b.units, x * y);
    case '/': return output(a.units * y, x * b.units);
    case '%': return output(a.units * b.units, x * y * 100n);
    default: throw new RangeError('Unknown operation');
  }
}
