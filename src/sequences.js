import { fail } from './errors.js';
import { numberLiteral } from './number.js';
import { identifier, keyword, quoteName, quoteString, schemaName, splitTopLevel, symbol, withoutAlias } from './sql.js';

const maximum = 10n ** 28n - 1n;
const minimum = -(10n ** 27n - 1n);
const transactionReserve = 1_000_000n;
const absolute = value => value < 0n ? -value : value;
const flags = new Map([
  ['CYCLE', ['cycle', true]], ['NOCYCLE', ['cycle', false]],
  ['ORDER', ['ordered', true]], ['NOORDER', ['ordered', false]],
  ['SESSION', ['local', true]], ['GLOBAL', ['local', false]],
  ['KEEP', ['keep', true]], ['NOKEEP', ['keep', false]],
  ['NOCACHE', ['cache', 0n]], ['NOMINVALUE', ['min', null]], ['NOMAXVALUE', ['max', null]],
  ['NOSCALE', ['scale', false]], ['NOSHARD', ['shard', false]]
]);
const defaults = {
  step: 1n, cycle: false, ordered: false, local: false, keep: false, cache: 20n, min: null, max: null
};

export const sequenceTables = ['ORA_LITE_SEQUENCES'];
export const sequencePrivileges = ['CREATE SEQUENCE', 'CREATE ANY SEQUENCE',
  'ALTER ANY SEQUENCE', 'DROP ANY SEQUENCE', 'SELECT ANY SEQUENCE'];
const table = 'ORA_LITE_SEQUENCES';
const definition = `
  CREATE TABLE IF NOT EXISTS ${table} (
    ID INTEGER PRIMARY KEY AUTOINCREMENT, OWNER TEXT NOT NULL, NAME TEXT NOT NULL,
    TABLE_NAME TEXT, COL TEXT, GENERATION TEXT, OPTIONS TEXT NOT NULL,
    NEXT_VALUE TEXT, PREVIOUS_VALUE TEXT, CACHE_LEFT TEXT NOT NULL, LAST_NUMBER TEXT NOT NULL,
    UNIQUE (OWNER, NAME), UNIQUE (OWNER, TABLE_NAME)
  );
`;

const property = prop => `ORA_LITE_SEQ_OPTION(s.OPTIONS, '${prop}')`;
export const sequenceViews = `
  CREATE VIEW DBA_SEQUENCES AS SELECT s.OWNER SEQUENCE_OWNER, s.NAME SEQUENCE_NAME,
    ${property('min')} MIN_VALUE, ${property('max')} MAX_VALUE, ${property('step')} INCREMENT_BY,
    ${property('cycle')} CYCLE_FLAG, ${property('ordered')} ORDER_FLAG, ${property('cache')} CACHE_SIZE,
    ORA_LITE_SEQ_LAST(s.ID,s.LAST_NUMBER) LAST_NUMBER, 'N' SCALE_FLAG, 'N' EXTEND_FLAG,
    'N' SHARDED_FLAG, ${property('local')} SESSION_FLAG, ${property('keep')} KEEP_VALUE
    FROM ${table} s;
  CREATE VIEW ALL_SEQUENCES AS SELECT * FROM DBA_SEQUENCES
    WHERE ORA_LITE_SEQ_VISIBLE(SEQUENCE_OWNER,SEQUENCE_NAME);
  CREATE VIEW USER_SEQUENCES AS SELECT SEQUENCE_NAME,MIN_VALUE,MAX_VALUE,INCREMENT_BY,CYCLE_FLAG,ORDER_FLAG,
    CACHE_SIZE,LAST_NUMBER,SCALE_FLAG,EXTEND_FLAG,SHARDED_FLAG,SESSION_FLAG,KEEP_VALUE FROM DBA_SEQUENCES
    WHERE SEQUENCE_OWNER=ORA_LITE_USER();
  CREATE VIEW DBA_TAB_IDENTITY_COLS AS SELECT OWNER,TABLE_NAME,COL COLUMN_NAME,
    CASE GENERATION WHEN 'ALWAYS' THEN 'ALWAYS' ELSE 'BY DEFAULT' END GENERATION_TYPE,
    NAME SEQUENCE_NAME, ORA_LITE_SEQ_IDENTITY_OPTIONS(OPTIONS) IDENTITY_OPTIONS FROM ${table} WHERE TABLE_NAME IS NOT NULL;
  CREATE VIEW ALL_TAB_IDENTITY_COLS AS SELECT * FROM DBA_TAB_IDENTITY_COLS WHERE ORA_LITE_VISIBLE(OWNER,TABLE_NAME);
  CREATE VIEW USER_TAB_IDENTITY_COLS AS SELECT TABLE_NAME,COLUMN_NAME,GENERATION_TYPE,SEQUENCE_NAME,IDENTITY_OPTIONS
    FROM DBA_TAB_IDENTITY_COLS WHERE OWNER=ORA_LITE_USER();
`;

function optionError(identity) {
  fail(identity ? 30673 : 4006, identity ? 'invalid identity column options' : 'invalid sequence option');
}

function integer(tokens, index, code) {
  const sign = symbol(tokens[index], '-') ? -1n : 1n;
  if (symbol(tokens[index], '-') || symbol(tokens[index], '+')) index++;
  const token = tokens[index];
  if (token?.kind !== 'number' || !/^\d+$/.test(token.value)) fail(code, 'expected an integer');
  const value = sign * BigInt(token.value);
  if (value > maximum || value < minimum) fail(code, 'sequence option value is out of range');
  return { value, end: index + 1 };
}

export function sequenceOptions(tokens, { alter = false, identity = false } = {}) {
  const options = {};
  const put = (key, value) => {
    if (Object.hasOwn(options, key)) fail(4011, 'sequence number must be specified only once');
    options[key] = value;
  };
  for (let index = 0; index < tokens.length;) {
    const token = tokens[index++];
    const flag = token.kind === 'word' && flags.get(token.value);
    if (flag) {
      if (identity && ['local', 'scale', 'shard'].includes(flag[0])) optionError(identity);
      put(...flag);
      continue;
    }
    if (alter && keyword(token, 'RESTART')) {
      put('restart', true);
      if (!keyword(tokens[index], 'START')) continue;
      if (!keyword(tokens[index + 1], 'WITH')) fail(905);
      const { value, end } = integer(tokens, index + 2, 4007);
      put('start', value);
      index = end;
      continue;
    }
    let key;
    let code;
    if (keyword(token, 'START') && (!alter || identity) && keyword(tokens[index++], 'WITH')) {
      key = 'start';
      code = 4007;
      if (identity && alter && keyword(tokens[index], 'LIMIT') && keyword(tokens[index + 1], 'VALUE')) {
        put('limit', true);
        index += 2;
        continue;
      }
    } else if (keyword(token, 'INCREMENT') && keyword(tokens[index++], 'BY')) {
      key = 'step';
      code = 4002;
    } else if (keyword(token, 'MINVALUE')) {
      key = 'min';
      code = 4003;
    } else if (keyword(token, 'MAXVALUE')) {
      key = 'max';
      code = 4005;
    } else if (keyword(token, 'CACHE')) {
      key = 'cache';
      code = 4010;
    } else optionError(identity);
    const { value, end } = integer(tokens, index, code);
    if (key === 'cache' && value < 2n) fail(4010, 'the number of values to CACHE must be greater than 1');
    put(key, value);
    index = end;
  }
  return options;
}

function parenthesisEnd(tokens, open) {
  let depth = 0;
  for (let index = open; index < tokens.length; index++) {
    if (symbol(tokens[index], '(')) depth++;
    if (symbol(tokens[index], ')') && --depth === 0) return index;
  }
  fail(907);
}

export function identityClause(tokens, { alter = false } = {}) {
  if (!keyword(tokens[0], 'GENERATED')) return null;
  let index = 1;
  let generation = 'ALWAYS';
  if (keyword(tokens[index], 'ALWAYS')) index++;
  else if (keyword(tokens[index], 'BY') && keyword(tokens[index + 1], 'DEFAULT')) {
    index += 2;
    generation = 'BY DEFAULT';
    if (keyword(tokens[index], 'ON') && keyword(tokens[index + 1], 'NULL')) {
      index += 2;
      generation = 'ON NULL';
    }
  }
  if (!keyword(tokens[index], 'AS') || !keyword(tokens[index + 1], 'IDENTITY')) fail(905);
  index += 2;
  let options = {};
  if (symbol(tokens[index], '(')) {
    const close = parenthesisEnd(tokens, index);
    options = sequenceOptions(tokens.slice(index + 1, close), { alter, identity: true });
    index = close + 1;
  }
  return { generation, options, end: index };
}

export function sequenceCommand(tokens, schema) {
  const method = tokens[0]?.value;
  if (!['CREATE', 'ALTER', 'DROP'].includes(method) || !keyword(tokens[0], method) || !keyword(tokens[1], 'SEQUENCE')) return null;
  let name = schemaName(tokens[2]);
  let owner = schema;
  let index = 3;
  if (symbol(tokens[index], '.')) {
    owner = name;
    name = schemaName(tokens[index + 1]);
    index += 2;
  }
  const tail = tokens.slice(index);
  if (method === 'DROP' && tail.length) fail(933);
  if (method === 'ALTER' && !tail.length) fail(1756, 'invalid ALTER SEQUENCE option');
  return { method, owner, name, options: method === 'DROP' ? {} : sequenceOptions(tail, { alter: method === 'ALTER' }) };
}

function validated(options, previous) {
  const step = options.step;
  if (step === 0n) fail(4002, 'INCREMENT must be a non-zero integer');
  const min = options.min ?? (step > 0n ? 1n : minimum);
  const max = options.max ?? (step > 0n ? maximum : -1n);
  if (min >= max) fail(4004, 'MINVALUE must be less than MAXVALUE');
  if (absolute(step) >= max - min + 1n) fail(4005, 'INCREMENT must be less than MAXVALUE minus MINVALUE');
  if (options.cycle && !options.local && options.cache >= (max - min) / absolute(step) + 1n) {
    fail(4013, 'number to CACHE must be less than one cycle');
  }
  if (previous !== null && (previous < min || previous > max)) {
    fail(previous > max ? 4009 : 4007, previous > max ? 'MAXVALUE cannot be made to be less than the current value'
      : 'MINVALUE cannot be made to exceed the current value');
  }
  const start = options.start ?? (step > 0n ? min : max);
  if (start < min) fail(4006, 'START WITH cannot be less than MINVALUE');
  if (start > max) fail(4008, 'START WITH cannot be more than MAXVALUE');
  return { ...options, min, max, start };
}

const asText = value => value === null ? null : String(value);
const asInteger = value => value === null ? null : BigInt(value);
const encode = options => JSON.stringify(options, (_key, value) => typeof value === 'bigint' ? String(value) : value);

function decode(json) {
  const options = JSON.parse(json);
  for (const name of ['start', 'step', 'min', 'max', 'cache']) {
    options[name] = BigInt(options[name]);
  }
  return options;
}

export function sequenceOption(encoded, name) {
  const value = decode(encoded)[name];
  return typeof value === 'boolean' ? value ? 'Y' : 'N' : numberLiteral(value);
}

export function identityOptions(encoded) {
  const options = decode(encoded);
  const yes = value => value ? 'Y' : 'N';
  return [
    ['START WITH', options.start], ['INCREMENT BY', options.step], ['MAX_VALUE', options.max],
    ['MIN_VALUE', options.min], ['CYCLE_FLAG', yes(options.cycle)], ['CACHE_SIZE', options.cache],
    ['ORDER_FLAG', yes(options.ordered)], ['SCALE_FLAG', 'N'], ['EXTEND_FLAG', 'N'],
    ['SESSION_FLAG', 'N'], ['KEEP_VALUE', yes(options.keep)]
  ].map(([name, value]) => `${name}: ${value}`).join(', ');
}

function skip(options, value, count) {
  if (value === null) return null;
  const { min, max, step, cycle } = options;
  const rest = (step > 0n ? max - value : value - min) / absolute(step);
  if (count <= rest) return value + step * count;
  if (!cycle) return null;
  const period = (max - min) / absolute(step) + 1n;
  return (step > 0n ? min : max) + step * ((count - rest - 1n) % period);
}

function runtime(row) {
  return {
    ...row, options: decode(row.OPTIONS), previous: asInteger(row.PREVIOUS_VALUE),
    next: asInteger(row.NEXT_VALUE), last: asInteger(row.LAST_NUMBER),
    cacheLeft: BigInt(row.CACHE_LEFT), used: 0n
  };
}

export class Sequences {
  constructor(connection, security) {
    this.connection = connection;
    this.security = security;
    this.entries = new Map();
    this.reserved = false;
    connection.exec(definition);
  }

  find(owner, name) {
    return this.security.get(`SELECT * FROM ${table} WHERE OWNER=? AND NAME=?`, owner, name);
  }

  identity(owner, name) {
    return this.security.get(`SELECT * FROM ${table} WHERE OWNER=? AND TABLE_NAME=?`, owner, name);
  }

  nextId() {
    return 1 + (this.security.get("SELECT seq FROM sqlite_sequence WHERE name=?", table)?.seq ?? 0);
  }

  insert(owner, name, options, identity) {
    const values = validated({ ...defaults, ...options }, null);
    this.security.run(`INSERT INTO ${table}
      (OWNER,NAME,TABLE_NAME,COL,GENERATION,OPTIONS,NEXT_VALUE,PREVIOUS_VALUE,CACHE_LEFT,LAST_NUMBER)
      VALUES (?,?,?,?,?,?,?,NULL,'0',?)`, owner, name, identity?.table ?? null, identity?.column ?? null,
    identity?.generation ?? null, encode(values), asText(values.start), asText(values.start));
  }

  createIdentity(plan) {
    const { owner, id, options } = plan;
    if (this.nextId() !== id) throw new Error('identity sequence id changed between preparation and execution');
    this.insert(owner, 'ISEQ$$_' + id, options, plan);
  }

  allowed(context, row, privilege) {
    if (!row) return false;
    return context.sysdba || context.user === row.OWNER ||
      (row.OWNER !== 'SYS' && context.system.has(privilege + ' ANY SEQUENCE')) ||
      context.objectRows.some(grant => grant.OWNER === row.OWNER && grant.OBJECT === row.NAME && grant.PRIVILEGE === privilege);
  }

  change(command, session) {
    const { method, owner, name, options } = command;
    const row = this.find(owner, name);
    if (method === 'CREATE') {
      if (!this.security.account(owner)) fail(1918, `user '${owner}' does not exist`);
      session.allowDdl({ owner, logical: name }, method, 'SEQUENCE');
      if (row || session.directObject(owner, name) || session.synonyms.find(owner, name)) fail(955);
      this.insert(owner, name, options);
    } else {
      if (!row) fail(2289);
      if (row.TABLE_NAME) fail(method === 'DROP' ? 32794 : 32793,
        `cannot ${method.toLowerCase()} a system-generated sequence`);
      if (method === 'ALTER') {
        if (!this.allowed(session.permissions, row, 'ALTER')) fail(1031);
        this.modify(row, options);
        session.localSequences.delete(row.ID);
      } else {
        session.allowDdl({ owner, logical: name }, method, 'SEQUENCE');
        this.security.atomic(() => {
          this.security.run(`DELETE FROM ${table} WHERE ID=?`, row.ID);
          this.security.run('DELETE FROM ORA_LITE_OBJECT_GRANTS WHERE OWNER=? AND OBJECT=?', owner, name);
        });
      }
    }
  }

  modify(row, changes, generation = row.GENERATION, limit) {
    const entry = runtime(row);
    const reset = changes.restart || changes.start !== undefined || changes.limit;
    const options = validated({ ...entry.options, ...changes, start: changes.start },
      reset ? null : entry.previous ?? entry.next);
    if (!reset) options.start = entry.options.start;
    let next = reset ? options.start
      : entry.previous !== null ? skip(options, entry.previous, 1n) : entry.next;
    if (!reset && entry.previous === null && next !== null && changes.step !== undefined) {
      next += options.step - entry.options.step;
      if (next < options.min || next > options.max) next = options.cycle ? options.step > 0n ? options.min : options.max : null;
    }
    if (limit !== undefined) {
      next = limit + (options.step > 0n ? 1n : -1n);
      if (next < options.min || next > options.max) fail(8004, 'identity sequence exceeds its bounds');
      options.start = next;
    }
    delete options.restart;
    delete options.limit;
    const last = next ?? entry.last;
    this.security.run(`UPDATE ${table} SET OPTIONS=?,GENERATION=?,NEXT_VALUE=?,PREVIOUS_VALUE=?,CACHE_LEFT='0',LAST_NUMBER=? WHERE ID=?`,
      encode(options), generation, asText(next), reset ? null : asText(entry.previous), asText(last), row.ID);
  }

  reserve() {
    const rows = this.security.all(`SELECT * FROM ${table} WHERE json_extract(OPTIONS,'$.local')=0 AND NEXT_VALUE IS NOT NULL`);
    if (!rows.length) return;
    this.security.atomic(() => {
      for (const row of rows) {
        const entry = runtime(row);
        const after = skip(entry.options, entry.next, transactionReserve);
        this.entries.set(row.ID, entry);
        this.security.run(`UPDATE ${table} SET NEXT_VALUE=?,PREVIOUS_VALUE=NULL,CACHE_LEFT='0',LAST_NUMBER=? WHERE ID=?`,
          asText(after), asText(after ?? (entry.options.step > 0n ? entry.options.max : entry.options.min) + entry.options.step), row.ID);
      }
    });
    this.reserved = true;
  }

  flush() {
    if (!this.entries.size) return;
    this.security.atomic(() => {
      for (const entry of this.entries.values()) {
        if (!this.reserved && !entry.used) continue;
        this.security.run(`UPDATE ${table} SET NEXT_VALUE=?,PREVIOUS_VALUE=?,CACHE_LEFT=?,LAST_NUMBER=? WHERE ID=?`,
          asText(entry.next), asText(entry.previous), asText(entry.cacheLeft), asText(entry.last), entry.ID);
      }
    });
    this.entries.clear();
    this.reserved = false;
  }

  last(id, persisted) {
    return numberLiteral(this.entries.get(Number(id))?.last ?? persisted);
  }

  generate(session, id) {
    id = Number(id);
    let entry = this.entries.get(id) ?? session.localSequences.get(id);
    if (!entry) {
      const row = this.security.get(`SELECT * FROM ${table} WHERE ID=?`, id);
      if (!row) fail(2289);
      entry = runtime(row);
      (entry.options.local ? session.localSequences : this.entries).set(id, entry);
    }
    if (entry.next === null) {
      fail(8004, `sequence ${entry.NAME}.NEXTVAL exceeds ${entry.options.step > 0n ? 'MAXVALUE' : 'MINVALUE'} and cannot be instantiated`);
    }
    if (this.reserved && !entry.options.local && entry.used >= transactionReserve) {
      fail(4030, 'sequence allocation exceeds the supported transaction size');
    }
    const value = entry.next;
    const { options } = entry;
    entry.previous = value;
    entry.used++;
    entry.next = skip(options, value, 1n);
    if (!options.cache) {
      entry.last = entry.next ?? value + options.step;
    } else if (!entry.cacheLeft) {
      entry.cacheLeft = options.cache - 1n;
      entry.last = skip(options, value, options.cache) ?? (options.step > 0n ? options.max : options.min) + options.step;
    } else {
      entry.cacheLeft--;
    }
    session.currentSequences.set(id, value);
    return numberLiteral(value);
  }

  value(session, id, advance, row) {
    id = Number(id);
    const previous = session.rowSequences.get(id);
    if (advance && (!previous || previous.row !== row)) {
      const value = this.generate(session, id);
      session.rowSequences.set(id, { row, value });
      return value;
    }
    if (advance) return previous.value;
    if (!session.currentSequences.has(id)) {
      const row = this.security.get(`SELECT NAME FROM ${table} WHERE ID=?`, id);
      if (!row) fail(2289);
      fail(8002, `sequence ${row.NAME}.CURRVAL is not yet defined in this session`);
    }
    return numberLiteral(session.currentSequences.get(id));
  }

  removeIdentity(owner, name, column = null) {
    const row = this.identity(owner, name);
    if (!row || column !== null && row.COL !== column) return;
    this.security.run('DELETE FROM ORA_LITE_OBJECT_GRANTS WHERE OWNER=? AND OBJECT=?', owner, row.NAME);
    this.security.run(`DELETE FROM ${table} WHERE ID=?`, row.ID);
  }

  renameIdentity(owner, tableName, name, column = null) {
    if (column === null) {
      this.security.run(`UPDATE ${table} SET TABLE_NAME=? WHERE OWNER=? AND TABLE_NAME=?`, name, owner, tableName);
    } else this.security.run(`UPDATE ${table} SET COL=? WHERE OWNER=? AND TABLE_NAME=? AND COL=?`, name, owner, tableName, column);
  }
}

export function sequenceReferences(tokens, resolve, aliases = new Set()) {
  const references = [];
  const scopes = [{}];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (symbol(token, '(')) scopes.push({});
    if (symbol(token, ')')) scopes.pop();
    if (keyword(token, 'SELECT') || keyword(token, 'WITH')) scopes.at(-1).query = true;
    if (!identifier(token) || symbol(tokens[index - 1], '.') || !symbol(tokens[index + 1], '.')) continue;
    const qualified = symbol(tokens[index + 3], '.');
    const pseudo = tokens[index + (qualified ? 4 : 2)];
    if (!['NEXTVAL', 'CURRVAL'].some(word => keyword(pseudo, word))) continue;
    if (!qualified && aliases.has(token.value)) continue;
    const row = resolve(qualified ? token.value : null, tokens[index + (qualified ? 2 : 0)].value);
    if (!row) continue;
    if (scopes.slice(1).some(scope => scope.query)) fail(2287, 'sequence number not allowed here');
    references.push({ row, start: index, end: index + (qualified ? 5 : 3), mode: pseudo.value, offset: token.offset });
  }
  return references;
}

const aggregates = new Set(['AVG', 'COUNT', 'LISTAGG', 'MAX', 'MIN', 'MEDIAN', 'STDDEV', 'SUM', 'VARIANCE']);

function valueSql(row, advance, rowKey) {
  return `ORA_LITE_SEQ_VALUE(${row.ID}, ${Number(advance)}, ${rowKey})`;
}

export function applySequenceReferences(tokens, references, advances, rowKey) {
  const at = new Map(references.map(ref => [ref.offset, ref]));
  const result = [];
  for (let index = 0; index < tokens.length; index++) {
    const ref = at.get(tokens[index].offset);
    if (!ref) result.push(tokens[index]);
    else {
      result.push({ kind: 'fragment', value: valueSql(ref.row, advances.has(ref.row.ID), rowKey) });
      index += ref.end - ref.start - 1;
    }
  }
  return result;
}

export function forceSequenceReferences(sql, references, advances, rowKey) {
  const rows = new Map(references.filter(ref => advances.has(ref.row.ID)).map(ref => [ref.row.ID, ref.row]));
  const force = [...rows.values()].map(row => `${valueSql(row, true, rowKey)} IS NOT NULL`).join(' AND ');
  return force ? `CASE WHEN ${force} THEN ${sql} END` : sql;
}

export function sequenceQuery(tokens, references, translate) {
  if (!references.length) return tokens;
  let depth = 0;
  let select = -1;
  let from = -1;
  for (const [index, token] of tokens.entries()) {
    if (symbol(token, '(')) depth++;
    else if (symbol(token, ')')) depth--;
    if (depth !== 0) continue;
    if (select < 0 && keyword(token, 'SELECT')) select = index;
    if (select >= 0 && from < 0 && keyword(token, 'FROM')) from = index;
    if (['ORDER', 'GROUP', 'UNION', 'INTERSECT', 'MINUS', 'EXCEPT', 'FETCH', 'OFFSET'].some(word => keyword(token, word))) {
      fail(2287, 'sequence number not allowed here');
    }
  }
  if (select < 0 || from < 0 || ['DISTINCT', 'UNIQUE'].some(word => keyword(tokens[select + 1], word))
    || references.some(ref => ref.start <= select || ref.end > from)) fail(2287, 'sequence number not allowed here');
  const start = select + 1 + Number(keyword(tokens[select + 1], 'ALL'));
  if (tokens.slice(start, from).some((token, index) => token.kind === 'word' && aggregates.has(token.value)
      && symbol(tokens[start + index + 1], '('))) fail(2287, 'sequence number not allowed here');
  const advances = new Set(references.filter(ref => ref.mode === 'NEXTVAL').map(ref => ref.row.ID));
  const rowKey = 'ROW_NUMBER() OVER ()';
  const projection = splitTopLevel(tokens.slice(start, from)).flatMap((item, index) => {
    const separator = index ? [{ kind: 'symbol', value: ',' }] : [];
    const expression = withoutAlias(item);
    const ids = new Set(expression.map(token => token.offset));
    const local = references.filter(ref => ids.has(ref.offset));
    if (!local.length) return [...separator, ...item];
    const replacement = applySequenceReferences(expression, local, advances, rowKey);
    const value = forceSequenceReferences(translate(replacement), local, advances, rowKey);
    const bare = local.length === 1 && local[0].end - local[0].start === expression.length;
    const label = expression.length < item.length ? item.at(-1).value : bare ? local[0].mode
      : expression.map(token => token.kind === 'string' ? quoteString(token.value) : token.value).join('');
    return [...separator, { kind: 'fragment', value: value + ' AS ' + quoteName(label) }];
  });
  return [...tokens.slice(0, start), ...projection, ...tokens.slice(from)];
}
