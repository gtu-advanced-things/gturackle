import { OracleError, fail } from './errors.js';

const decimalPattern = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i;
const marker = Buffer.from([0x4f, 0x4c, 0x54, 0x4e, 0xa2, 0xe5, 0x72, 0x2c]);
const zero = Object.freeze({ coefficient: 0n, scale: 0 });
const ten = exponent => 10n ** BigInt(exponent);
const magnitude = value => value < 0n ? -value : value;

export function isPackedNumber(value) {
  return value instanceof Uint8Array && value.length > marker.length && value.length <= marker.length + 22
    && marker.every((byte, index) => value[index] === byte);
}

export function decimal(value) {
  if (isPackedNumber(value)) value = numberText(value.subarray(marker.length));
  if (!(typeof value === 'string' || typeof value === 'bigint' || typeof value === 'number')) fail(1722);
  const match = decimalPattern.exec(String(value).trim());
  if (!match || !(match[2] || match[3])) fail(1722);
  const [, sign, whole, fraction = '', exponent = '0'] = match;
  const digits = (whole + fraction).replace(/^0+/, '');
  if (!digits) return zero;
  const scale = fraction.length - Number(exponent);
  const power = digits.length - scale - 1;
  if (power >= 126) fail(1426);
  if (power < -130) return zero;
  return { coefficient: BigInt((sign === '-' ? '-' : '') + digits), scale };
}

export function scaleTo({ coefficient, scale }, requested, round = true) {
  if (coefficient === 0n || requested === scale) return coefficient;
  if (requested > scale) return coefficient * ten(requested - scale);
  const divisor = ten(scale - requested);
  const quotient = coefficient / divisor;
  if (!round || magnitude(coefficient % divisor) * 2n < divisor) return quotient;
  return quotient + (coefficient < 0n ? -1n : 1n);
}

function significant(value, precision) {
  if (value.coefficient === 0n) return zero;
  const excess = magnitude(value.coefficient).toString().length - precision;
  if (excess <= 0) return value;
  const scale = value.scale - excess;
  return { coefficient: scaleTo(value, scale), scale };
}

function oraclePrecision(value) {
  const point = magnitude(value.coefficient).toString().length - value.scale;
  // NUMBER carries at most twenty base-100 digits. A leading half-digit
  // leaves room for thirty-nine decimal digits.
  return significant(value, point % 2 === 0 ? 40 : 39);
}

export function exactText({ coefficient, scale }) {
  if (coefficient === 0n) return '0';
  const digits = magnitude(coefficient).toString();
  const point = digits.length - scale;
  const number = point <= 0 ? '0.' + '0'.repeat(-point) + digits
    : point >= digits.length ? digits + '0'.repeat(point - digits.length)
      : digits.slice(0, point) + '.' + digits.slice(point);
  const trimmed = number.includes('.') ? number.replace(/0+$/, '').replace(/\.$/, '') : number;
  return (coefficient < 0n ? '-' : '') + trimmed;
}

export function exactOutput(value) {
  const text = numberText(value.subarray(marker.length));
  return text.includes('.') ? text : BigInt(text);
}

export function numberBytes(value) {
  if (isPackedNumber(value)) return Buffer.from(value.subarray(marker.length));
  const { coefficient, scale } = decimal(value);
  if (coefficient === 0n) return Buffer.from([128]);
  const negative = coefficient < 0n;
  const digits = magnitude(coefficient).toString();
  const point = digits.length - scale;
  const power = Math.ceil(point / 2) - 1;
  const leading = point - power * 2;
  let normalized = (leading === 1 ? '0' : '') + digits.replace(/0+$/, '');
  if (normalized.length % 2) normalized += '0';
  const bytes = [negative ? 62 - power : 193 + power];
  for (let index = 0; index < normalized.length; index += 2) {
    const pair = Number(normalized.slice(index, index + 2));
    bytes.push(negative ? 101 - pair : pair + 1);
  }
  if (negative && bytes.length < 22) bytes.push(102);
  if (bytes.length > 22) throw new OracleError(1426);
  return Buffer.from(bytes);
}

export function numberText(value) {
  if (value.length === 1 && value[0] === 128) return '0';
  const positive = value[0] >= 128;
  const power = positive ? value[0] - 193 : 62 - value[0];
  const end = !positive && value.at(-1) === 102 ? -1 : value.length;
  const digits = [...value.subarray(1, end)].map(byte => positive ? byte - 1 : 101 - byte);
  if (!digits.length || digits.some(digit => digit < 0 || digit > 99)) throw new RangeError('invalid Oracle NUMBER');
  const text = digits.map(digit => String(digit).padStart(2, '0')).join('');
  return exactText({ coefficient: BigInt((positive ? '' : '-') + text), scale: text.length - (power + 1) * 2 });
}

export function compareDecimal(left, right) {
  const scale = Math.max(left.scale, right.scale);
  const a = scaleTo(left, scale);
  const b = scaleTo(right, scale);
  return a < b ? -1 : a > b ? 1 : 0;
}

export function sqliteDecimal(value, packed = false) {
  const parsed = decimal(exactText(value));
  const text = exactText(parsed);
  if (packed) return Buffer.concat([marker, numberBytes(text)]);
  if (!text.includes('.')) {
    const integer = BigInt(text);
    if (BigInt.asIntN(64, integer) === integer) return integer;
  }
  const approximate = Number(text);
  if (Math.abs(approximate) < 1e126 && compareDecimal(parsed, decimal(approximate)) === 0) return approximate;
  return Buffer.concat([marker, numberBytes(text)]);
}

export function fitNumber(value, precision, scale) {
  if (value === null) return null;
  const parsed = decimal(value);
  if (!precision) return sqliteDecimal(oraclePrecision(parsed));
  const coefficient = scaleTo(parsed, Number(scale));
  if (magnitude(coefficient) >= ten(precision)) fail(1438);
  return sqliteDecimal({ coefficient, scale: Number(scale) }, precision >= 16 || precision - scale >= 16);
}

export function numberLiteral(value) {
  return sqliteDecimal(oraclePrecision(decimal(value)));
}

export function decimalArithmetic(operator, left, right) {
  if (operator === '*') return { coefficient: left.coefficient * right.coefficient, scale: left.scale + right.scale };
  if (operator === '/') {
    if (right.coefficient === 0n) fail(1476);
    const places = 44 + magnitude(right.coefficient).toString().length - magnitude(left.coefficient).toString().length;
    const numerator = places > 0 ? left.coefficient * ten(places) : left.coefficient;
    const denominator = places < 0 ? right.coefficient * ten(-places) : right.coefficient;
    return { coefficient: numerator / denominator, scale: left.scale - right.scale + places };
  }
  const scale = Math.max(left.scale, right.scale);
  const a = scaleTo(left, scale);
  const b = scaleTo(right, scale);
  return { coefficient: operator === '+' ? a + b : a - b, scale };
}

export function arithmeticResult(value) {
  return sqliteDecimal(oraclePrecision(value));
}
