import { constants as sqlite, DatabaseSync } from 'node:sqlite';
import { Security, securityCommand, securityTables, securityViews } from './security.js';
import { applySequenceReferences, forceSequenceReferences, identityClause, identityOptions, sequenceCommand, sequenceOption, sequencePrivileges,
  sequenceQuery, sequenceReferences, sequenceViews, Sequences } from './sequences.js';
import { Synonyms, synonymCommand, synonymPrivileges, synonymViews } from './synonyms.js';
import { isCompoundDml, prepareCompoundDml } from './compound-dml.js';
import { anonymousProgram, programArguments, programCommand, programDefinition, programPrivileges, programResultType, programViews, ProgramRuntime } from './plsql.js';
import { triggerCommand, triggerDefinition, triggerPrivileges, triggerViews, Triggers } from './triggers.js';
import { materializedCommand, materializedDefinition, materializedPrivileges, materializedViews, MaterializedViews } from './materialized.js';
import { queryLock, transactionMode } from './transaction-sql.js';
import { appendTableConstraint, constraintMetadata, defaultOnNullColumns, editNamedConstraint, hasExplicitNotNull,
  replaceColumnDefinition, validateAddedConstraint, withoutIdentity, withoutReferences } from './constraints.js';
import { OracleError, fail } from './errors.js';
import { instanceCatalog, instanceViews, systemCommand } from './instance.js';
import { commentPlan, commentsCatalog, commentsDefinition, commentsViews, removeComments, saveComment } from './comments.js';
import { arithmeticResult, compareDecimal, decimal, decimalArithmetic, exactOutput, fitNumber, isPackedNumber,
  numberLiteral, scaleTo } from './number.js';
import { clockTimestamp, comparableTimestamp, extractTimestamp, fitTimestamp, formatTimestamp, isTimestamp, isTimestampType, parseTimestamp, supportsTimestampMask, timestampAtZone, timestampType, timestampWall, zoneMinutes } from './timestamps.js';
import { isLob, lobType, lobLength, lobSubstring, toBinaryLob, toCharacterLob } from './lob.js';
import { addDateDays, dateDifference, dateFunctions, isDate, scalarFunctions, supportsDateFormat, supportsTimestampFormat } from './functions.js';
import {
  checkTokens, dateLiteral, dictionaryViews, identifier, isDictionary, keyword, quoteName, quoteString,
  positionQueryBinds, preciseNumber, querySources, requireName, requiresQueryShape, resultLabel, schemaName, sourceAlias, splitTopLevel,
  symbol, tokenize, translate, validateQuery, withoutAlias
} from './sql.js';

const ddl = new Set(['CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'COMMENT']);
const dml = new Set(['INSERT', 'UPDATE', 'DELETE']);
const noResult = count => ({ count, columns: [], rows: [] });
const applicationInfoFields = new Map([
  ['SET_CLIENT_INFO', [['clientInfo', 64]]],
  ['SET_MODULE', [['module', 48], ['action', 32]]],
  ['SET_ACTION', [['action', 32]]]
]);
const MAX_ROWS = 100_000;
const MAX_RESULT_BYTES = 16 * 1024 * 1024;
const transactionTransitions = Object.freeze({
  idle: { begin: 'transaction', close: 'closed' },
  transaction: { end: 'idle' }
});

function truncateText(text, size) {
  if (!text) return null;
  let bytes = 0;
  let result = '';
  for (const char of text) {
    bytes += Buffer.byteLength(char);
    if (bytes > size) break;
    result += char;
  }
  return result;
}

function applicationInfoCall(tokens) {
  if (keyword(tokens[0], 'SYS') && symbol(tokens[1], '.')) tokens = tokens.slice(2);
  if (!keyword(tokens[0], 'DBMS_APPLICATION_INFO') || !symbol(tokens[1], '.')) return null;
  const procedure = tokens[2]?.value;
  const fields = keyword(tokens[2], procedure) && applicationInfoFields.get(procedure);
  if (!fields || !symbol(tokens[3], '(') || !symbol(tokens.at(-1), ')')) fail(6550);
  const args = splitTopLevel(tokens.slice(4, -1));
  if (args.length !== fields.length || args.some(([value, ...extra]) =>
    extra.length || !(value?.kind === 'string' || keyword(value, 'NULL')))) fail(6550);
  return fields.map(([name, size], index) => [name, truncateText(
    args[index][0].kind === 'string' ? args[index][0].value : null, size
  )]);
}

function typeInfo(type) {
  const timestamp = timestampType(type);
  if (timestamp) return timestamp;
  const match = /^([A-Z][A-Z0-9]*)(?:\((\d+)(?:\s*,\s*(-?\d+))?\))?$/i.exec(type ?? '');
  if (!match) return null;
  const [, name, length, explicitScale] = match;
  const size = length === undefined ? null : Number(length);
  if (['NUMBER', 'INTEGER', 'INT', 'DECIMAL', 'NUMERIC'].includes(name)) {
    return {
      name: 'NUMBER', type: 2, size: 22, precision: size ?? (name === 'NUMBER' ? 0 : 38),
      scale: explicitScale === undefined ? size === null && name === 'NUMBER' ? -127 : 0 : Number(explicitScale)
    };
  }
  const lob = size === null ? lobType(name.toUpperCase()) : null;
  if (lob) return lob;
  if (name === 'DATE' && size === null) return { name, type: 12, size: 7 };
  if (name === 'RAW' && size !== null) return { name, type: 23, size };
  if (['VARCHAR2', 'VARCHAR', 'CHAR', 'VARCHAR2CHAR', 'VARCHARCHAR', 'CHARCHAR'].includes(name)) {
    const fixed = name === 'CHAR' || name === 'CHARCHAR';
    const characterSemantics = ['VARCHAR2CHAR', 'VARCHARCHAR', 'CHARCHAR'].includes(name);
    const units = size ?? 1;
    return {
      name: fixed ? 'CHAR' : 'VARCHAR2', type: fixed ? 96 : 1,
      size: units * (characterSemantics ? 4 : 1), charSize: units,
      characterSemantics, fixed
    };
  }
  return null;
}

function restrictedDictionary(name) {
  return name.startsWith('DBA_') || ['V$PWFILE_USERS', 'V$PARAMETER', 'V$SYSTEM_PARAMETER', 'V$INSTANCE'].includes(name);
}

const catalogAliases = new Map([...instanceCatalog, ...commentsCatalog]);
const catalogPhysicalNames = new Map([...catalogAliases].map(([logical, physical]) => [physical, logical]));
const catalogName = name => catalogPhysicalNames.get(name)
  ?? (isDictionary(name) && !catalogAliases.has(name) ? name : null);

function enclosingView(source) {
  const nested = source && /^ORA_LITE_VCTE_([0-9A-F]+)_\d+$/.exec(source);
  return nested ? Buffer.from(nested[1], 'hex').toString() : source;
}

function numericValue(value) {
  if (isPackedNumber(value)) value = exactOutput(value);
  if (value === null) return null;
  if (typeof value === 'bigint' && BigInt.asIntN(64, value) === value) return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Math.abs(value) >= 1e126) fail(1426);
    return Math.abs(value) < 1e-130 ? 0 : value;
  }
  const text = String(value).trim();
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) fail(1722);
  if (/^[+-]?\d+$/.test(text)) {
    const bigint = BigInt(text);
    if (BigInt.asIntN(64, bigint) === bigint) return bigint;
  }
  return numericValue(Number(text));
}

function nativeIntegerWhenSafe(value) {
  return typeof value === 'bigint' && Number.isSafeInteger(Number(value)) ? Number(value) : value;
}

function numericArithmetic(operator, left, right, flags = 0n) {
  if (left === null || right === null) return null;
  const leftDate = !(flags & 1n) && isDate(left);
  const rightDate = !(flags & 2n) && isDate(right);
  if (leftDate || rightDate) {
    if (leftDate && rightDate && operator === '-') return dateDifference(left, right);
    if (leftDate && !rightDate && ['-', '+'].includes(operator)) {
      return addDateDays(left, (operator === '-' ? -1 : 1) * Number(numericValue(right)));
    }
    if (rightDate && !leftDate && operator === '+') return addDateDays(right, Number(numericValue(left)));
    fail(932, 'inconsistent datatypes');
  }
  const result = arithmeticResult(decimalArithmetic(operator, decimal(left), decimal(right)));
  return operator === '/' ? nativeIntegerWhenSafe(result) : result;
}

function compareValues(operator, left, right, flags, sessionZone = '+00:00') {
  if (left === null || right === null) return null;
  const numeric = value => typeof value === 'number' || typeof value === 'bigint' || isPackedNumber(value);
  let result;
  if (numeric(left) || numeric(right)) {
    result = compareDecimal(decimal(left), decimal(right));
  } else if (typeof left === 'string' && typeof right === 'string') {
    const trim = flags === 3n;
    const bytes = value => Buffer.from(trim ? value.replace(/ +$/, '') : value);
    const temporal = comparableTimestamp(left, right, sessionZone);
    result = temporal ? bytes(temporal[0]).compare(bytes(temporal[1])) : bytes(left).compare(bytes(right));
  } else if (left instanceof Uint8Array && right instanceof Uint8Array) {
    result = Buffer.compare(left, right);
  } else {
    fail(932, 'inconsistent datatypes');
  }
  const match = {
    '=': result === 0, '!=': result !== 0, '<>': result !== 0,
    '<': result < 0, '<=': result <= 0, '>': result > 0, '>=': result >= 0
  };
  return Number(match[operator]);
}

function numericRound(value, precision, round = true) {
  if (value === null || precision === null) return null;
  const parsed = decimal(value);
  const places = Math.trunc(Number(numericValue(precision)));
  if (places > 170) return arithmeticResult(parsed);
  if (places < -130) return 0;
  return arithmeticResult({ coefficient: scaleTo(parsed, places, round), scale: places });
}

function decimalAggregate(average) {
  const sum = (state, value, subtract = false) => {
    if (value === null) return state;
    const parsed = decimal(value);
    state.total = decimalArithmetic(subtract ? '-' : '+', state.total, parsed);
    state.count += subtract ? -1n : 1n;
    return state;
  };
  return {
    start: () => ({ total: decimal(0), count: 0n }),
    useBigIntArguments: true,
    step: (state, value) => sum(state, value),
    inverse: (state, value) => sum(state, value, true),
    result: ({ total, count }) => count === 0n ? null
      : arithmeticResult(average ? decimalArithmetic('/', total, decimal(count)) : total)
  };
}

function numericDefault(value) {
  return isPackedNumber(value) ? "X'" + Buffer.from(value).toString('hex') + "'" : String(value);
}

function dimension(info, property) {
  if (property === 'charUsed') return info?.charSize ? info.characterSemantics ? 'C' : 'B' : null;
  return info?.[property] ?? null;
}

function fitText(value, limit, characterSemantics, fixed) {
  if (value === null || value === '') return null;
  const text = String(value);
  const length = characterSemantics ? [...text].length : Buffer.byteLength(text);
  if (length > limit) fail(12899);
  const result = fixed ? text + ' '.repeat(Number(limit) - length) : text;
  if (Buffer.byteLength(result) > (fixed ? 2000 : 4000)) fail(12899);
  return result;
}

function columnTail(tokens, user, info, session, index) {
  const at = topKeyword(tokens, 'DEFAULT');
  if (at < 0) return translate(tokens, user);
  const onNull = keyword(tokens[at + 1], 'ON') && keyword(tokens[at + 2], 'NULL');
  const firstValue = at + (onNull ? 3 : 1);
  let depth = 0;
  let end = firstValue;
  for (; end < tokens.length; end++) {
    const token = tokens[end];
    if (symbol(token, '(') || keyword(token, 'CASE')) depth++;
    if (symbol(token, ')') || keyword(token, 'END')) depth--;
    if (depth === 0 && end > firstValue && ['CONSTRAINT', 'NOT', 'NULL', 'PRIMARY', 'UNIQUE', 'CHECK', 'REFERENCES', 'COLLATE']
      .some(word => keyword(token, word))) break;
  }
  const value = tokens.slice(firstValue, end);
  if (!value.length) fail(936);
  const [first, second] = value;
  let expression;
  if (keyword(first, 'DATE') && second?.kind === 'string' && value.length === 2) {
    expression = quoteString(dateLiteral(second.value));
  } else if (keyword(first, 'NULL') && value.length === 1 || first.kind === 'string' && first.value === '') {
    expression = 'NULL';
  } else if (first.kind === 'string' && value.length === 1) {
    if (info.type === 2) expression = numericDefault(fitNumber(first.value, info.precision, info.scale));
    else if (isTimestampType(info.type)) expression = '(' + asColumnValue(quoteString(first.value), info) + ')';
    else if (info.charSize) expression = quoteString(fitText(first.value, info.charSize, info.characterSemantics, info.fixed));
    else expression = quoteString(first.value);
  } else if (first.kind === 'number' && value.length === 1
      || value.length === 2 && ['-', '+'].some(sign => symbol(first, sign)) && second.kind === 'number') {
    const number = value.map(token => token.value).join('');
    expression = info.type === 2 ? numericDefault(fitNumber(number, info.precision, info.scale)) : number;
  } else {
    const referenced = session ? session.resolveSequenceReferences(value) : [];
    if (referenced.some(ref => ref.mode !== 'NEXTVAL')) fail(2287, 'sequence number not allowed here');
    const starts = new Map(referenced.map(ref => [ref.start, ref]));
    const rewritten = [];
    for (let index = 0; index < value.length; index++) {
      const ref = starts.get(index);
      if (!ref) rewritten.push(value[index]);
      else {
        rewritten.push({ kind: 'fragment', value: `ORA_LITE_SEQ_DEFAULT(${quoteString(ref.row.OWNER)}, ${quoteString(ref.row.NAME)})` });
        index = ref.end - 1;
      }
    }
    expression = '(' + asColumnValue(translate(rewritten, user), info) + ')';
  }
  const tail = tokens.slice(end);
  if (onNull && keyword(tail[0], 'NULL')) fail(30665, 'invalid NOT NULL constraint specified on a DEFAULT ON NULL column');
  const constraint = onNull ? ` CONSTRAINT ORA_LITE_DON_${index} NOT NULL` : '';
  return `${translate(tokens.slice(0, at), user)} DEFAULT ${expression}${constraint} ${translate(tail, user)}`;
}

function tableColumn(tokens, user, index, { session, identity } = {}) {
  const meta = ['CONSTRAINT', 'PRIMARY', 'FOREIGN', 'UNIQUE', 'CHECK'];
  if (meta.some(word => keyword(tokens[0], word))) return translate(tokens, user);
  const column = quoteName(schemaName(tokens[0]));
  const typeToken = tokens[1];
  if (!typeToken || typeToken.kind !== 'word') fail(902, undefined, typeToken?.offset);
  let end = 2;
  let type = typeToken.value;
  if (symbol(tokens[end], '(')) {
    const close = tokens.findIndex((token, i) => i > end && symbol(token, ')'));
    if (close < 0) fail(907);
    const units = tokens[close - 1];
    const lengthQualifier = ['BYTE', 'CHAR'].some(word => keyword(units, word));
    if (lengthQualifier) {
      if (!['VARCHAR2', 'VARCHAR', 'CHAR'].includes(type) || close - end !== 3) fail(902);
      if (keyword(units, 'CHAR')) type += 'CHAR';
      type += '(' + tokens[end + 1].value + ')';
    } else type += tokens.slice(end, close + 1).map(token => token.value).join('');
    end = close + 1;
  }
  if (typeToken.value === 'TIMESTAMP' && keyword(tokens[end], 'WITH')) {
    const local = keyword(tokens[end + 1], 'LOCAL');
    const time = end + 1 + Number(local);
    if (!keyword(tokens[time], 'TIME') || !keyword(tokens[time + 1], 'ZONE')) fail(905);
    type = (local ? 'TIMESTAMPLTZ' : 'TIMESTAMPTZ') + type.slice('TIMESTAMP'.length);
    end = time + 2;
  }
  const info = typeInfo(type);
  if (!info || (['VARCHAR2', 'VARCHAR', 'RAW'].includes(typeToken.value) && end === 2)) fail(902, undefined, typeToken.offset);
  if (info.type === 2 && (info.precision > 38 || (info.precision < 1 && end !== 2))) {
    fail(1727, 'numeric precision specifier is out of range (1 to 38)');
  }
  if (info.type === 2 && (info.scale < -84 && info.scale !== -127 || info.scale > 127)) {
    fail(1728, 'numeric scale specifier is out of range (-84 to 127)');
  }
  const length = info.charSize ?? info.size;
  if (!isLob(info.type) && (length < 1 || length > (info.type === 1 ? 4000 : 2000))) fail(910, 'specified length too long for its datatype');

  let restriction;
  if (info.type === 2) {
    restriction = `ORA_LITE_CHECK_NUMBER(${column}, ${info.precision}, ${info.scale})`;
  } else if (info.type === 12) {
    restriction = `ORA_LITE_CHECK_DATE(${column})`;
  } else if (isTimestampType(info.type)) {
    restriction = `ORA_LITE_CHECK_TIMESTAMP(${column})`;
  } else if (isLob(info.type)) {
    const expected = info.type === 112 ? 'text' : 'blob';
    restriction = `${column} IS NULL OR typeof(${column})=${quoteString(expected)}`;
    const clauses = tokens.slice(end);
    if (clauses.some(token => keyword(token, 'PRIMARY') || keyword(token, 'UNIQUE'))) {
      fail(2329, 'column of datatype LOB cannot be unique or a primary key');
    }
    if (clauses.some(token => keyword(token, 'REFERENCES') || keyword(token, 'CHECK'))) {
      fail(2253, 'constraint specification not allowed here');
    }
  } else if (info.type === 23) {
    restriction = `ORA_LITE_CHECK_RAW(${column}, ${info.size})`;
  } else if (info.characterSemantics) {
    restriction = `ORA_LITE_CHECK_CHAR_LENGTH(${column}, ${info.charSize}, ${Number(info.fixed)})`;
  } else {
    restriction = `ORA_LITE_CHECK_TEXT(${column}, ${info.size})`;
  }
  const generated = identityClause(tokens.slice(end));
  let attributes;
  if (generated) {
    if (info.type !== 2) fail(30675, 'identity column must be a numeric type');
    if (!identity) fail(30673, 'column to be modified is not an identity column');
    if (identity.column) fail(30669, 'table can have only one identity column');
    const tail = tokens.slice(end + generated.end);
    if (topKeyword(tail, 'DEFAULT') >= 0) fail(2254, 'DEFAULT expression not allowed here');
    const nullAt = topKeyword(tail, 'NULL');
    if (nullAt >= 0 && !keyword(tail[nullAt - 1], 'NOT')) fail(30670, 'invalid NOT NULL constraint specified on an identity column');
    const value = asColumnValue(`ORA_LITE_SEQ_GENERATE(${identity.id})`, info);
    attributes = `DEFAULT (${value}) ${nullAt < 0 ? 'NOT NULL' : ''} ${translate(tail, user)}`;
    Object.assign(identity, { ...generated, column: tokens[0].value, type, value });
  } else attributes = columnTail(tokens.slice(end), user, info, session, index);
  return `${column} ${type} ${attributes} CONSTRAINT ORA_LITE_C${index} CHECK (${restriction})`;
}

function namesForCreateTableAs(tokens) {
  if (!tokens.length) return [];
  if (!symbol(tokens[0], '(') || !symbol(tokens.at(-1), ')')) fail(933);
  return splitTopLevel(tokens.slice(1, -1)).map(part => {
    if (part.length > 1) fail(1773, 'may not specify column datatypes in this CREATE TABLE');
    return schemaName(part[0]);
  });
}

function selectItems(tokens) {
  const select = topKeyword(tokens, 'SELECT');
  const from = topKeyword(tokens, 'FROM', select + 1);
  if (select < 0 || from < 0) return [];
  const modified = ['ALL', 'DISTINCT', 'UNIQUE'].some(word => keyword(tokens[select + 1], word));
  return splitTopLevel(tokens.slice(select + 1 + Number(modified), from));
}

function requireCtasNames(items) {
  for (const item of items) {
    const expression = withoutAlias(item);
    const direct = expression.every((token, index) => index % 2 === 0
      ? identifier(token) || symbol(token, '*') : symbol(token, '.'));
    if (expression.length === item.length && !direct) fail(998, 'must name this expression with a column alias');
  }
}

function ctasType(info, expression) {
  if (info.type === 2 || info.type === 1 && !info.declaredType && expression.some(token =>
    ['+', '-', '*', '/'].some(op => symbol(token, op))) && !expression.some(token => keyword(token, 'DATE'))) {
    return info.precision ? `NUMBER(${info.precision},${info.scale || 0})` : 'NUMBER';
  }
  if (info.type === 12) return 'DATE';
  if (info.type === 23) return `RAW(${info.size})`;
  if (isLob(info.type)) return info.type === 113 ? 'BLOB' : info.charsetForm === 2 ? 'NCLOB' : 'CLOB';
  if (isTimestampType(info.type)) {
    const suffix = info.type === 181 ? ' WITH TIME ZONE' : info.type === 231 ? ' WITH LOCAL TIME ZONE' : '';
    return `TIMESTAMP(${info.scale ?? 6})${suffix}`;
  }
  if (!info.declaredType && (expression.length === 1 && (keyword(expression[0], 'NULL') ||
      expression[0].kind === 'string' && expression[0].value === ''))) fail(1723, 'zero-length columns are not allowed');
  const name = info.type === 96 ? 'CHAR' : 'VARCHAR2';
  return `${name}(${info.charSize ?? info.size}${info.characterSemantics ? ' CHAR' : ''})`;
}

function translateDdl(tokens, session) {
  const user = session.schema;
  const [command, target] = tokens;
  if (keyword(command, 'COMMENT')) return { comment: commentPlan(tokens, session) };
  if (keyword(command, 'CREATE') && keyword(target, 'TABLE')) {
    const table = session.resolve(tokens, 2);
    const as = topKeyword(tokens, 'AS', table.end);
    if (as >= 0) {
      session.allowDdl(table, 'CREATE', 'TABLE');
      const names = namesForCreateTableAs(tokens.slice(table.end, as));
      const select = tokens.slice(as + 1);
      validateQuery(select);
      if (session.synonyms.find(table.owner, table.logical) || session.directObject(table.owner, table.logical)) fail(955);
      return { tableAs: { table, names, select } };
    }
    if (!symbol(tokens[table.end], '(') || !symbol(tokens.at(-1), ')')) fail(907);
    session.allowDdl(table, 'CREATE', 'TABLE');
    const columns = splitTopLevel(session.rewriteReferences(tokens.slice(table.end + 1, -1), table.owner));
    const primary = columns.some(part => part.some((token, index) => keyword(token, 'PRIMARY') && keyword(part[index + 1], 'KEY')));
    if (session.synonyms.find(table.owner, table.logical) || session.sequences.find(table.owner, table.logical) || session.program(table.owner, table.logical)) fail(955);
    const lobColumns = new Set(columns.filter(part => identifier(part[0]) && part[1]?.kind === 'word' && lobType(part[1].value))
      .map(part => part[0].value));
    if (lobColumns.size && columns.some(part => {
      const offset = keyword(part[0], 'CONSTRAINT') ? 2 : 0;
      return ['PRIMARY', 'UNIQUE'].some(word => keyword(part[offset], word))
        && part.slice(offset + 1).some(token => identifier(token) && lobColumns.has(token.value));
    })) fail(2329, 'column of datatype LOB cannot be unique or a primary key');
    const identity = { id: session.sequences.nextId(), owner: table.owner, table: table.logical };
    const definitions = columns.map((part, index) => tableColumn(part, user, index, { session, identity }));
    return {
      identity: identity.column ? identity : null,
      statements: [`CREATE TABLE ${table.name} (${definitions.join(', ')})${primary ? ' WITHOUT ROWID' : ''}`],
      validateForeignKeys: table.unquoted
    };
  }
  const replaceView = keyword(target, 'OR') && keyword(tokens[2], 'REPLACE') && keyword(tokens[3], 'VIEW');
  if (keyword(command, 'CREATE') && (keyword(target, 'VIEW') || replaceView)) {
    const view = session.resolve(tokens, replaceView ? 4 : 2);
    session.allowDdl(view, 'CREATE', 'VIEW');
    const as = topKeyword(tokens, 'AS', view.end);
    if (as < 0) fail(905);
    const names = tokens.slice(view.end, as);
    let columns = [];
    if (names.length) {
      if (!symbol(names[0], '(') || !symbol(names.at(-1), ')')) fail(933);
      columns = splitTopLevel(names.slice(1, -1)).map(part => {
        if (part.length !== 1) fail(933);
        return schemaName(part[0]);
      });
    }
    const select = tokens.slice(as + 1);
    validateQuery(select);
    if (select.some(token => token.kind === 'bind')) fail(1008);
    if (session.synonyms.find(view.owner, view.logical) || session.sequences.find(view.owner, view.logical) || session.program(view.owner, view.logical)) fail(955);
    const { query, used } = session.compileView(select, view);
    return {
      query,
      view: { ...view, select, columns, used, replace: replaceView },
      statements: [
        ...(replaceView ? [`DROP VIEW IF EXISTS ${view.name}`] : []),
        session.synonyms.viewDefinition(view.unquoted, columns, query)
      ]
    };
  }
  if (keyword(command, 'CREATE') && (keyword(target, 'INDEX') || keyword(target, 'UNIQUE'))) {
    const unique = keyword(target, 'UNIQUE');
    if (unique && !keyword(tokens[2], 'INDEX')) fail(905);
    const index = session.resolve(tokens, unique ? 3 : 2);
    if (!keyword(tokens[index.end], 'ON')) fail(905);
    const table = session.resolve(tokens, index.end + 1, { follow: true });
    session.allowDdl(index, 'CREATE', 'INDEX');
    if (!session.permissions.system.has('CREATE ANY INDEX')
        && !session.security.allowed(session.permissions, table.owner, table.logical, 'INDEX')) fail(1031);
    if (!symbol(tokens[table.end], '(') || !symbol(tokens.at(-1), ')')) fail(907);
    const fields = new Map(session.security.all('SELECT name,type FROM pragma_table_info(?)', table.unquoted)
      .map(({ name, type }) => [name, typeInfo(type)]));
    const columns = splitTopLevel(tokens.slice(table.end + 1, -1)).map(part => {
      if (part.length !== 1) fail(933);
      const name = schemaName(part[0]);
      if (isLob(fields.get(name)?.type)) fail(2327, 'cannot create index on expression with datatype LOB');
      return quoteName(name);
    });
    return `CREATE ${unique ? 'UNIQUE ' : ''}INDEX ${index.name} ON ${table.name} (${columns.join(', ')})`;
  }
  if (keyword(command, 'DROP') && ['TABLE', 'VIEW', 'INDEX'].some(type => keyword(target, type))) {
    const object = session.resolve(tokens, 2);
    if (keyword(target, 'TABLE') && session.materialized.find(object.unquoted)) {
      fail(12083, `must use DROP MATERIALIZED VIEW to drop "${object.owner}"."${object.logical}"`);
    }
    const isTable = keyword(target, 'TABLE');
    const cascade = isTable && keyword(tokens[object.end], 'CASCADE') && keyword(tokens[object.end + 1], 'CONSTRAINTS');
    const end = object.end + (cascade ? 2 : 0);
    const purge = isTable && keyword(tokens[end], 'PURGE');
    if (end + Number(purge) !== tokens.length) fail(933);
    session.allowDdl(object, 'DROP', target.value);
    return { statement: `DROP ${target.value} ${object.name}`, removeGrants: keyword(target, 'INDEX') ? undefined : object,
      reference: isTable ? { table: object.unquoted, code: 2449, cascade } : undefined };
  }
  if (keyword(command, 'TRUNCATE') && keyword(target, 'TABLE')) {
    const table = session.resolve(tokens, 2);
    if (table.end !== tokens.length) fail(933);
    session.allowDdl(table, 'TRUNCATE', 'TABLE');
    if (session.materialized.find(table.unquoted)) fail(1732, 'data manipulation operation not legal on this view');
    return { statement: `DELETE FROM ${table.name}`, truncate: true, reference: { table: table.unquoted, code: 2266 } };
  }
  if (keyword(command, 'ALTER') && keyword(target, 'TABLE')) {
    const table = session.resolve(tokens, 2);
    session.allowDdl(table, 'ALTER', 'TABLE');
    if (session.materialized.find(table.unquoted)) fail(1732, 'data manipulation operation not legal on this view');
    const [option, ...rest] = tokens.slice(table.end);
    if (['ENABLE', 'DISABLE'].some(word => keyword(option, word)) && rest.length === 2 &&
        keyword(rest[0], 'ALL') && keyword(rest[1], 'TRIGGERS')) {
      return { triggerTable: table, enabled: option.value === 'ENABLE' };
    }
    if (keyword(option, 'MODIFY')) {
      const wrapped = symbol(rest[0], '(');
      if (wrapped && !symbol(rest.at(-1), ')')) fail(907);
      const fields = wrapped ? rest.slice(1, -1) : rest;
      const column = schemaName(fields[0]);
      const drop = keyword(fields[1], 'DROP') && keyword(fields[2], 'IDENTITY') && fields.length === 3;
      const change = drop ? null : identityClause(fields.slice(1), { alter: true });
      if (!drop && (!change || change.end !== fields.length - 1)) fail(1735, 'invalid ALTER TABLE option');
      const identity = session.sequences.identity(table.owner, table.logical);
      if (!identity || identity.COL !== column) fail(30673, 'column to be modified is not an identity column');
      return { alterIdentity: { table, identity, change } };
    }
    if (keyword(option, 'ADD')) {
      const wrapped = symbol(rest[0], '(');
      if (wrapped && !symbol(rest.at(-1), ')')) fail(907);
      const fields = wrapped ? rest.slice(1, -1) : rest;
      if (keyword(fields[0], 'CONSTRAINT') && ['CHECK', 'FOREIGN'].some(kind => keyword(fields[2], kind))) {
        const name = schemaName(fields[1]);
        const check = keyword(fields[2], 'CHECK');
        validateAddedConstraint(fields, check);
        const parsed = check ? fields : session.rewriteReferences(fields, table.owner);
        return { constraint: { table, name, add: translate(parsed, user), check } };
      }
      const definitions = splitTopLevel(session.rewriteReferences(fields, table.owner));
      if (!wrapped && definitions.length !== 1) fail(933);
      const identity = { id: session.sequences.nextId(), owner: table.owner, table: table.logical };
      let addIdentity;
      const statements = definitions.map((part, index) => {
        const hadIdentity = Boolean(identity.column);
        const definition = tableColumn(part, user, index, { session, identity });
        if (hadIdentity || !identity.column) return `ALTER TABLE ${table.name} ADD COLUMN ${definition}`;
        if (session.sequences.identity(table.owner, table.logical)) fail(30669, 'table can have only one identity column');
        if (part.some(token => keyword(token, 'UNIQUE') || keyword(token, 'PRIMARY'))) fail(1735, 'invalid ALTER TABLE option');
        addIdentity = { table, identity, definition };
        return `ALTER TABLE ${table.name} ADD COLUMN ${quoteName(identity.column)} ${identity.type}`;
      });
      return { statements, addIdentity, identity: identity.column ? identity : null, validateForeignKeys: table.unquoted,
        alteredTable: table.unquoted };
    }
    if (keyword(option, 'DROP') && keyword(rest[0], 'COLUMN') && rest.length === 2) {
      const column = schemaName(rest[1]);
      return { statement: `ALTER TABLE ${table.name} DROP COLUMN ${quoteName(column)}`,
        dropIdentity: { table, column } };
    }
    if (keyword(option, 'DROP') && keyword(rest[0], 'CONSTRAINT') && rest.length === 2) {
      return { constraint: { table, name: schemaName(rest[1]) } };
    }
    if (keyword(option, 'RENAME') && keyword(rest[0], 'CONSTRAINT') && keyword(rest[2], 'TO') && rest.length === 4) {
      return { constraint: { table, name: schemaName(rest[1]), newName: schemaName(rest[3]) } };
    }
    if (keyword(option, 'RENAME') && keyword(rest[0], 'TO') && rest.length === 2) {
      const logical = schemaName(rest[1]);
      if (isDictionary(logical) && (!catalogAliases.has(logical) || table.owner === 'SYS')) fail(1031);
      if (session.synonyms.find(table.owner, logical) || session.sequences.find(table.owner, logical) || session.program(table.owner, logical)) fail(955);
      const physical = session.security.physical(table.owner, logical);
      return { statement: `ALTER TABLE ${table.name} RENAME TO ${quoteName(physical)}`, renameGrants: { table, logical, physical } };
    }
    if (keyword(option, 'RENAME') && keyword(rest[0], 'COLUMN') && keyword(rest[2], 'TO') && rest.length === 4) {
      const oldName = schemaName(rest[1]);
      const newName = schemaName(rest[3]);
      return { statement: `ALTER TABLE ${table.name} RENAME COLUMN ${quoteName(oldName)} TO ${quoteName(newName)}`,
        renameIdentity: { table, oldName, newName } };
    }
    fail(1735, 'invalid ALTER TABLE option');
  }
  fail(keyword(command, 'CREATE') ? 901 : 900, keyword(command, 'CREATE') ? 'invalid CREATE command' : undefined);
}

function validateDml(tokens, session) {
  const verb = tokens[0].value;
  const hasInto = keyword(tokens[1], 'INTO');
  const hasFrom = keyword(tokens[1], 'FROM');
  if (verb === 'INSERT' && !hasInto) fail(905);
  if (tokens.some(token => keyword(token, 'RETURNING') || keyword(token, 'CONFLICT'))) fail(933);
  const table = session.resolve(tokens, hasInto || hasFrom ? 2 : 1, { follow: true });
  if (verb === 'UPDATE' && !keyword(tokens[table.end], 'SET')) fail(905);
  if (verb === 'INSERT') {
    const select = tokens.findIndex(token => keyword(token, 'SELECT'));
    const values = tokens.findIndex(token => keyword(token, 'VALUES'));
    if (select < 0 && values < 0) fail(926);
    if (select >= 0 && values < 0) validateQuery(tokens.slice(select));
    if (values >= 0 && splitTopLevel(tokens.slice(values + 1)).length !== 1) fail(933);
  }
  if (verb === 'DELETE' && !hasFrom) return [{ kind: 'word', value: 'DELETE' }, { kind: 'word', value: 'FROM' }, ...tokens.slice(1)];
  return tokens;
}

function topKeyword(tokens, key, start = 0) {
  let depth = 0;
  for (let index = start; index < tokens.length; index++) {
    const token = tokens[index];
    if (symbol(token, '(')) depth++;
    if (symbol(token, ')')) depth--;
    if (depth === 0 && keyword(token, key)) return index;
  }
  return -1;
}

function projectionInfo(tokens, columnCount, sequenceOffsets = new Set(), programs = new Map()) {
  const start = topKeyword(tokens, 'SELECT');
  const from = topKeyword(tokens, 'FROM', start + 1);
  if (start < 0 || from < 0) return [];
  const source = keyword(tokens[from + 1], 'DUAL') ||
    (keyword(tokens[from + 1], 'SYS') && symbol(tokens[from + 2], '.') && keyword(tokens[from + 3], 'DUAL'));
  const sourceName = identifier(tokens[from + 1])
    ? tokens[from + (symbol(tokens[from + 2], '.') ? 3 : 1)]?.value
    : undefined;
  const star = source && columnCount === 1 && symbol(tokens[start + 1], '*');
  const skip = ['DISTINCT', 'UNIQUE', 'ALL'].some(word => keyword(tokens[start + 1], word)) ? 2 : 1;
  const items = splitTopLevel(tokens.slice(start + skip, from));
  if (items.length !== columnCount) return [];
  return items.map(item => {
    const expression = withoutAlias(item);
    const [first, second, ...rest] = expression;
    const origin = expression.length % 2 === 1 && expression.every((token, index) =>
      index % 2 === 0 ? identifier(token) : symbol(token, '.')) ? expression.at(-1).value : undefined;
    const bareSequence = sequenceOffsets.has(first?.offset) && origin && ['NEXTVAL', 'CURRVAL'].includes(origin);
    const entry = programs.get(first?.offset);
    const program = entry && expression.at(-1)?.offset === entry.close ? entry : null;
    const lob = ['TO_CLOB', 'TO_NCLOB', 'TO_BLOB', 'EMPTY_CLOB', 'EMPTY_BLOB'].some(name => keyword(first, name))
      && topLevelCall(first, second, rest);
    const pkg = keyword(first, 'DBMS_LOB') || keyword(first, 'SYS') && keyword(rest[0], 'DBMS_LOB');
    const timestamp = timestampHint(first, second, rest);
    const label = (program || lob || pkg || timestamp && !keyword(first, 'CAST')) && expression.length === item.length ? expression.map(token =>
      token.kind === 'string' ? quoteString(token.value) : token.kind === 'identifier' ? quoteName(token.value) :
        token.kind === 'bind' ? ':' + token.value : token.value).join('') : null;
    return { origin, sourceName, label, hint: program?.metadata ?? (bareSequence ? { type: 2, size: 22 } : selectHint(first, second, rest, star, source)),
      precise: source && preciseNumber(expression) !== null };
  });
}

function topLevelCall(first, second, rest) {
  if (!identifier(first) || !symbol(second, '(') || !symbol(rest.at(-1), ')')) return false;
  let depth = 1;
  return rest.every((token, index) => {
    if (symbol(token, '(')) depth++;
    if (symbol(token, ')')) depth--;
    return depth || index === rest.length - 1;
  });
}

function timestampHint(first, second, rest) {
  const tokens = [first, second, ...rest].filter(Boolean);
  const at = topKeyword(tokens, 'AT');
  if (at >= 0 && ['TIME', 'LOCAL'].some(word => keyword(tokens[at + 1], word))) return timestampType('TIMESTAMPTZ(9)');
  if (keyword(first, 'TIMESTAMP') && second?.kind === 'string' && !rest.length) {
    return timestampType(/[+-]\d\d:\d\d$/.test(second.value) ? 'TIMESTAMPTZ(9)' : 'TIMESTAMP(9)');
  }
  if (['SYSTIMESTAMP', 'CURRENT_TIMESTAMP', 'LOCALTIMESTAMP', 'TO_TIMESTAMP', 'TO_TIMESTAMP_TZ']
    .some(name => keyword(first, name))) {
    const local = ['LOCALTIMESTAMP', 'TO_TIMESTAMP'].includes(first.value);
    const clock = ['CURRENT_TIMESTAMP', 'LOCALTIMESTAMP'].includes(first.value);
    const scale = clock && rest.length === 2 && rest[0].kind === 'number' ? Number(rest[0].value) :
      first.value.startsWith('TO_') ? 9 : 6;
    return timestampType((local ? 'TIMESTAMP' : 'TIMESTAMPTZ') + '(' + scale + ')');
  }
  if (keyword(first, 'CAST') && topLevelCall(first, second, rest)) {
    const at = topKeyword(rest, 'AS');
    if (keyword(rest[at + 1], 'DATE')) return typeInfo('DATE');
    if (keyword(rest[at + 1], 'TIMESTAMP')) {
      const spelling = rest.slice(at + 1, -1);
      const withZone = spelling.findIndex(token => keyword(token, 'WITH'));
      const kind = withZone < 0 ? 'TIMESTAMP' : keyword(spelling[withZone + 1], 'LOCAL') ? 'TIMESTAMPLTZ' : 'TIMESTAMPTZ';
      return timestampType(kind + (symbol(spelling[1], '(') ? '(' + spelling[2].value + ')' : ''));
    }
  }
  return null;
}

function selectHint(first, second, rest, star, source) {
    if (star || (source && keyword(first, 'DUMMY') && (!second || identifier(second)))) return { type: 96, size: 1 };
    if (first?.kind === 'string' && first.value && (!second || identifier(second)) && rest.every(identifier)) {
      return { type: 96, size: Buffer.byteLength(first.value) };
    }
    if (['SYSDATE', 'CURRENT_DATE'].some(word => keyword(first, word)) &&
        (!second || identifier(second))) return { type: 12, size: 7 };
    if (keyword(first, 'DATE') && second?.kind === 'string' && rest.every(identifier)) {
      return { type: 12, size: 7 };
    }
    if (['TO_DATE', 'ADD_MONTHS', 'LAST_DAY'].some(word => keyword(first, word)) && symbol(second, '(')) {
      if (!rest.some(token => symbol(token, '||'))) return { type: 12, size: 7 };
    }
    if ((!second && (first?.kind === 'number' || (source && keyword(first, 'LEVEL'))))
        || (!rest.length && (symbol(first, '+') || symbol(first, '-')) && second?.kind === 'number')) {
      return { type: 2, size: 22 };
    }
    if (symbol(second, '(') && ['COUNT', 'SUM', 'AVG', 'EXTRACT', 'MOD', 'TO_NUMBER', 'LENGTH', 'LENGTHB', 'SIGN', 'ASCII']
        .some(name => keyword(first, name)) && symbol(rest.at(-1), ')')) return { type: 2, size: 22 };
    if (keyword(first, 'NCHR') && symbol(second, '(') && symbol(rest.at(-1), ')')) {
      return { type: 1, size: 4, charsetForm: 2 };
    }
    const temporal = timestampHint(first, second, rest);
    if (temporal) return temporal;
    if (symbol(second, '(')) {
      const type = ({ TO_CLOB: 'CLOB', TO_NCLOB: 'NCLOB', TO_BLOB: 'BLOB', EMPTY_CLOB: 'CLOB', EMPTY_BLOB: 'BLOB' })[first?.value];
      if (type && topLevelCall(first, second, rest)) return lobType(type);
    }
    if (keyword(first, 'NVL2') && symbol(second, '(') && symbol(rest.at(-1), ')')) {
      const args = splitTopLevel(rest.slice(0, -1));
      if (args.length === 3 && args.slice(1).every(part => selectHint(part[0], part[1], part.slice(2), false, false)?.type === 2)) {
        return { type: 2, size: 22 };
      }
    }
    if ([first, second, ...rest].some(token => symbol(token, '+') || symbol(token, '-')) || keyword(first, 'TRUNC')) {
      return { possibleDate: true };
    }
    return null;
}

function asColumnValue(sql, info) {
  if (info?.type === 2) return `ORA_LITE_FIT_NUMBER(${sql}, ${info.precision}, ${info.scale})`;
  if (isLob(info?.type)) return `ORA_LITE_TO_${info.type === 112 ? 'CLOB' : 'BLOB'}(${sql})`;
  if (isTimestampType(info?.type)) return `ORA_LITE_FIT_TIMESTAMP(${sql}, ${info.type}, ${info.scale})`;
  if (info?.type === 12) return `ORA_LITE_FIT_DATE(${sql})`;
  if (info?.charSize) return `ORA_LITE_FIT_TEXT(${sql}, ${info.charSize}, ${Number(info.characterSemantics)}, ${Number(info.fixed)})`;
  return sql;
}

function mapSQLite(error, verb, user) {
  if (error instanceof OracleError) return error;
  const message = error.message;
  if (/FOREIGN KEY constraint failed/.test(message)) return new OracleError(verb === 'INSERT' || verb === 'UPDATE' ? 2291 : 2292);
  if (/UNIQUE constraint failed/.test(message)) return new OracleError(1);
  if (/NOT NULL constraint failed: (.*)/.test(message)) {
    const detail = /NOT NULL constraint failed: (.*)/.exec(message)[1];
    const reference = [user, ...detail.split('.')].map(quoteName).join('.');
    return new OracleError(verb === 'UPDATE' ? 1407 : 1400,
      verb === 'UPDATE' ? `cannot update (${reference}) to NULL` : `cannot insert NULL into (${reference})`);
  }
  if (/CHECK constraint failed/.test(message)) return new OracleError(2290);
  if (/no such table|no such view/.test(message)) return new OracleError(942);
  if (/ambiguous column/.test(message)) return new OracleError(918, 'column ambiguously defined');
  if (/no such column: .*\.(?:NEXTVAL|CURRVAL)\b/i.test(message)) return new OracleError(2289);
  if (/no such column|has no column named|no such function/.test(message)) return new OracleError(904);
  if (/no such index/.test(message)) return new OracleError(1418, 'specified index does not exist');
  if (/cannot modify .* because it is a view/.test(message)) return new OracleError(1732, 'data manipulation operation not legal on this view');
  if (/use DROP (?:TABLE|VIEW) to delete/.test(message)) return new OracleError(942);
  if (/already exists/.test(message)) return new OracleError(955);
  if (/duplicate column name/.test(message)) return new OracleError(957);
  if (/no such savepoint/.test(message)) return new OracleError(1086);
  if (/SELECTs to the left and right of .* do not have the same number of result columns/.test(message)) return new OracleError(1789);
  const values = /(?:has|has been given) (\d+) columns? but (\d+) values?/.exec(message);
  if (values) return new OracleError(Number(values[1]) < Number(values[2]) ? 913 : 947);
  const listedValues = /(\d+) values? for (\d+) columns?/.exec(message);
  if (listedValues) return new OracleError(Number(listedValues[1]) > Number(listedValues[2]) ? 913 : 947);
  if (/incomplete input/.test(message)) return new OracleError(936);
  if (/syntax error|unrecognized token/.test(message)) return new OracleError(933);
  if (/bind|parameters/i.test(message) && error.code === 'ERR_SQLITE_ERROR') return new OracleError(1008);
  if (error.code === 'ERR_SQLITE_ERROR') return new OracleError(900);
  return error;
}

const banner = 'Oracle Database 21c Enterprise Edition Release 21.0.0.0.0 - Production';
const physicalDictionary = dictionaryViews.map(name => catalogAliases.get(name) ?? name);
const physicalObjects = [...physicalDictionary, ...securityTables, 'ORA_LITE_CONSTRAINT_INFO', 'ORA_LITE_RELATIONS'];
const visibleObjects = `name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND UPPER(name) NOT IN (${physicalObjects.map(quoteString).join(', ')})`;
const catalogViews = {
  ...commentsViews,
  DB_LINKS: {
    fields: 's.NAME AS DB_LINK, NULL AS USERNAME, NULL AS HOST, NULL AS CREATED',
    source: "FROM (SELECT NULL AS OWNER, NULL AS NAME, 'database link' AS type) s WHERE 0"
  },
  TABLES: {
    fields: "NAME AS TABLE_NAME, 'USERS' AS TABLESPACE_NAME, 'VALID' AS STATUS, NULL AS NUM_ROWS, NULL AS BLOCKS, 'N' AS TEMPORARY",
    source: "FROM ORA_LITE_RELATIONS s WHERE type='table'"
  },
  INDEXES: {
    fields: `ix.NAME AS INDEX_NAME, s.NAME AS TABLE_NAME, s.OWNER AS TABLE_OWNER,
      'NORMAL' AS INDEX_TYPE, CASE p."unique" WHEN 1 THEN 'UNIQUE' ELSE 'NONUNIQUE' END AS UNIQUENESS,
      'VALID' AS STATUS, 'N' AS GENERATED, NULL AS DISTINCT_KEYS, NULL AS LEAF_BLOCKS`,
    source: `FROM ORA_LITE_RELATIONS ix JOIN ORA_LITE_RELATIONS s ON s.PHYSICAL=ix.tbl_name
      JOIN pragma_index_list(s.PHYSICAL) p ON p.name=ix.PHYSICAL
      WHERE ix.type='index' AND p.origin='c'`
  },
  IND_COLUMNS: {
    fields: `ix.NAME INDEX_NAME, s.NAME TABLE_NAME, ix.OWNER INDEX_OWNER, s.OWNER TABLE_OWNER,
      c.name COLUMN_NAME, c.seqno+1 COLUMN_POSITION,
      CASE c."desc" WHEN 1 THEN 'DESC' ELSE 'ASC' END DESCEND, ORA_LITE_TYPE(t.type, 'size') COLUMN_LENGTH`,
    source: `FROM ORA_LITE_RELATIONS ix JOIN ORA_LITE_RELATIONS s ON s.PHYSICAL=ix.tbl_name
      JOIN pragma_index_xinfo(ix.PHYSICAL) c JOIN pragma_table_info(s.PHYSICAL) t ON t.cid = c.cid
      WHERE ix.type='index' AND c."key"`
  },
  OBJECTS: {
    fields: `NAME AS OBJECT_NAME, UPPER(type) AS OBJECT_TYPE, CASE
      WHEN type='synonym' AND NOT ORA_LITE_SYNONYM_VALID(s.OWNER,s.NAME) THEN 'INVALID'
      WHEN type='view' AND EXISTS(SELECT 1 FROM ORA_LITE_SYNONYM_VIEWS v WHERE v.PHYSICAL=s.PHYSICAL AND v.INVALID) THEN 'INVALID'
      ELSE 'VALID' END AS STATUS`,
    source: 'FROM ORA_LITE_RELATIONS s WHERE 1'
  },
  TAB_COLUMNS: {
    fields: `s.NAME AS TABLE_NAME, c.name AS COLUMN_NAME, ORA_LITE_TYPE(c.type, 'name') AS DATA_TYPE,
      ORA_LITE_TYPE(c.type, 'size') AS DATA_LENGTH, NULLIF(ORA_LITE_TYPE(c.type, 'precision'), 0) AS DATA_PRECISION,
      NULLIF(ORA_LITE_TYPE(c.type, 'scale'), -127) AS DATA_SCALE,
      CASE WHEN c."notnull" OR c.pk THEN 'N' ELSE 'Y' END AS NULLABLE,
      c.cid + 1 AS COLUMN_ID, COALESCE((
        SELECT '"' || s.OWNER || '"."' || q.NAME || '".nextval' FROM ORA_LITE_SEQUENCES q
        WHERE q.OWNER=s.OWNER AND q.TABLE_NAME=s.NAME AND q.COL=c.name
      ), c.dflt_value) AS DATA_DEFAULT, COALESCE(ORA_LITE_TYPE(c.type, 'charSize'), 0) AS CHAR_LENGTH,
      ORA_LITE_TYPE(c.type, 'charUsed') AS CHAR_USED,
      CASE WHEN EXISTS(SELECT 1 FROM ORA_LITE_SEQUENCES q
        WHERE q.OWNER=s.OWNER AND q.TABLE_NAME=s.NAME AND q.COL=c.name) THEN 'YES' ELSE 'NO' END AS IDENTITY_COLUMN,
      CASE WHEN ORA_LITE_DEFAULT_ON_NULL(s.sql,c.name) OR EXISTS(SELECT 1 FROM ORA_LITE_SEQUENCES q
        WHERE q.OWNER=s.OWNER AND q.TABLE_NAME=s.NAME AND q.COL=c.name AND q.GENERATION='ON NULL')
        THEN 'YES' ELSE 'NO' END AS DEFAULT_ON_NULL`,
    source: "FROM ORA_LITE_RELATIONS s JOIN pragma_table_info(s.PHYSICAL) c WHERE s.type IN ('table','view')"
  }
};
const declarations = `
  CREATE VIEW DUAL AS SELECT CAST('X' AS CHAR(1)) AS DUMMY;
  CREATE VIEW V$SESSION AS SELECT ORA_LITE_SESSION_ID() AS SID, 1 AS "SERIAL#",
    ORA_LITE_SESSION_ID() AS AUDSID, ORA_LITE_USER() AS USERNAME,
    ORA_LITE_SYS_CONTEXT('USERENV','CURRENT_SCHEMA') AS SCHEMANAME,
    'ACTIVE' AS STATUS, 'USER' AS TYPE,
    ORA_LITE_SYS_CONTEXT('USERENV','MODULE') AS MODULE,
    ORA_LITE_SYS_CONTEXT('USERENV','ACTION') AS ACTION,
    ORA_LITE_SYS_CONTEXT('USERENV','CLIENT_INFO') AS CLIENT_INFO;
  CREATE VIEW ORA_LITE_RELATIONS AS
    SELECT name PHYSICAL, ORA_LITE_OWNER(name) OWNER, ORA_LITE_OBJECT_NAME(name) NAME, type, sql, tbl_name, rootpage
    FROM main.sqlite_schema WHERE type IN ('table','view','index') AND ${visibleObjects}
    UNION ALL SELECT NULL,OWNER,NAME,'synonym',NULL,NULL,NULL FROM ORA_LITE_SYNONYMS
    UNION ALL SELECT NULL,OWNER,NAME,'sequence',NULL,NULL,NULL FROM ORA_LITE_SEQUENCES
    UNION ALL SELECT NULL,OWNER,NAME,LOWER(KIND),NULL,NULL,NULL FROM ORA_LITE_PROGRAMS
    UNION ALL SELECT NULL,OWNER,NAME,'package body',NULL,NULL,NULL FROM ORA_LITE_PROGRAMS WHERE KIND='PACKAGE' AND json_type(PLAN,'$.body')='object'
    UNION ALL SELECT NULL,OWNER,NAME,'materialized view',NULL,NULL,NULL FROM ORA_LITE_MVIEWS
    UNION ALL SELECT NULL,OWNER,NAME,'trigger',NULL,NULL,NULL FROM ORA_LITE_TRIGGERS;
  ${Object.entries(catalogViews).map(([name, { fields, source }]) => `
    CREATE VIEW ${catalogAliases.get('USER_' + name) ?? 'USER_' + name} AS SELECT ${fields} ${source} AND s.OWNER=ORA_LITE_USER();
    CREATE VIEW ${catalogAliases.get('ALL_' + name) ?? 'ALL_' + name} AS SELECT s.OWNER, ${fields} ${source} AND ${name === 'MVIEW_COMMENTS' ? 'ORA_LITE_VISIBLE(s.OWNER,s.NAME)' : `CASE s.type WHEN 'synonym' THEN ORA_LITE_SYNONYM_VISIBLE(s.OWNER,s.NAME)
      WHEN 'sequence' THEN ORA_LITE_SEQ_VISIBLE(s.OWNER,s.NAME)
      WHEN 'function' THEN ORA_LITE_PROGRAM_VISIBLE(s.OWNER,s.NAME)
      WHEN 'package' THEN ORA_LITE_PROGRAM_VISIBLE(s.OWNER,s.NAME)
      WHEN 'package body' THEN ORA_LITE_PROGRAM_VISIBLE(s.OWNER,s.NAME)
      WHEN 'procedure' THEN ORA_LITE_PROGRAM_VISIBLE(s.OWNER,s.NAME) ELSE ORA_LITE_VISIBLE(s.OWNER,s.NAME) END`};
    CREATE VIEW ${catalogAliases.get('DBA_' + name) ?? 'DBA_' + name} AS SELECT s.OWNER, ${fields} ${source};`).join(' ')}
  CREATE VIEW USER_VIEWS AS
    SELECT NAME AS VIEW_NAME, 'N' AS EDITIONING_VIEW, 'N' AS READ_ONLY,
           'DEFINER' AS BEQUEATH FROM ORA_LITE_RELATIONS WHERE type='view' AND OWNER=ORA_LITE_USER();
  CREATE VIEW IF NOT EXISTS ORA_LITE_CONSTRAINT_INFO AS
    SELECT s.NAME TABLE_NAME, s.OWNER, s.PHYSICAL,
           json_extract(c.value, '$.name') AS CONSTRAINT_NAME,
           json_extract(c.value, '$.type') AS CONSTRAINT_TYPE,
           json_extract(c.value, '$.columns') AS COLUMNS,
           json_extract(c.value, '$.parent') AS PARENT,
           json_extract(c.value, '$.parentColumns') AS PARENT_COLUMNS,
           json_extract(c.value, '$.deleteRule') AS DELETE_RULE,
           CASE json_extract(c.value, '$.generated') WHEN 1 THEN 'GENERATED NAME' ELSE 'USER NAME' END AS GENERATED,
           CASE json_extract(c.value, '$.deferrable') WHEN 1 THEN 'DEFERRABLE' ELSE 'NOT DEFERRABLE' END AS "DEFERRABLE",
           CASE json_extract(c.value, '$.deferred') WHEN 1 THEN 'DEFERRED' ELSE 'IMMEDIATE' END AS "DEFERRED"
    FROM ORA_LITE_RELATIONS s JOIN json_each(ORA_LITE_CONSTRAINTS(s.sql, s.rootpage)) c WHERE s.type='table';
  CREATE VIEW ALL_CONSTRAINTS AS
    SELECT a.OWNER, a.CONSTRAINT_NAME, a.CONSTRAINT_TYPE, a.TABLE_NAME,
           ORA_LITE_OWNER(a.PARENT) AS R_OWNER,
           (SELECT b.CONSTRAINT_NAME FROM ORA_LITE_CONSTRAINT_INFO b
            WHERE b.PHYSICAL = a.PARENT AND
              (b.CONSTRAINT_TYPE = 'P' AND a.PARENT_COLUMNS = '[]'
               OR b.CONSTRAINT_TYPE IN ('P','U') AND b.COLUMNS = a.PARENT_COLUMNS)
            ORDER BY b.CONSTRAINT_TYPE LIMIT 1) AS R_CONSTRAINT_NAME,
           a.DELETE_RULE, 'ENABLED' AS STATUS, a."DEFERRABLE", a."DEFERRED", 'VALIDATED' AS VALIDATED, a.GENERATED
    FROM ORA_LITE_CONSTRAINT_INFO a WHERE ORA_LITE_VISIBLE(a.OWNER,a.TABLE_NAME);
  CREATE VIEW USER_CONSTRAINTS AS SELECT * FROM ALL_CONSTRAINTS WHERE OWNER=ORA_LITE_USER();
  CREATE VIEW ALL_CONS_COLUMNS AS
    SELECT a.OWNER, a.CONSTRAINT_NAME, a.TABLE_NAME, c.value AS COLUMN_NAME,
           CASE WHEN a.CONSTRAINT_TYPE <> 'C' THEN c.key + 1 END AS POSITION
    FROM ORA_LITE_CONSTRAINT_INFO a JOIN json_each(a.COLUMNS) c WHERE ORA_LITE_VISIBLE(a.OWNER,a.TABLE_NAME);
  CREATE VIEW USER_CONS_COLUMNS AS SELECT * FROM ALL_CONS_COLUMNS WHERE OWNER=ORA_LITE_USER();
  CREATE VIEW IF NOT EXISTS NLS_SESSION_PARAMETERS AS
    SELECT 'NLS_DATE_FORMAT' AS PARAMETER, ORA_LITE_NLS_DATE_FORMAT() AS VALUE
    UNION ALL SELECT 'NLS_TIMESTAMP_FORMAT', ORA_LITE_NLS_TIMESTAMP_FORMAT()
    UNION ALL SELECT 'NLS_DATE_LANGUAGE', 'AMERICAN'
    UNION ALL SELECT 'NLS_NUMERIC_CHARACTERS', '.,'
    UNION ALL SELECT 'NLS_CALENDAR', 'GREGORIAN';
  CREATE VIEW IF NOT EXISTS "V\$VERSION" AS
    SELECT ${quoteString(banner)} AS BANNER,
           ${quoteString(banner + '\nVersion 21.3.0.0.0')} AS BANNER_FULL,
           ${quoteString(banner)} AS BANNER_LEGACY, 0 AS CON_ID;
  ${instanceViews}
  ${synonymViews}
  ${sequenceViews}
  ${programViews}
  ${materializedViews}
  ${triggerViews}
  ${[...securityViews].map(([name, body]) => `CREATE VIEW ${quoteName(name)} AS ${body};`).join(' ')}
`;

export class Database {
  constructor(path, { now = () => new Date(), bootstrap = 'APP', instance } = {}) {
    this.connection = new DatabaseSync(path, {
      enableForeignKeyConstraints: true,
      enableDoubleQuotedStringLiterals: false,
      allowExtension: false,
      timeout: 2000
    });
    this.now = now;
    try {
      this.connection.exec('PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA temp_store = MEMORY; PRAGMA case_sensitive_like = ON');
      this.security = new Security(this.connection, bootstrap);
      if (instance) this.security.instance = instance;
      this.synonyms = new Synonyms(this.connection, this.security);
      this.sequences = new Sequences(this.connection, this.security);
      this.connection.exec(programDefinition + materializedDefinition + triggerDefinition + commentsDefinition);
      this.registerFunctions();
      this.connection.aggregate('ORA_LITE_SUM', decimalAggregate(false));
      this.connection.aggregate('ORA_LITE_AVG', decimalAggregate(true));
      const version = this.connection.prepare('PRAGMA user_version').get().user_version;
      if (version < 15) {
        const views = new Set(this.connection.prepare("SELECT name FROM main.sqlite_schema WHERE type = 'view'")
          .all().map(view => view.name));
        const reset = ['ORA_LITE_RELATIONS', 'ORA_LITE_CONSTRAINT_INFO', ...physicalDictionary].reverse().filter(name => views.has(name))
          .map(name => `DROP VIEW ${quoteName(name)};`).join(' ');
        this.security.atomic(() => {
          this.connection.exec(reset + declarations + ' PRAGMA user_version=15;');
          for (const privilege of [...(version < 7 ? synonymPrivileges : []), ...(version < 8 ? sequencePrivileges : []), ...(version < 9 ? programPrivileges : []),
            ...(version < 10 ? [...materializedPrivileges, ...triggerPrivileges] : []),
            ...(version < 11 ? ['ALTER SYSTEM', 'RESTRICTED SESSION'] : []), 'COMMENT ANY TABLE']) {
            this.security.run("INSERT OR IGNORE INTO ORA_LITE_SYSTEM_GRANTS VALUES ('DBA',?,1)", privilege);
          }
          if (this.security.account(this.security.bootstrap)) {
            if (version < 7) {
              this.security.run("INSERT OR IGNORE INTO ORA_LITE_SYSTEM_GRANTS VALUES (?,'CREATE SYNONYM',0)", this.security.bootstrap);
            }
            if (version < 8) {
              this.security.run("INSERT OR IGNORE INTO ORA_LITE_SYSTEM_GRANTS VALUES (?,'CREATE SEQUENCE',0)", this.security.bootstrap);
            }
            if (version < 9) {
              this.security.run("INSERT OR IGNORE INTO ORA_LITE_SYSTEM_GRANTS VALUES (?,'CREATE PROCEDURE',0)", this.security.bootstrap);
            }
            for (const privilege of version < 10 ? ['CREATE MATERIALIZED VIEW', 'CREATE TRIGGER'] : []) {
              this.security.run('INSERT OR IGNORE INTO ORA_LITE_SYSTEM_GRANTS VALUES (?,?,0)', this.security.bootstrap, privilege);
            }
          }
        });
      }
    } catch (error) {
      this.connection.close();
      throw error;
    }
  }

  registerFunctions() {
    const instance = this.security.instance;
    const prepareDate = offset => {
      const date = new Date((this.session.statementTime ?? this.now()).getTime() + offset * 60000);
      return date.toISOString().slice(0, 19).replace('T', ' ');
    };
    const dates = dateFunctions({
      dateFormat: () => this.session.dateFormat,
      now: () => this.session.statementTime ?? this.now()
    }, numericValue, (value, scale) => numericRound(value, scale, false));
    const now = () => this.session.statementTime ?? this.now();
    const parse = ({ type, value, model }) => parseTimestamp(value,
      model ?? (type === 181 ? this.session.timestampTzFormat : this.session.timestampFormat), now(),
      type === 181, this.session.timeZone);
    const timestampConversion = type => ({ varargs: true, fn: (...args) => {
      if (args.length < 1 || args.length > 2) fail(909);
      const [value, model] = args;
      return value === null || model === null ? null : parse({ type, value, model });
    } });
    const clock = (type, utc = false) => ({ varargs: true, fn: (...args) => {
      if (args.length > 1) fail(909);
      return clockTimestamp(now(), type, Number(args[0] ?? 6), utc ? '+00:00' : this.session.timeZone);
    } });
    const functions = {
      OPEN_CURSORS: () => BigInt(instance.openCursors),
      DEFAULT_CURSORS: () => Number(instance.memoryLimit === null),
      LOGINS: () => instance.restricted ? 'RESTRICTED' : 'ALLOWED',
      ...scalarFunctions(numericValue),
      ...dates,
      USER: () => this.session.user,
      SYSDATE: () => prepareDate(0),
      CURRENT_DATE: () => prepareDate(this.session.offset),
      SYSTIMESTAMP: clock(181, true),
      CURRENT_TIMESTAMP: clock(181),
      LOCALTIMESTAMP: clock(180),
      TIMESTAMP_LITERAL: value => value,
      TO_TIMESTAMP: timestampConversion(180),
      TO_TIMESTAMP_TZ: timestampConversion(181),
      FIT_TIMESTAMP: (value, type, scale) => fitTimestamp(value, Number(type), Number(scale), this.session.timeZone, value => parse({
        type: Number(type), value
      })),
      AT_ZONE: (value, zone) => timestampAtZone(value, zone, this.session.timeZone),
      EXTRACT: (field, value) => {
        const result = extractTimestamp(field, value, this.session.timeZone);
        return typeof result === 'string' ? numberLiteral(result) : result;
      },
      CHECK_TIMESTAMP: value => {
        if (value !== null && !isTimestamp(value)) fail(1861);
        return 1;
      },
      FIT_DATE: value => isTimestamp(value)
        ? timestampWall(value, value.endsWith('Z') ? this.session.timeZone : value.slice(29)).slice(0, 19)
        : dates.FIT_DATE(value),
      TO_CHAR: { varargs: true, fn: (...args) => isTimestamp(args[0])
        ? (args[1] === null ? null : formatTimestamp(args[0], args[1] ?? (args[0].length > 30 ? this.session.timestampTzFormat : this.session.timestampFormat), this.session.timeZone))
        : dates.TO_CHAR.fn(...args) },
      TIME_ZONE: () => this.session.timeZone,
      NLS_DATE_FORMAT: () => this.session.dateFormat,
      NLS_TIMESTAMP_FORMAT: () => this.session.timestampFormat,
      NLS_TIMESTAMP_TZ_FORMAT: () => this.session.timestampTzFormat,
      LOCAL_TRANSACTION_ID: () => this.session.inTransaction ? `0.${this.session.id}.${this.session.transactionNumber}` : null,
      SYNONYM_VISIBLE: (owner, name) => Number(this.session.synonymVisible(owner, name)),
      SYNONYM_VALID: (owner, name) => Number(Boolean(this.session.synonymTarget(owner, name))),
      SEQ_OPTION: sequenceOption,
      SEQ_LAST: (id, value) => this.sequences.last(id, value),
      SEQ_IDENTITY_OPTIONS: identityOptions,
      SEQ_VISIBLE: (owner, name) => Number(this.sequences.allowed(this.session.permissions, this.sequences.find(owner, name), 'SELECT')),
      SEQ_GENERATE: id => this.sequences.generate(this.session, id),
      SEQ_DEFAULT: (owner, name) => {
        const sequence = this.sequences.find(owner, name);
        if (!sequence || !this.sequences.allowed(this.session.permissions, sequence, 'SELECT')) fail(2289);
        return this.sequences.generate(this.session, sequence.ID);
      },
      SEQ_VALUE: (id, advance, row) => this.sequences.value(this.session, id, advance, row),
      SEQ_ROW: { fn: (...keys) => JSON.stringify(keys.map(value => ArrayBuffer.isView(value) ? ['bytes', Buffer.from(value).toString('hex')]
        : value === null ? ['null'] : [typeof value, String(value)])), varargs: true },
      INVALID_VIEW: (owner, name) => fail(4063, `view "${owner}.${name}" has errors`),
      OWNER: name => name === null ? null : this.security.object(name).owner,
      OBJECT_NAME: name => this.security.object(name).name,
      ROLE: role => Number(this.session.permissions.roles.has(role)),
      GRANTEE: name => Number(this.session.permissions.grantees.has(name)),
      USED_BYTES: owner => this.security.usedBytes(owner),
      INVOKE: { fn: (owner, name, names, ...args) => this.session.invokeSqlFunction(owner, name, names, args), varargs: true },
      TRIGGER_INPUT: { varargs: true, fn: (offset, ...values) => this.session.triggers.input(offset, values) },
      TRIGGER_FIRE: (base, event, timing) => this.session.triggers.fire(base, event, timing),
      TRIGGER_VALUE: index => this.session.triggers.replacement[Number(index)],
      TRIGGER_REPLACED: (base, event) => this.session.triggers.replaced(base, event),
      MVIEW_DIRTY: physical => this.session.materialized.mark(physical),
      PROGRAM_VISIBLE: (owner, name) => Number(this.session.canExecuteProgram(owner, name)),
      VISIBLE: (owner, name) => Number(this.session.visible(owner, name)),
      TYPE: (type, property) => dimension(typeInfo(type), property),
      SYS_CONTEXT: (namespace, parameter) => {
        if (String(namespace).toUpperCase() !== 'USERENV') return null;
        return ({
          SESSION_USER: this.session.sessionUser, CURRENT_USER: this.session.user,
          CURRENT_SCHEMA: this.session.schema, AUTHENTICATED_IDENTITY: this.session.authenticatedUser,
          ISDBA: this.session.sysdba ? 'TRUE' : 'FALSE', DB_NAME: 'ORCL', SERVICE_NAME: this.session.service,
          SID: String(this.session.id), SESSIONID: String(this.session.id), CLIENT_INFO: this.session.clientInfo,
          MODULE: this.session.module, ACTION: this.session.action
        })[String(parameter).toUpperCase()] ?? null;
      },
      SESSION_ID: () => BigInt(this.session.id),
      USERENV: parameter => ({
        SESSIONID: BigInt(this.session.id), SID: BigInt(this.session.id),
        ISDBA: this.session.sysdba ? 'TRUE' : 'FALSE',
        LANG: 'US', LANGUAGE: 'AMERICAN_AMERICA.AL32UTF8',
        CLIENT_INFO: this.session.clientInfo
      })[String(parameter).toUpperCase()] ?? null,
      TO_NUMBER: value => value === null ? null : numberLiteral(value),
      NUMBER_LITERAL: numberLiteral,
      SCALAR_TOO_MANY_ROWS: () => fail(1427),
      CONSTRAINTS: constraintMetadata,
      DEFAULT_ON_NULL: (sql, column) => Number(defaultOnNullColumns(sql).has(column)),
      FIT_NUMBER: fitNumber,
      TO_CLOB: toCharacterLob,
      TO_NCLOB: toCharacterLob,
      TO_BLOB: toBinaryLob,
      EMPTY_CLOB: () => '',
      EMPTY_BLOB: () => Buffer.alloc(0),
      LOB_GETLENGTH: lobLength,
      CLOB_LENGTH: lobLength,
      LOB_SUBSTR: { fn: (...args) => {
        if (args.length < 1 || args.length > 3) fail(909);
        return lobSubstring(...args);
      }, varargs: true },
      FIT_TEXT: fitText,
      ARITHMETIC: { fn: numericArithmetic, varargs: true },
      COMPARE: (op, left, right, flags) => compareValues(op, left, right, flags, this.session.timeZone),
      BETWEEN: (value, low, high) => {
        const a = compareValues('>=', value, low, 0n);
        const b = compareValues('<=', value, high, 0n);
        return a === 0 || b === 0 ? 0 : a === null || b === null ? null : 1;
      },
      IN: { fn: (value, ...options) => {
        if (value === null) return null;
        for (const option of options) if (compareValues('=', value, option, 0n)) return 1;
        return options.includes(null) ? null : 0;
      }, varargs: true },
      UNARY: (operator, value) => {
        if (value === null) return null;
        const parsed = decimal(value);
        return arithmeticResult(operator === '-' ? { ...parsed, coefficient: -parsed.coefficient } : parsed);
      },
      ROW_COUNT: (value, offset) => {
        const max = 9223372036854775807n;
        if (value === null) return offset ? max : 0n;
        const count = numericValue(value);
        if (count <= 0) return 0n;
        if (count >= max) return max;
        return typeof count === 'bigint' ? count : BigInt(Math.trunc(count));
      },
      PERCENT_LIMIT: (count, value) => {
        const percent = Number(numericValue(value));
        return Math.ceil(Number(count) * Math.min(100, Math.max(0, percent)) / 100);
      },
      LEVEL_LIMIT: (value, strict) => {
        const number = Number(numericValue(value));
        const levels = Math.max(1, strict ? Math.ceil(number) - 1 : Math.floor(number));
        if (levels > MAX_ROWS) fail(4030, 'query exceeds the supported result size');
        return levels;
      },
      ROWNUM_LIMIT: (operator, value) => {
        const unlimited = Number.MAX_SAFE_INTEGER;
        if (value === null) return 0;
        const number = Number(numericValue(value));
        if (operator === '<') return Math.max(0, Math.min(MAX_ROWS + 1, Math.ceil(number) - 1));
        if (operator === '<=') return Math.max(0, Math.min(MAX_ROWS + 1, Math.floor(number)));
        if (operator === '>') return number < 1 ? unlimited : 0;
        if (operator === '>=') return number <= 1 ? unlimited : 0;
        if (operator === '=') return number === 1 ? 1 : 0;
        return Number.isInteger(number) && number >= 1 && number <= MAX_ROWS + 1 ? number - 1 : unlimited;
      },
      SUBSTR: { fn: (value, start, length) => {
        if (value === null || start === null || length === null) return null;
        const chars = Array.from(String(value));
        const position = Math.trunc(Number(numericValue(start)));
        const index = position < 0 ? chars.length + position : Math.max(position - 1, 0);
        if (index < 0 || (length !== undefined && Number(numericValue(length)) < 1)) return null;
        const end = length === undefined ? undefined : index + Math.trunc(Number(numericValue(length)));
        return chars.slice(index, end).join('') || null;
      }, varargs: true },
      MOD: (value, divisor) => {
        if (value === null || divisor === null) return null;
        const left = decimal(value);
        const right = decimal(divisor);
        if (right.coefficient === 0n) return nativeIntegerWhenSafe(arithmeticResult(left));
        const scale = Math.max(left.scale, right.scale);
        return nativeIntegerWhenSafe(arithmeticResult({ coefficient: scaleTo(left, scale) % scaleTo(right, scale), scale }));
      },
      ROUND: { fn: (value, precision = 0) => numericRound(value, precision), varargs: true },
      CONCAT: (left, right) => {
        const text = value => String(isPackedNumber(value) ? exactOutput(value) : value ?? '');
        return (text(left) + text(right)) || null;
      },
      CHECK_NUMBER: (value, precision, scale) => {
        if (value === null) return 1;
        if (typeof value === 'string') fail(1722);
        fitNumber(value, precision, scale);
        return 1;
      },
      CHECK_DATE: value => { if (value !== null) dateLiteral(String(value), true); return 1; },
      CHECK_RAW: (value, size) => {
        if (value !== null && !(value instanceof Uint8Array)) fail(902);
        if (value?.length > size) fail(12899);
        return 1;
      },
      CHECK_TEXT: (value, size) => {
        if (value !== null && Buffer.byteLength(String(value)) > size) fail(12899);
        return 1;
      },
      CHECK_CHAR_LENGTH: (value, size, fixed) => { fitText(value, size, true, fixed); return 1; }
    };
    for (const [name, entry] of Object.entries(functions)) {
      const fn = typeof entry === 'function' ? entry : entry.fn;
      this.connection.function('ORA_LITE_' + name, { useBigIntArguments: true, varargs: entry.varargs ?? false }, fn);
    }
  }

  openSession(info) {
    this.session?.close();
    this.session = new Session(this.connection, this.security, this.synonyms, this.sequences, info, this.now);
    return this.session;
  }

  close() {
    this.session?.close();
    this.connection.close();
  }
}

class Session {
  constructor(connection, security, synonyms, sequences, { user, service, id, authenticatedUser = user, sysdba = false }, now) {
    this.connection = connection;
    this.security = security;
    this.synonyms = synonyms;
    this.sequences = sequences;
    this.currentSequences = new Map();
    this.localSequences = new Map();
    this.rowSequences = new Map();
    this.materialized = new MaterializedViews(this);
    this.triggers = new Triggers(this);
    this.user = user;
    this.sessionUser = user;
    this.schema = user;
    this.authenticatedUser = authenticatedUser;
    this.sysdba = sysdba;
    this.permissions = security.context(user, undefined, sysdba);
    this.service = service;
    this.id = id;
    this.state = 'idle';
    this.readOnly = false;
    this.transactionNumber = 0;
    this.dateFormat = 'DD-MON-RR';
    this.timestampFormat = 'DD-MON-RR HH.MI.SSXFF AM';
    this.timestampTzFormat = this.timestampFormat + ' TZH:TZM';
    this.now = now;
    this.setTimeZone('+00:00');
  }

  get inTransaction() { return this.state === 'transaction'; }

  transition(event, sql) {
    const next = transactionTransitions[this.state]?.[event];
    if (!next) throw new Error(`invalid transaction transition ${this.state} → ${event}`);
    if (sql) this.connection.exec(sql);
    this.state = next;
    if (event === 'end') this.readOnly = false;
  }

  begin(reserveSequences = true, writeLock = false) {
    if (this.state !== 'idle') return;
    if (reserveSequences) this.sequences.reserve();
    this.transition('begin', writeLock ? 'BEGIN IMMEDIATE' : 'BEGIN');
    this.transactionNumber++;
  }
  assertWritable() {
    if (this.readOnly) fail(1456, 'may not perform insert/delete/update operation inside a READ ONLY transaction');
  }

  setTransaction(mode, parseOnly) {
    if (this.inTransaction) fail(1453, 'SET TRANSACTION must be first statement of transaction');
    if (!parseOnly) {
      this.begin();
      this.readOnly = mode.readOnly;
    }
    return noResult(0);
  }

  commit() {
    if (this.inTransaction) {
      this.security.atomic(() => this.materialized.beforeCommit());
      this.transition('end', 'COMMIT');
    }
    this.sequences.flush();
    this.security.instance.flush();
  }

  rollback() {
    if (this.inTransaction) this.transition('end', 'ROLLBACK');
    this.sequences.flush();
    this.security.instance.flush();
  }

  close() {
    if (this.state === 'closed') return;
    this.rollback();
    this.transition('close');
  }

  setTimeZone(value) {
    const match = /^([+-])(\d\d):(\d\d)$/.exec(value);
    if (!match) fail(1874, 'time zone hour must be between -12 and 14');
    const [, sign, hours, minutes] = match;
    const offset = (Number(hours) * 60 + Number(minutes)) * (sign === '-' ? -1 : 1);
    if (offset < -720 || offset > 840 || Number(minutes) > 59) fail(1874, 'time zone hour must be between -12 and 14');
    this.timeZone = value;
    this.offset = offset;
  }

  execute(sql, binds = [], options = {}) {
    if (this.state === 'closed') fail(1012, 'not logged on');
    if (typeof sql !== 'string') fail(900);
    const tokens = tokenize(sql);
    const verb = tokens[0]?.value;
    this.statementTime = this.now();
    this.rowSequences.clear();
    try {
      this.permissions = this.security.context(this.user, this.enabledRoles, this.sysdba);
      const administration = securityCommand(tokens, sql);
      if (!administration) checkTokens(tokens);
      else if (administration.grant?.target) checkTokens(administration.grant.target);
      const trigger = triggerCommand(tokens, sql, this);
      if (trigger) {
        if (binds.length) fail(1008);
        this.triggers.change(trigger, options);
        return noResult(0);
      }
      const command = programCommand(tokens, sql);
      if (command?.verb === 'CALL') return this.runProgram(command, tokens, binds, options);
      if (command) return this.changeProgram(command, binds, options.parseOnly);
      // SQL*Plus initializes its module through an input bind.
      if (keyword(tokens[0], 'BEGIN') && binds.length) {
        const body = splitTopLevel(tokens.slice(1, -2), ';').slice(0, -1);
        const applicationOnly = body.length && body.every(statement =>
          keyword(statement[0], 'DBMS_APPLICATION_INFO') ||
          keyword(statement[0], 'SYS') && keyword(statement[2], 'DBMS_APPLICATION_INFO'));
        if (applicationOnly) {
          const names = [...new Set(tokens.filter(token => token.kind === 'bind').map(token => token.value))];
          if (names.length !== binds.length) fail(1008);
          const expanded = tokens.map(token => {
            if (token.kind !== 'bind') return token;
            const value = binds[names.indexOf(token.value)];
            if (value !== null && typeof value !== 'string') fail(6550);
            return { ...token, kind: value === null ? 'word' : 'string', value: value ?? 'NULL' };
          });
          if (this.isSimpleBlock(expanded)) return this.block(expanded, [], options);
        }
      }
      if (keyword(tokens[0], 'BEGIN') && this.isSimpleBlock(tokens)) return this.block(tokens, binds, options);
      if (keyword(tokens[0], 'BEGIN') || keyword(tokens[0], 'DECLARE')) {
        return this.runProgram(anonymousProgram(tokens), tokens, binds, options);
      }
      const delimiter = tokens.findIndex(token => symbol(token, ';'));
      if (delimiter >= 0) {
        const prefix = tokens.slice(0, delimiter);
        if (keyword(tokens[0], 'SELECT') || keyword(tokens[0], 'WITH')) validateQuery(prefix);
        if (keyword(tokens[0], 'COMMIT')) fail(2185, 'a token other than WORK follows COMMIT', tokens[delimiter].offset);
        if (keyword(tokens[0], 'CREATE') && keyword(tokens[1], 'TABLE')) fail(922, 'missing or invalid option', tokens[delimiter].offset);
        fail(933, undefined, tokens[delimiter].offset);
      }
      splitTopLevel(tokens);
      const bindCount = tokens.filter(token => token.kind === 'bind').length;
      if (bindCount !== binds.length || binds.length > 256) fail(1008);
      const values = binds.map(value => value === '' || value === undefined ? null : value);
      if (keyword(tokens[0], 'ANALYZE') && keyword(tokens[1], 'TABLE')) {
        const target = this.resolve(tokens, 2, { follow: true });
        if (tokens.length !== target.end + 2 || !keyword(tokens[target.end], 'COMPUTE')
            || !keyword(tokens[target.end + 1], 'STATISTICS')) fail(900);
        if (target.type !== 'table') fail(942);
        if (target.owner !== this.user && !this.permissions.system.has('ANALYZE ANY')) fail(1031);
        if (!options.parseOnly) {
          this.assertWritable();
          this.commit();
          this.connection.exec('ANALYZE ' + quoteName(target.unquoted));
        }
        return noResult(0);
      }
      const mode = transactionMode(tokens);
      if (mode) return this.setTransaction(mode, options.parseOnly);
      if (keyword(tokens[0], 'ALTER') && keyword(tokens[1], 'SESSION')) return this.alterSession(tokens, options);
      if (keyword(tokens[0], 'ALTER') && keyword(tokens[1], 'SYSTEM')) return this.alterSystem(tokens, options);
      if (keyword(tokens[0], 'COMMIT') || keyword(tokens[0], 'ROLLBACK') || keyword(tokens[0], 'SAVEPOINT')) return this.control(tokens, options);
      if (administration) {
        if (bindCount) fail(1008);
        if (!options.parseOnly) {
          if (!administration.setRole) this.commit();
          this.security.execute(administration, this);
        }
        return noResult(0);
      }
      const sequence = sequenceCommand(tokens, this.schema);
      if (sequence) {
        if (bindCount) fail(1027, 'bind variables not allowed for data definition operations');
        if (!options.parseOnly) {
          this.commit();
          this.sequences.change(sequence, this);
        }
        return noResult(0);
      }
      const synonym = synonymCommand(tokens, this.schema);
      if (synonym) {
        if (bindCount) fail(1008);
        if (!options.parseOnly) {
          this.commit();
          this.synonyms.execute(synonym, this);
        }
        return noResult(0);
      }
      const materialized = materializedCommand(tokens, sql, this);
      if (materialized) {
        this.materialized.change(materialized, options);
        return noResult(0);
      }
      if (keyword(tokens[0], verb) && ddl.has(verb)) {
        if (bindCount) fail(1008);
        const translated = translateDdl(tokens, this);
        if (!options.parseOnly) {
          this.commit();
          this.runDdl(translated);
        }
        return noResult(0);
      }
      if (keyword(tokens[0], 'SELECT') || keyword(tokens[0], 'WITH')) return this.query(tokens, values, options);
      if (isCompoundDml(tokens)) {
        const run = prepareCompoundDml(tokens, values, this);
        if (options.parseOnly) return noResult(0);
        this.assertWritable();
        this.begin();
        const count = this.security.atomic(run);
        if (options.autocommit) this.commit();
        return noResult(count);
      }
      if (keyword(tokens[0], verb) && dml.has(verb)) {
        const statement = this.prepareDml(tokens);
        if (options.parseOnly) return noResult(0);
        this.assertWritable();
        this.begin();
        const { changes } = statement.run(...values);
        if (options.autocommit) this.commit();
        return noResult(changes);
      }
      fail(900);
    } catch (error) {
      if (this.inTransaction && this.connection.isTransaction === false) this.transition('end');
      throw mapSQLite(error, verb, this.user);
    } finally {
      this.statementTime = undefined;
      if (!this.inTransaction) this.sequences.flush();
    }
  }

  runDdl(plan) {
    if (plan.comment) return saveComment(this.security, plan.comment);
    if (plan.constraint) return this.alterConstraint(plan.constraint);
    if (plan.triggerTable) return this.triggers.changeTable(plan.triggerTable, plan.enabled);
    if (plan.tableAs) return this.createTableAs(plan.tableAs);
    if (plan.alterIdentity) {
      const { table, identity, change } = plan.alterIdentity;
      if (!change) {
        this.security.atomic(() => {
          this.replaceTableSql(table.unquoted, sql => withoutIdentity(sql, identity.COL));
          this.sequences.removeIdentity(table.owner, table.logical);
        });
        return;
      }
      let limit;
      if (change.options.limit) {
        const direction = JSON.parse(identity.OPTIONS).step.startsWith('-') ? 'MIN' : 'MAX';
        const row = this.connection.prepare(`SELECT ${direction}(${quoteName(identity.COL)}) value FROM ${table.name}`);
        row.setReadBigInts(true);
        const { value } = row.get();
        if (value !== null) {
          const exact = decimal(value);
          const whole = scaleTo(exact, 0, false);
          const difference = compareDecimal(decimal(whole), exact);
          limit = whole + (direction === 'MIN' ? BigInt(difference < 0) : -BigInt(difference > 0));
        }
      }
      this.sequences.modify(identity, change.options, change.generation, limit);
      return;
    }
    if (typeof plan === 'string') {
      this.connection.prepare(plan).run();
      return;
    }
    if (plan.reference) {
      const name = plan.reference.table;
      if (!this.connection.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name=? COLLATE BINARY").get(name)) {
        fail(942);
      }
      const reference = this.connection.prepare(`
        SELECT 1 FROM main.sqlite_schema s JOIN pragma_foreign_key_list(s.name) f
        WHERE s.type='table' AND f."table" = ? COLLATE NOCASE AND s.name <> ? COLLATE NOCASE LIMIT 1
      `).get(name, name);
      if (reference && !plan.reference.cascade) fail(plan.reference.code);
    }
    if (plan.statement) {
      this.security.atomic(() => {
        if (plan.reference?.cascade) this.removeReferences(plan.reference.table, () => true);
        const previous = this.triggers.suppressed;
        this.triggers.suppressed ||= Boolean(plan.truncate);
        const altered = plan.dropIdentity?.table ?? plan.renameIdentity?.table ?? plan.renameGrants?.table;
        if (altered) this.triggers.removeNative(altered.unquoted);
        try {
          this.connection.prepare(plan.statement).run();
        } finally {
          this.triggers.suppressed = previous;
        }
        if (plan.truncate) this.materialized.beforeCommit();
        if (plan.dropIdentity) {
          const { table, column } = plan.dropIdentity;
          this.sequences.removeIdentity(table.owner, table.logical, column);
          this.security.run('DELETE FROM ORA_LITE_COMMENTS WHERE RELATION=? AND COL=?', table.unquoted, column);
        }
        if (plan.renameIdentity) {
          const { table, oldName, newName } = plan.renameIdentity;
          this.sequences.renameIdentity(table.owner, table.logical, newName, oldName);
          this.security.run('UPDATE ORA_LITE_COMMENTS SET COL=? WHERE RELATION=? AND COL=?', newName, table.unquoted, oldName);
        }
        if (plan.removeGrants) {
          removeComments(this.security, plan.removeGrants.unquoted);
          this.materialized.invalidate(plan.removeGrants.unquoted);
          this.triggers.removed(plan.removeGrants.unquoted);
          this.sequences.removeIdentity(plan.removeGrants.owner, plan.removeGrants.logical);
          this.synonyms.removeView(plan.removeGrants.unquoted);
          this.security.run('DELETE FROM ORA_LITE_OBJECT_GRANTS WHERE OWNER=? AND OBJECT=?',
            plan.removeGrants.owner, plan.removeGrants.logical);
          this.refreshSynonymViews();
        }
        if (plan.renameGrants) {
          const { table, logical, physical } = plan.renameGrants;
          this.security.run('UPDATE ORA_LITE_COMMENTS SET RELATION=? WHERE RELATION=?', physical, table.unquoted);
          this.sequences.renameIdentity(table.owner, table.logical, logical);
          this.triggers.rename(table, logical);
          this.materialized.invalidate(table.unquoted);
          this.security.run('UPDATE ORA_LITE_OBJECT_GRANTS SET OBJECT=? WHERE OWNER=? AND OBJECT=?', logical, table.owner, table.logical);
          this.refreshSynonymViews();
        } else if (altered) this.triggers.installNative(altered.unquoted);
      });
      return;
    }
    const actual = plan.view ? this.viewColumns(plan.view, plan.query) : [];
    this.begin(false);
    try {
      if (plan.identity) this.sequences.createIdentity(plan.identity);
      if (plan.alteredTable) this.triggers.removeNative(plan.alteredTable);
      for (const statement of plan.statements) this.connection.prepare(statement).run();
      if (plan.view?.replace) {
        this.triggers.removed(plan.view.unquoted);
        removeComments(this.security, plan.view.unquoted);
      }
      if (plan.addIdentity) {
        const { table, identity, definition } = plan.addIdentity;
        this.connection.exec(`UPDATE ${table.name} SET ${quoteName(identity.column)} = ${identity.value}`);
        this.replaceTableSql(table.unquoted, sql => replaceColumnDefinition(sql, identity.column, definition));
        const violations = this.connection.prepare("SELECT 1 FROM pragma_integrity_check(?) WHERE integrity_check<>'ok'").get(table.unquoted);
        if (violations) fail(2290);
        if (this.connection.prepare('SELECT 1 FROM pragma_foreign_key_check(?)').get(table.unquoted)) fail(2291);
        // Commit the new, backfilled identity and its counter together.
        this.sequences.flush();
      }
      if (plan.validateForeignKeys) this.validateForeignKeys(plan.validateForeignKeys);
      if (plan.alteredTable) this.triggers.installNative(plan.alteredTable);
      if (plan.view && this.viewHasGrants(plan.view.owner, plan.view.logical)) {
        this.checkViewGrant(plan.view.unquoted, plan.view.owner);
      }
      if (plan.view?.used) this.synonyms.rememberView(plan.view.unquoted, plan.view.select, plan.view.columns, actual);
      else if (plan.view) this.synonyms.removeView(plan.view.unquoted);
      this.refreshSynonymViews(plan.view?.unquoted);
      this.commit();
    } catch (error) {
      this.rollback();
      throw error;
    }
  }

  createTableAs({ table, names, select, empty = false }) {
    const items = selectItems(select);
    if (!names.length) requireCtasNames(items);
    const { columns, rows } = this.query(select, [], { parseOnly: empty, includeOrigin: true });
    this.sequences.flush();
    if (names.length && names.length !== columns.length) fail(1730, 'invalid number of column names specified');
    const labels = names.length ? names : columns.map(column => column.name);
    if (new Set(labels).size !== labels.length) fail(957);
    const projected = items.map(withoutAlias);
    const tableTypes = columns.map((column, index) => ctasType(column, columns.length === projected.length ? projected[index] : []));
    const outerJoin = select.some(token => ['LEFT', 'RIGHT', 'FULL'].some(word => keyword(token, word)));
    const definitions = tableTypes.map((type, index) => {
      const { origin } = columns[index];
      const source = origin && this.security.get("SELECT sql FROM main.sqlite_schema WHERE name=? AND type='table'", origin.table);
      const required = !outerJoin && hasExplicitNotNull(source?.sql, origin?.column);
      const definition = tokenize(quoteName(labels[index]) + ' ' + type + (required ? ' NOT NULL' : ''));
      return tableColumn(definition, this.schema, index);
    });
    this.security.atomic(() => {
      this.connection.exec(`CREATE TABLE ${table.name} (${definitions.join(', ')})`);
      if (rows.length) {
        this.security.checkQuota(table.owner, table.unquoted);
        const fields = this.connection.prepare('SELECT type FROM pragma_table_info(?) ORDER BY cid').all(table.unquoted);
        const parameters = fields.map(({ type }) => asColumnValue('?', typeInfo(type)));
        const insert = this.connection.prepare(`INSERT INTO ${table.name} VALUES (${parameters.join(', ')})`);
        for (const row of rows) {
          insert.run(...row.map(value => typeof value === 'bigint' && BigInt.asIntN(64, value) !== value ? String(value) : value));
        }
      }
      this.refreshSynonymViews();
    });
  }

  relation(physical) {
    return this.connection.prepare("SELECT type FROM main.sqlite_schema WHERE name=? COLLATE BINARY AND type IN ('table','view')").get(physical);
  }

  directRelation(owner, logical) {
    const catalog = isDictionary(logical) && owner === 'SYS';
    if (isDictionary(logical) && !catalog && !catalogAliases.has(logical)) return null;
    const unquoted = catalog ? catalogAliases.get(logical) ?? logical : this.security.physical(owner, logical);
    const relation = this.relation(unquoted);
    return relation ? { ...relation, name: quoteName(unquoted), unquoted, owner, logical, catalog } : null;
  }

  directObject(owner, logical) {
    const relation = this.directRelation(owner, logical);
    if (relation) return relation;
    const sequence = this.sequences.find(owner, logical);
    if (sequence) return { type: 'sequence', sequence, owner, logical };
    const program = this.program(owner, logical);
    return program ? { type: program.KIND.toLowerCase(), program, owner, logical } : null;
  }

  lookupRelation(owner, logical, allowPublic, sequences = false, programs = false) {
    const found = this.synonyms.lookup(owner, logical, allowPublic, (schema, name) => this.directObject(schema, name));
    if (found?.type === 'sequence' && !sequences || found?.program && !programs) return null;
    return found;
  }

  resolveSequenceReferences(tokens, context = this.permissions, schema = this.schema, sourceAliases = []) {
    if (!tokens.some(token => keyword(token, 'NEXTVAL') || keyword(token, 'CURRVAL'))) return [];
    const { sources, ctes } = querySources(tokens);
    const aliases = new Set([...sourceAliases, ...ctes.map(cte => tokens[cte.index].value)]);
    for (const { object, end } of sources) {
      aliases.add(object.value);
      const next = tokens[end];
      if (sourceAlias(next)) aliases.add(next.value);
    }
    return sequenceReferences(tokens, (owner, name) => {
      const target = this.lookupRelation(owner ?? schema, name, owner === null, true);
      if (target?.type !== 'sequence') return null;
      if (!this.sequences.allowed(context, target.sequence, 'SELECT')) fail(owner ? 942 : 2289);
      return target.sequence;
    }, aliases);
  }

  withQuerySequences(tokens, references = this.resolveSequenceReferences(tokens)) {
    return sequenceQuery(tokens, references, expression => translate(expression, this.user));
  }

  synonymTarget(owner, name) {
    try {
      return this.lookupRelation(owner, name, owner === 'PUBLIC', true, true);
    } catch (error) {
      if (error instanceof OracleError && [980, 1775].includes(error.number)) return null;
      throw error;
    }
  }

  synonymVisible(owner, name) {
    if (owner === 'PUBLIC' || owner === this.user || this.sysdba) return true;
    const target = this.synonymTarget(owner, name);
    if (target?.type === 'sequence') return this.sequences.allowed(this.permissions, target.sequence, 'SELECT');
    if (target?.program) return this.canExecuteProgram(target.owner, target.logical);
    return Boolean(target && (target.catalog ? this.dictionaryAllowed(this.permissions, target.logical) : this.visible(target.owner, target.logical)));
  }

  resolve(tokens, index, { schema = this.schema, dictionary = false, follow = false, sequences = false, programs = false } = {}) {
    const first = schemaName(tokens[index]);
    const qualified = symbol(tokens[index + 1], '.');
    const logical = qualified ? schemaName(tokens[index + 2]) : first;
    const catalog = isDictionary(logical) && (!catalogAliases.has(logical) || (qualified ? first : schema) === 'SYS');
    const owner = qualified ? first : catalog ? 'SYS' : schema;
    const end = index + (qualified ? 3 : 1);
    if (follow) {
      const resolved = this.lookupRelation(owner, logical, !qualified, sequences, programs);
      if (!resolved) fail(942, undefined, tokens[index].offset);
      if (resolved.catalog && !dictionary) fail(1031);
      return { ...resolved, end, requestedOwner: owner, requestedName: logical };
    }
    if (catalog && !dictionary) fail(1031);
    if (catalog && owner !== 'SYS' || !this.security.account(owner)) fail(942, undefined, tokens[index].offset);
    const unquoted = catalog ? catalogAliases.get(logical) ?? logical : this.security.physical(owner, logical);
    return { name: quoteName(unquoted), unquoted, owner, logical, catalog, end };
  }

  allowDdl(object, verb, kind) {
    const { owner, logical } = object;
    const context = this.permissions;
    if (owner === 'SYS' && !this.sysdba) fail(1031);
    if (context.user === owner) {
      if (verb === 'CREATE' && kind !== 'INDEX' && !context.system.has(verb + ' ANY ' + kind)) {
        this.security.require(context, verb + ' ' + kind);
      }
      return;
    }
    if (verb === 'ALTER' && this.security.allowed(context, owner, logical, 'ALTER')) return;
    this.security.require(context, (verb === 'TRUNCATE' ? 'DROP' : verb) + ' ANY ' + kind);
  }

  visible(owner, name) {
    return owner === this.user || this.permissions.sysdba
      || ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'REFERENCES', 'ALTER', 'INDEX'].some(
        privilege => this.security.allowed(this.permissions, owner, name, privilege, '*'));
  }

  dictionaryAllowed(context, object, direct = false) {
    if (!restrictedDictionary(object)) return true;
    return (context.system.has('SELECT ANY DICTIONARY') && (!direct || context.sysdba ||
      context.systemRows.some(row => row.GRANTEE === context.user && row.PRIVILEGE === 'SELECT ANY DICTIONARY')))
      || this.security.allowed(context, 'SYS', object, 'SELECT', '', direct);
  }

  viewContext(owner) {
    return this.security.context(owner, [], owner === 'SYS');
  }

  compileView(select, view) {
    const dependencies = new Set();
    const context = this.viewContext(view.owner);
    if (this.resolveSequenceReferences(select, context, view.owner).length) fail(2287, 'sequence number not allowed here');
    const query = translate(this.rewriteSources(select, context, view.owner, true, view.unquoted, dependencies),
      view.owner, { query: true });
    return { query, used: dependencies.size > 0 };
  }

  viewColumns(view, query) {
    const context = this.viewContext(view.owner);
    const actual = this.prepareAccess(query, { context, direct: true }).columns().map(column => resultLabel(column.name));
    if (view.columns.length && actual.length !== view.columns.length) fail(1730, 'invalid number of column names specified');
    return view.columns.length ? view.columns : actual;
  }

  viewHasGrants(owner, name) {
    return Boolean(this.security.get('SELECT 1 FROM ORA_LITE_OBJECT_GRANTS WHERE OWNER=? AND OBJECT=? LIMIT 1', owner, name));
  }

  refreshSynonymViews(skip) {
    for (const row of this.security.all('SELECT * FROM ORA_LITE_SYNONYM_VIEWS ORDER BY rowid')) {
      const physical = row.PHYSICAL;
      if (physical === skip) continue;
      const select = JSON.parse(row.TOKEN_SQL);
      const view = { unquoted: physical, columns: JSON.parse(row.EXPLICIT_COLUMNS), ...this.security.object(physical) };
      let actual = JSON.parse(row.LAST_COLUMNS);
      let invalid = false;
      const install = query => {
        const replacement = this.synonyms.viewDefinition(physical, view.columns, query);
        const previous = this.security.get("SELECT sql FROM main.sqlite_schema WHERE name=? AND type='view'", physical);
        if (previous?.sql === replacement) return;
        this.connection.exec(`DROP VIEW IF EXISTS ${quoteName(physical)}`);
        this.connection.exec(replacement);
        this.triggers.installNative(physical);
      };
      try {
        const { query } = this.compileView(select, view);
        actual = this.viewColumns(view, query);
        install(query);
        if (this.viewHasGrants(view.owner, view.name)) this.checkViewGrant(physical, view.owner);
      } catch (error) {
        if (!(error instanceof OracleError) && error.code !== 'ERR_SQLITE_ERROR') throw error;
        invalid = true;
        install(`SELECT ${actual.map(column => 'NULL AS ' + quoteName(column)).join(', ')}
          WHERE ORA_LITE_INVALID_VIEW(${quoteString(view.owner)},${quoteString(view.name)})`);
      }
      const updated = JSON.stringify(actual) !== row.LAST_COLUMNS || Number(invalid) !== row.INVALID;
      if (updated) this.synonyms.rememberView(physical, select, view.columns, actual, invalid);
    }
  }

  rewriteSources(tokens, context = this.permissions, schema = this.schema, direct = false, view, dependencies) {
    const ctePrefix = view && 'ORA_LITE_VCTE_' + Buffer.from(view).toString('hex').toUpperCase() + '_';
    const { sources, ctes } = querySources(tokens, ctePrefix);
    const sourceColumns = requiresQueryShape(tokens)
      ? this.connection.prepare('SELECT name FROM pragma_table_info(?)') : null;
    const replacements = new Map(ctes.map(({ index, internal }) => [index, {
      end: index + 1, tokens: [{ ...tokens[index], kind: 'identifier', value: internal }]
    }]));
    const qualifications = new Map();
    for (const { schema: qualified, object, start, end, cte, functionCall } of sources) {
      const owner = qualified ?? schema;
      const logical = object.value;
      if (functionCall) fail(942, undefined, object.offset);
      const explicitAlias = keyword(tokens[end], 'AS') || sourceAlias(tokens[end]);
      if (cte) {
        replacements.set(start, { end, tokens: [{ ...object, kind: 'identifier', value: cte },
          ...(explicitAlias ? [] : [{ ...object, kind: 'identifier' }])] });
        continue;
      }
      const catalog = isDictionary(logical) && !catalogAliases.has(logical);
      const lookupOwner = catalog && (!qualified || owner === context.user) ? 'SYS' : owner;
      const target = this.lookupRelation(lookupOwner, logical, !qualified)
        ?? (!qualified && catalogAliases.has(logical) ? this.directRelation('SYS', logical) : null);
      if (!target) fail(942, undefined, object.offset);
      if (target.synonym) dependencies?.add(logical);
      const allowed = target.catalog ? this.dictionaryAllowed(context, target.logical, direct)
        : this.security.allowed(context, target.owner, target.logical, 'SELECT', '', direct);
      if (!allowed) {
        const other = !direct && context.objectRows.some(row => row.OWNER === target.owner && row.OBJECT === target.logical);
        fail(other ? 1031 : 942, undefined, object.offset);
      }
      const physical = target.unquoted;
      this.assertNotMutating(physical);
      if (!explicitAlias) qualifications.set(JSON.stringify([owner, logical]), object);
      const columns = sourceColumns?.all(physical).map(row => row.name);
      if (physical === logical) {
        if (qualified || columns) replacements.set(start, { end, tokens: [{ ...object, sourceColumns: columns }] });
        continue;
      }
      const replacement = [{ kind: 'identifier', value: physical, offset: object.offset, sourceColumns: columns }];
      if (physical !== logical && !explicitAlias) replacement.push({ ...object, kind: 'identifier' });
      replacements.set(start, { end, tokens: replacement });
    }
    const out = [];
    for (let index = 0; index < tokens.length; index++) {
      const replacement = replacements.get(index);
      if (replacement) {
        out.push(...replacement.tokens);
        index = replacement.end - 1;
      } else if (symbol(tokens[index + 1], '.') && symbol(tokens[index + 3], '.') &&
          qualifications.has(JSON.stringify([tokens[index].value, tokens[index + 2].value]))) {
        out.push({ ...tokens[index + 2], kind: 'identifier' });
        index += 2;
      } else out.push(tokens[index]);
    }
    return out;
  }

  prepareAccess(query, { context = this.permissions, direct = false, target, readTarget, verb, columns } = {}) {
    const contexts = new Map();
    const views = new Map();
    const trustedView = source => source && (catalogName(source) || source === 'ORA_LITE_RELATIONS' || source === 'ORA_LITE_CONSTRAINT_INFO');
    const constraints = target ? this.foreignAccess(target.unquoted, verb) : { reads: new Set(), writes: new Map() };
    const dispatchTriggers = target && verb && this.triggers.has(target.unquoted);
    const viewOwners = this.connection.prepare("SELECT name FROM main.sqlite_schema WHERE type='view'").all();
    for (const { name } of viewOwners) {
      if (trustedView(name)) continue;
      const object = this.security.object(name);
      const { owner } = object;
      views.set(name, object);
      if (!contexts.has(owner)) contexts.set(owner, this.viewContext(owner));
    }
    let denied;
    const expanded = new Set();
    this.connection.setAuthorizer((action, name, column, database, source) => {
      if (action !== sqlite.SQLITE_READ && ![sqlite.SQLITE_INSERT, sqlite.SQLITE_UPDATE, sqlite.SQLITE_DELETE].includes(action)) return sqlite.SQLITE_OK;
      if (/^ORA_LITE_TRIGGER_[a-f0-9]{32}_(?:INSERT|UPDATE|DELETE)_(?:BEFORE|AFTER|INSTEAD_OF)$/.test(source ?? '')
          && name === target?.unquoted) return sqlite.SQLITE_OK;
      if (this.triggers.activeRows.has(name)) {
        denied = 4091;
        return sqlite.SQLITE_DENY;
      }
      if (trustedView(source)) {
        if (action === sqlite.SQLITE_READ) expanded.add(name);
        return sqlite.SQLITE_OK;
      }
      // SQLite emits a second READ with an empty column and no origin if an
      // aggregate reaches a base table through an already checked view.
      if (action === sqlite.SQLITE_READ && column === '' && !source && expanded.has(name)) return sqlite.SQLITE_OK;
      const view = views.get(enclosingView(source));
      const effective = view ? contexts.get(view.owner) : context;
      const { owner, name: logical } = this.security.object(name);
      const write = ({ [sqlite.SQLITE_INSERT]: 'INSERT', [sqlite.SQLITE_UPDATE]: 'UPDATE', [sqlite.SQLITE_DELETE]: 'DELETE' })[action];
      let allowed;
      if (securityTables.has(name) || /^sqlite_|^pragma_/i.test(name) || name === 'json_each') {
        allowed = false;
      } else if (write) {
        allowed = constraints.writes.get(name)?.has(write) ?? false;
        if (target?.unquoted === name && verb === write) {
          const candidates = write === 'INSERT' ? columns : [column];
          allowed = candidates.every(field => this.security.allowed(effective, owner, logical, write, field ?? ''));
        }
      } else if (!view && (target?.unquoted === name || readTarget?.unquoted === name || constraints.reads.has(name))) {
        allowed = true;
      } else if (catalogName(name)) {
        allowed = this.dictionaryAllowed(effective, catalogName(name), direct || Boolean(view));
      } else {
        allowed = (database === 'main' || database === null) && this.security.allowed(effective, owner, logical, 'SELECT', '', direct || Boolean(view));
      }
      if (allowed && view && action === sqlite.SQLITE_READ) expanded.add(name);
      if (!allowed) denied ??= write || view ? 1031 : 942;
      return allowed ? sqlite.SQLITE_OK : sqlite.SQLITE_DENY;
    });
    try {
      const statement = this.connection.prepare(query);
      if (dispatchTriggers) {
        const run = statement.run.bind(statement);
        Object.defineProperty(statement, 'run', {
          value: (...args) => this.triggers.execute(run, target, verb, columns, args)
        });
      }
      return statement;
    } catch (error) {
      if (denied === 4091) fail(4091, 'table is mutating, trigger/function may not see it');
      if (denied) fail(denied);
      throw error;
    } finally {
      this.connection.setAuthorizer(null);
    }
  }

  foreignAccess(target, verb) {
    const reads = new Set();
    const writes = new Map();
    const tables = new Set([target]);
    const parents = this.connection.prepare('SELECT "table" parent FROM pragma_foreign_key_list(?)');
    const children = this.connection.prepare(`SELECT s.name, f.on_delete, f.on_update FROM main.sqlite_schema s
      JOIN pragma_foreign_key_list(s.name) f WHERE s.type='table' AND f."table"=? COLLATE NOCASE`);
    for (const table of tables) {
      for (const { parent } of parents.all(table)) reads.add(parent);
      if (verb === 'INSERT') continue;
      for (const child of children.all(table)) {
        reads.add(child.name);
        const action = verb === 'DELETE' ? child.on_delete : child.on_update;
        if (action === 'NO ACTION' || action === 'RESTRICT') continue;
        if (!writes.has(child.name)) writes.set(child.name, new Set());
        const deleting = verb === 'DELETE' && action === 'CASCADE';
        writes.get(child.name).add(deleting ? 'DELETE' : 'UPDATE');
        if (deleting) tables.add(child.name);
      }
    }
    return { reads, writes };
  }

  rewriteReferences(tokens, schema) {
    const out = [];
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index];
      out.push(token);
      if (!keyword(token, 'REFERENCES')) continue;
      const requested = this.resolve(tokens, index + 1, { schema });
      const found = this.lookupRelation(requested.owner, requested.logical, requested.end === index + 2);
      const object = found ? { ...found, end: requested.end } : requested;
      if (!this.relation(object.unquoted) && object.owner !== schema) fail(942);
      const end = symbol(tokens[object.end], '(') ? tokens.findIndex((item, at) => at > object.end && symbol(item, ')')) : -1;
      const columns = end < 0 ? [''] : splitTopLevel(tokens.slice(object.end + 1, end)).map(([item]) => schemaName(item));
      if (!columns.every(column => this.security.allowed(this.permissions, object.owner, object.logical, 'REFERENCES', column, true))) fail(1031);
      out.push({ kind: 'identifier', value: object.unquoted });
      index = object.end - 1;
    }
    return out;
  }

  dependentReferences(object, filter) {
    return this.connection.prepare(`SELECT DISTINCT s.name, s.sql FROM main.sqlite_schema s
      JOIN pragma_foreign_key_list(s.name) f WHERE s.type='table' AND f."table"=?`).all(object)
      .filter(row => filter(this.security.object(row.name).owner));
  }

  referencesBy(object, grantee) {
    return this.dependentReferences(object, owner => owner === grantee).length > 0;
  }

  removeReferences(object, filter) {
    const changes = this.dependentReferences(object, filter).map(row => ({
      ...row, replacement: withoutReferences(row.sql, object)
    }));
    this.writeTableSql(changes, 2449);
    const remaining = this.connection.prepare('SELECT 1 FROM pragma_foreign_key_list(?) WHERE "table"=?');
    for (const { name } of changes) if (remaining.get(name, object)) fail(2449);
  }

  replaceTableSql(name, change) {
    const row = this.security.get("SELECT name,sql FROM main.sqlite_schema WHERE name=? AND type='table'", name);
    if (!row) fail(942);
    this.writeTableSql([{ ...row, replacement: change(row.sql) }], 30673);
    this.connection.prepare('SELECT name FROM pragma_table_info(?)').all(name);
  }

  alterConstraint({ table, name, add, check, newName }) {
    const row = this.security.get("SELECT name,sql,rootpage FROM main.sqlite_schema WHERE name=? AND type='table'", table.unquoted);
    if (!row) fail(942);
    if (!add) {
      const existing = JSON.parse(constraintMetadata(row.sql, row.rootpage)).find(constraint => constraint.name === name);
      if (!existing) fail(newName === undefined ? 2443 : 23292);
      if (existing.generated || (newName === undefined && !['C', 'R'].includes(existing.type))) fail(1735);
    }
    const requested = add ? name : newName;
    if (requested && this.security.get('SELECT 1 FROM ORA_LITE_CONSTRAINT_INFO WHERE OWNER=? AND CONSTRAINT_NAME=?',
      table.owner, requested)) fail(2264);
    const replacement = add ? appendTableConstraint(row.sql, add) : editNamedConstraint(row.sql, name, newName);
    this.security.atomic(() => {
      this.writeTableSql([{ ...row, replacement }], 1735);
      if (add && check) {
        if (this.security.get("SELECT 1 FROM pragma_integrity_check(?) WHERE integrity_check<>'ok'", row.name)) fail(2293);
      } else if (add) {
        this.validateForeignKeys(row.name);
        if (this.security.get('SELECT 1 FROM pragma_foreign_key_check(?)', row.name)) fail(2298);
      } else {
        this.connection.prepare('SELECT name FROM pragma_table_info(?)').all(row.name);
      }
    });
  }

  writeTableSql(changes, code) {
    if (!changes.length) return;
    // Removing a foreign key only changes the table's SQL definition. Keep
    // its original root page, indexes and rows, and reparse within the savepoint.
    this.connection.enableDefensive(false);
    try {
      this.connection.exec('PRAGMA writable_schema = ON');
      const replace = this.connection.prepare("UPDATE sqlite_schema SET sql=? WHERE name=? AND sql=? AND type='table'");
      for (const { name, sql, replacement } of changes) {
        if (replacement === sql || replace.run(replacement, name, sql).changes !== 1) fail(code);
      }
      const { schema_version: version } = this.connection.prepare('PRAGMA schema_version').get();
      this.connection.exec(`PRAGMA schema_version = ${(version + 1) & 0x7fff_ffff}`);
    } finally {
      try {
        this.connection.exec('PRAGMA writable_schema = OFF');
      } finally {
        this.connection.enableDefensive(true);
      }
    }
  }

  checkViewGrant(physical, owner) {
    // A grant on a definer view must be backed by grantable privileges on the base relations.
    const context = this.viewContext(owner);
    let blocked = false;
    this.connection.setAuthorizer((action, name, _column, _database, source) => {
      if (action === sqlite.SQLITE_READ && enclosingView(source) === physical) {
        const catalog = catalogName(name);
        if (catalog && !restrictedDictionary(catalog)) return sqlite.SQLITE_OK;
        const object = catalog ? { owner: 'SYS', name: catalog } : this.security.object(name);
        if (object.owner !== owner && !context.objectRows.some(row => row.OWNER === object.owner &&
          row.OBJECT === object.name && ['SELECT', 'READ'].includes(row.PRIVILEGE) && row.GRANTEE === owner && row.DELEGABLE)) blocked = true;
      }
      return blocked ? sqlite.SQLITE_DENY : sqlite.SQLITE_OK;
    });
    try {
      this.connection.prepare(`SELECT * FROM ${quoteName(physical)}`);
    } catch (error) {
      if (blocked) fail(1720, 'grant option does not exist for underlying object');
      throw error;
    } finally {
      this.connection.setAuthorizer(null);
    }
  }

  dropSchema(owner, cascade) {
    const aliases = this.security.get('SELECT 1 FROM ORA_LITE_SYNONYMS WHERE OWNER=?', owner);
    const sequences = this.security.get('SELECT 1 FROM ORA_LITE_SEQUENCES WHERE OWNER=?', owner);
    const triggers = this.security.all('SELECT DISTINCT BASE FROM ORA_LITE_TRIGGERS WHERE OWNER=? OR BASE_OWNER=?', owner, owner);
    const owned = this.connection.prepare("SELECT name,type FROM main.sqlite_schema WHERE type!='trigger'").all().filter(row =>
      !physicalObjects.includes(row.name) && !row.name.startsWith('sqlite_') && this.security.object(row.name).owner === owner);
    const programs = this.security.get('SELECT 1 FROM ORA_LITE_PROGRAMS WHERE OWNER=?', owner);
    if ((owned.length || aliases || sequences || programs || triggers.length) && !cascade) fail(1922, 'CASCADE must be specified to drop this user');
    for (const { BASE } of triggers) this.triggers.removeNative(BASE);
    this.security.run('DELETE FROM ORA_LITE_TRIGGERS WHERE OWNER=? OR BASE_OWNER=?', owner, owner);
    for (const { BASE } of triggers) this.triggers.installNative(BASE);
    for (const { name } of owned) removeComments(this.security, name);
    for (const { name } of owned.filter(row => row.type === 'view')) this.connection.exec(`DROP VIEW ${quoteName(name)}`);
    const tables = owned.filter(row => row.type === 'table');
    for (const { name } of tables) this.removeReferences(name, () => true);
    for (const { name } of tables) {
      const materialized = this.materialized.find(name);
      if (materialized) this.materialized.drop(materialized);
      else {
        this.connection.exec(`DROP TABLE ${quoteName(name)}`);
        this.materialized.invalidate(name);
      }
    }
    this.synonyms.dropSchema(owner);
    this.security.run('DELETE FROM ORA_LITE_SEQUENCES WHERE OWNER=?', owner);
    this.security.run('DELETE FROM ORA_LITE_PROGRAMS WHERE OWNER=?', owner);
    this.refreshSynonymViews();
  }

  setSchema(schema) {
    if (!this.security.account(schema)) fail(1435, 'user does not exist');
    this.schema = schema;
  }

  validateForeignKeys(table) {
    const constraints = new Map();
    const keys = this.connection.prepare('SELECT id, "table" AS parent, "to" AS target FROM pragma_foreign_key_list(?) ORDER BY id, seq');
    for (const { id, parent, target } of keys.all(table)) {
      if (!constraints.has(id)) constraints.set(id, { parent, columns: [] });
      constraints.get(id).columns.push(target);
    }
    const indexNames = this.connection.prepare("SELECT name FROM pragma_index_list(?) WHERE origin IN ('pk','u')");
    const indexColumns = this.connection.prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno');
    const parentFields = this.connection.prepare('SELECT name, pk FROM pragma_table_info(?)');
    const exists = this.connection.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name=? COLLATE NOCASE");
    for (const { parent, columns } of constraints.values()) {
      if (!exists.get(parent)) fail(942);
      const fields = parentFields.all(parent);
      if (columns.some(name => name !== null && !fields.some(field => field.name === name))) fail(904);
      const primaryKey = fields.filter(field => field.pk).sort((left, right) => left.pk - right.pk).map(field => field.name);
      const referenced = columns.every(name => name === null) ? primaryKey : columns;
      if (referenced.length !== columns.length) fail(2270, 'no matching unique or primary key for this column-list');
      const candidates = [primaryKey, ...indexNames.all(parent).map(({name}) => indexColumns.all(name).map(field => field.name))];
      if (!candidates.some(key => key.length === referenced.length && key.every((name, index) => name === referenced[index]))) {
        fail(2270, 'no matching unique or primary key for this column-list');
      }
    }
  }

  checkedDml(verb, operation) {
    try {
      return operation();
    } catch (error) {
      throw mapSQLite(error, verb, this.user);
    }
  }

  assertNotMutating(physical) {
    if (this.triggers.activeRows.has(physical)) {
      const { owner, name } = this.security.object(physical);
      fail(4091, `table ${owner}.${name} is mutating, trigger/function may not see it`);
    }
  }

  writeTarget(tokens, offset, verb = 'INSERT') {
    const table = this.resolve(tokens, offset, { follow: true });
    this.assertNotMutating(table.unquoted);
    const fields = this.connection.prepare('SELECT name, type, dflt_value, pk FROM pragma_table_info(?)')
      .all(table.unquoted);
    if (!fields.length) fail(942);
    if (this.materialized.find(table.unquoted)) fail(1732, 'data manipulation operation not legal on this view');
    const identity = fields.some(field => field.dflt_value?.includes('ORA_LITE_SEQ_GENERATE('))
      ? this.sequences.identity(table.owner, table.logical) : null;
    const definition = verb === 'INSERT' && fields.some(field => field.dflt_value !== null)
      ? this.security.get("SELECT sql FROM main.sqlite_schema WHERE name=? AND type='table'", table.unquoted) : null;
    const onNullColumns = defaultOnNullColumns(definition?.sql);
    if (identity?.GENERATION === 'ON NULL') onNullColumns.add(identity.COL);
    const metadata = new Map(fields.map(({ name, type, dflt_value }) => [name, { ...typeInfo(type), defaultSql: dflt_value }]));
    const value = (action, sql, column, isDefault = false) => {
      const info = metadata.get(column);
      if (identity?.COL === column && identity.GENERATION === 'ALWAYS' && (action === 'UPDATE' || !isDefault)) {
        if (action === 'UPDATE') fail(32796, 'cannot update a generated always identity column');
        fail(32795, 'cannot insert into a generated always identity column');
      }
      const assigned = onNullColumns.has(column) && action === 'INSERT' && !isDefault
        ? `COALESCE(${sql}, ${info.defaultSql})` : sql;
      return asColumnValue(assigned, info);
    };
    return {
      table, fields, metadata, value,
      require: (privilege, column = '') => {
        if (!this.security.allowed(this.permissions, table.owner, table.logical, privilege, column)) fail(1031);
      },
      checkColumn: (name, offset) => {
        if (!metadata.has(name)) fail(904, undefined, offset);
        return name;
      },
      checkQuota: () => this.security.checkQuota(table.owner, table.unquoted)
    };
  }

  prepareDml(input) {
    const tokens = positionQueryBinds(validateDml(input, this));
    const verb = tokens[0].value;
    const target = this.writeTarget(tokens, verb === 'UPDATE' ? 1 : 2, verb);
    const { table, fields, metadata } = target;
    const prepare = (sql, columns) => this.prepareAccess(sql, { target: table, verb, columns });
    const primary = fields.filter(field => field.pk).sort((left, right) => left.pk - right.pk);
    const rowKey = verb === 'UPDATE' && primary.length ? `ORA_LITE_SEQ_ROW(${primary.map(({ name }) => quoteName(name)).join(', ')})`
      : verb === 'UPDATE' ? 'rowid' : '1';
    const references = [];
    const advances = new Set();
    const allowSequences = input => {
      for (const ref of this.resolveSequenceReferences(input)) {
        references.push(ref);
        if (ref.mode === 'NEXTVAL') advances.add(ref.row.ID);
      }
    };
    const rejectSequences = input => {
      if (this.resolveSequenceReferences(input).length) fail(2287, 'sequence number not allowed here');
    };
    const translateValue = value => {
      if (!references.length) return translate(this.rewritePrograms(this.rewriteSources(value)), this.user);
      const offsets = new Set(value.map(token => token.offset));
      const local = references.filter(ref => offsets.has(ref.offset));
      const rewritten = applySequenceReferences(value, local, advances, rowKey);
      return forceSequenceReferences(translate(this.rewriteSources(rewritten), this.user), local, advances, rowKey);
    };
    const fieldNames = new Set(['ROWID', '_ROWID_', 'OID', ...fields.map(field => field.name.toUpperCase())]);
    const ensureReads = expression => {
      if (expression.some((token, index) => identifier(token) && fieldNames.has(token.value.toUpperCase())
          && !symbol(expression[index + 1], '(')) &&
          !this.security.allowed(this.permissions, table.owner, table.logical, 'SELECT', '', false, false)) fail(1031);
    };
    const qualifyTarget = expression => expression.flatMap((token, index) => {
      if (token.value === table.requestedOwner && symbol(expression[index + 1], '.')
          && expression[index + 2]?.value === table.requestedName && symbol(expression[index + 3], '.')) return [];
      if (symbol(token, '.') && expression[index - 1]?.value === table.requestedOwner
          && expression[index + 1]?.value === table.requestedName && symbol(expression[index + 2], '.')) return [];
      if (token.value === table.requestedName && symbol(expression[index + 1], '.') && identifier(token)) {
        return [{ ...token, kind: 'identifier', value: table.unquoted }];
      }
      return [token];
    });
    if (verb === 'DELETE') {
      const tail = tokens.slice(table.end);
      target.require('DELETE');
      rejectSequences(tail);
      ensureReads(tail);
      return prepare(`DELETE FROM ${table.name} ${translateValue(qualifyTarget(tail))}`);
    }
    const storageValue = (sql, column, isDefault) => target.value(verb, sql, column, isDefault);
    const assignment = (expression, column) => {
      const isDefault = expression.length === 1 && keyword(expression[0], 'DEFAULT');
      if (verb === 'UPDATE') ensureReads(expression);
      const sql = isDefault ? metadata.get(column).defaultSql ?? 'NULL'
        : translateValue(verb === 'UPDATE' ? qualifyTarget(expression) : expression);
      return storageValue(sql, column, isDefault);
    };
    const checkColumn = token => {
      return target.checkColumn(schemaName(token), token.offset);
    };
    if (verb === 'UPDATE') {
      const where = topKeyword(tokens, 'WHERE', table.end + 1);
      const assignments = tokens.slice(table.end + 1, where < 0 ? undefined : where);
      allowSequences(assignments);
      const columns = [];
      const set = splitTopLevel(assignments).map(([field, equal, ...expression]) => {
        if (!symbol(equal, '=')) fail(927, 'missing equal sign');
        if (!expression.length) fail(936);
        const column = checkColumn(field);
        target.require('UPDATE', column);
        columns.push(column);
        return quoteName(column) + '=' + assignment(expression, column);
      });
      const filter = where < 0 ? [] : tokens.slice(where + 1);
      rejectSequences(filter);
      ensureReads(filter);
      const tail = filter.length ? ' WHERE ' + translateValue(qualifyTarget(filter)) : where < 0 ? '' : ' WHERE';
      return prepare(`UPDATE ${table.name} SET ${set.join(', ')}${tail}`, columns);
    }
    const source = tokens.findIndex((token, index) => index >= table.end && (keyword(token, 'VALUES') || keyword(token, 'SELECT')));
    const hasColumns = symbol(tokens[table.end], '(');
    if (hasColumns && !symbol(tokens[source - 1], ')')) fail(907);
    if (!hasColumns && source !== table.end) fail(933);
    const names = hasColumns ? splitTopLevel(tokens.slice(table.end + 1, source - 1)).map(part => {
      if (part.length !== 1) fail(933);
      return checkColumn(part[0]);
    }) : [...metadata.keys()];
    if (new Set(names).size !== names.length) fail(957);
    for (const name of names) target.require('INSERT', name);
    target.checkQuota();
    const insert = `INSERT INTO ${table.name} (${names.map(quoteName).join(', ')})`;
    if (keyword(tokens[source], 'VALUES')) {
      if (!symbol(tokens[source + 1], '(') || !symbol(tokens.at(-1), ')')) fail(907);
      const expressions = splitTopLevel(tokens.slice(source + 2, -1));
      allowSequences(tokens.slice(source + 2, -1));
      if (expressions.length !== names.length) fail(expressions.length < names.length ? 947 : 913);
      const values = expressions.map((expression, index) => {
        if (!expression.length) fail(936);
        return assignment(expression, names[index]);
      });
      return prepare(`${insert} VALUES (${values.join(', ')})`, names);
    }
    const query = translate(this.withQuerySequences(this.rewriteSources(tokens.slice(source))), this.user, { query: true });
    const selected = this.prepareAccess(query).columns().length;
    if (selected !== names.length) fail(selected < names.length ? 947 : 913);
    const sourceNames = names.map((_, index) => 'C' + index);
    const casts = names.map((name, index) => storageValue(sourceNames[index], name)).join(', ');
    return prepare(`WITH ORA_LITE_INSERT (${sourceNames.join(', ')}) AS (${query}) ${insert} SELECT ${casts} FROM ORA_LITE_INSERT`, names);
  }

  executeMany(sql, sets, { autocommit }) {
    const tokens = tokenize(sql);
    const verb = tokens[0];
    if (!isCompoundDml(tokens) && (!verb || !keyword(verb, verb.value) || !dml.has(verb.value))) fail(900);
    let count = 0;
    try {
      for (const binds of sets) count += this.execute(sql, binds).count;
    } catch (error) {
      if (error instanceof OracleError) error.rowcount = count;
      throw error;
    }
    if (autocommit) this.commit();
    return count;
  }

  control(tokens, { parseOnly }) {
    const [command, option, ...rest] = tokens;
    if (command.value === 'SAVEPOINT' && tokens.length === 2) {
      const name = quoteName(schemaName(option));
      if (!parseOnly) {
        this.begin();
        this.connection.exec('SAVEPOINT ' + name);
      }
    } else if (command.value === 'ROLLBACK' && keyword(option, 'TO')) {
      const name = rest.length === 2 && keyword(rest[0], 'SAVEPOINT') ? rest[1] : rest.length === 1 ? rest[0] : null;
      if (!name) fail(933);
      const savepoint = quoteName(schemaName(name));
      if (!parseOnly) {
        if (!this.inTransaction) fail(1086);
        this.connection.exec('ROLLBACK TO ' + savepoint);
      }
    } else if (tokens.length === 1 || (tokens.length === 2 && keyword(option, 'WORK'))) {
      if (command.value === 'COMMIT') {
        if (!parseOnly) this.commit();
      } else if (command.value === 'ROLLBACK') {
        if (!parseOnly) this.rollback();
      } else fail(933);
    } else fail(933);
    return noResult(0);
  }

  alterSystem(tokens, { parseOnly }) {
    const command = systemCommand(tokens);
    this.security.require(this.permissions, 'ALTER SYSTEM');
    if (parseOnly) return noResult(0);
    const instance = this.security.instance;
    if (command.action === 'cursors') instance.setCursorLimit(command.value, command.scope);
    if (command.action === 'logons') instance.restricted = command.restricted;
    // In rollback-journal mode with synchronous=FULL, committed pages have
    // already been synchronized. CHECKPOINT can leave the current transaction open.
    return noResult(0);
  }

  alterSession(tokens, { parseOnly }) {
    const [, , set, parameter, equal, value] = tokens;
    if (tokens.length !== 6 || !keyword(set, 'SET') || !symbol(equal, '=')) fail(905);
    if (keyword(parameter, 'TIME_ZONE') && value.kind === 'string') {
      if (!parseOnly) this.setTimeZone(value.value);
    } else if (keyword(parameter, 'CURRENT_SCHEMA')) {
      const schema = requireName(value);
      if (!this.security.account(schema)) fail(1435, 'user does not exist');
      if (!parseOnly) this.setSchema(schema);
    } else if (keyword(parameter, 'NLS_DATE_FORMAT') && value.kind === 'string') {
      if (!supportsDateFormat(value.value)) fail(1821, 'date format not recognized');
      if (!parseOnly) this.dateFormat = value.value;
    } else if (keyword(parameter, 'NLS_TIMESTAMP_FORMAT') && value.kind === 'string') {
      if (!supportsTimestampFormat(value.value)) fail(1821, 'date format not recognized');
      if (!parseOnly) this.timestampFormat = value.value;
    } else if (keyword(parameter, 'NLS_TIMESTAMP_TZ_FORMAT') && value.kind === 'string') {
      if (!supportsTimestampMask(value.value)) fail(1821, 'date format not recognized');
      if (!parseOnly) this.timestampTzFormat = value.value;
    } else if (keyword(parameter, 'PLSQL_OPTIMIZE_LEVEL') && value.kind === 'number' && /^[0-3]$/.test(value.value)) {
      if (!parseOnly) this.plsqlOptimizeLevel = Number(value.value);
    } else if (keyword(parameter, 'PLSQL_CODE_TYPE') && (keyword(value, 'INTERPRETED') || value.kind === 'string' && value.value.toUpperCase() === 'INTERPRETED')) {
      if (!parseOnly) this.plsqlCodeType = 'INTERPRETED';
    } else fail(2248, 'invalid option for ALTER SESSION');
    return noResult(0);
  }

  query(tokens, values, { parseOnly, includeOrigin = false, autocommit = false, rawRows = false, localTimestamp = true, ociTimeZone = '+00:00' }) {
    const lock = queryLock(tokens);
    if (lock) {
      if (includeOrigin) fail(933);
      tokens = lock.tokens;
    }
    validateQuery(tokens);
    const sources = this.rewriteLobLength(this.rewritePrograms(this.rewriteSources(positionQueryBinds(tokens)), tokens));
    const sequences = this.resolveSequenceReferences(sources);
    const statement = this.prepareAccess(translate(this.withQuerySequences(sources, sequences), this.user, { query: true, result: true }));
    if (lock) {
      this.validateQueryLock(lock);
      if (!parseOnly) {
        this.assertWritable();
        this.begin(true, true);
      }
    }
    statement.setReturnArrays(true);
    statement.setReadBigInts(true);
    const rows = [];
    let rowBytes = 0;
    if (!parseOnly) for (const row of statement.iterate(...values)) {
      for (const value of row) {
        rowBytes += typeof value === 'string' ? Buffer.byteLength(value) : value instanceof Uint8Array ? value.length : 16;
      }
      if (rows.length === MAX_ROWS || rowBytes > MAX_RESULT_BYTES) fail(4030, 'query exceeds the supported result size');
      rows.push(row);
    }
    const sqliteColumns = statement.columns();
    const programs = new Map(sources.filter(token => token.kind === 'program').map(token => [token.offset, token]));
    const projections = projectionInfo(tokens, sqliteColumns.length, new Set(sequences.map(ref => ref.offset)), programs);
    const columns = sqliteColumns.map(({ name, type, table, column }, index) => {
      const label = projections[index]?.label ?? resultLabel(name);
      const sample = rows.find(row => row[index] !== null && row[index] !== '')?.[index];
      const origin = table && column && !catalogName(table)
        ? this.connection.prepare('SELECT "notnull" AS required, pk FROM pragma_table_info(?) WHERE name = ?').get(table, column)
        : null;
      const { origin: requested, sourceName, hint, precise } = projections[index] ?? {};
      if (requested !== undefined && table && this.security.object(table).name === sourceName && column && requested !== column) fail(904);
      const info = typeInfo(type) ?? (hint?.type ? hint : this.expressionType(name, sample, hint, rows, index));
      const metadata = precise && (typeof sample !== 'string' || /^[+-]?[\d.E]+$/.test(sample))
        ? { type: 2, size: 22 } : info;
      return { ...metadata, name: label, nullable: origin ? !origin.required && !origin.pk : true,
        ...(includeOrigin ? { declaredType: type, origin: table && column ? { table, column } : null } : {}) };
    });
    if (!rawRows) for (const row of rows) {
      for (const [index, value] of row.entries()) {
        if (columns[index].type === 2 && isPackedNumber(value)) row[index] = exactOutput(value);
        if (columns[index].type === 231 && isTimestamp(value) && !includeOrigin && localTimestamp) {
          row[index] = timestampWall(value, this.offset - zoneMinutes(ociTimeZone));
        }
      }
    }
    if (lock && autocommit && !parseOnly) this.commit();
    return { columns, rows, count: 0 };
  }

  validateQueryLock({ tokens, columns, from, order }) {
    const { sources } = querySources(tokens);
    const outer = sources.filter(source => source.depth === 0);
    for (const source of outer.length ? outer : sources) {
      if (source.cte) continue;
      const logical = source.object.value;
      const owner = source.schema ?? (isDictionary(logical) ? 'SYS' : this.schema);
      const relation = this.lookupRelation(owner, logical, source.schema === null);
      if (relation?.catalog && relation.logical !== 'DUAL') fail(2014, 'cannot select FOR UPDATE from view with DISTINCT, GROUP BY, etc.');
      if (relation && !relation.catalog && !this.security.allowed(this.permissions, relation.owner, relation.logical, 'SELECT', '', false, false)) {
        fail(1031);
      }
    }
    if (!columns.length || from < 0) return;
    const projection = columns.flatMap((parts, index) => index ? [{ kind: 'symbol', value: ',' }, ...parts] : parts);
    const selected = [{ kind: 'word', value: 'SELECT' }, ...projection, ...tokens.slice(from, order)];
    const statement = this.prepareAccess(translate(this.rewriteSources(selected), this.user, { query: true }));
    const dualOnly = outer.length === 1 && outer[0].object.value === 'DUAL';
    if (!dualOnly && statement.columns().some(column => !column.column)) fail(1733, 'virtual column not allowed here');
  }

  expressionType(name, sample, hint, rows, index) {
    if (typeof sample === 'number' || typeof sample === 'bigint' || isPackedNumber(sample)
      || /^COUNT\s*\(/.test(name) || ['NEXTVAL', 'CURRVAL'].includes(name)) return { type: 2, size: 22 };
    if ((hint?.possibleDate && isDate(sample)) || /^ORA_LITE_(DATE_LITERAL|TO_DATE|SYSDATE|CURRENT_DATE|ADD_MONTHS|LAST_DAY)\(/.test(name)) {
      return { type: 12, size: 7 };
    }
    if (sample instanceof Uint8Array) return { type: 23, size: 2000 };
    const size = typeof sample === 'string'
      ? Math.min(4000, rows.reduce((longest, row) => typeof row[index] === 'string'
        ? Math.max(longest, Buffer.byteLength(row[index])) : longest, 1))
      : 4000;
    return { type: 1, size };
  }

  rewriteLobLength(tokens) {
    if (!tokens.some(token => keyword(token, 'LENGTH'))) return tokens;
    const types = new Map();
    for (const { object } of querySources(tokens).sources) {
      const table = object.value;
      // Source rewriting already resolved the physical name and enforced access.
      for (const { name, type } of this.security.all('SELECT name,type FROM pragma_table_info(?)', table)) {
        const seen = types.get(name);
        const lob = isLob(typeInfo(type)?.type);
        types.set(name, (seen ?? lob) && lob);
      }
    }
    return tokens.map((token, index) => {
      if (!keyword(token, 'LENGTH') || !symbol(tokens[index + 1], '(')) return token;
      const qualified = symbol(tokens[index + 3], '.');
      const arg = tokens[index + (qualified ? 4 : 2)];
      const direct = symbol(tokens[index + (qualified ? 5 : 3)], ')') && types.get(arg?.value);
      const constructor = ['TO_CLOB', 'TO_NCLOB', 'TO_BLOB', 'EMPTY_CLOB', 'EMPTY_BLOB'].includes(arg?.value)
        && symbol(tokens[index + 3], '(');
      return direct || constructor ? { ...token, value: 'ORA_LITE_CLOB_LENGTH' } : token;
    });
  }

  packageMember(package_,name) {
    if(package_?.KIND!=='PACKAGE')return null;
    const members=JSON.parse(package_.PLAN).spec.declarations.filter(d=>d.kind==='routine'&&d.name===name);
    if(!members.length)return null;
    const routines=members.map(member=>({...package_,NAME:package_.NAME+'.'+name,KIND:member.routineKind,PLAN:JSON.stringify(member.plan),package:package_,member:name}));
    if(routines.length>1)routines[0].overloads=routines.slice(1);
    return routines[0];
  }

  program(owner, name) {
    if(name.includes('.')){const [packageName,member]=name.split('.');return this.packageMember(this.program(owner,packageName),member);}
    return this.security.get('SELECT * FROM ORA_LITE_PROGRAMS WHERE OWNER=? AND NAME=?', owner, name);
  }

  findProgram(owner, name) {
    const found=this.lookupRelation(owner ?? this.schema, name, owner === null, false, true)?.program;
    if(found)return found;
    return owner ? this.packageMember(this.findProgram(null,owner),name) : null;
  }

  canExecuteProgram(owner, name) {
    name=name.split('.')[0];
    const context = this.permissions;
    return (owner !== 'SYS' && context.system.has('EXECUTE ANY PROCEDURE'))
      || this.security.allowed(context, owner, name, 'EXECUTE');
  }

  changeProgram(command, binds, parseOnly) {
    if (binds.length) fail(1008);
    let { verb, kind, authid, replace, reference, source, plan } = command;
    const owner = reference.owner ?? this.schema;
    const { name } = reference;
    const current = this.directObject(owner, name);
    if(kind==='PACKAGE'&&verb==='CREATE') {
      if(command.body){
        if(current?.program?.KIND!=='PACKAGE')fail(4043);
        const prior=JSON.parse(current.program.PLAN);
        if(prior.body&&!replace)fail(955);
        for(const declaration of prior.spec.declarations.filter(d=>d.kind==='routine')){
          const shape=p=>JSON.stringify({parameters:p.parameters.map(({name,mode,type})=>({name,mode,type})),result:p.result});
          const implementation=plan.declarations.find(d=>d.kind==='routine'&&d.name===declaration.name&&d.plan.block&&shape(d.plan)===shape(declaration.plan));
          if(!implementation)fail(6550,'package body does not match specification');
        }
        plan={...prior,body:plan,bodySource:source};source=JSON.parse(current.program.SOURCE);authid=current.program.AUTHID;replace=true;
      } else plan={spec:plan,body:null,bodySource:null};
    }
    if (verb === 'CREATE') {
      if (owner === 'SYS' && !this.permissions.sysdba) fail(1031);
      if (owner !== this.user) this.security.require(this.permissions, 'CREATE ANY PROCEDURE');
      else if (!this.permissions.system.has('CREATE ANY PROCEDURE')) this.security.require(this.permissions, 'CREATE PROCEDURE');
      if (!this.security.account(owner)) fail(1918, `user '${owner}' does not exist`);
      if (current && (!replace || current.program?.KIND !== kind) || this.synonyms.find(owner, name)) fail(955);
    } else {
      if (owner === 'SYS' && !this.permissions.sysdba) fail(1031);
      if (owner !== this.user) this.security.require(this.permissions, verb + ' ANY PROCEDURE');
      if (current?.program?.KIND !== kind) fail(4043, `object ${name} does not exist`);
    }
    if (!parseOnly) {
      this.commit();
      if (verb === 'CREATE') {
        this.security.run(`INSERT INTO ORA_LITE_PROGRAMS VALUES (?,?,?,?,?,?)
          ON CONFLICT(OWNER,NAME) DO UPDATE SET AUTHID=excluded.AUTHID, SOURCE=excluded.SOURCE, PLAN=excluded.PLAN`,
        owner, name, kind, authid, JSON.stringify(source), JSON.stringify(plan));
      } else if (verb === 'DROP' && kind==='PACKAGE' && command.body) {
        const plan=JSON.parse(current.program.PLAN);plan.body=null;plan.bodySource=null;
        this.security.run('UPDATE ORA_LITE_PROGRAMS SET PLAN=? WHERE OWNER=? AND NAME=?',JSON.stringify(plan),owner,name);
      } else if (verb === 'DROP') {
        this.security.atomic(() => {
          this.security.run('DELETE FROM ORA_LITE_PROGRAMS WHERE OWNER=? AND NAME=?', owner, name);
          this.security.run('DELETE FROM ORA_LITE_OBJECT_GRANTS WHERE OWNER=? AND OBJECT=?', owner, name);
        });
      }
    }
    return noResult(0);
  }

  inProgramContext(routine, work) {
    if (routine.AUTHID === 'CURRENT_USER') return work();
    const { user, schema, permissions } = this;
    this.user = this.schema = routine.OWNER;
    this.permissions = this.viewContext(routine.OWNER);
    try {
      return work();
    } finally {
      Object.assign(this, { user, schema, permissions });
    }
  }

  rewritePrograms(tokens, query = null) {
    const ctes = new Set(query ? querySources(query).ctes.map(cte => query[cte.index].offset) : []);
    const out = [];
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index];
      const previous = tokens[index - 1];
      const qualified = symbol(tokens[index + 1], '.') && identifier(tokens[index + 2]);
      const packageQualified=qualified&&symbol(tokens[index+3],'.')&&identifier(tokens[index+4]);
      const nameIndex = packageQualified?index+4:qualified ? index + 2 : index;
      if (!identifier(token) || ctes.has(token.offset) || symbol(previous, '.')
          || ['INTO', 'UPDATE', 'JOIN', 'FROM', 'AS'].some(word => keyword(previous, word))
          || !symbol(tokens[nameIndex + 1], '(')) {
        out.push(token);
        continue;
      }
      const name = tokens[nameIndex].value;
      const routine = packageQualified?this.packageMember(this.program(token.value,tokens[index+2].value),name):this.findProgram(qualified ? token.value : null, name);
      if (routine?.KIND !== 'FUNCTION') {
        out.push(token);
        continue;
      }
      if (!this.canExecuteProgram(routine.OWNER, routine.NAME)) fail(904, undefined, token.offset);
      let close = nameIndex + 2;
      let depth = 1;
      for (; close < tokens.length; close++) {
        if (symbol(tokens[close], '(')) depth++;
        if (symbol(tokens[close], ')') && --depth === 0) break;
      }
      if (depth) fail(907);
      const actual=programArguments(tokens.slice(nameIndex + 2, close));
      const args = actual.map(({ name }) => name);
      const resultType = programResultType(routine, args, actual);
      const type = ['BINARY_INTEGER', 'PLS_INTEGER'].includes(resultType.name) ? 'NUMBER' : resultType.name;
      const metadata = type === 'RAW' ? { type: 23, size: 2000 } :
        ['VARCHAR', 'VARCHAR2'].includes(type) ? { type: 1, size: 4000 } : typeInfo(type);
      out.push({ ...token, kind: 'program', owner: routine.OWNER, value: routine.NAME, arguments: args, metadata,
        close: tokens[close].offset });
      index = nameIndex;
    }
    return out;
  }

  invokeSqlFunction(owner, name, names, args) {
    const routine = this.program(owner, name);
    if (routine?.KIND !== 'FUNCTION' || !this.canExecuteProgram(owner, name)) fail(904);
    const active = this.programRuntime;
    const runtime = active ?? new ProgramRuntime(this, new Map(), { sql: true });
    const wasSql = runtime.sql;
    const wasProcedural = this.proceduralExpression;
    runtime.sql = wasSql || !wasProcedural;
    this.proceduralExpression = false;
    this.programRuntime = runtime;
    try {
      if (JSON.parse(routine.PLAN).result.name === 'BOOLEAN' && !wasProcedural) {
        fail(6552, 'PL/SQL: Statement ignored');
      }
      return runtime.function(routine, JSON.parse(names), args);
    } finally {
      this.programRuntime = active;
      this.proceduralExpression = wasProcedural;
      runtime.sql = wasSql;
    }
  }

  programValue(type, value) {
    const [size, scale = 0] = type.limits ?? [];
    if (value === null || value === '' && lobType(type.name) === null) {
      if (type.notNull) fail(6502);
      return null;
    }
    try {
      const temporal = timestampType(type.name);
      if (temporal) return fitTimestamp(value, temporal.type, size ?? temporal.scale, this.timeZone,
        text => parseTimestamp(text, this.timestampFormat, this.statementTime ?? this.now(), temporal.type === 181, this.timeZone));
      switch (type.name) {
        case 'NUMBER': return size ? fitNumber(value, size, scale) : numberLiteral(value);
        case 'INT':
        case 'INTEGER': return fitNumber(value, 38, 0);
        case 'BINARY_INTEGER':
        case 'PLS_INTEGER': {
          const integer = scaleTo(decimal(value), 0);
          if (integer < -2147483648n || integer > 2147483647n) fail(1426);
          return integer;
        }
        case 'BOOLEAN': {
          if (typeof value === 'string') fail(6502);
          const bool = scaleTo(decimal(value), 0, false);
          if (bool !== 0n && bool !== 1n) fail(6502);
          return bool;
        }
        case 'CLOB':
        case 'NCLOB': return toCharacterLob(value);
        case 'BLOB': return toBinaryLob(value);
        case 'DATE': return isDate(value) ? value : dateLiteral(String(value), true);
        case 'RAW':
          if (!(value instanceof Uint8Array) || isPackedNumber(value) || value.length > (size ?? 32767)) fail(6502);
          return value;
        default: {
          const text = String(isPackedNumber(value) ? exactOutput(value) : value);
          const length = Buffer.byteLength(text);
          if (length > (size ?? 32767)) fail(6502);
          return size && type.name === 'CHAR' ? text.padEnd(text.length + size - length) : text;
        }
      }
    } catch (error) {
      if (!(error instanceof OracleError) || ![1438, 1722, 1843, 1847, 1861].includes(error.number)) throw error;
      fail(6502);
    }
  }

  fitTriggerValue(value, type) {
    const statement = this.connection.prepare('SELECT ' + asColumnValue('?', typeInfo(type)) + ' AS value');
    statement.setReadBigInts(true);
    return statement.get(value).value;
  }

  storageExpression(expression, type) {
    return asColumnValue(expression, typeInfo(type));
  }

  programExpression(tokens, values) {
    const saved = this.proceduralExpression;
    const rows = this.rowSequences;
    this.proceduralExpression = true;
    try {
      const source = this.rewritePrograms(this.rewriteSources(tokens));
      const refs = this.resolveSequenceReferences(source);
      const advance = new Set(refs.filter(ref => ref.mode === 'NEXTVAL').map(ref => ref.row.ID));
      const rendered = refs.length ? applySequenceReferences(source, refs, advance, '1') : source;
      if (refs.length) this.rowSequences = new Map();
      const statement = this.prepareAccess('SELECT ' + translate(rendered, this.user));
      statement.setReturnArrays(true);
      statement.setReadBigInts(true);
      const row = statement.get(...values);
      if (row.length !== 1) fail(6550);
      return row[0];
    } catch (error) {
      throw mapSQLite(error, 'SELECT', this.user);
    } finally {
      this.proceduralExpression = saved;
      this.rowSequences = rows;
    }
  }

  programColumns(tokens) {
    const names = new Set();
    const add = (object, start, end, fields = true) => {
      for (const token of tokens.slice(start, end)) if (identifier(token)) names.add(token.value);
      if (fields && object?.unquoted) {
        for (const { name } of this.security.all('SELECT name FROM pragma_table_info(?)', object.unquoted)) names.add(name);
      }
    };
    const verb = tokens[0].value;
    if (dml.has(verb) && keyword(tokens[0], verb) && !(verb === 'INSERT' && ['ALL', 'FIRST'].includes(tokens[1]?.value))) {
      const start = verb === 'UPDATE' ? 1 : 2;
      const target = this.resolve(tokens, start, { follow: true });
      add(target, start, target.end, verb !== 'INSERT');
      if (verb === 'INSERT' && symbol(tokens[target.end], '(')) {
        const end = tokens.findIndex((token, index) => index > target.end && symbol(token, ')'));
        if (end > target.end) add(null, target.end + 1, end);
      }
    }
    for (const { index, end, schema, object, cte } of querySources(tokens).sources) {
      const target = cte ? null : this.lookupRelation(schema ?? (isDictionary(object.value) ? 'SYS' : this.schema), object.value, schema === null);
      add(target, index, end + Number(sourceAlias(tokens[end])));
    }
    for (const [index, token] of tokens.entries()) {
      if (keyword(token, 'AS') && identifier(tokens[index + 1])) names.add(tokens[index + 1].value);
    }
    return names;
  }

  programDml(tokens, args) {
    const verb = tokens[0].value;
    this.assertWritable();
    this.rowSequences.clear();
    try {
      const compound = isCompoundDml(tokens);
      const statement = compound ? prepareCompoundDml(tokens, args, this) : this.prepareDml(tokens);
      if (!this.triggers.activeRows.size && this.programSavepoint) this.programSavepoint();
      return compound ? (this.triggers.activeRows.size ? statement() : this.security.atomic(statement)) : statement.run(...args).changes;
    } catch (error) {
      throw mapSQLite(error, verb, this.user);
    }
  }

  programColumnType(column) {
    if (column.type===2) return {name:'NUMBER',limits:column.precision ? [column.precision,column.scale??0] : []};
    if (column.type===12) return {name:'DATE'};
    if (column.type===23) return {name:'RAW',limits:[column.size]};
    if ([180,181,231].includes(column.type)) return {name:{180:'TIMESTAMP',181:'TIMESTAMPTZ',231:'TIMESTAMPLTZ'}[column.type],limits:[column.scale??6]};
    if ([112,113].includes(column.type)) return {name:column.type===113?'BLOB':'CLOB'};
    return {name:'VARCHAR2',limits:[column.size||32767]};
  }

  programAnchorType(type, frame) {
    const local=frame.find(type.path[0]);
    if(type.row&&local?.type.name==='CURSOR') {
      const cursor=local.value,scope=Object.create(frame);scope.find=name=>cursor.declaration.parameters.find(p=>p.name===name)?{type:cursor.declaration.parameters.find(p=>p.name===name).type,value:null}:frame.find(name);
      const runtime=this.programRuntime??new ProgramRuntime(this,new Map());
      const {sql,values}=runtime.bind(cursor.declaration.query,scope,this.programColumns(cursor.declaration.query));
      const columns=this.query(sql,values,{parseOnly:true}).columns;
      return {name:'RECORD',fields:columns.map(column=>({name:column.name,type:this.programColumnType(column)}))};
    }
    if(type.path.length===2&&!type.row&&local?.type.name==='RECORD'){
      const field=local.value.get(type.path[1]);if(!field)fail(6550);return {...field.type,notNull:false};
    }
    if (type.path.length===1 && !type.row) {
      const local=frame.find(type.path[0]);if(!local)fail(6550);return {...local.type,notNull:false};
    }
    const path=[...type.path];const field=type.row?null:path.pop();
    const target=this.resolve(tokenize(path.map(quoteName).join('.')),0,{follow:true});
    if(!target||!['table','view'].includes(target.type))fail(6550);
    const columns=this.query(tokenize('select * from '+path.map(quoteName).join('.')+' where 1=0'),[],{parseOnly:true}).columns;
    if(type.row)return {name:'RECORD',fields:columns.map(column=>({name:column.name,type:this.programColumnType(column)}))};
    const column=columns.find(column=>column.name===field);if(!column)fail(6550);return this.programColumnType(column);
  }

  programQuery(tokens,args) {
    return this.query(tokens,args,{rawRows:true});
  }

  programSelect(tokens, args) {
    try {
      if (queryLock(tokens)) this.programSavepoint?.();
      return this.query(tokens, args, { rawRows: true }).rows;
    } catch (error) {
      throw mapSQLite(error, 'SELECT', this.user);
    }
  }

  runProgram(plan, tokens, binds, { parseOnly, autocommit, returnBinds }) {
    const call = plan.verb === 'CALL';
    const names = tokens.filter(token => token.kind === 'bind').map(token => token.value);
    // SQL CALL binds by occurrence. Anonymous PL/SQL resolves duplicate placeholders by name.
    if (call && names.length !== binds.length || !call && new Set(names).size !== binds.length || binds.length > 256) fail(1008);
    let bindingNames = [...new Set(names)];
    if (call && bindingNames.length !== names.length) {
      let cursor = 0;
      bindingNames = binds.map((_, index) => String(index));
      plan = { ...plan, args: plan.args.map(arg => ({ ...arg, expr: arg.expr.map(token => token.kind === 'bind'
        ? { ...token, value: String(cursor++) } : token) })) };
    }
    const values = new Map(bindingNames.map((name, index) => [name, binds[index] === '' ? null : binds[index]]));
    const runtime = new ProgramRuntime(this, values);
    if (parseOnly) return noResult(0);
    const previous={programSavepoint:this.programSavepoint,programTransaction:this.programTransaction,programRuntime:this.programRuntime};
    let existed = this.inTransaction;
    let started = false;
    this.programSavepoint = () => {
      if (started) return;
      this.begin();
      this.connection.exec('SAVEPOINT ORA_LITE_PROGRAM_STATEMENT');
      started = true;
    };
    this.programTransaction = command => {
      if(previous.programTransaction)previous.programTransaction(command);
      else if (command === 'COMMIT') this.commit();
      else this.rollback();
      started = false;
      existed = false;
    };
    this.programRuntime = runtime;
    try {
      if (call) runtime.call(plan);
      else if (runtime.block(plan, null)?.hasValue) fail(6550);
    } catch (error) {
      if (started && this.connection.isTransaction) {
        this.connection.exec('ROLLBACK TO ORA_LITE_PROGRAM_STATEMENT; RELEASE ORA_LITE_PROGRAM_STATEMENT');
        if (!existed) this.rollback();
      }
      throw error;
    } finally {
      Object.assign(this,previous);
    }
    if (started) {
      this.connection.exec('RELEASE ORA_LITE_PROGRAM_STATEMENT');
      if (autocommit) this.commit();
    }
    return returnBinds && runtime.writtenBindings.size
      ? { ...noResult(0), outBinds: bindingNames.map(name => values.get(name)) } : noResult(0);
  }

  isSimpleBlock(tokens) {
    if (!symbol(tokens.at(-1), ';') || !keyword(tokens.at(-2), 'END') || tokens.some(token => token.kind === 'bind'
        || ['BEGIN', 'IF', 'LOOP', 'DECLARE', 'EXCEPTION'].some(word => keyword(token, word)) && token !== tokens[0])) return false;
    return splitTopLevel(tokens.slice(1, -2), ';').slice(0, -1).every(statement =>
      keyword(statement[0], 'NULL') || isCompoundDml(statement) || keyword(statement[0], statement[0]?.value) && dml.has(statement[0]?.value)
      || keyword(statement[0], 'DBMS_APPLICATION_INFO') || keyword(statement[0], 'SYS') && keyword(statement[2], 'DBMS_APPLICATION_INFO'));
  }

  block(tokens, binds, options) {
    if (binds.length || !symbol(tokens.at(-1), ';') || !keyword(tokens.at(-2), 'END')) fail(6550);
    const statements = splitTopLevel(tokens.slice(1, -2), ';');
    if (statements.at(-1).length) fail(6550);
    const body = statements.slice(0, -1);
    if (!body.length) fail(6550);
    const actions = body.flatMap(statement => {
      if (statement.length === 1 && keyword(statement[0], 'NULL')) return [];
      const fields = applicationInfoCall(statement);
      if (fields) return [{ fields }];
      if (isCompoundDml(statement)) return [{ compound: prepareCompoundDml(statement, [], this) }];
      if (!statement[0] || !keyword(statement[0], statement[0].value) || !dml.has(statement[0].value)) fail(6550);
      return [{ dml: this.prepareDml(statement) }];
    });
    if (options.parseOnly || actions.length === 0) return noResult(0);
    const writes = actions.some(action => action.dml || action.compound);
    if (!writes) {
      for (const { fields } of actions) Object.assign(this, Object.fromEntries(fields));
      return noResult(0);
    }
    this.assertWritable();
    const wasInTransaction = this.inTransaction;
    const savepoint = 'ORA_LITE_BLOCK';
    this.begin();
    this.connection.exec('SAVEPOINT ' + savepoint);
    try {
      for (const action of actions) {
        if (action.dml) {
          this.rowSequences.clear();
          action.dml.run();
        } else if (action.compound) {
          this.rowSequences.clear();
          action.compound();
        } else Object.assign(this, Object.fromEntries(action.fields));
      }
    } catch (error) {
      this.connection.exec('ROLLBACK TO ' + savepoint);
      this.connection.exec('RELEASE ' + savepoint);
      if (!wasInTransaction) this.rollback();
      throw error;
    }
    this.connection.exec('RELEASE ' + savepoint);
    if (options.autocommit) this.commit();
    return noResult(0);
  }
}
