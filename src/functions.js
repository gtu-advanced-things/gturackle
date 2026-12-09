import { compareDecimal, decimal, exactOutput, isPackedNumber, numberLiteral, scaleTo } from './number.js';
import { fail } from './errors.js';
import { dateLiteral } from './sql.js';

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const DAY_MS = 86_400_000;
const ISO_DATE = /^\d{4}-\d{2}-\d{2} \d\d:\d\d:\d\d$/;
const DATE_FIELD = /HH24|YYYY|MON|MI|SS|DD|MM|RR|YY/g;
const TIMESTAMP_FIELD = /HH24|HH12|YYYY|MON|HH|MI|SS|DD|MM|RR|YY|AM|PM|X|FF[1-9]?/gi;
const FORMAT_SEPARATORS = /^[ ./:-]*$/;
const pad = value => String(value).padStart(2, '0');
const lastDay = date => {
  const next = new Date(date);
  next.setUTCMonth(next.getUTCMonth() + 1, 0);
  return next;
};

export function isDate(value) {
  return typeof value === 'string' && ISO_DATE.test(value);
}

function formatDate(date) {
  const year = date.getUTCFullYear();
  if (!Number.isInteger(year) || year < 1 || year > 9999) fail(1841, 'year must be between 1 and 9999');
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

function asDate(value, { dateFormat, now }) {
  const text = String(value);
  const canonical = isDate(value) ? dateLiteral(text, true) : parseDate(text, dateFormat(), now());
  return new Date(canonical.replace(' ', 'T') + 'Z');
}

export function supportsDateFormat(value) {
  const format = String(value).toUpperCase().replace(/^FX/, '');
  return format.length > 0 && FORMAT_SEPARATORS.test(format.replace(DATE_FIELD, ''));
}

export function supportsTimestampFormat(value) {
  return value.length > 0 && FORMAT_SEPARATORS.test(value.replace(TIMESTAMP_FIELD, ''));
}

function dateParts(text, model, fields, { exact = false, fullWidth = exact, optional = false } = {}) {
  const separators = value => exact ? value.replaceAll('.', '\\.')
    : value.replace(/[ ./:-]/g, optional ? '[^\\p{L}\\p{N}]?' : '[^\\p{L}\\p{N}]');
  let pattern = '^';
  let start = 0;
  for (const match of fields) {
    const [field] = match;
    pattern += separators(model.slice(start, match.index));
    pattern += field === 'MON' ? '([A-Z]{3})' : field === 'YYYY' ? '(\\d{4})'
      : fullWidth ? '(\\d{2})' : '(\\d{1,2})';
    start = match.index + field.length;
  }
  pattern += separators(model.slice(start)) + '$';
  const result = new RegExp(pattern, 'iu').exec(text);
  if (!result) return null;
  return Object.fromEntries(fields.map(([field], index) => [field, result[index + 1].toUpperCase()]));
}

function parseDate(value, format, now) {
  const mask = String(format).toUpperCase();
  if (!supportsDateFormat(mask)) fail(1821, 'date format not recognized');
  const exact = mask.startsWith('FX');
  const model = exact ? mask.slice(2) : mask;
  const fields = [...model.matchAll(DATE_FIELD)];
  if (new Set(fields.map(([field]) => field)).size !== fields.length) fail(1810, 'format code appears twice');
  const input = exact ? String(value) : String(value).trim();
  let values = dateParts(input, model, fields, { exact });
  if (!values && exact && dateParts(input, model, fields, { exact, fullWidth: false })) {
    fail(1862, 'the numeric value does not match the length of the format item');
  }
  if (!values && !exact) {
    if (!fields.some(([field]) => field === 'MON')) {
      values = dateParts(input, model, fields, { optional: true, fullWidth: true });
    }
    const timeFields = new Set(['HH24', 'MI', 'SS']);
    while (!values && fields.length > 1 && timeFields.has(fields.at(-1)[0])) {
      const { index } = fields.pop();
      values = dateParts(input, model.slice(0, index).replace(/[ ./:-]+$/, ''), fields);
    }
  }
  if (!values) fail(1861);
  const currentYear = now.getUTCFullYear();
  const century = currentYear - currentYear % 100;
  let year = Number(values.YYYY ?? currentYear);
  if (values.YY) year = century + Number(values.YY);
  if (values.RR) {
    const entered = Number(values.RR);
    const current = currentYear % 100;
    year = century + entered + (current >= 50 && entered < 50 ? 100 : current < 50 && entered >= 50 ? -100 : 0);
  }
  const month = values.MON ? MONTHS.indexOf(values.MON) + 1 : Number(values.MM ?? now.getUTCMonth() + 1);
  const day = Number(values.DD ?? 1);
  if (month < 1 || month > 12) fail(1843, 'not a valid month');
  const text = `${String(year).padStart(4, '0')}-${pad(month)}-${pad(day)} ${pad(values.HH24 ?? 0)}:${pad(values.MI ?? 0)}:${pad(values.SS ?? 0)}`;
  const date = new Date(text.replace(' ', 'T') + 'Z');
  if (day < 1 || day > 31) fail(1847, 'day of month must be between 1 and last day of month');
  if (Number(values.HH24) > 23) fail(1850, 'hour must be between 0 and 23');
  if (Number(values.MI) > 59) fail(1851, 'minutes must be between 0 and 59');
  if (Number(values.SS) > 59) fail(1852, 'seconds must be between 0 and 59');
  if (!Number.isFinite(date.getTime()) || date.getUTCDate() !== day) fail(1839, 'date not valid for month specified');
  return formatDate(date);
}

function toCharDate(date, model) {
  if (!supportsDateFormat(model)) fail(1821, 'date format not recognized');
  const text = formatDate(date);
  const fields = {
    YYYY: text.slice(0, 4), YY: text.slice(2, 4), RR: text.slice(2, 4),
    MM: text.slice(5, 7), MON: MONTHS[date.getUTCMonth()], DD: text.slice(8, 10),
    HH24: text.slice(11, 13), MI: text.slice(14, 16), SS: text.slice(17)
  };
  return String(model).replace(/^FX/i, '').replace(new RegExp(DATE_FIELD.source, 'gi'), field => {
    const result = fields[field.toUpperCase()];
    if (field === 'mon') return result.toLowerCase();
    if (field === 'Mon') return result[0] + result.slice(1).toLowerCase();
    return result;
  });
}

function toCharNumber(value, format) {
  const model = /^(FM)?([90]+)(?:([.D])([90]+))?$/i.exec(format);
  if (!model) fail(1481, 'invalid number format model');
  const [, fill, integer, decimalPoint, fraction = ''] = model;
  const rounded = scaleTo(decimal(value), fraction.length);
  const negative = rounded < 0n;
  const chars = String(negative ? -rounded : rounded).padStart(fraction.length + 1, '0');
  const cutoff = chars.length - fraction.length;
  const whole = chars.slice(0, cutoff);
  const cents = chars.slice(cutoff);
  if (whole.length > integer.length) return '#'.repeat(integer.length + fraction.length + (decimalPoint ? 1 : 0) + 1);
  const minimum = integer.includes('0') ? integer.length - integer.indexOf('0') : 0;
  const digits = whole === '0' && !minimum && decimalPoint ? '' : whole.padStart(minimum, '0');
  const formatted = digits + (decimalPoint ? '.' + cents : '');
  if (fill) return (negative ? '-' : '') + formatted.replace(/(\.\d*?)0+$/, (suffix, prefix) => {
    const minimumFraction = fraction.lastIndexOf('0') + 1;
    const trailing = Math.min(suffix.length - prefix.length, fraction.length - minimumFraction);
    return suffix.slice(0, suffix.length - trailing);
  });
  return ((negative ? '-' : '') + formatted).padStart(integer.length + fraction.length + (decimalPoint ? 2 : 1), ' ');
}

export function dateFunctions(context, numeric, truncate) {
  const varargs = fn => ({ fn, varargs: true });
  const date = value => asDate(value, context);
  return {
    DATE_LITERAL: value => value,
    FIT_DATE: value => value === null ? null : formatDate(date(value)),
    TO_DATE: varargs((...args) => {
      if (args.length < 1 || args.length > 2) fail(909);
      const [value, model = context.dateFormat()] = args;
      if (value === null || model === null) return null;
      return parseDate(value, model, context.now());
    }),
    TO_CHAR: varargs((...args) => {
      if (args.length < 1 || args.length > 2) fail(909);
      const [value, model] = args;
      if (value === null || model === null) return null;
      if (isDate(value)) return toCharDate(date(value), model ?? context.dateFormat());
      if (model === undefined) return String(isPackedNumber(value) ? exactOutput(value) : value);
      return toCharNumber(value, String(model));
    }),
    ADD_MONTHS: (value, offset) => {
      if (value === null || offset === null) return null;
      const current = date(value);
      const day = current.getUTCDate();
      const end = lastDay(current).getUTCDate() === day;
      current.setUTCMonth(current.getUTCMonth() + Math.trunc(Number(numeric(offset))), 1);
      const targetEnd = lastDay(current).getUTCDate();
      current.setUTCDate(end ? targetEnd : Math.min(day, targetEnd));
      return formatDate(current);
    },
    LAST_DAY: value => value === null ? null : formatDate(lastDay(date(value))),
    MONTHS_BETWEEN: (left, right) => {
      if (left === null || right === null) return null;
      const a = date(left);
      const b = date(right);
      const months = (a.getUTCFullYear() - b.getUTCFullYear()) * 12 + a.getUTCMonth() - b.getUTCMonth();
      if (a.getUTCDate() === b.getUTCDate() || (lastDay(a).getUTCDate() === a.getUTCDate()
          && lastDay(b).getUTCDate() === b.getUTCDate())) return months;
      const dayAndTime = item => item.getUTCDate() + (item.getUTCHours() * 3600 + item.getUTCMinutes() * 60 + item.getUTCSeconds()) / 86400;
      return months + (dayAndTime(a) - dayAndTime(b)) / 31;
    },
    TRUNC: varargs((...args) => {
      if (args.length < 1 || args.length > 2) fail(909);
      const [value, unit] = args;
      if (value === null || unit === null) return null;
      if (!isDate(value)) return truncate(value, unit ?? 0);
      const current = date(value);
      current.setUTCHours(0, 0, 0, 0);
      switch (String(unit ?? 'DD').toUpperCase()) {
        case 'DD': case 'DDD': case 'J': break;
        case 'MM': case 'MON': case 'MONTH': current.setUTCDate(1); break;
        case 'YYYY': case 'YY': case 'YEAR': current.setUTCMonth(0, 1); break;
        case 'Q': current.setUTCMonth(Math.floor(current.getUTCMonth() / 3) * 3, 1); break;
        case 'IW': current.setUTCDate(current.getUTCDate() - (current.getUTCDay() + 6) % 7); break;
        default: fail(1898, 'too many precision specifiers');
      }
      return formatDate(current);
    })
  };
}

function leftPad(value, length, padWith, right, numeric) {
  if (value === null || length === null || padWith === null) return null;
  const width = Math.trunc(Number(numeric(length)));
  if (width < 1) return null;
  if (width > 32767) fail(1489, 'result of string concatenation is too long');
  const text = [...String(value)];
  if (text.length >= width) return text.slice(0, width).join('');
  const fill = [...String(padWith)];
  if (!fill.length) return null;
  const padding = Array.from({ length: width - text.length }, (_, index) => fill[index % fill.length]).join('');
  return right ? text.join('') + padding : padding + text.join('');
}

function instr(text, needle, start, occurrence, numeric) {
  if ([text, needle, start, occurrence].includes(null)) return null;
  const offset = Math.trunc(Number(numeric(start)));
  let remaining = Math.trunc(Number(numeric(occurrence)));
  if (remaining < 1) fail(1428, 'argument out of range');
  if (!offset) return 0;
  const haystack = [...String(text)];
  const query = [...String(needle)];
  if (!query.length) return null;
  let pos = offset > 0 ? offset - 1 : Math.min(haystack.length + offset, haystack.length - query.length);
  while (pos >= 0 && pos + query.length <= haystack.length) {
    if (query.every((character, index) => character === haystack[pos + index]) && --remaining === 0) return pos + 1;
    pos += offset > 0 ? 1 : -1;
  }
  return 0;
}

const posixClasses = {
  alnum: '\\p{L}\\p{N}', alpha: '\\p{L}', blank: ' \\t', digit: '\\p{Nd}',
  lower: '\\p{Ll}', punct: '\\p{P}', space: '\\s', upper: '\\p{Lu}', xdigit: '0-9A-Fa-f',
  cntrl: '\\p{Cc}', graph: '\\p{L}\\p{M}\\p{N}\\p{P}\\p{S}',
  print: '\\p{L}\\p{M}\\p{N}\\p{P}\\p{S} ', word: '\\p{L}\\p{N}_'
};

function regexpLike(value, pattern, options = '') {
  if (value === null || pattern === null) return null;
  let syntax = String(pattern);
  if (Buffer.byteLength(syntax) > 512) fail(12733, 'regular expression too long');
  const settings = options === null ? '' : String(options);
  if (/[^icmnx]/.test(settings)) fail(904, 'invalid match parameter');
  const insensitive = settings.lastIndexOf('i') > settings.lastIndexOf('c');
  const flags = 'u' + (insensitive ? 'i' : '') + (settings.includes('m') ? 'm' : '') + (settings.includes('n') ? 's' : '');
  if (settings.includes('x')) syntax = syntax.replace(/\\.|\[[^\]]*\]|\s+/g, match => /^\s/.test(match) ? '' : match);
  syntax = syntax.replace(/\[:([a-z]+):\]/g, (_, name) => {
    if (!Object.hasOwn(posixClasses, name)) fail(12729, 'invalid character class in regular expression');
    return posixClasses[name];
  });
  try {
    return new RegExp(syntax, flags).test(String(value)) ? 1 : 0;
  } catch {
    fail(12725, 'invalid regular expression');
  }
}

export function scalarFunctions(numeric) {
  const varargs = (min, max, fn) => ({
    fn: (...args) => {
      if (args.length < min || args.length > max) fail(909);
      return fn(...args);
    },
    varargs: true
  });
  const text = value => value === null || value === '' ? null : String(isPackedNumber(value) ? exactOutput(value) : value);
  const numericType = value => typeof value === 'number' || typeof value === 'bigint' || isPackedNumber(value);
  const same = (left, right, asNumber) => {
    if (left === null || right === null) return left === right;
    if (!asNumber) return String(left) === String(right);
    return compareDecimal(decimal(left), decimal(right)) === 0;
  };
  const toNumber = value => value === null ? null : numberLiteral(value);
  const convert = (value, example) => numericType(example) ? toNumber(value) : text(value);
  function rank(values, greatest) {
    if (values.includes(null)) return null;
    const first = values[0];
    const compare = numericType(first) ? (value, result) => compareDecimal(decimal(value), decimal(result))
      : (value, result) => value < result ? -1 : Number(value > result);
    return values.map(value => convert(value, first)).reduce((result, value) => {
      const order = compare(value, result);
      return (greatest ? order > 0 : order < 0) ? value : result;
    });
  }
  return {
    TYPED_NVL: (left, right, type) => {
      if (type === 'text') return text(left ?? right);
      const alternative = toNumber(right);
      return left === null ? alternative : toNumber(left);
    },
    DECODE_MATCH: (value, search, type) => Number(same(value, search, type === 'number')),
    DECODE_RESULT: (value, type) => type === 'number' ? toNumber(value) : text(value),
    NVL: (left, right) => {
      if (left === null) return right;
      if (numericType(left)) {
        numeric(right);
        return left;
      }
      return text(left);
    },
    NVL2: (value, present, missing) => value === null ? convert(missing, present) : present,
    DECODE: varargs(3, 255, (value, ...parts) => {
      const hasDefault = parts.length % 2 === 1;
      const limit = parts.length - Number(hasDefault);
      const compareNumbers = numericType(parts[0]);
      for (let index = 0; index < limit; index += 2) {
        if (same(value, parts[index], compareNumbers)) return convert(parts[index + 1], parts[1]);
      }
      return hasDefault ? convert(parts.at(-1), parts[1]) : null;
    }),
    GREATEST: varargs(1, 127, (...args) => rank(args, true)),
    LEAST: varargs(1, 127, (...args) => rank(args, false)),
    UPPER: value => text(value)?.toUpperCase() ?? null,
    LOWER: value => text(value)?.toLowerCase() ?? null,
    INITCAP: value => text(value)?.toLowerCase().replace(/(^|[^\p{L}\p{N}])(\p{L})/gu,
      (_, separator, letter) => separator + letter.toUpperCase()) ?? null,
    LENGTHB: value => value === null ? null : value instanceof Uint8Array ? value.length : Buffer.byteLength(String(value)),
    LPAD: varargs(2, 3, (value, length, padWith = ' ') => leftPad(value, length, padWith, false, numeric)),
    RPAD: varargs(2, 3, (value, length, padWith = ' ') => leftPad(value, length, padWith, true, numeric)),
    INSTR: varargs(2, 4, (value, needle, start = 1, occurrence = 1) => instr(value, needle, start, occurrence, numeric)),
    REGEXP_LIKE: varargs(2, 3, regexpLike),
    REPLACE: varargs(2, 3, (value, search, replacement = null) => (
      value === null || search === null ? text(value) : text(String(value).replaceAll(String(search), () => String(replacement ?? '')))
    )),
    TRANSLATE: varargs(3, 3, (value, from, to) => {
      const inputs = [value, from, to].map(text);
      if (inputs.includes(null)) return null;
      const [original, source, replacement] = inputs.map(input => Array.from(input));
      const mapping = new Map();
      for (const [index, character] of source.entries()) {
        if (!mapping.has(character)) mapping.set(character, replacement[index] ?? '');
      }
      return original.map(character => mapping.get(character) ?? character).join('') || null;
    }),
    ASCII: varargs(1, 1, value => {
      const input = text(value);
      if (input === null) return null;
      const first = String.fromCodePoint(input.codePointAt(0));
      return Buffer.from(first).reduce((result, byte) => result * 256 + byte, 0);
    }),
    NCHR: varargs(1, 1, value => {
      if (value === null) return null;
      const code = Math.trunc(Number(numeric(value)));
      const unit = code & 0xffff;
      if (code < 0 || code > 0xffff_ffff || unit >= 0xd800 && unit <= 0xdfff) fail(29275, 'partial multibyte character');
      return String.fromCharCode(unit);
    }),
    NCHAR_LENGTHB: value => value === null ? null : Buffer.byteLength(String(value), 'utf16le'),
    CHR: varargs(1, 1, value => {
      if (value === null) return null;
      const code = Math.trunc(Number(numeric(value)));
      if (code < 0 || code > 0xffff_ffff) fail(1722);
      const bytes = Buffer.alloc(4);
      bytes.writeUInt32BE(code);
      const first = Math.max(0, bytes.findIndex(byte => byte !== 0));
      return bytes.subarray(code === 0 ? 3 : first).toString('utf8');
    }),
    SIGN: value => value === null ? null : Math.sign(Number(numeric(value))),
    HEXTORAW: value => {
      if (value === null) return null;
      const hex = String(value);
      if (!/^[0-9a-f]+$/i.test(hex)) fail(1465, 'invalid hex number');
      return Buffer.from(hex.length % 2 ? '0' + hex : hex, 'hex');
    },
    RAWTOHEX: value => {
      if (value === null) return null;
      const bytes = value instanceof Uint8Array ? Buffer.from(value) : Buffer.from(String(value));
      return bytes.toString('hex').toUpperCase();
    }
  };
}

export function addDateDays(value, days) {
  const time = Date.parse(value.replace(' ', 'T') + 'Z');
  return formatDate(new Date(time + Math.round(days * DAY_MS / 1000) * 1000));
}

export function dateDifference(left, right) {
  return (Date.parse(left.replace(' ', 'T') + 'Z') - Date.parse(right.replace(' ', 'T') + 'Z')) / DAY_MS;
}
