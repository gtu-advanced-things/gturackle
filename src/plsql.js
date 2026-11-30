import { OracleError, fail } from './errors.js';
import { decimal, scaleTo } from './number.js';
import { identifier, keyword, requireName, splitTopLevel, symbol } from './sql.js';

export const programTable = 'ORA_LITE_PROGRAMS';
export const programPrivileges = ['CREATE PROCEDURE', 'CREATE ANY PROCEDURE', 'ALTER ANY PROCEDURE',
  'DROP ANY PROCEDURE', 'EXECUTE ANY PROCEDURE'];
export const programDefinition = `
  CREATE TABLE IF NOT EXISTS ORA_LITE_PROGRAMS (
    OWNER TEXT NOT NULL, NAME TEXT NOT NULL, KIND TEXT NOT NULL,
    AUTHID TEXT NOT NULL, SOURCE TEXT NOT NULL, PLAN TEXT NOT NULL, PRIMARY KEY (OWNER,NAME)
  );
`;

export const programViews = ['USER', 'ALL', 'DBA'].map(scope => {
  const owner = scope === 'USER' ? '' : 'p.OWNER,';
  const visibility = scope === 'USER' ? 'p.OWNER=ORA_LITE_USER()'
    : scope === 'ALL' ? 'ORA_LITE_PROGRAM_VISIBLE(p.OWNER,p.NAME)' : '1';
  return `
    CREATE VIEW ${scope}_PROCEDURES AS SELECT ${owner} p.NAME OBJECT_NAME,
      NULL PROCEDURE_NAME, p.KIND OBJECT_TYPE, 1 SUBPROGRAM_ID, NULL OVERLOAD, p.AUTHID,
      'NO' AGGREGATE, 'NO' PIPELINED, 'NO' PARALLEL, NULL INTERFACE, 'NO' DETERMINISTIC, 'NO' RESULT_CACHE
      FROM ORA_LITE_PROGRAMS p WHERE ${visibility};
    CREATE VIEW ${scope}_ARGUMENTS AS
      SELECT ${owner.replace('p.', '')} NAME OBJECT_NAME, NULL PACKAGE_NAME, ARGUMENT_NAME, POSITION, SEQUENCE,
        0 DATA_LEVEL, CASE WHEN PLS_TYPE='PLS_INTEGER' THEN 'BINARY_INTEGER'
          WHEN PLS_TYPE='BOOLEAN' THEN 'PL/SQL BOOLEAN' WHEN PLS_TYPE='VARCHAR' THEN 'VARCHAR2'
          WHEN PLS_TYPE IN ('INTEGER','INT') THEN 'NUMBER' ELSE PLS_TYPE END DATA_TYPE,
        DEFAULTED, IN_OUT,
        CASE PLS_TYPE WHEN 'NUMBER' THEN 22 WHEN 'DATE' THEN 7 END DATA_LENGTH,
        NULL DATA_PRECISION, NULL DATA_SCALE, CASE WHEN PLS_TYPE NOT IN ('VARCHAR','VARCHAR2','CHAR') THEN 0 END CHAR_LENGTH,
        CASE WHEN PLS_TYPE='NCLOB' THEN 'NCHAR_CS'
          WHEN PLS_TYPE IN ('VARCHAR','VARCHAR2','CHAR','CLOB') THEN 'CHAR_CS' END CHARACTER_SET_NAME,
        PLS_TYPE, 1 SUBPROGRAM_ID, NULL OVERLOAD FROM (
        SELECT p.OWNER, p.NAME, p.KIND, j.key+1 POSITION, 1+(p.KIND='FUNCTION')+j.key SEQUENCE,
          json_extract(j.value,'$.name') ARGUMENT_NAME, json_extract(j.value,'$.type.name') PLS_TYPE,
          REPLACE(json_extract(j.value,'$.mode'),' ','/') IN_OUT,
          CASE WHEN json_type(j.value,'$.initial')='array' THEN 'Y' ELSE 'N' END DEFAULTED
        FROM ORA_LITE_PROGRAMS p, json_each(p.PLAN,'$.parameters') j WHERE ${visibility}
        UNION ALL
        SELECT p.OWNER, p.NAME, p.KIND, 0, 1, NULL, json_extract(p.PLAN,'$.result.name'), 'OUT', 'N'
        FROM ORA_LITE_PROGRAMS p WHERE p.KIND='FUNCTION' AND ${visibility}
      ) args;
    CREATE VIEW ${scope}_SOURCE AS SELECT ${owner} p.NAME, p.KIND TYPE, j.key+1 LINE, j.value TEXT
      FROM ORA_LITE_PROGRAMS p, json_each(p.SOURCE) j WHERE ${visibility}
      UNION ALL SELECT ${owner} p.NAME, 'TRIGGER', j.key+1, j.value
      FROM ORA_LITE_TRIGGERS p, json_each(p.SOURCE) j WHERE ${scope === 'USER' ? 'p.OWNER=ORA_LITE_USER()' :
        scope === 'ALL' ? '(p.OWNER=ORA_LITE_USER() OR ORA_LITE_VISIBLE(p.BASE_OWNER,p.BASE_NAME))' : '1'};
  `;
}).join('');

const kinds = ['PROCEDURE', 'FUNCTION'];
const parameterTypes = new Set(['NUMBER', 'INTEGER', 'INT', 'PLS_INTEGER', 'BINARY_INTEGER', 'VARCHAR2', 'VARCHAR', 'CHAR', 'BOOLEAN', 'DATE', 'TIMESTAMP', 'RAW', 'CLOB', 'NCLOB', 'BLOB']);
const dml = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE']);
const predefined = new Map(Object.entries({
  NO_DATA_FOUND: 1403, TOO_MANY_ROWS: 1422, ZERO_DIVIDE: 1476, DUP_VAL_ON_INDEX: 1, VALUE_ERROR: 6502,
  INVALID_NUMBER: 1722, PROGRAM_ERROR: 6501, STORAGE_ERROR: 6500
}));

const problem = token => fail(6550, undefined, token?.offset);

function topLevel(tokens, start, match) {
  let depth = 0;
  let cases = 0;
  for (let index = start; index < tokens.length; index++) {
    const token = tokens[index];
    if (depth === 0 && cases === 0 && match(token)) return index;
    if (symbol(token, '(')) depth++;
    if (symbol(token, ')')) depth--;
    if (keyword(token, 'CASE')) cases++;
    if (keyword(token, 'END') && cases) cases--;
  }
  return -1;
}

export function programArguments(tokens) {
  if (!tokens.length) return [];
  let named = false;
  const seen = new Set();
  return splitTopLevel(tokens).map(part => {
    const name = symbol(part[1], '=>') ? requireName(part[0], 6550) : null;
    const expr = name === null ? part : part.slice(2);
    if (!expr.length || (name === null && named) || seen.has(name)) problem(part[0]);
    if (name !== null) {
      named = true;
      seen.add(name);
    }
    return { name, expr };
  });
}

class Parser {
  constructor(tokens, trigger = false) {
    this.trigger = trigger;
    this.tokens = tokens;
    this.index = 0;
    this.depth = 0;
    this.loops = 0;
  }

  get next() { return this.tokens[this.index]; }
  at(...words) { return words.some(word => keyword(this.next, word)); }
  take(word) {
    if (!this.at(word)) return false;
    this.index++;
    return true;
  }
  expect(word) {
    if (!this.take(word)) problem(this.next);
  }
  punct(value) {
    if (!symbol(this.next, value)) return false;
    this.index++;
    return true;
  }
  require(value) {
    if (!this.punct(value)) problem(this.next);
  }
  name() { return requireName(this.tokens[this.index++], 6550); }
  qualified() {
    const first = this.name();
    return this.punct('.') ? { owner: first, name: this.name() } : { owner: null, name: first };
  }
  finish() {
    if (this.next) problem(this.next);
  }
  until(...stops) {
    const at = topLevel(this.tokens, this.index, token => stops.some(stop => keyword(token, stop) || symbol(token, stop)));
    if (at < 0) problem(this.next);
    const expr = this.tokens.slice(this.index, at);
    this.index = at;
    return expr;
  }
  expression(...stops) {
    const expr = this.until(...stops);
    if (!expr.length) problem(this.next);
    return expr;
  }
  type({ constrained = true } = {}) {
    let name = this.name();
    if (!parameterTypes.has(name)) problem(this.tokens[this.index - 1]);
    const limits = [];
    if (this.punct('(')) {
      if (!constrained || !['NUMBER', 'VARCHAR2', 'VARCHAR', 'CHAR', 'RAW', 'TIMESTAMP'].includes(name)) problem(this.next);
      do {
        const negative = this.punct('-');
        const size = this.tokens[this.index++];
        if (size?.kind !== 'number' || !/^\d+$/.test(size.value)) problem(size);
        limits.push(Number(size.value) * (negative ? -1 : 1));
      } while (this.punct(','));
      this.require(')');
      const [size, scale] = limits;
      if (size < (name === 'TIMESTAMP' ? 0 : 1) || size > (name === 'NUMBER' ? 38 : name === 'TIMESTAMP' ? 9 : 32767)
          || (limits.length > 1 && (name !== 'NUMBER' || limits.length !== 2 || scale < -84 || scale > 127))) problem(this.next);
    }
    if (name === 'TIMESTAMP' && this.take('WITH')) {
      const local = this.take('LOCAL');
      this.expect('TIME');
      this.expect('ZONE');
      name = local ? 'TIMESTAMPLTZ' : 'TIMESTAMPTZ';
    }
    const notNull = constrained && this.take('NOT');
    if (notNull) this.expect('NULL');
    return { name, limits, notNull };
  }
  initializer(...stops) {
    return this.take('DEFAULT') || this.punct(':=') ? this.expression(...stops) : null;
  }
  declarations() {
    const variables = [];
    const names = new Set();
    while (!this.at('BEGIN')) {
      const name = this.name();
      if (names.has(name)) problem(this.next);
      names.add(name);
      const constant = this.take('CONSTANT');
      const type = this.take('EXCEPTION') ? { name: 'EXCEPTION' } : this.type();
      const initial = this.initializer(';');
      if ((constant || type.notNull) && !initial || type.name === 'EXCEPTION' && (constant || initial)) problem(this.next);
      if (['VARCHAR2', 'VARCHAR', 'RAW'].includes(type.name) && !type.limits.length) problem(this.next);
      this.require(';');
      variables.push({ name, type, initial, constant });
    }
    return variables;
  }
  parameters() {
    if (!this.punct('(')) return [];
    const parameters = [];
    const names = new Set();
    if (this.punct(')')) return parameters;
    do {
      const name = this.name();
      if (names.has(name)) problem(this.next);
      names.add(name);
      let mode = 'IN';
      if (this.take('IN')) {
        if (this.take('OUT')) mode = 'IN OUT';
      } else if (this.take('OUT')) mode = 'OUT';
      const type = this.type({ constrained: false });
      const initial = this.initializer(',', ')');
      if (initial && mode !== 'IN') problem(this.next);
      parameters.push({ name, mode, type, initial });
    } while (this.punct(','));
    this.require(')');
    return parameters;
  }
  block(variables, label = null) {
    this.expect('BEGIN');
    const body = this.list('EXCEPTION', 'END');
    const handlers = [];
    if (this.take('EXCEPTION')) {
      const seen = new Set();
      do {
        this.expect('WHEN');
        const names = [this.name()];
        while (this.take('OR')) names.push(this.name());
        if (seen.has('OTHERS') || (names.includes('OTHERS') && names.length !== 1)) problem(this.next);
        for (const name of names) {
          if (seen.has(name)) problem(this.next);
          seen.add(name);
        }
        this.expect('THEN');
        handlers.push({ names, body: this.list('WHEN', 'END') });
      } while (this.at('WHEN'));
    }
    this.expect('END');
    if (label !== null && this.next?.value === label && identifier(this.next)) this.index++;
    this.require(';');
    return { variables, body, handlers };
  }
  list(...stops) {
    const body = [];
    if (++this.depth > 64) problem(this.next);
    while (!this.at(...stops)) body.push(this.statement());
    this.depth--;
    if (!body.length) problem(this.next);
    return body;
  }
  conditional() {
    const branches = [];
    do {
      const condition = this.expression('THEN');
      this.expect('THEN');
      branches.push({ condition, body: this.list('ELSIF', 'ELSE', 'END') });
    } while (this.take('ELSIF'));
    const otherwise = this.take('ELSE') ? this.list('END') : [];
    this.expect('END');
    this.expect('IF');
    return { kind: 'if', branches, otherwise };
  }
  loop() {
    let condition = null;
    let range = null;
    if (this.take('WHILE')) condition = this.expression('LOOP');
    if (this.take('FOR')) {
      const name = this.name();
      this.expect('IN');
      const reverse = this.take('REVERSE');
      const lower = this.expression('..');
      this.require('..');
      const upper = this.expression('LOOP');
      range = { name, reverse, lower, upper };
    }
    this.expect('LOOP');
    this.loops++;
    const body = this.list('END');
    this.loops--;
    this.expect('END');
    this.expect('LOOP');
    return { kind: 'loop', condition, range, body };
  }
  statement() {
    if (this.at('DECLARE', 'BEGIN')) return {
      kind: 'block', block: this.block(this.take('DECLARE') ? this.declarations() : [])
    };
    let statement;
    if (this.next?.kind === 'bind' && this.trigger) {
      const alias = this.tokens[this.index++].value;
      this.require('.');
      const name = this.name();
      this.require(':=');
      statement = { kind: 'rowAssign', alias, name, expression: this.expression(';') };
    } else if (this.take('NULL')) statement = { kind: 'null' };
    else if (this.take('IF')) statement = this.conditional();
    else if (this.at('WHILE', 'FOR', 'LOOP')) statement = this.loop();
    else if (this.at('EXIT', 'CONTINUE')) {
      if (!this.loops) problem(this.next);
      const kind = this.tokens[this.index++].value.toLowerCase();
      statement = { kind, condition: this.take('WHEN') ? this.expression(';') : null };
    } else if (this.take('RETURN')) statement = { kind: 'return', expression: this.until(';') };
    else if (this.take('RAISE')) statement = { kind: 'raise', name: symbol(this.next, ';') ? null : this.name() };
    else if (this.at('COMMIT', 'ROLLBACK')) {
      const command = this.tokens[this.index++].value;
      this.take('WORK');
      statement = { kind: 'transaction', command };
    } else if (this.at('SELECT', 'WITH')) {
      const select = this.expression('INTO', ';');
      this.expect('INTO');
      const targets = [this.name()];
      while (this.punct(',')) targets.push(this.name());
      if (!this.at('FROM')) problem(this.next);
      statement = { kind: 'select', targets, sql: [...select, ...this.expression(';')] };
    } else if (this.next?.kind === 'word' && dml.has(this.next.value)) {
      statement = { kind: 'dml', sql: this.expression(';') };
    } else {
      const reference = this.qualified();
      if (reference.owner === null && this.punct(':=')) {
        statement = { kind: 'assign', name: reference.name, expression: this.expression(';') };
      } else {
        const args = this.punct('(') ? programArguments(this.until(')')) : null;
        if (args) this.require(')');
        statement = { kind: 'call', reference, args: args ?? [] };
      }
    }
    this.require(';');
    return statement;
  }
}

export function anonymousProgram(tokens, { trigger = false, label = null } = {}) {
  const parser = new Parser(tokens, trigger);
  const variables = parser.take('DECLARE') ? parser.declarations() : [];
  const program = parser.block(variables, label);
  parser.finish();
  return program;
}

export function programCommand(tokens, sql) {
  const parser = new Parser(tokens);
  if (parser.take('CALL')) {
    const reference = parser.qualified();
    parser.require('(');
    const args = programArguments(parser.until(')'));
    parser.require(')');
    if (parser.next) fail(933, undefined, parser.next.offset);
    return { verb: 'CALL', reference, args };
  }
  if (!parser.at('CREATE', 'ALTER', 'DROP')) return null;
  const verb = tokens[parser.index++].value;
  const replace = verb === 'CREATE' && parser.take('OR');
  if (replace && !parser.take('REPLACE')) return null;
  const start = parser.index;
  if (!parser.at(...kinds)) return null;
  const kind = tokens[parser.index++].value;
  const reference = parser.qualified();
  if (verb === 'ALTER') parser.expect('COMPILE');
  if (verb !== 'CREATE') {
    if (parser.next) fail(933, undefined, parser.next.offset);
    return { verb, kind, reference };
  }
  if (tokens.some(token => token.kind === 'bind')) fail(1027, 'bind variables not allowed for data definition operations');
  const parameters = parser.parameters();
  const result = kind === 'FUNCTION' ? (parser.expect('RETURN'), parser.type({ constrained: false })) : null;
  let authid = 'DEFINER';
  if (parser.take('AUTHID')) {
    authid = parser.name();
    if (!['DEFINER', 'CURRENT_USER'].includes(authid)) problem(parser.next);
  }
  if (!parser.take('AS')) parser.expect('IS');
  const block = parser.block(parser.declarations(), reference.name);
  parser.finish();
  const source = sql.slice(tokens[start].offset - 1).match(/[^\n]*\n|[^\n]+$/g);
  return { verb, kind, replace, reference, authid, source, plan: { parameters, result, block } };
}

class Frame {
  constructor(parent = null) {
    this.parent = parent;
    this.slots = new Map();
  }
  find(name) {
    return this.slots.get(name) ?? this.parent?.find(name);
  }
}

function mappedArguments(parameters, actual, code) {
  const values = new Map();
  actual.forEach(({ name, ...value }, index) => {
    const parameter = name === null ? parameters[index] : parameters.find(parameter => parameter.name === name);
    if (!parameter || values.has(parameter.name)) fail(code);
    values.set(parameter.name, value);
  });
  if (parameters.some(({ name, initial }) => !values.has(name) && !initial)) fail(code);
  return values;
}

function roundedIndex(value) {
  if (value === null) fail(6502);
  const index = scaleTo(decimal(value), 0);
  if (index < -2147483648n || index > 2147483647n) fail(1426);
  return index;
}

export function programResultType(routine, names) {
  const { parameters, result } = JSON.parse(routine.PLAN);
  mappedArguments(parameters, names.map(name => ({ name })), 6553);
  if (parameters.some(({ mode }) => mode !== 'IN')) fail(6572, 'Function has out arguments');
  return result;
}

export class ProgramRuntime {
  constructor(session, bindings, { sql = false, trigger = null } = {}) {
    this.session = session;
    this.bindings = bindings;
    this.sql = sql;
    this.trigger = trigger;
    this.steps = 0;
    this.rowCount = null;
    this.depth = 0;
  }

  step() {
    if (++this.steps > 100000) fail(1013);
  }

  expression(tokens, frame, error = null) {
    const { sql, values } = this.bind(tokens, frame, new Set(), error);
    return this.session.programExpression(sql, values);
  }

  bind(tokens, frame, columns = new Set(), error = null) {
    const values = [];
    const sql = [];
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index];
      let value;
      if (this.trigger && token.kind === 'bind' && ['OLD', 'NEW'].includes(token.value) && symbol(tokens[index + 1], '.')) {
        value = this.trigger.get(token.value, requireName(tokens[index + 2]));
        index += 2;
      } else if (this.trigger && ['INSERTING', 'UPDATING', 'DELETING'].some(word => keyword(token, word))) {
        const event = { INSERTING: 'INSERT', UPDATING: 'UPDATE', DELETING: 'DELETE' }[token.value];
        let matches = this.trigger.event === event;
        if (event === 'UPDATE' && symbol(tokens[index + 1], '(')) {
          const column = tokens[index + 2];
          if (column?.kind !== 'string' || !symbol(tokens[index + 3], ')')) problem(column);
          matches &&= !this.trigger.columns || this.trigger.columns.includes(column.value.toUpperCase());
          index += 3;
        }
        value = BigInt(matches);
      } else if (keyword(token, 'SQL') && symbol(tokens[index + 1], '%')) {
        const attribute = tokens[index + 2]?.value;
        if (!['ROWCOUNT', 'FOUND', 'NOTFOUND', 'ISOPEN'].includes(attribute)) problem(tokens[index + 2]);
        value = attribute === 'ISOPEN' ? 0n :
          this.rowCount === null ? null : attribute === 'ROWCOUNT' ? BigInt(this.rowCount) :
            BigInt(attribute === 'FOUND' ? this.rowCount > 0 : this.rowCount === 0);
        index += 2;
      } else if (token.kind === 'bind') {
        if (!this.bindings.has(token.value)) fail(1008);
        value = this.bindings.get(token.value);
      } else if (identifier(token) && !columns.has(token.value) && !symbol(tokens[index - 1], '.')
          && !symbol(tokens[index + 1], '.') && !symbol(tokens[index + 1], '(')) {
        const slot = frame.find(token.value);
        if (slot && slot.type.name !== 'EXCEPTION') value = slot.value;
        else if (keyword(token, 'TRUE')) value = 1n;
        else if (keyword(token, 'FALSE')) value = 0n;
        else if (keyword(token, 'SQLCODE')) value = BigInt(error?.exception ? 1 : error?.number === 1403 ? 100 : -(error?.number ?? 0));
        else if (keyword(token, 'SQLERRM')) value = error?.message ?? 'ORA-00000: normal, successful completion';
      }
      if (value === undefined && token.kind !== 'bind') sql.push(token);
      else {
        values.push(value ?? null);
        sql.push({ ...token, kind: 'bind' });
      }
    }
    return { sql, values };
  }

  store(slot, value) {
    if (!slot || slot.constant || slot.type.name === 'EXCEPTION') problem();
    slot.value = this.session.programValue(slot.type, value);
  }

  block(block, parent, currentError = null) {
    const frame = new Frame(parent);
    for (const { name, type, initial, constant } of block.variables) {
      const value = initial ? this.session.programValue(type, this.expression(initial, frame, currentError)) : null;
      frame.slots.set(name, { type, value, constant });
    }
    try {
      return this.run(block.body, frame, currentError);
    } catch (error) {
      if (!(error instanceof OracleError) || error.number === 1013) throw error;
      const handler = block.handlers.find(({ names }) => names.some(name => name === 'OTHERS' ||
        (frame.find(name)?.type.name === 'EXCEPTION' ? frame.find(name) === error.exception : predefined.get(name) === error.number)));
      if (!handler) throw error;
      return this.run(handler.body, frame, error);
    }
  }

  procedure(reference, args, frame, error, fromSql = false) {
    if (!reference.owner && reference.name === 'RAISE_APPLICATION_ERROR' && !fromSql) {
      if (args.length < 2 || args.length > 3 || args.some(arg => arg.name !== null)) problem();
      const [code, message] = args.map(({ expr }) => this.expression(expr, frame, error));
      const number = Number(roundedIndex(code));
      if (number > -20000 || number < -20999) fail(21000, 'error number argument to raise_application_error is out of range');
      fail(-number, String(message ?? '').slice(0, 2048));
    }
    if (reference.owner === 'DBMS_MVIEW' && reference.name === 'REFRESH') {
      if (this.trigger) fail(4092, 'cannot COMMIT in a trigger');
      if (this.sql) fail(14552, 'cannot perform a DDL, commit or rollback inside a query or DML');
      const values = mappedArguments([{ name: 'LIST' }, { name: 'METHOD', initial: true }], args, 6550);
      const value = name => values.has(name) ? this.expression(values.get(name).expr, frame, error) : null;
      this.session.assertWritable();
      this.session.programSavepoint();
      this.session.materialized.refresh(value('LIST'), value('METHOD'));
      this.session.programTransaction('COMMIT');
      return;
    }
    const routine = this.session.findProgram(reference.owner, reference.name);
    const code = fromSql ? 6576 : 6550;
    if (!routine || routine.KIND !== 'PROCEDURE' || !this.session.canExecuteProgram(routine.OWNER, routine.NAME)) fail(code);
    const mapped = mappedArguments(JSON.parse(routine.PLAN).parameters, args, code);
    for (const value of mapped.values()) {
      value.frame = frame;
      value.error = error;
    }
    this.invoke(routine, mapped, frame);
  }

  function(routine, names, values) {
    const mapped = mappedArguments(JSON.parse(routine.PLAN).parameters, values.map((value, index) => ({ name: names[index], value })), 6553);
    return this.invoke(routine, mapped, null);
  }

  invoke(routine, args, caller) {
    this.step();
    if (this.depth >= 64) fail(6500, 'PL/SQL: storage error');
    this.depth++;
    try {
      return this.invokeFrame(routine, args, caller);
    } finally {
      this.depth--;
    }
  }

  invokeFrame(routine, args, caller) {
    const { parameters, result, block } = JSON.parse(routine.PLAN);
    const frame = new Frame();
    const outputs = [];
    const copy = parameters.map(parameter => {
      const supplied = args.get(parameter.name);
      const arg = supplied?.expr;
      if (parameter.mode === 'IN') return { supplied, value: arg ? this.expression(arg, supplied.frame, supplied.error) : supplied?.value };
      const target = arg?.length === 1 && identifier(arg[0]) ? caller?.find(arg[0].value) : null;
      if (!target || target.constant || target.type.name === 'EXCEPTION') problem(arg?.[0]);
      outputs.push({ name: parameter.name, target });
      return { supplied, value: parameter.mode === 'OUT' ? null : target.value };
    });
    const answer = this.session.inProgramContext(routine, () => {
      parameters.forEach(({ name, type, mode, initial }, index) => {
        const { supplied, value } = copy[index];
        frame.slots.set(name, { type, constant: mode === 'IN', value: this.session.programValue(type,
          supplied ? value : this.expression(initial, frame)) });
      });
      const returned = this.block(block, frame);
      if (result && returned?.kind !== 'return') fail(6503, 'PL/SQL: Function returned without value');
      if (returned?.kind === 'return' && Boolean(result) !== returned.hasValue) problem();
      return result ? this.session.programValue(result, returned.value) : null;
    });
    const next = outputs.map(({ name, target }) => this.session.programValue(target.type, frame.find(name).value));
    outputs.forEach(({ target }, index) => { target.value = next[index]; });
    return answer;
  }

  loop(statement, frame, error) {
    const { range, condition, body } = statement;
    let index;
    let end;
    const direction = range?.reverse ? -1n : 1n;
    const scope = new Frame(frame);
    if (range) {
      const low = roundedIndex(this.expression(range.lower, frame, error));
      const high = roundedIndex(this.expression(range.upper, frame, error));
      [index, end] = range.reverse ? [high, low] : [low, high];
      scope.slots.set(range.name, { type: { name: 'PLS_INTEGER' }, value: null, constant: true });
    }
    while (true) {
      this.step();
      if (range) {
        if ((end - index) * direction < 0n) break;
        scope.find(range.name).value = index;
        index += direction;
      } else if (condition && !this.truth(condition, scope, error)) break;
      const signal = this.run(body, scope, error);
      if (signal?.kind === 'exit') break;
      if (signal?.kind === 'return') return signal;
    }
  }

  truth(tokens, frame, error) {
    const value = this.expression(tokens, frame, error);
    return value !== null && decimal(value).coefficient !== 0n;
  }

  run(body, frame, currentError) {
    const expression = tokens => this.expression(tokens, frame, currentError);
    for (const statement of body) {
      this.step();
      let signal;
      switch (statement.kind) {
        case 'null': break;
        case 'assign': this.store(frame.find(statement.name), expression(statement.expression)); break;
        case 'rowAssign': this.trigger.set(statement.alias, statement.name, expression(statement.expression)); break;
        case 'block': signal = this.block(statement.block, frame, currentError); break;
        case 'if': {
          const branch = statement.branches.find(({ condition }) => this.truth(condition, frame, currentError));
          signal = this.run(branch?.body ?? statement.otherwise, frame, currentError);
          break;
        }
        case 'loop': signal = this.loop(statement, frame, currentError); break;
        case 'continue':
        case 'exit':
          if (!statement.condition || this.truth(statement.condition, frame, currentError)) signal = { kind: statement.kind };
          break;
        case 'return':
          return { kind: 'return', hasValue: Boolean(statement.expression.length),
            value: statement.expression.length ? expression(statement.expression) : null };
        case 'raise': {
          if (!statement.name) {
            if (!currentError) problem();
            throw currentError;
          }
          const slot = frame.find(statement.name);
          if (slot?.type.name === 'EXCEPTION') {
            const exception = new OracleError(6510, 'PL/SQL: unhandled user-defined exception');
            exception.exception = slot;
            throw exception;
          }
          if (!predefined.has(statement.name)) problem();
          fail(predefined.get(statement.name));
          break;
        }
        case 'transaction':
          if (this.trigger) fail(4092, `cannot ${statement.command} in a trigger`);
          if (this.sql) fail(14552, 'cannot perform a DDL, commit or rollback inside a query or DML');
          this.session.programTransaction(statement.command);
          break;
        case 'select':
        case 'dml': {
          const isDml = statement.kind === 'dml';
          if (isDml && this.sql) fail(14551, 'cannot perform a DML operation inside a query');
          const columns = this.session.programColumns(statement.sql);
          const { sql, values } = this.bind(statement.sql, frame, columns, currentError);
          if (isDml) this.rowCount = this.session.programDml(sql, values);
          else {
            const result = this.session.programSelect(sql, values);
            this.rowCount = Math.min(result.length, 1);
            if (result.length === 0) fail(1403);
            if (result.length > 1) fail(1422, 'exact fetch returns more than requested number of rows');
            if (result[0].length !== statement.targets.length) problem();
            statement.targets.forEach((target, index) => this.store(frame.find(target), result[0][index]));
          }
          break;
        }
        case 'call': this.procedure(statement.reference, statement.args, frame, currentError); break;
      }
      if (signal) return signal;
    }
  }

  runTrigger(plan, condition) {
    if (condition.length && !this.truth(condition, new Frame(), null)) return;
    this.block(plan, null);
  }

  call({ reference, args }) {
    this.procedure(reference, args, new Frame(), null, true);
  }
}
