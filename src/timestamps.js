import { fail } from './errors.js';

export const timestampCodes = Object.freeze({ TIMESTAMP: 180, TIMESTAMPTZ: 181, TIMESTAMPLTZ: 231 });
export const isTimestampType = type => type === 180 || type === 181 || type === 231;

const parts = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d\d):(\d\d):(\d\d)(?:\.(\d{1,9}))?)?(?: ?([+-]\d\d:\d\d|Z))?$/;
const stored = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{9}(?:[+-]\d\d:\d\d|Z)?$/;
const months = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const formatFields = /HH24|HH12|YYYY|TZH|TZM|MON|FF[1-9]?|HH|MI|SS|DD|MM|RR|YY|AM|PM|X/gi;
const restoreDate = (wall, offset = 0) => new Date(Date.parse(wall.replace(' ', 'T') + 'Z') + offset * 60_000);
const pad = (value, width = 2) => String(value).padStart(width, '0');

export function timestampType(declaration) {
  const match = /^(TIMESTAMP|TIMESTAMPTZ|TIMESTAMPLTZ)(?:\((\d+)\))?$/i.exec(declaration ?? '');
  if (!match) return null;
  const [, base, decimals = '6'] = match;
  const type = timestampCodes[base.toUpperCase()];
  const scale = Number(decimals);
  if (scale > 9) fail(30088, 'datetime/interval precision is out of range');
  const kind = type === 181 ? ' WITH TIME ZONE' : type === 231 ? ' WITH LOCAL TIME ZONE' : '';
  return { name: `TIMESTAMP(${scale})${kind}`, type, scale, size: type === 181 ? 13 : type === 180 && scale === 0 ? 7 : 11 };
}

export function isTimestamp(value) {
  return typeof value === 'string' && stored.test(value);
}

export function zoneMinutes(zone) {
  if (!zone || zone === 'Z') return 0;
  const [, sign, hour, min] = /^([+-])(\d\d):(\d\d)$/.exec(zone) ?? [];
  const offset = (Number(hour) * 60 + Number(min)) * (sign === '-' ? -1 : 1);
  if (!Number.isFinite(offset) || Number(min) > 59 || offset < -720 || offset > 840) {
    fail(1874, 'time zone hour must be between -12 and 14');
  }
  return offset;
}

function wallTime(date) {
  const year = date.getUTCFullYear();
  if (!Number.isFinite(year) || year < 1 || year > 9999) fail(1841, 'full year must be between -4713 and +9999, and not be 0');
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

export function timestampLiteral(value, format = false) {
  const match = parts.exec(String(value));
  if (!match) fail(1861);
  const [, year, month, day, hour = '00', minute = '00', second = '00', frac = '', zone = ''] = match;
  if (Number(month) < 1 || Number(month) > 12) fail(1843, 'not a valid month');
  if (Number(day) < 1 || Number(day) > 31) fail(1847, 'day of month must be between 1 and last day of month');
  if (Number(hour) > 23) fail(1850, 'hour must be between 0 and 23');
  if (Number(minute) > 59) fail(1851, 'minutes must be between 0 and 59');
  if (Number(second) > 59) fail(1852, 'seconds must be between 0 and 59');
  const wall = `${year}-${pad(month)}-${pad(day)} ${hour}:${minute}:${second}`;
  const local = restoreDate(wall);
  if (local.getUTCDate() !== Number(day) && Number.isFinite(local.getTime())) {
    if (format) fail(1839, 'date not valid for month specified');
    fail(1847, 'day of month must be between 1 and last day of month');
  }
  const at = zone ? restoreDate(wall, -zoneMinutes(zone)) : local;
  return wallTime(at) + '.' + frac.padEnd(9, '0') + (zone === 'Z' ? '+00:00' : zone);
}

export function timestampWall(value, zone = value.slice(29)) {
  return wallTime(restoreDate(value.slice(0, 19), typeof zone === 'number' ? zone : zoneMinutes(zone))) + value.slice(19, 29);
}

export function fitTimestamp(value, type, scale, sessionZone, parse) {
  if (value === null) return null;
  if (!isTimestamp(value)) value = parts.test(String(value).trim()) ? timestampLiteral(String(value).trim()) : parse(value);
  let wall = value.slice(0, 19);
  let zone = value.slice(29);
  if (type === 180) {
    if (zone) wall = timestampWall(value, zone === 'Z' ? sessionZone : zone).slice(0, 19);
    zone = '';
  } else if (!zone) {
    wall = wallTime(restoreDate(wall, -zoneMinutes(sessionZone)));
    zone = sessionZone;
  }
  if (type === 231) zone = 'Z';
  else if (zone === 'Z') zone = sessionZone;
  const fraction = value.slice(20, 29);
  const rounding = scale === 9 ? 0 : Number(fraction[scale]) >= 5 ? 1 : 0;
  const units = Number(fraction.slice(0, scale)) + rounding;
  const carry = units === 10 ** scale;
  if (carry) wall = wallTime(new Date(restoreDate(wall).getTime() + 1000));
  const rounded = scale === 0 ? '' : pad(carry ? 0 : units, scale);
  return wall + '.' + rounded.padEnd(9, '0') + zone;
}

export function clockTimestamp(now, type, scale, sessionZone) {
  if (!Number.isInteger(scale) || scale < 0 || scale > 9) fail(30088, 'datetime/interval precision is out of range');
  const value = wallTime(now) + '.' + pad(now.getUTCMilliseconds(), 3).padEnd(9, '0') + sessionZone;
  return fitTimestamp(value, type, scale, sessionZone);
}

export function supportsTimestampMask(model) {
  const raw = String(model).replace(/^FX/i, '');
  return raw.length > 0 && /^[ ./:-]*$/.test(raw.replace(formatFields, ''));
}

export function parseTimestamp(value, mask, now, hasZone, sessionZone) {
  const model = String(mask).toUpperCase().replace(/^FX/, '');
  if (!supportsTimestampMask(model)) fail(1821, 'date format not recognized');
  const matches = [...model.matchAll(formatFields)];
  const names = matches.map(([field]) => field);
  if (new Set(names).size !== names.length) fail(1810, 'format code appears twice');
  if (!hasZone && (names.includes('TZH') || names.includes('TZM'))) fail(1821, 'date format not recognized');
  const separators = text => text.replaceAll('.', '\\.').replaceAll(' ', ' +');
  let pattern = '^';
  let index = 0;
  const extracted = [];
  for (const match of matches) {
    const field = match[0];
    pattern += separators(model.slice(index, match.index));
    index = match.index + field.length;
    if (field === 'X') { pattern += '[.,]'; continue; }
    extracted.push(field.startsWith('FF') ? 'FF' : field);
    const formats = { YYYY: '\\d{4}', MON: '[A-Z]{3}', AM: '(?:AM|PM)', PM: '(?:AM|PM)', TZH: '[+-]\\d{1,2}', FF: '\\d{1,9}' };
    const width = field.length === 3 && field.startsWith('FF') ? `\\d{1,${field[2]}}` : null;
    pattern += '(' + (width ?? formats[field] ?? '\\d{1,2}') + ')';
  }
  pattern += separators(model.slice(index)) + '$';
  const result = new RegExp(pattern, 'i').exec(String(value).trim());
  if (!result) fail(1861);
  const fields = Object.fromEntries(extracted.map((field, at) => [field, result[at + 1].toUpperCase()]));
  const current = now.getUTCFullYear();
  const century = current - current % 100;
  let year = Number(fields.YYYY ?? current);
  if (fields.YY) year = century + Number(fields.YY);
  if (fields.RR) {
    const short = Number(fields.RR);
    year = century + short + (current % 100 >= 50 && short < 50 ? 100 : current % 100 < 50 && short >= 50 ? -100 : 0);
  }
  const month = fields.MON ? months.indexOf(fields.MON) + 1 : Number(fields.MM ?? now.getUTCMonth() + 1);
  const clock = fields.HH12 ?? fields.HH;
  if (clock && (Number(clock) < 1 || Number(clock) > 12)) fail(1849, 'hour must be between 1 and 12');
  const hour = clock ? Number(clock) % 12 + ((fields.AM ?? fields.PM) === 'PM' ? 12 : 0) : Number(fields.HH24 ?? 0);
  const tz = fields.TZH ? fields.TZH[0] + pad(fields.TZH.slice(1)) + ':' + pad(fields.TZM ?? 0) : sessionZone;
  return timestampLiteral(`${pad(year, 4)}-${pad(month)}-${pad(fields.DD ?? 1)} ${pad(hour)}:${pad(fields.MI ?? 0)}:${pad(fields.SS ?? 0)}`
    + (fields.FF ? '.' + fields.FF : '') + (hasZone ? tz : ''), true);
}

export function formatTimestamp(value, mask, sessionZone) {
  if (!supportsTimestampMask(mask)) fail(1821, 'date format not recognized');
  const zone = value.slice(29);
  const model = String(mask).replace(/^FX/i, '');
  if ((!zone || zone === 'Z') && /TZH|TZM/i.test(model)) fail(1821, 'date format not recognized');
  const text = zone ? timestampWall(value, zone === 'Z' ? sessionZone : zone) : value;
  const hour = Number(text.slice(11, 13));
  const fields = {
    YYYY: text.slice(0, 4), YY: text.slice(2, 4), RR: text.slice(2, 4), MM: text.slice(5, 7),
    MON: months[Number(text.slice(5, 7)) - 1], DD: text.slice(8, 10), HH24: text.slice(11, 13),
    HH12: pad(hour % 12 || 12), HH: pad(hour % 12 || 12), MI: text.slice(14, 16), SS: text.slice(17, 19),
    TZH: zone.slice(0, 3), TZM: zone.slice(4), AM: hour < 12 ? 'AM' : 'PM', PM: hour < 12 ? 'AM' : 'PM', X: '.'
  };
  return model.replace(formatFields, field => {
    const key = field.toUpperCase();
    if (key.startsWith('FF')) return text.slice(20, 20 + Number(key[2] ?? 9));
    return field === field.toLowerCase() ? fields[key].toLowerCase() : fields[key];
  });
}

export function comparableTimestamp(left, right, sessionZone) {
  if (!isTimestamp(left) && !isTimestamp(right)) return null;
  if (typeof left !== 'string' || typeof right !== 'string') return null;
  const a = isTimestamp(left) ? left : timestampLiteral(left);
  const b = isTimestamp(right) ? right : timestampLiteral(right);
  const type = a.length > 29 || b.length > 29 ? 181 : 180;
  return [fitTimestamp(a, type, 9, sessionZone).slice(0, 29), fitTimestamp(b, type, 9, sessionZone).slice(0, 29)];
}

export function timestampAtZone(value, zone, sessionZone) {
  if (value === null || zone === null) return null;
  const target = String(zone).toUpperCase() === 'UTC' ? '+00:00' : String(zone);
  zoneMinutes(target);
  const current = fitTimestamp(value, 181, 9, sessionZone, () => fail(1861));
  return current.slice(0, 29) + target;
}

export function extractTimestamp(field, value, sessionZone) {
  if (value === null) return null;
  const temporal = isTimestamp(value);
  const source = temporal ? value : timestampLiteral(value);
  const zone = source.slice(29);
  const text = zone === 'Z' ? timestampWall(source, sessionZone) : source;
  const offset = zoneMinutes(zone === 'Z' ? sessionZone : zone);
  const sign = offset < 0 ? -1 : 1;
  switch (field) {
    case 'YEAR': return Number(text.slice(0, 4));
    case 'MONTH': return Number(text.slice(5, 7));
    case 'DAY': return Number(text.slice(8, 10));
    case 'HOUR': if (temporal) return Number(text.slice(11, 13)); break;
    case 'MINUTE': if (temporal) return Number(text.slice(14, 16)); break;
    case 'SECOND': if (temporal) return text.slice(17, 29); break;
    case 'TIMEZONE_HOUR': if (zone) return sign * Math.floor(Math.abs(offset) / 60); break;
    case 'TIMEZONE_MINUTE': if (zone) return sign * (Math.abs(offset) % 60); break;
  }
  fail(30076, 'invalid extract field for extract source');
}
