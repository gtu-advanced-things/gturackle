import { fail } from './errors.js';
import { timestampLiteral, timestampType } from './timestamps.js';

const plainName = /^[A-Za-z][A-Za-z0-9_$#]*/;
const numeric = /^(?:\d+(?:\.(?!\.)\d*)?|\.\d+)(?:e[+-]?\d+)?/i;
const operators = new Set(['(', ')', ',', '.', ';', '+', '-', '*', '/', '=', '<', '>', '<=', '>=', '<>', '!=', '^=', '||', ':=', '..', '=>', '%']);
const alternativeQuotes = { '[': ']', '{': '}', '(': ')', '<': '>' };

export const quoteName = value => '"' + String(value).replaceAll('"', '""') + '"';
export const quoteString = value => "'" + String(value).replaceAll("'", "''") + "'";

function scanQuoted(source, start, marker, code) {
  let value = '';
  for (let index = start + 1; index < source.length; index++) {
    const next = source[index];
    if (next !== marker) value += next;
    else if (source[index + 1] === marker) {
      value += marker;
      index++;
    } else {
      return { value, end: index + 1 };
    }
  }
  fail(code, undefined, start + 1);
}

function numberLiteral(value, offset) {
  const [mantissa, exponent = '0'] = value.split('E');
  const digits = mantissa.replace('.', '');
  const first = digits.search(/[1-9]/);
  if (first < 0) return '0';
  const point = mantissa.includes('.') ? mantissa.indexOf('.') : mantissa.length;
  const power = point - first - 1 + Number(exponent);
  if (power > 125) fail(1426, undefined, offset);
  return power < -130 ? '0' : value;
}

export function tokenize(source) {
  const tokens = [];
  let cursor = 0;
  while (cursor < source.length) {
    const rest = source.slice(cursor);
    const offset = cursor + 1;
    const first = rest[0];
    const pair = rest.slice(0, 2);
    if (/\s/u.test(first)) {
      cursor++;
      continue;
    }
    if (pair === '--') {
      const end = source.indexOf('\n', cursor);
      cursor = end < 0 ? source.length : end + 1;
      continue;
    }
    if (pair === '/*') {
      const end = source.indexOf('*/', cursor + 2);
      if (end < 0) fail(900, undefined, offset);
      cursor = end + 2;
      continue;
    }
    if (/^q'/i.test(pair)) {
      const open = rest[2];
      const end = source.indexOf((alternativeQuotes[open] ?? open) + "'", cursor + 3);
      if (!open || /\s/.test(open) || end < 0) fail(1756, undefined, offset);
      tokens.push({ kind: 'string', value: source.slice(cursor + 3, end), offset });
      cursor = end + 2;
      continue;
    }
    if (first === "'" || first === '"') {
      const { value, end } = scanQuoted(source, cursor, first, first === "'" ? 1756 : 1740);
      tokens.push({ kind: first === "'" ? 'string' : 'identifier', value, offset });
      cursor = end;
      continue;
    }
    if (first === ':' && rest[1] !== '=') {
      const name = /^(?:[A-Za-z][\w$#]*|\d+)/.exec(rest.slice(1));
      if (rest[1] === '"') {
        const { value, end } = scanQuoted(source, cursor + 1, '"', 1740);
        tokens.push({ kind: 'bind', value, offset });
        cursor = end;
      } else if (name) {
        tokens.push({ kind: 'bind', value: name[0].toUpperCase(), offset });
        cursor += name[0].length + 1;
      } else fail(911, undefined, offset);
      continue;
    }
    const number = numeric.exec(rest);
    const word = plainName.exec(rest);
    if (number || word) {
      const value = (number ?? word)[0].toUpperCase();
      tokens.push({ kind: number ? 'number' : 'word', value: number ? numberLiteral(value, offset) : value, offset });
      cursor += value.length;
      continue;
    }
    const operator = operators.has(pair) ? pair : first;
    if (!operators.has(operator)) fail(911, undefined, offset);
    tokens.push({ kind: 'symbol', value: operator, offset });
    cursor += operator.length;
  }
  return tokens;
}

export function keyword(token, name) {
  return token?.kind === 'word' && token.value === name;
}

export function symbol(token, value) {
  return token?.kind === 'symbol' && token.value === value;
}

export function identifier(token) {
  return token?.kind === 'identifier' || token?.kind === 'word';
}

export function requireName(token, number = 904) {
  if (!identifier(token) || token.value.length === 0 || Buffer.byteLength(token.value) > 128) {
    fail(number, undefined, token?.offset);
  }
  return token.value;
}

export function dateLiteral(value, allowTime = false) {
  const match = /^(\d{4})-(\d{1,2})-(\d{1,2})(?: (\d\d:\d\d:\d\d))?$/.exec(value);
  if (!match || (!allowTime && match[4])) fail(1861);
  const [, year, month, day, time = '00:00:00'] = match;
  if (year === '0000') fail(1841, 'full year must be between -4713 and +9999, and not be 0');
  if (Number(month) < 1 || Number(month) > 12) fail(1843, 'not a valid month');
  const canonical = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')} ${time}`;
  const date = new Date(canonical.replace(' ', 'T') + 'Z');
  if (Number(day) < 1 || Number(day) > 31 || (Number.isFinite(date.getTime()) && date.getUTCDate() !== Number(day))) {
    fail(1847, 'day of month must be between 1 and last day of month');
  }
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 19).replace('T', ' ') !== canonical) fail(1861);
  return canonical;
}

const rejectedNames = /^(?:SQLITE_|PRAGMA_|ORA_LITE_)/i;
const sqliteKeywords = new Set(['ATTACH', 'DETACH', 'PRAGMA', 'VACUUM', 'LIMIT', 'AUTOINCREMENT', 'REINDEX', 'CONFLICT', 'GLOB', 'INDEXED', 'RECURSIVE', 'WITHOUT', 'STRICT']);
const oracleReserved = new Set([
  'ALL', 'ALTER', 'AND', 'AS', 'BETWEEN', 'BY', 'CASE', 'CHAR', 'CHECK', 'CONNECT',
  'CREATE', 'DATE', 'DEFAULT', 'DELETE', 'DESC', 'DISTINCT', 'DROP', 'ELSE', 'EXISTS',
  'FROM', 'GROUP', 'HAVING', 'IN', 'INSERT', 'INTEGER', 'INTO', 'IS', 'JOIN', 'LIKE',
  'NOT', 'NULL', 'NUMBER', 'ON', 'OR', 'ORDER', 'SELECT', 'SET', 'TABLE', 'THEN',
  'UNION', 'UNIQUE', 'UPDATE', 'USER', 'VALUES', 'VIEW', 'WHEN', 'WHERE', 'WITH'
]);

export function schemaName(token) {
  const name = requireName(token);
  if (token.kind === 'word' && oracleReserved.has(name)) fail(904, undefined, token.offset);
  return name;
}

export function checkTokens(tokens) {
  const from = [false];
  const boundaries = ['SELECT', 'WHERE', 'GROUP', 'HAVING', 'ORDER', 'UNION', 'INTERSECT', 'EXCEPT', 'FETCH', 'OFFSET'];
  const createTarget = keyword(tokens[1], 'OR') && keyword(tokens[2], 'REPLACE') ? tokens[3] : tokens[1];
  const procedural = keyword(tokens[0], 'BEGIN') || keyword(tokens[0], 'DECLARE') ||
    keyword(tokens[0], 'CREATE') && (keyword(createTarget, 'PROCEDURE') || keyword(createTarget, 'FUNCTION') || keyword(createTarget, 'TRIGGER') || keyword(createTarget,'PACKAGE'));
  for (const [index, token] of tokens.entries()) {
    if (symbol(token, '%') && !procedural) fail(911, undefined, token.offset);
    if (identifier(token) && rejectedNames.test(token.value)) fail(942, undefined, token.offset);
    const identityLimit = keyword(token, 'LIMIT') && keyword(tokens[0], 'ALTER') && keyword(tokens[1], 'TABLE') &&
      keyword(tokens[index - 2], 'START') && keyword(tokens[index - 1], 'WITH') && keyword(tokens[index + 1], 'VALUE');
    const cursorLimit = procedural && keyword(token, 'LIMIT') && (() => {
      const statement=tokens.slice(0,index);const start=statement.findLastIndex(t=>symbol(t,';'))+1;
      const fetch=statement.findLastIndex(t=>keyword(t,'FETCH'));
      return fetch>=start && statement.slice(fetch+1).some(t=>keyword(t,'BULK'));
    })();
    const exceptionPragma = procedural && keyword(token, 'PRAGMA') && keyword(tokens[index + 1], 'EXCEPTION_INIT');
    if (token.kind === 'word' && sqliteKeywords.has(token.value) && !identityLimit && !cursorLimit && !exceptionPragma) fail(933, undefined, token.offset);
    if (token.kind === 'identifier' && !token.value) fail(904, undefined, token.offset);
    if (token.kind === 'string' && rejectedNames.test(token.value)
        && (['FROM', 'JOIN'].some(word => keyword(tokens[index - 1], word))
          || (from.at(-1) && symbol(tokens[index - 1], ',')) || symbol(tokens[index - 1], '.'))) {
      fail(942, undefined, token.offset);
    }
    if (symbol(token, '(')) from.push(false);
    else if (symbol(token, ')')) from.pop();
    else if (keyword(token, 'FROM')) from[from.length - 1] = true;
    else if (boundaries.some(word => keyword(token, word))) from[from.length - 1] = false;
  }
}

export function splitTopLevel(tokens, delimiter = ',') {
  let depth = 0;
  let start = 0;
  const parts = [];
  for (const [index, token] of tokens.entries()) {
    if (symbol(token, '(')) depth++;
    if (symbol(token, ')') && --depth < 0) fail(907, undefined, token.offset);
    if (depth === 0 && symbol(token, delimiter)) {
      parts.push(tokens.slice(start, index));
      start = index + 1;
    }
  }
  if (depth !== 0) fail(907);
  return [...parts, tokens.slice(start)];
}

export function validateQuery(tokens) {
  if (!keyword(tokens[0], 'SELECT') && !keyword(tokens[0], 'WITH')) fail(900);
  let depth = 0;
  let block;
  let fromClause = false;
  const blocks = [];
  for (const [index, token] of tokens.entries()) {
    if (symbol(token, '(')) depth++;
    if (symbol(token, ')')) depth--;
    if (depth !== 0) continue;
    if (keyword(token, 'SELECT')) {
      if (block && block.from === undefined) fail(923, undefined, token.offset);
      block = { select: index };
      blocks.push(block);
      fromClause = false;
    }
    if (keyword(token, 'FROM') && block && block.from === undefined) {
      if (index === block.select + 1 || (index === block.select + 2 && keyword(tokens[block.select + 1], 'DISTINCT'))) {
        fail(936, undefined, token.offset);
      }
      block.from = index;
      fromClause = true;
    }
    if (fromClause && keyword(token, 'AS') && !keyword(tokens[index + 1], 'OF')) fail(933, undefined, token.offset);
    if (['WHERE', 'GROUP', 'HAVING', 'ORDER', 'CONNECT', 'FETCH', 'OFFSET'].some(word => keyword(token, word))) fromClause = false;
    if (block && keyword(token, 'GROUP') && keyword(tokens[index + 1], 'BY')) block.group = index;
    if (block && ['HAVING', 'ORDER', 'FETCH', 'OFFSET', 'UNION', 'MINUS', 'EXCEPT', 'INTERSECT'].some(word => keyword(token, word))) {
      if (block.group !== undefined) block.groupEnd ??= index;
    }
    if (['INTO', 'FOR'].some(word => keyword(token, word))) fail(933, undefined, token.offset);
  }
  if (!block || block.from === undefined) fail(923);

  let setTypes;
  for (const {select, from, group, groupEnd} of blocks) {
    const modifier = ['DISTINCT', 'ALL', 'UNIQUE'].some(word => keyword(tokens[select + 1], word));
    const projections = splitTopLevel(tokens.slice(select + (modifier ? 2 : 1), from)).map(withoutAlias);
    if (projections.some(projection => projection.length === 0)) fail(936, undefined, tokens[from].offset);
    const grouping = group === undefined ? null : splitTopLevel(tokens.slice(group + 2, groupEnd));
    validateGrouping(projections, grouping);
    if (blocks.length > 1) {
      const types = projections.map(explicitGroup);
      if (setTypes && !types.includes('*') && !setTypes.includes('*')) {
        if (types.length !== setTypes.length) fail(1789);
        if (types.some((type, index) => type && setTypes[index] && type !== setTypes[index])) fail(1790);
      }
      if (setTypes?.length === types.length) setTypes = setTypes.map((type, index) => type ?? types[index]);
      else setTypes = types;
    }
  }
}

const aggregateFunctions = new Set(['AVG', 'COUNT', 'MAX', 'MIN', 'SUM', 'LISTAGG', 'STDDEV',
  'STDDEV_POP', 'STDDEV_SAMP', 'VARIANCE', 'VAR_POP', 'VAR_SAMP', 'MEDIAN']);
const expressionKeywords = new Set(['AS', 'ASC', 'BETWEEN', 'DESC', 'DISTINCT', 'ELSE', 'END', 'ESCAPE',
  'FALSE', 'FIRST', 'IS', 'LAST', 'NULLS', 'OVER', 'PARTITION', 'TRUE', 'BINARY_FLOAT', 'BINARY_DOUBLE',
  'VARCHAR', 'VARCHAR2', 'TIMESTAMP', 'LOCAL', 'RAW', ...oracleReserved]);
const signature = tokens => JSON.stringify(tokens.map(({ kind, value }) => [kind === 'word' ? 'identifier' : kind, value]));

export function withoutAlias(tokens) {
  const last = tokens.at(-1);
  const before = tokens.at(-2);
  if (!identifier(last) || keyword(last, 'END')) return tokens;
  if (keyword(before, 'AS')) return tokens.slice(0, -2);
  if (tokens.length > 1 && (identifier(before) || ['number', 'string', 'bind'].includes(before.kind) || symbol(before, ')'))
      && !keyword(before, 'DATE') && !expressionKeywords.has(last.value)) return tokens.slice(0, -1);
  return tokens;
}

export function querySources(tokens, ctePrefix = 'ORA_LITE_CTE_') {
  const scopes = [{}];
  const names = [];
  const ctes = [];
  const activeCte = name => scopes.findLast(scope => scope.ctes?.has(name))?.ctes.get(name);
  for (const [index, token] of tokens.entries()) {
    const scope = scopes.at(-1);
    if (keyword(token, 'WITH') && !scope.query) {
      const zone = keyword(tokens[index + 1], 'LOCAL') ? index + 2 : index + 1;
      if (!(keyword(tokens[zone], 'TIME') && keyword(tokens[zone + 1], 'ZONE'))) scope.ctes = new Map();
    }
    if (scope.ctes && !scope.query && identifier(token)
        && (keyword(tokens[index - 1], 'WITH') || symbol(tokens[index - 1], ','))) {
      if (scope.ctes.has(token.value)) fail(32031, 'illegal reference of a query name in WITH clause');
      const internal = ctePrefix + ctes.length;
      scope.ctes.set(token.value, internal);
      ctes.push({ index, internal });
    }
    if (keyword(token, 'SELECT')) {
      scope.query = true;
      scope.from = false;
    }
    if (scope.query && ['WHERE', 'GROUP', 'HAVING', 'ORDER', 'FETCH', 'OFFSET', 'CONNECT',
      'UNION', 'INTERSECT', 'EXCEPT', 'MINUS', 'START', 'FOR'].some(word => keyword(token, word))) scope.from = false;
    if (scope.query && (keyword(token, 'FROM') || keyword(token, 'JOIN') || scope.from && symbol(token, ','))) {
      scope.from = true;
      if (identifier(tokens[index + 1])) {
        const qualified = symbol(tokens[index + 2], '.') && identifier(tokens[index + 3]);
        const start = index + 1;
        const end = start + (qualified ? 3 : 1);
        const object = tokens[end - 1];
        const schema = qualified ? tokens[start].value : null;
        names.push({ schema, object, start, end, depth: scopes.length - 1, cte: schema === null ? activeCte(object.value) : undefined,
          functionCall: symbol(tokens[end], '(') });
      } else if (symbol(tokens[index + 1], '(')) {
        let from = index + 2;
        while (symbol(tokens[from], '(')) from++;
        if (!keyword(tokens[from], 'SELECT') && !keyword(tokens[from], 'WITH')) fail(933);
      } else if (tokens[index + 1]?.kind === 'string') fail(942, undefined, tokens[index + 1].offset);
    }
    if (symbol(token, '(')) scopes.push({});
    else if (symbol(token, ')')) scopes.pop();
  }
  return { sources: names, ctes };
}

export function sourceAlias(token) {
  return identifier(token) && (token.kind === 'identifier' || !expressionBoundaries.has(token.value)
    && !['NATURAL', 'PIVOT', 'UNPIVOT', 'MODEL', 'SAMPLE', 'MATCH_RECOGNIZE'].includes(token.value));
}

function explicitGroup(tokens) {
  const [first, second] = tokens;
  if (tokens.some(token => symbol(token, '*')) && (tokens.length === 1 || symbol(tokens.at(-2), '.'))) return '*';
  if (tokens.length !== 1) return keyword(first, 'DATE') && second?.kind === 'string' && tokens.length === 2 ? 'date' : null;
  if (first?.kind === 'number') return 'number';
  if (first?.kind === 'string' && first.value !== '') return 'character';
  return null;
}

function groupFacts(tokens, groupingExpressions = []) {
  let aggregate = false;
  const references = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    const grouped = groupingExpressions.find(expression =>
      signature(tokens.slice(index, index + expression.length)) === signature(expression)
      && !symbol(tokens[index - 1], '.') && !symbol(tokens[index + expression.length], '.'));
    if (grouped) {
      index += grouped.length - 1;
      continue;
    }
    if (symbol(token, '(') && ['SELECT', 'WITH'].some(word => keyword(tokens[index + 1], word))) {
      index = closingParen(tokens, index);
      continue;
    }
    if (!identifier(token)) continue;
    if (symbol(tokens[index + 1], '(')) {
      if (aggregateFunctions.has(token.value) && token.kind === 'word') {
        const end = closingParen(tokens, index + 1);
        if (!keyword(tokens[end + 1], 'OVER')) {
          aggregate = true;
          index = end;
        }
      }
      continue;
    }
    if (token.kind === 'word' && (expressionKeywords.has(token.value) || pseudocolumns.has(token.value))) continue;
    let end = index + 1;
    while (symbol(tokens[end], '.') && identifier(tokens[end + 1])) end += 2;
    references.push(tokens.slice(index, end).filter(identifier).map(part => part.value));
    index = end - 1;
  }
  return { aggregate, references };
}

function validateGrouping(projections, grouping) {
  if (!grouping && !projections.some(expression => expression.some(token => keyword(token, token.value) && aggregateFunctions.has(token.value)))) return;
  if (grouping?.some(expression => expression.some(token => ['ROLLUP', 'CUBE', 'SETS'].some(word => keyword(token, word))))) return;
  const facts = projections.map(expression => groupFacts(expression, grouping ?? []));
  if (!grouping) {
    if (facts.some(item => item.aggregate) && facts.some(item => item.references.length)) fail(937);
    return;
  }
  const simple = grouping.filter(expression => expression.every((token, index) => index % 2 === 0 ? identifier(token) : symbol(token, '.')))
    .map(expression => expression.filter(identifier).map(token => token.value));
  for (const { references } of facts) {
    for (const reference of references) {
      if (!simple.some(parts => reference.join('.') === parts.join('.')
        || ((reference.length === 1 || parts.length === 1) && reference.at(-1) === parts.at(-1)))) fail(979);
    }
  }
}

function closingParen(tokens, start) {
  let depth = 0;
  for (let index = start; index < tokens.length; index++) {
    if (symbol(tokens[index], '(')) depth++;
    if (symbol(tokens[index], ')') && --depth === 0) return index;
  }
  fail(907, undefined, tokens[start]?.offset);
}

function rowLimit(tokens, user) {
  let depth = 0;
  let start = -1;
  for (const [index, token] of tokens.entries()) {
    if (symbol(token, '(')) depth++;
    if (symbol(token, ')')) depth--;
    if (depth === 0 && (keyword(token, 'FETCH') || keyword(token, 'OFFSET'))) {
      start = index;
      break;
    }
  }
  if (start < 0) return { tokens, suffix: '' };
  const tail = tokens.slice(start);
  const oneOf = (token, ...names) => names.some(name => keyword(token, name));
  let percent;
  const takeCount = (allowImplicit, offset) => {
    const end = rootIndex(tail, token => oneOf(token, 'ROW', 'ROWS'));
    if (end < 0 || (!allowImplicit && end === 0)) fail(933);
    const expression = tail.splice(0, end + 1).slice(0, -1);
    if (!expression.length) return '1';
    if (!offset && keyword(expression.at(-1), 'PERCENT')) {
      expression.pop();
      if (!expression.length) fail(936);
      percent = translate(expression, user);
      return null;
    }
    return `ORA_LITE_ROW_COUNT(${translate(expression, user)}, ${offset ? 1 : 0})`;
  };
  let offset;
  let limit = '-1';
  let ties = false;
  if (keyword(tail[0], 'OFFSET')) {
    tail.shift();
    offset = takeCount(false, true);
  }
  if (tail.length) {
    if (!keyword(tail.shift(), 'FETCH') || !oneOf(tail.shift(), 'FIRST', 'NEXT')) fail(933);
    limit = takeCount(true, false);
    if (keyword(tail[0], 'WITH') && keyword(tail[1], 'TIES')) {
      tail.splice(0, 2);
      ties = true;
    } else if (!keyword(tail.shift(), 'ONLY')) fail(933);
    if (tail.length) fail(933);
  }
  const query = tokens.slice(0, start);
  const order = rootIndex(query, (token, index) => keyword(token, 'ORDER') && keyword(query[index + 1], 'BY'));
  if (ties && order >= 0) return { tokens: query, offset, limit, percent, order, suffix: '' };
  if (percent !== undefined) return { tokens: query, offset, percent, suffix: '' };
  // SQLite's comma spelling keeps Oracle's OFFSET binds ahead of the fetch binds.
  return { tokens: tokens.slice(0, start), suffix: ` LIMIT ${offset ? offset + ', ' : ''}${limit}` };
}

function rootIndex(tokens, predicate, start = 0) {
  let depth = 0;
  for (let index = start; index < tokens.length; index++) {
    const token = tokens[index];
    if (depth === 0 && predicate(token, index)) return index;
    if (symbol(token, '(')) depth++;
    if (symbol(token, ')')) depth--;
  }
  return -1;
}

export function preciseNumber(expression) {
  const signed = expression.length === 2 && (symbol(expression[0], '-') || symbol(expression[0], '+'));
  const token = expression[signed ? 1 : 0];
  if (expression.length !== (signed ? 2 : 1) || token?.kind !== 'number') return null;
  const significand = token.value.split('E', 1)[0].replace('.', '').replace(/^0+/, '');
  if (significand.length <= 15 || significand.length > 38) return null;
  return (signed && symbol(expression[0], '-') ? '-' : '') + token.value;
}

const word = value => ({ kind: 'word', value });
const fragment = value => ({ kind: 'fragment', value });

const outerJoinMarker = (tokens, index) =>
  symbol(tokens[index], '(') && symbol(tokens[index + 1], '+') && symbol(tokens[index + 2], ')');

const hasLegacyOuterJoin = tokens => tokens.some((_token, index) => outerJoinMarker(tokens, index));

export const requiresQueryShape = tokens => hasLegacyOuterJoin(tokens)
  || tokens.some((token, index) => keyword(token, 'TIES') && keyword(tokens[index - 1], 'WITH'));

export function positionQueryBinds(tokens) {
  if (!tokens.some(token => token.kind === 'bind' && !token.position)
    || !requiresQueryShape(tokens) && !tokens.some(token => keyword(token, 'ROWNUM'))) return tokens;
  // Join predicates, hidden sort keys, and row limits can change bind order.
  let position = 0;
  return tokens.map(token => token.kind === 'bind' ? { ...token, position: ++position } : token);
}

function logicalParts(tokens, operator) {
  const parts = [];
  let start = 0;
  let depth = 0;
  let cases = 0;
  let between = false;
  for (const [index, token] of tokens.entries()) {
    if (symbol(token, '(')) depth++;
    if (symbol(token, ')')) depth--;
    if (depth !== 0) continue;
    if (keyword(token, 'CASE')) cases++;
    if (keyword(token, 'END')) cases--;
    if (cases !== 0) continue;
    if (keyword(token, 'BETWEEN')) between = true;
    if (keyword(token, 'AND') && between) between = false;
    else if (keyword(token, operator)) {
      parts.push(tokens.slice(start, index));
      start = index + 1;
    }
  }
  return [...parts, tokens.slice(start)];
}

function conjuncts(tokens) {
  while (symbol(tokens[0], '(') && closingParen(tokens, 0) === tokens.length - 1) tokens = tokens.slice(1, -1);
  if (logicalParts(tokens, 'OR').length > 1) return [tokens];
  const parts = logicalParts(tokens, 'AND');
  return parts.length === 1 ? parts : parts.flatMap(conjuncts);
}

function querySource(tokens) {
  const inline = symbol(tokens[0], '(');
  const nameEnd = inline ? closingParen(tokens, 0) + 1
    : symbol(tokens[1], '.') ? 3 : 1;
  const alias = tokens[nameEnd] ?? tokens[nameEnd - 1];
  if (!identifier(alias) || tokens.length > nameEnd + 1) fail(933, undefined, alias?.offset);
  return { alias: alias.value, columns: tokens[0].sourceColumns ?? [], tokens };
}

function* blockIndexes(tokens) {
  for (let index = 0; index < tokens.length; index++) {
    if (symbol(tokens[index], '(') && (keyword(tokens[index + 1], 'SELECT') || keyword(tokens[index + 1], 'WITH'))) {
      index = closingParen(tokens, index);
    } else yield index;
  }
}

const blockHasMarker = tokens => blockIndexes(tokens).some(index => outerJoinMarker(tokens, index));

function outerJoinPredicate(tokens, sources) {
  const marked = new Set();
  const ordinary = new Set();
  const stripped = [];
  let subquery = false;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (symbol(token, '(') && (keyword(tokens[index + 1], 'SELECT') || keyword(tokens[index + 1], 'WITH'))) {
      const end = closingParen(tokens, index);
      stripped.push(...tokens.slice(index, end + 1));
      index = end;
      subquery = true;
      continue;
    }
    if (outerJoinMarker(tokens, index)) fail(920, undefined, token.offset);
    let end = index + 1;
    if (identifier(token)) {
      while (symbol(tokens[end], '.') && identifier(tokens[end + 1])) end += 2;
      const marker = outerJoinMarker(tokens, end);
      if (marker || !symbol(tokens[end], '(')) {
        const column = tokens[end - 1];
        const candidates = end > index + 1 ? sources.filter(source => source.alias === tokens[end - 3].value)
          : sources.filter(source => source.columns.includes(column.value));
        if (marker && candidates.length !== 1) fail(candidates.length ? 918 : 904, undefined, column.offset);
        if (candidates.length === 1) (marker ? marked : ordinary).add(candidates[0]);
      }
      stripped.push(...tokens.slice(index, end));
      index = end - 1 + (marker ? 3 : 0);
    } else stripped.push(token);
  }
  if (marked.size > 1) fail(1468);
  const [target] = marked;
  const branches = logicalParts(tokens, 'OR');
  if (target && branches.length > 1 && branches.some(branch => !blockHasMarker(branch))) fail(1719);
  if (target && subquery) fail(1799);
  if (target && ordinary.has(target)) fail(1416);
  return { tokens: stripped, target, ordinary };
}

function legacyOuterJoinBlock(tokens) {
  const select = rootIndex(tokens, token => keyword(token, 'SELECT'));
  if (select < 0 || !blockHasMarker(tokens.slice(select))) return tokens;
  const from = rootIndex(tokens, token => keyword(token, 'FROM'), select + 1);
  const where = rootIndex(tokens, token => keyword(token, 'WHERE'), from + 1);
  const end = rootIndex(tokens, token => ['GROUP', 'HAVING', 'ORDER', 'CONNECT', 'START'].some(key => keyword(token, key)), where + 1);
  const sourcesEnd = where < 0 ? (end < 0 ? tokens.length : end) : where;
  const fromTokens = tokens.slice(from + 1, sourcesEnd);
  if (rootIndex(fromTokens, token => keyword(token, 'JOIN')) >= 0) fail(25156);
  const filter = where < 0 ? [] : tokens.slice(where + 1, end < 0 ? undefined : end);
  if (where < 0 || blockHasMarker(tokens.slice(select, where)) || end >= 0 && blockHasMarker(tokens.slice(end))) fail(30563);

  const sources = splitTopLevel(fromTokens).map(querySource);
  const conditions = conjuncts(filter).map(part => outerJoinPredicate(part, sources));
  const outer = new Set(conditions.filter(condition => condition.target && condition.ordinary.size).map(({ target }) => target));
  if (sources.length === 2 && outer.size > 1) fail(1416);
  const predicates = conditions.filter(({ target }) => !outer.has(target)).map(({ tokens }) => tokens);
  const and = parts => parts.flatMap((part, index) => [...(index ? [word('AND')] : []),
    { kind: 'symbol', value: '(' }, ...part, { kind: 'symbol', value: ')' }]);
  const joined = sources.flatMap((source, index) => {
    // A two-source right join preserves the original order of columns in SELECT *.
    const right = sources.length === 2 && outer.has(sources[0]);
    if (!index) return source.tokens;
    const target = right ? sources[0] : source;
    if (!outer.has(target)) return [word('CROSS'), word('JOIN'), ...source.tokens];
    const matching = conditions.filter(condition => condition.target === target);
    if (!right && matching.some(condition => [...condition.ordinary].some(source => sources.indexOf(source) >= index))) fail(933);
    return [word(right ? 'RIGHT' : 'LEFT'), word('JOIN'), ...source.tokens, word('ON'),
      ...and(matching.map(condition => condition.tokens))];
  });
  if (sources.length > 2 && outer.has(sources[0])) fail(933);
  return [...tokens.slice(0, from + 1), ...joined, ...(predicates.length ? [word('WHERE'), ...and(predicates)] : []),
    ...(end < 0 ? [] : tokens.slice(end))];
}

function legacyOuterJoins(tokens) {
  if (!hasLegacyOuterJoin(tokens)) return tokens;
  const split = rootIndex(tokens, setOperator);
  if (split < 0) return legacyOuterJoinBlock(tokens);
  const next = split + 1 + Number(keyword(tokens[split + 1], 'ALL') || keyword(tokens[split + 1], 'DISTINCT'));
  return [...legacyOuterJoinBlock(tokens.slice(0, split)), ...tokens.slice(split, next), ...legacyOuterJoins(tokens.slice(next))];
}

function rankedLimitPlan(tokens, { offset, limit, percent, order }, user) {
  const select = rootIndex(tokens, token => keyword(token, 'SELECT'));
  const from = rootIndex(tokens, token => keyword(token, 'FROM'), select + 1);
  const rawItems = setSelectItems(tokens, select);
  const hasWildcard = rawItems.some(item => explicitGroup(item) === '*');
  const compound = rootIndex(tokens, setOperator) >= 0;
  const distinct = keyword(tokens[select + 1], 'DISTINCT') || keyword(tokens[select + 1], 'UNIQUE');
  const items = hasWildcard ? expandRankedWildcard(tokens, rawItems, from, order, compound) : rawItems;
  const expressions = items.map(withoutAlias);
  const labels = items.map(setLabel);

  const columns = labels.map((_name, index) => 'C' + index);
  const hidden = [];
  const orderKeys = splitTopLevel(orderNulls(tokens).slice(order + 2)).map(term => {
    const expression = term.slice(0, -2 - Number(['ASC', 'DESC'].some(word => keyword(term.at(-3), word))));
    const [key] = expression;
    const ordinal = expression.length === 1 && key?.kind === 'number' && /^\d+$/.test(key.value);
    let index = ordinal ? Number(key.value) - 1 : -1;
    if (ordinal && !columns[index]) fail(1785, 'ORDER BY item must be the number of a SELECT-list expression', key.offset);
    if (index === -1 && expression.length === 1 && identifier(key)) index = labels.indexOf(key.value);
    if (index < 0) index = expressions.findIndex(item => signature(item) === signature(expression));
    let column = columns[index];
    if (!column) {
      if (compound) fail(1785, 'ORDER BY item must be the number of a SELECT-list expression', key?.offset);
      if (distinct) fail(933, 'FETCH WITH TIES on DISTINCT requires projected sort keys');
      column = 'K' + hidden.length;
      hidden.push({ column, expression });
    }
    return column + ' ' + term.slice(expression.length).map(literalSql).join(' ');
  }).join(', ');
  const count = percent === undefined ? limit
    : `(SELECT ORA_LITE_PERCENT_LIMIT(COUNT(*), ${percent}) FROM ORA_LITE_TIE_INPUT)`;
  const projection = columns.map((column, index) => column + ' AS ' + quoteName(labels[index])).join(', ');
  const inputColumns = [...columns, ...hidden.map(key => key.column)];
  const comma = { kind: 'symbol', value: ',' };
  const start = from - rawItems.reduce((length, item) => length + item.length, rawItems.length - 1);
  const bodyTokens = [
    ...tokens.slice(0, start),
    ...items.flatMap((item, index) => index ? [comma, ...item] : item),
    ...hidden.flatMap(key => [comma, fragment(translate(key.expression, user))]),
    ...tokens.slice(from, order)
  ];
  const render = body => `WITH ORA_LITE_TIE_INPUT(${inputColumns.join(', ')}) AS MATERIALIZED (${body}),
    ORA_LITE_TIE_BOUNDS AS (SELECT ${offset ?? 0} AS FIRST_ROW, ${count} AS N),
    ORA_LITE_TIE_RANKS AS (
      SELECT *, ROW_NUMBER() OVER (ORDER BY ${orderKeys}) AS RN,
                RANK() OVER (ORDER BY ${orderKeys}) AS RK FROM ORA_LITE_TIE_INPUT)
    SELECT ${projection} FROM ORA_LITE_TIE_RANKS CROSS JOIN ORA_LITE_TIE_BOUNDS
    WHERE N > 0 AND RN > FIRST_ROW AND RK <= FIRST_ROW + N ORDER BY RN`;
  return { tokens: bodyTokens, render };
}

function expandRankedWildcard(tokens, items, from, order, compound) {
  const end = rootIndex(tokens, token => ['WHERE', 'GROUP', 'HAVING', 'CONNECT', 'START'].some(key => keyword(token, key)), from + 1);
  const sourceTokens = tokens.slice(from + 1, end < 0 ? order : end);
  if (compound || !sourceTokens[0]?.sourceColumns?.length || splitTopLevel(sourceTokens).length !== 1
      || rootIndex(sourceTokens, token => keyword(token, 'JOIN')) >= 0) fail(933, 'FETCH WITH TIES requires an explicit select list for this source');
  const { alias, columns } = querySource(sourceTokens);
  return items.flatMap(item => {
    if (explicitGroup(item) !== '*') return [item];
    if (item.length === 3 && item[0].value !== alias) fail(904, undefined, item[0].offset);
    return columns.map(value => [{ kind: 'identifier', value }]);
  });
}

function encodeConstantNumbers(tokens) {
  if (!keyword(tokens[0], 'SELECT') || rootIndex(tokens, setOperator) >= 0) return tokens;
  const from = rootIndex(tokens, token => keyword(token, 'FROM'));
  const dual = keyword(tokens[from + 1], 'DUAL')
    || keyword(tokens[from + 1], 'SYS') && symbol(tokens[from + 2], '.') && keyword(tokens[from + 3], 'DUAL');
  if (!dual) return tokens;
  const modifier = ['DISTINCT', 'UNIQUE', 'ALL'].some(key => keyword(tokens[1], key));
  const start = modifier ? 2 : 1;
  const projections = splitTopLevel(tokens.slice(start, from));
  if (!projections.some(parts => preciseNumber(withoutAlias(parts)) !== null)) return tokens;

  const values = projections.flatMap((parts, index) => {
    const expression = withoutAlias(parts);
    const value = preciseNumber(expression);
    const separator = index ? [{ kind: 'symbol', value: ',' }] : [];
    if (value === null) return [...separator, ...parts];
    const alias = expression.length < parts.length ? parts.at(-1).value : expression.map(token => token.value).join('');
    return [...separator, fragment(quoteString(value) + ' AS ' + quoteName(alias))];
  });
  return [...tokens.slice(0, start), ...values, ...tokens.slice(from)];
}

function simpleHierarchy(tokens, user) {
  const connect = rootIndex(tokens, token => keyword(token, 'CONNECT'));
  if (connect < 0) return tokens;
  const from = rootIndex(tokens, token => keyword(token, 'FROM'));
  const source = tokens.slice(from + 1, connect);
  const dual = source.length === 1 && keyword(source[0], 'DUAL')
    || source.length === 3 && keyword(source[0], 'SYS') && symbol(source[1], '.') && keyword(source[2], 'DUAL');
  const op = tokens[connect + 3]?.value;
  if (!dual || !keyword(tokens[connect + 1], 'BY') || !keyword(tokens[connect + 2], 'LEVEL')
      || !['<', '<='].includes(op)) fail(933, undefined, tokens[connect].offset);
  const order = rootIndex(tokens, token => keyword(token, 'ORDER'), connect + 4);
  const bound = tokens.slice(connect + 4, order < 0 ? undefined : order);
  if (!bound.length || rootIndex(bound, token => ['AND', 'OR', 'START', 'UNION'].some(key => keyword(token, key))) >= 0) {
    fail(933, undefined, tokens[connect].offset);
  }
  const condition = translate(bound, user);
  const levels = '(WITH RECURSIVE ORA_LITE_LEVELS(LEVEL,DUMMY,MAX_LEVEL) AS ('
    + `SELECT 1, 'X', ORA_LITE_LEVEL_LIMIT(${condition}, ${op === '<' ? 1 : 0}) UNION ALL `
    + 'SELECT LEVEL+1,DUMMY,MAX_LEVEL FROM ORA_LITE_LEVELS WHERE LEVEL < MAX_LEVEL) '
    + 'SELECT LEVEL,DUMMY FROM ORA_LITE_LEVELS) DUAL';
  const projection = tokens.slice(0, from);
  if (projection.length === 2 && symbol(projection[1], '*')) projection[1] = word('DUMMY');
  return [...projection, tokens[from], fragment(levels), ...(order < 0 ? [] : tokens.slice(order))];
}

const rownumReference = (tokens, index) => keyword(tokens[index], 'ROWNUM')
  && !symbol(tokens[index - 1], '.') && !symbol(tokens[index + 1], '.');
const blockHasRownum = tokens => blockIndexes(tokens).some(index => rownumReference(tokens, index));
const reverseComparison = new Map([['<', '>'], ['<=', '>='], ['>', '<'], ['>=', '<=']]);

function rownumBound(predicate, user) {
  const comparison = rootIndex(predicate, token => token.kind === 'symbol' && comparisons.has(token.value));
  if (comparison < 0 || logicalParts(predicate, 'OR').length > 1) fail(933);
  const left = predicate.slice(0, comparison);
  const right = predicate.slice(comparison + 1);
  const operator = predicate[comparison].value;
  const reversed = right.length === 1 && keyword(right[0], 'ROWNUM');
  const expression = reversed ? left : right;
  if ((!reversed && !(left.length === 1 && keyword(left[0], 'ROWNUM')))
    || !expression.length || blockHasRownum(expression)) fail(933);
  const test = reversed ? reverseComparison.get(operator) ?? operator : operator;
  return `ORA_LITE_ROWNUM_LIMIT(${quoteString(test)}, ${translate(expression, user)})`;
}

function withRownum(tokens, user) {
  const where = rootIndex(tokens, token => keyword(token, 'WHERE'));
  const order = rootIndex(tokens, token => keyword(token, 'ORDER'));
  const predicateEnd = where < 0 ? -1 : rootIndex(tokens, token =>
    ['GROUP', 'HAVING', 'ORDER', 'UNION', 'MINUS', 'EXCEPT', 'INTERSECT'].some(key => keyword(token, key)), where + 1);
  const predicate = where < 0 ? [] : tokens.slice(where + 1, predicateEnd < 0 ? undefined : predicateEnd);
  const rownumPredicate = blockHasRownum(predicate);
  const select = rootIndex(tokens, token => keyword(token, 'SELECT'));
  const from = rootIndex(tokens, token => keyword(token, 'FROM'), select + 1);
  const projection = tokens.slice(select + 1, from);
  const hasRownum = blockHasRownum(projection);
  if (!rownumPredicate && !hasRownum) return null;

  let rowFilter = '';
  const filters = [];
  if (rownumPredicate) {
    if (predicateEnd >= 0 && predicateEnd !== order) fail(933);
    const bounds = [];
    for (const condition of conjuncts(predicate)) {
      if (blockHasRownum(condition)) bounds.push(rownumBound(condition, user));
      else filters.push(`(${translate(condition, user)})`);
    }
    rowFilter = ' LIMIT ' + (bounds.length === 1 ? bounds[0] : `MIN(${bounds.join(', ')})`);
  }
  const beforeOrder = rownumPredicate ? where : order < 0 ? tokens.length : order;
  const items = tokens.slice(0, beforeOrder);
  for (const index of blockIndexes(projection)) {
    if (rownumReference(projection, index)) items[select + 1 + index] = fragment('ROW_NUMBER() OVER ()');
  }
  const body = translate(items, user) + (filters.length ? ' WHERE ' + filters.join(' AND ') : '') + rowFilter;
  const tail = order < 0 ? '' : ' ' + translate(tokens.slice(order), user);
  return { body, tail, rowFilter: Boolean(rowFilter) };
}

const setOperator = token => ['UNION', 'MINUS', 'EXCEPT', 'INTERSECT'].some(name => keyword(token, name));

function setSelectItems(tokens, select) {
  const from = rootIndex(tokens, token => keyword(token, 'FROM'), select + 1);
  const modifier = ['DISTINCT', 'ALL', 'UNIQUE'].some(word => keyword(tokens[select + 1], word));
  return splitTopLevel(tokens.slice(select + 1 + Number(modifier), from));
}

function setLabel(item) {
  const expression = withoutAlias(item);
  if (explicitGroup(expression) === '*') fail(933, 'set operators with ALL require explicit select lists');
  if (item.length > expression.length) return item.at(-1).value;
  if (identifier(expression.at(-1)) && (expression.length === 1 || symbol(expression.at(-2), '.'))) {
    return expression.at(-1).value;
  }
  return expression.map(part => part.kind === 'string' ? quoteString(part.value) : part.value).join('');
}

function compoundWithDuplicates(tokens, user) {
  const positions = [];
  let start = 0;
  while (start < tokens.length) {
    const position = rootIndex(tokens, setOperator, start);
    if (position < 0) break;
    positions.push(position);
    start = position + 1;
  }
  if (!positions.some(index => !keyword(tokens[index], 'UNION') && keyword(tokens[index + 1], 'ALL'))) return null;

  const order = rootIndex(tokens, token => keyword(token, 'ORDER'), positions.at(-1) + 1);
  const body = tokens.slice(0, order < 0 ? undefined : order);
  const split = positions.at(-1);
  const operation = body[split].value;
  const all = keyword(body[split + 1], 'ALL');
  const distinct = keyword(body[split + 1], 'DISTINCT');
  const left = translate(body.slice(0, split), user, { query: true });
  const right = translate(body.slice(split + 1 + Number(all || distinct)), user, { query: true });
  const tail = order < 0 ? '' : ' ' + translate(tokens.slice(order), user);
  if (!all || operation === 'UNION') {
    const op = operation === 'MINUS' ? 'EXCEPT' : operation;
    return `SELECT * FROM (${left}) ${op}${all ? ' ALL' : ''} SELECT * FROM (${right})${tail}`;
  }

  const select = rootIndex(body, token => keyword(token, 'SELECT'));
  const labels = setSelectItems(body, select).map(setLabel);
  if (order >= 0) {
    const prior = positions.length < 2 ? select : rootIndex(body, token => keyword(token, 'SELECT'), positions.at(-2) + 1);
    const innerLabels = setSelectItems(body, prior).map(setLabel);
    for (const [key] of splitTopLevel(tokens.slice(order + 2))) {
      if (identifier(key) && !labels.some((name, index) => name === key.value && name === innerLabels[index])) {
        fail(904, undefined, key.offset);
      }
      if (key?.kind === 'number' && !(Number(key.value) >= 1 && Number(key.value) <= labels.length)) {
        fail(1785, 'ORDER BY item must be the number of a SELECT-list expression', key.offset);
      }
    }
  }
  const columns = labels.map((_, index) => 'C' + index);
  const columnList = columns.join(',');
  const pairs = columns.map(name => `A.${name} IS B.${name}`);
  const visible = columns.map((name, index) => `A.${name} AS ${quoteName(labels[index])}`).join(',');
  const ranked = relation => `(SELECT *, ROW_NUMBER() OVER (PARTITION BY ${columnList}) AS RN FROM ${relation})`;
  const intersect = operation === 'INTERSECT';
  return `WITH ORA_LITE_LEFT(${columnList}) AS (${left}), ORA_LITE_RIGHT(${columnList}) AS (${right})
    SELECT ${visible} FROM ${ranked('ORA_LITE_LEFT')} A ${intersect ? 'JOIN' : 'LEFT JOIN'} ${ranked('ORA_LITE_RIGHT')} B
      ON A.RN = B.RN AND ${pairs.join(' AND ')}${intersect ? '' : ' WHERE B.RN IS NULL'}${tail}`;
}

export const dictionaryViews = Object.freeze([
  'DUAL', 'ALL_USERS', 'USER_TABLES', 'ALL_TABLES', 'USER_TAB_COLUMNS', 'ALL_TAB_COLUMNS', 'USER_OBJECTS', 'ALL_OBJECTS',
  'USER_VIEWS', 'USER_INDEXES', 'ALL_INDEXES', 'DBA_INDEXES', 'USER_IND_COLUMNS', 'ALL_IND_COLUMNS', 'DBA_IND_COLUMNS', 'USER_CONSTRAINTS', 'ALL_CONSTRAINTS',
  'USER_TAB_COMMENTS', 'ALL_TAB_COMMENTS', 'DBA_TAB_COMMENTS', 'USER_COL_COMMENTS', 'ALL_COL_COMMENTS', 'DBA_COL_COMMENTS',
  'USER_MVIEW_COMMENTS', 'ALL_MVIEW_COMMENTS', 'DBA_MVIEW_COMMENTS',
  'USER_CONS_COLUMNS', 'ALL_CONS_COLUMNS', 'NLS_SESSION_PARAMETERS', 'V$VERSION', 'V$SESSION', 'V$PARAMETER', 'V$SYSTEM_PARAMETER', 'V$INSTANCE',
  'USER_DB_LINKS', 'ALL_DB_LINKS', 'DBA_DB_LINKS',
  'DBA_USERS', 'USER_USERS', 'DBA_ROLES', 'DBA_ROLE_PRIVS', 'USER_ROLE_PRIVS', 'DBA_SYS_PRIVS', 'USER_SYS_PRIVS',
  'DBA_TAB_PRIVS', 'ALL_TAB_PRIVS', 'USER_TAB_PRIVS', 'DBA_COL_PRIVS', 'ALL_COL_PRIVS', 'USER_COL_PRIVS',
  'SESSION_ROLES', 'SESSION_PRIVS', 'ROLE_ROLE_PRIVS', 'ROLE_SYS_PRIVS', 'ROLE_TAB_PRIVS', 'V$PWFILE_USERS',
  'DBA_SEQUENCES', 'ALL_SEQUENCES', 'USER_SEQUENCES', 'USER_TAB_IDENTITY_COLS', 'ALL_TAB_IDENTITY_COLS', 'DBA_TAB_IDENTITY_COLS',
  'USER_TRIGGERS', 'ALL_TRIGGERS', 'DBA_TRIGGERS',
  'USER_MVIEWS', 'ALL_MVIEWS', 'DBA_MVIEWS',
  'USER_ARGUMENTS', 'ALL_ARGUMENTS', 'DBA_ARGUMENTS',
  'USER_PROCEDURES', 'ALL_PROCEDURES', 'DBA_PROCEDURES', 'USER_SOURCE', 'ALL_SOURCE', 'DBA_SOURCE',
  'DBA_SYNONYMS', 'USER_SYNONYMS', 'ALL_SYNONYMS', 'DBA_TABLES', 'DBA_OBJECTS', 'DBA_TAB_COLUMNS', 'DBA_TS_QUOTAS', 'USER_TS_QUOTAS'
]);
const dictionaryNames = new Set(dictionaryViews);
const pseudocolumns = new Map([
  ['USER', 'ORA_LITE_USER()'],
  ['SYSDATE', 'ORA_LITE_SYSDATE()'],
  ['CURRENT_DATE', 'ORA_LITE_CURRENT_DATE()'],
  ['SESSIONTIMEZONE', 'ORA_LITE_TIME_ZONE()'],
  ['DBTIMEZONE', "'+00:00'"]
]);
const functionNames = new Map([
  ['NVL', 'ORA_LITE_NVL'],
  ['TO_NUMBER', 'ORA_LITE_TO_NUMBER'],
  ['TO_CHAR', 'ORA_LITE_TO_CHAR'],
  ['TO_DATE', 'ORA_LITE_TO_DATE'],
  ['TO_TIMESTAMP', 'ORA_LITE_TO_TIMESTAMP'],
  ['TO_TIMESTAMP_TZ', 'ORA_LITE_TO_TIMESTAMP_TZ'],
  ['SUBSTR', 'ORA_LITE_SUBSTR'],
  ['SYS_CONTEXT', 'ORA_LITE_SYS_CONTEXT'],
  ['USERENV', 'ORA_LITE_USERENV'],
  ['MOD', 'ORA_LITE_MOD'],
  ['ROUND', 'ORA_LITE_ROUND'],
  ['TRUNC', 'ORA_LITE_TRUNC'],
  ['CONCAT', 'ORA_LITE_CONCAT']
]);
for (const name of ['SUM', 'AVG', 'ADD_MONTHS', 'LAST_DAY', 'MONTHS_BETWEEN', 'NVL2', 'DECODE', 'GREATEST', 'LEAST',
  'TO_CLOB', 'TO_NCLOB', 'TO_BLOB', 'EMPTY_CLOB', 'EMPTY_BLOB',
  'UPPER', 'LOWER', 'INITCAP', 'LENGTHB', 'LPAD', 'RPAD', 'INSTR', 'REPLACE', 'TRANSLATE', 'ASCII', 'CHR', 'NCHR',
  'SIGN', 'HEXTORAW', 'RAWTOHEX', 'REGEXP_LIKE']) {
  functionNames.set(name, 'ORA_LITE_' + name);
}
const arithmetic = new Map([['+', 1], ['-', 1], ['||', 1], ['*', 2], ['/', 2]]);
const comparisons = new Set(['=', '!=', '<>', '^=', '<', '<=', '>', '>=']);
const expressionBoundaries = new Set([
  ...oracleReserved, 'ASC', 'CROSS', 'ELSE', 'END', 'ESCAPE', 'EXCEPT', 'FETCH', 'FIRST', 'FOR',
  'FULL', 'INNER', 'INTERSECT', 'LEFT', 'MINUS', 'NEXT', 'NULLS', 'OFFSET', 'OUTER', 'RIGHT',
  'ROW', 'ROWS', 'START', 'USING'
]);
const valueWords = new Set(['NULL', ...pseudocolumns.keys()]);

export function isDictionary(name) {
  return dictionaryNames.has(name);
}

export function translate(input, user, { query = false, result = false } = {}) {
  input = positionQueryBinds(input);
  if (query) validateQuery(input);
  const limit = query ? rowLimit(input, user) : { tokens: input, suffix: '' };
  const ranked = limit.order === undefined ? null : rankedLimitPlan(limit.tokens, limit, user);
  const selected = ranked?.tokens ?? limit.tokens;
  const inputTokens = result ? encodeConstantNumbers(selected) : selected;
  const finish = body => {
    if (ranked) return ranked.render(body);
    if (limit.percent === undefined) return body + limit.suffix;
    return `WITH ORA_LITE_PERCENT_ROWS AS MATERIALIZED (${body})
       SELECT * FROM ORA_LITE_PERCENT_ROWS
       LIMIT ${limit.offset ? limit.offset + ', ' : ''}(SELECT ORA_LITE_PERCENT_LIMIT(COUNT(*), ${limit.percent}) FROM ORA_LITE_PERCENT_ROWS)`;
  };
  const tokens = query ? simpleHierarchy(legacyOuterJoins(orderNulls(inputTokens)), user) : inputTokens;
  const compound = query ? compoundWithDuplicates(tokens, user) : null;
  if (compound) return finish(compound);
  const rownum = query ? withRownum(tokens, user) : null;
  if (rownum) {
    const hasTail = rownum.tail || limit.suffix;
    const body = rownum.rowFilter && hasTail
      ? `WITH ORA_LITE_ROWNUM AS MATERIALIZED (${rownum.body}) SELECT * FROM ORA_LITE_ROWNUM`
      : rownum.body;
    return finish(body + rownum.tail);
  }
  const rendered = [];
  for (let index = 0; index < tokens.length;) {
    const expression = parseArithmetic(tokens, index, user);
    if (expression) {
      rendered.push(expression.sql);
      index = expression.end;
      continue;
    }
    const token = tokens[index];
    const operator = symbol(token, '^=') || symbol(token) ? '<>'
      : symbol(tokens[index - 1], '.') && ['DEFERRABLE', 'DEFERRED'].includes(token.value)
        ? quoteName(token.value) : literalSql(token);
    if (keyword(token, 'MINUS')) rendered.push('EXCEPT');
    else if (keyword(token, 'UNIQUE') && keyword(tokens[index - 1], 'SELECT')) rendered.push('DISTINCT');
    else rendered.push(operator);
    index++;
  }
  return finish(rendered.join(' '));
}

function literalSql(token) {
  if (token.kind === 'bind') return token.position ? '?' + token.position : '?';
  if (token.kind === 'string') return token.value === '' ? 'NULL' : quoteString(token.value);
  if (token.kind === 'identifier' || (token.kind === 'word' && /[$#]/.test(token.value))) return quoteName(token.value);
  return token.value;
}

function isScalarSubquery(tokens, start) {
  const previous = tokens[start - 1];
  if (['FROM', 'JOIN', 'IN', 'EXISTS', 'AS', 'ANY', 'ALL', 'SOME', 'UNION', 'INTERSECT', 'MINUS', 'EXCEPT']
    .some(word => keyword(previous, word))) return false;
  if (!symbol(previous, ',')) return true;
  let depth = 0;
  for (let index = start - 2; index >= 0; index--) {
    const token = tokens[index];
    if (symbol(token, ')')) depth++;
    if (symbol(token, '(') && --depth < 0) break;
    if (depth !== 0) continue;
    if (['FROM', 'JOIN'].some(word => keyword(token, word))) return false;
    if (['SELECT', 'WHERE', 'ON', 'GROUP', 'HAVING', 'ORDER', 'BY', 'SET', 'VALUES']
      .some(word => keyword(token, word))) break;
  }
  return true;
}

function group(tokens, start, user) {
  let depth = 0;
  for (let index = start; index < tokens.length; index++) {
    if (symbol(tokens[index], '(')) depth++;
    if (symbol(tokens[index], ')') && --depth === 0) {
      const inner = tokens.slice(start + 1, index);
      const query = keyword(inner[0], 'SELECT') || keyword(inner[0], 'WITH');
      const string = inner.length === 1 && inner[0].kind === 'string';
      const binding = inner.length === 1 && inner[0].kind === 'bind';
      const body = translate(inner, user, { query });
      const sql = query && isScalarSubquery(tokens, start)
        ? `(WITH ORA_LITE_SCALAR(V) AS (${body})
           SELECT CASE WHEN COUNT(*) > 1 THEN ORA_LITE_SCALAR_TOO_MANY_ROWS() ELSE MIN(V) END
           FROM (SELECT V FROM ORA_LITE_SCALAR LIMIT 2))`
        : '(' + body + ')';
      return { sql, end: index + 1, string, binding };
    }
  }
  fail(907, undefined, tokens[start].offset);
}

function staticScalarType(tokens) {
  const [first, second] = tokens;
  if (tokens.length === 1 && first?.kind === 'string') return 'text';
  if (tokens.length === 1 && first?.kind === 'number'
      || tokens.length === 2 && (symbol(first, '+') || symbol(first, '-')) && second?.kind === 'number') return 'number';
  if (!keyword(first, 'CAST') || !symbol(second, '(') || closingParen(tokens, 1) !== tokens.length - 1) return null;
  const inner = tokens.slice(2, -1);
  const as = rootIndex(inner, token => keyword(token, 'AS'));
  const target = inner[as + 1];
  if (as < 0) return null;
  if (['CHAR', 'VARCHAR2', 'VARCHAR', 'NCHAR', 'NVARCHAR2'].some(type => keyword(target, type))) return 'text';
  if (['NUMBER', 'INT', 'INTEGER', 'NUMERIC', 'DECIMAL'].some(type => keyword(target, type))) return 'number';
  return null;
}

function lazyDecode(args, user) {
  if (args.length < 3 || args.length > 255 || args.some(pair => !pair.length)) fail(909);
  const [value, search, result] = args;
  const searchType = keyword(search[0], 'NULL') && search.length === 1 ? 'text' : staticScalarType(search);
  const resultType = keyword(result[0], 'NULL') && result.length === 1 ? 'text' : staticScalarType(result);
  if (!searchType || !resultType) return null;
  const hasDefault = args.length % 2 === 0;
  const convert = expression => `ORA_LITE_DECODE_RESULT(${translate(expression, user)}, '${resultType}')`;
  const clauses = [];
  for (let index = 1; index < args.length - Number(hasDefault); index += 2) {
    clauses.push(`WHEN ORA_LITE_DECODE_MATCH(V, ${translate(args[index], user)}, '${searchType}')
      THEN ${convert(args[index + 1])}`);
  }
  return `(WITH ORA_LITE_DECODE_INPUT(V) AS MATERIALIZED (SELECT ${translate(value, user)})
    SELECT CASE ${clauses.join(' ')} ELSE ${hasDefault ? convert(args.at(-1)) : 'NULL'} END FROM ORA_LITE_DECODE_INPUT)`;
}

function atom(tokens, index, user) {
  const token = tokens[index];
  const next = tokens[index + 1];
  if (!token) return null;
  if (token.kind === 'program') {
    const close = closingParen(tokens, index + 1);
    let args = splitTopLevel(tokens.slice(index + 2, close));
    if (!args[0].length) args = [];
    const argumentSql = args.map(arg => ', ' + translate(symbol(arg[1], '=>') ? arg.slice(2) : arg, user)).join('');
    return { sql: `ORA_LITE_INVOKE(${quoteString(token.owner)}, ${quoteString(token.value)}, ${quoteString(JSON.stringify(token.arguments))}${argumentSql})`,
      end: close + 1 };
  }
  if (symbol(token, '(')) return group(tokens, index, user);
  if (keyword(token, 'CASE')) {
    let depth = 0;
    for (let cursor = index; cursor < tokens.length; cursor++) {
      if (keyword(tokens[cursor], 'CASE')) depth++;
      if (keyword(tokens[cursor], 'END') && --depth === 0) {
        return { sql: 'CASE ' + translate(tokens.slice(index + 1, cursor), user) + ' END', end: cursor + 1 };
      }
    }
    fail(905, undefined, token.offset);
  }
  if (symbol(token, '-') || symbol(token, '+')) {
    const operand = atom(tokens, index + 1, user);
    return operand && { sql: `ORA_LITE_UNARY('${token.value}', ${operand.sql})`, end: operand.end };
  }
  if (keyword(token, 'TIMESTAMP') && next?.kind === 'string') {
    return { sql: 'ORA_LITE_TIMESTAMP_LITERAL(' + quoteString(timestampLiteral(next.value)) + ')', end: index + 2 };
  }
  if (['SYSTIMESTAMP', 'CURRENT_TIMESTAMP', 'LOCALTIMESTAMP'].some(name => keyword(token, name)) &&
      !keyword(tokens[index - 1], 'AS') && !symbol(next, '.')) {
    const args = symbol(next, '(') ? group(tokens, index + 1, user) : { sql: '()', end: index + 1 };
    return { sql: 'ORA_LITE_' + token.value + args.sql, end: args.end };
  }
  if (keyword(token, 'EXTRACT') && symbol(next, '(')) {
    const close = closingParen(tokens, index + 1);
    const field = tokens[index + 2];
    if (!identifier(field) || !keyword(tokens[index + 3], 'FROM') || close <= index + 4) fail(905);
    const operand = translate(tokens.slice(index + 4, close), user);
    return { sql: `ORA_LITE_EXTRACT(${quoteString(field.value)}, ${operand})`, end: close + 1 };
  }
  if (keyword(token, 'CAST') && symbol(next, '(')) {
    const close = closingParen(tokens, index + 1);
    const inner = tokens.slice(index + 2, close);
    let depth = 0;
    const as = inner.findIndex(part => {
      if (symbol(part, '(')) depth++;
      if (symbol(part, ')')) depth--;
      return depth === 0 && keyword(part, 'AS');
    });
    const type = inner.slice(as + 1).map(part => part.value).join(' ').replace(/\s*\(\s*|\s*\)/g, part => part.trim());
    if (as > 0 && type === 'DATE') return { sql: `ORA_LITE_FIT_DATE(${translate(inner.slice(0, as), user)})`, end: close + 1 };
    if (as > 0 && /^TIMESTAMP(?:\(\d+\))?(?: WITH (?:LOCAL )?TIME ZONE)?$/.test(type)) {
      const [, precision = '', zone] = /^TIMESTAMP(\(\d+\))?(?: WITH (LOCAL )?TIME ZONE)?$/.exec(type);
      const suffix = type.includes('ZONE') ? zone ? 'LTZ' : 'TZ' : '';
      const { type: code, scale } = timestampType('TIMESTAMP' + suffix + precision);
      return { sql: `ORA_LITE_FIT_TIMESTAMP(${translate(inner.slice(0, as), user)}, ${code}, ${scale})`, end: close + 1 };
    }
  }
  if (keyword(token, 'DATE') && next?.kind === 'string') {
    return { sql: 'ORA_LITE_DATE_LITERAL(' + quoteString(dateLiteral(next.value)) + ')', end: index + 2 };
  }
  if (token.kind === 'number' && token.value.split('E', 1)[0].replace('.', '').replace(/^0+/, '').length > 15) {
    return { sql: 'ORA_LITE_NUMBER_LITERAL(' + quoteString(token.value) + ')', end: index + 1 };
  }
  if (['number', 'string', 'bind', 'fragment'].includes(token.kind)) {
    return { sql: literalSql(token), end: index + 1, string: token.kind === 'string', binding: token.kind === 'bind' };
  }
  if (!identifier(token) || (token.kind === 'word'
      && expressionBoundaries.has(token.value) && !valueWords.has(token.value))) return null;

  let end = index + 1;
  while (symbol(tokens[end], '.') && (identifier(tokens[end + 1]) || symbol(tokens[end + 1], '*'))) end += 2;
  if (end !== index + 1) {
    const source = ['FROM', 'JOIN', 'INTO', 'UPDATE'].some(word => keyword(tokens[index - 1], word));
    const packageStart = keyword(token, 'SYS') ? index + 2 : index;
    if (!source && end === packageStart + 3 && keyword(tokens[packageStart], 'DBMS_TRANSACTION')
        && keyword(tokens[packageStart + 2], 'LOCAL_TRANSACTION_ID')) {
      if (symbol(tokens[end], '(')) {
        if (!symbol(tokens[end + 1], ')')) fail(909);
        end += 2;
      }
      return { sql: 'ORA_LITE_LOCAL_TRANSACTION_ID()', end };
    }
    if (!source && end === packageStart + 3 && keyword(tokens[packageStart], 'DBMS_LOB') &&
      ['GETLENGTH', 'SUBSTR'].some(name => keyword(tokens[packageStart + 2], name)) && symbol(tokens[end], '(')) {
      const args = group(tokens, end, user);
      return { sql: 'ORA_LITE_LOB_' + tokens[packageStart + 2].value + args.sql, end: args.end };
    }
    const system = token.value === 'SYS' && isDictionary(tokens[index + 2].value);
    const own = token.value === user;
    if (source && !system && !own) fail(942, undefined, token.offset);
    return { sql: tokens.slice(own || system ? index + 2 : index, end).map(part => ['DEFERRABLE', 'DEFERRED'].includes(part.value) ? quoteName(part.value) : literalSql(part)).join(' '), end };
  }
  if (symbol(next, '(') && token.kind === 'word' && !valueWords.has(token.value)) {
    if (keyword(token, 'LENGTHB') && keyword(tokens[index + 2], 'NCHR') && symbol(tokens[index + 3], '(')) {
      const close = closingParen(tokens, index + 1);
      const innerClose = closingParen(tokens, index + 3);
      if (innerClose === close - 1) return {
        sql: 'ORA_LITE_NCHAR_LENGTHB(' + translate(tokens.slice(index + 2, close), user) + ')', end: close + 1
      };
    }
    if (keyword(token, 'DECODE') || keyword(token, 'NVL')) {
      const close = closingParen(tokens, index + 1);
      const args = splitTopLevel(tokens.slice(index + 2, close));
      if (keyword(token, 'DECODE')) {
        const sql = lazyDecode(args, user);
        if (sql) return { sql, end: close + 1 };
      } else if (args.length === 2) {
        const type = staticScalarType(args[0]);
        if (type) {
          return { sql: `ORA_LITE_TYPED_NVL(${args.map(arg => translate(arg, user)).join(', ')}, '${type}')`,
            end: close + 1 };
        }
      }
    }
    const args = group(tokens, index + 1, user);
    return { sql: (functionNames.get(token.value) ?? literalSql(token)) + args.sql, end: args.end };
  }
  const pseudo = token.kind === 'word' && !keyword(tokens[index - 1], 'AS') ? pseudocolumns.get(token.value) : null;
  return { sql: pseudo ?? literalSql(token), end };
}

const sqlComparison = operator => operator === '^=' ? '<>' : operator;
const precedence = operator => arithmetic.get(operator) ?? (comparisons.has(operator) ? 0 : -1);

function parseArithmetic(tokens, start, user, min = 0) {
  let left = atom(tokens, start, user);
  if (!left) return null;
  while (true) {
    const next = tokens[left.end];
    const negated = keyword(next, 'NOT');
    const at = left.end + Number(negated);
    const operator = tokens[at];
    let sql;
    let end;
    if (!negated && keyword(operator, 'AT') && keyword(tokens[at + 1], 'LOCAL')) {
      sql = `ORA_LITE_AT_ZONE(${left.sql}, ORA_LITE_TIME_ZONE())`;
      end = at + 2;
    } else if (!negated && keyword(operator, 'AT') && keyword(tokens[at + 1], 'TIME') && keyword(tokens[at + 2], 'ZONE')) {
      const zone = atom(tokens, at + 3, user);
      if (!zone) fail(936);
      sql = `ORA_LITE_AT_ZONE(${left.sql}, ${zone.sql})`;
      end = zone.end;
    } else if (min === 0 && keyword(operator, 'BETWEEN')) {
      const low = parseArithmetic(tokens, at + 1, user, 1);
      if (!low || !keyword(tokens[low.end], 'AND')) fail(905);
      const high = parseArithmetic(tokens, low.end + 1, user, 1);
      if (!high) fail(936);
      sql = `ORA_LITE_BETWEEN(${left.sql}, ${low.sql}, ${high.sql})`;
      if (negated) sql = '(NOT ' + sql + ')';
      end = high.end;
    } else if (min === 0 && keyword(operator, 'IN') && symbol(tokens[at + 1], '(') &&
      !['WITH', 'SELECT'].some(word => keyword(tokens[at + 2], word))) {
      const close = closingParen(tokens, at + 1);
      const items = splitTopLevel(tokens.slice(at + 2, close));
      if (items.some(item => !item.length)) fail(936);
      if (items.length > 1000) fail(1795, 'maximum number of expressions in a list is 1000');
      if (items.length >= 1000) break;
      sql = `ORA_LITE_IN(${left.sql}, ${items.map(item => translate(item, user)).join(', ')})`;
      if (negated) sql = '(NOT ' + sql + ')';
      end = close + 1;
    } else {
      if (negated || operator?.kind !== 'symbol' || precedence(operator.value) < min) break;
      const right = parseArithmetic(tokens, at + 1, user, precedence(operator.value) + 1);
      if (!right) fail(936, undefined, operator.offset);
      const flags = Number(Boolean(left.string)) | (Number(Boolean(right.string)) << 1);
      if (comparisons.has(operator.value)) {
        sql = `ORA_LITE_COMPARE('${sqlComparison(operator.value)}', ${left.sql}, ${right.sql}, ${flags})`;
      } else if (operator.value === '||') {
        sql = `ORA_LITE_CONCAT(${left.sql}, ${right.sql})`;
      } else {
        sql = `ORA_LITE_ARITHMETIC('${operator.value}', ${left.sql}, ${right.sql}, ${flags})`;
      }
      left = { sql, end: right.end, string: operator.value === '||' && left.string && right.string };
      continue;
    }
    left = { sql, end };
  }
  return left;
}

function orderNulls(tokens) {
  let depth = 0;
  const order = tokens.findIndex((token, index) => {
    if (symbol(token, '(')) depth++;
    if (symbol(token, ')')) depth--;
    return depth === 0 && keyword(token, 'ORDER') && keyword(tokens[index + 1], 'BY');
  });
  if (order < 0) return tokens;
  const word = value => ({ kind: 'word', value });
  const terms = splitTopLevel(tokens.slice(order + 2)).flatMap((term, index) => {
    const separator = index ? [{ kind: 'symbol', value: ',' }] : [];
    if (!term.length || keyword(term.at(-2), 'NULLS')) return [...separator, ...term];
    return [...separator, ...term, word('NULLS'), word(keyword(term.at(-1), 'DESC') ? 'FIRST' : 'LAST')];
  });
  return [...tokens.slice(0, order + 2), ...terms];
}

export function resultLabel(name) {
  if (name === 'ORA_LITE_LOCAL_TRANSACTION_ID()') return 'DBMS_TRANSACTION.LOCAL_TRANSACTION_ID';
  if (name.startsWith('ORA_LITE_CLOB_LENGTH(')) return 'LENGTH' + name.slice('ORA_LITE_CLOB_LENGTH'.length);
  if (name.startsWith('ORA_LITE_LOB_GETLENGTH(')) name = 'DBMS_LOB.GETLENGTH' + name.slice('ORA_LITE_LOB_GETLENGTH'.length);
  if (name.startsWith('ORA_LITE_LOB_SUBSTR(')) name = 'DBMS_LOB.SUBSTR' + name.slice('ORA_LITE_LOB_SUBSTR'.length);
  if (name === 'ROW_NUMBER() OVER ()') return 'ROWNUM';
  const labels = new Map([...pseudocolumns].map(([key, value]) => [value, key]));
  if (labels.has(name)) return labels.get(name);
  return name.replaceAll(/ORA_LITE_([A-Z_][A-Z_0-9]*)\s*\(/g, '$1(');
}
