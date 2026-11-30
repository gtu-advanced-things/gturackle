import { createHash } from 'node:crypto';
import { fail } from './errors.js';
import { anonymousProgram, ProgramRuntime } from './plsql.js';
import { identifier, keyword, quoteName, quoteString, schemaName, symbol } from './sql.js';

export const triggerPrivileges = ['CREATE TRIGGER', 'CREATE ANY TRIGGER', 'ALTER ANY TRIGGER', 'DROP ANY TRIGGER'];
export const triggerTable = 'ORA_LITE_TRIGGERS';
export const triggerDefinition = `
  CREATE TABLE IF NOT EXISTS ORA_LITE_TRIGGERS (
    ID INTEGER PRIMARY KEY, OWNER TEXT NOT NULL, NAME TEXT NOT NULL, BASE TEXT NOT NULL, BASE_OWNER TEXT NOT NULL,
    BASE_NAME TEXT NOT NULL, TIMING TEXT NOT NULL, IS_ROW INTEGER NOT NULL, EVENTS TEXT NOT NULL,
    ENABLED INTEGER NOT NULL, CONDITION TEXT NOT NULL, PLAN TEXT NOT NULL, BODY TEXT NOT NULL, SOURCE TEXT NOT NULL,
    UNIQUE(OWNER, NAME)
  );
`;

export const triggerViews = ['USER', 'ALL', 'DBA'].map(scope => {
  const owner = scope === 'USER' ? '' : 'OWNER,';
  const visible = scope === 'USER' ? 'OWNER=ORA_LITE_USER()' :
    scope === 'ALL' ? 'OWNER=ORA_LITE_USER() OR ORA_LITE_VISIBLE(BASE_OWNER,BASE_NAME)' : '1';
  return `CREATE VIEW ${scope}_TRIGGERS AS SELECT ${owner} NAME TRIGGER_NAME,
    CASE WHEN TIMING='INSTEAD OF' THEN TIMING ELSE TIMING || CASE WHEN IS_ROW THEN ' EACH ROW' ELSE ' STATEMENT' END END TRIGGER_TYPE,
    (SELECT group_concat(value,' OR ') FROM json_each(EVENTS,'$.events')) TRIGGERING_EVENT,
    BASE_OWNER TABLE_OWNER, CASE WHEN TIMING='INSTEAD OF' THEN 'VIEW' ELSE 'TABLE' END BASE_OBJECT_TYPE, BASE_NAME TABLE_NAME,
    'REFERENCING NEW AS NEW OLD AS OLD' REFERENCING_NAMES,
    CASE WHEN ENABLED THEN 'ENABLED' ELSE 'DISABLED' END STATUS, 'PL/SQL' ACTION_TYPE, BODY TRIGGER_BODY
    FROM ORA_LITE_TRIGGERS WHERE ${visible};`;
}).join('');

const verbs = ['INSERT', 'UPDATE', 'DELETE'];
const rowTimings = ['BEFORE', 'AFTER', 'INSTEAD OF'];
const pseudo = new Set(['OLD', 'NEW']);
const hash = value => createHash('sha256').update(value).digest('hex').slice(0, 32);

function compactCondition(tokens) {
  return tokens.map((token, i) => identifier(token) && pseudo.has(token.value) && symbol(tokens[i + 1], '.')
    ? { ...token, kind: 'bind' } : token);
}

export function triggerCommand(tokens, sql, session) {
  const verb = tokens[0]?.value;
  if (!['CREATE', 'ALTER', 'DROP'].includes(verb) || !keyword(tokens[0], verb)) return null;
  const replace = verb === 'CREATE' && keyword(tokens[1], 'OR') && keyword(tokens[2], 'REPLACE');
  const at = replace ? 3 : 1;
  if (!keyword(tokens[at], 'TRIGGER')) return null;
  const trigger = session.resolve(tokens, at + 1);
  let index = trigger.end;
  const take = word => keyword(tokens[index], word) && Boolean(++index);
  const expect = word => { if (!take(word)) fail(905, undefined, tokens[index]?.offset); };
  const punct = value => symbol(tokens[index], value) && Boolean(++index);
  const finish = () => { if (tokens[index]) fail(933, undefined, tokens[index].offset); };
  if (verb === 'DROP') {
    finish();
    return { verb, trigger };
  }
  if (verb === 'ALTER') {
    const action = ['ENABLE', 'DISABLE', 'COMPILE'].find(take);
    if (!action) fail(905);
    finish();
    return { verb, trigger, action };
  }

  let timing = ['BEFORE', 'AFTER'].find(take);
  if (!timing && take('INSTEAD')) {
    expect('OF');
    timing = 'INSTEAD OF';
  }
  if (!timing) fail(905);
  const events = [];
  const columns = [];
  do {
    const event = verbs.find(take);
    if (!event || events.includes(event)) fail(905, undefined, tokens[index]?.offset);
    events.push(event);
    if (event === 'UPDATE' && take('OF')) {
      do columns.push(schemaName(tokens[index++])); while (punct(','));
    }
  } while (take('OR'));
  expect('ON');
  const table = session.resolve(tokens, index, { follow: true });
  const instead = timing === 'INSTEAD OF';
  if ((instead ? table.type !== 'view' : table.type !== 'table') || session.materialized.find(table.unquoted)) {
    fail(25001, 'cannot create this trigger type on this type of view');
  }
  index = table.end;
  const explicitRow = take('FOR');
  if (explicitRow) {
    expect('EACH');
    expect('ROW');
  }
  const row = explicitRow || instead;
  const enabled = !take('DISABLE');
  if (enabled) take('ENABLE');
  let condition = [];
  if (take('WHEN')) {
    if (instead) fail(25000, 'invalid use of bind variable in trigger WHEN clause');
    if (!row) fail(4085, 'cannot change the value of an OLD reference variable');
    if (!punct('(')) fail(907);
    const first = index;
    let depth = 1;
    for (; index < tokens.length; index++) {
      if (symbol(tokens[index], '(')) depth++;
      if (symbol(tokens[index], ')') && --depth === 0) break;
    }
    if (depth || first === index) fail(907);
    condition = compactCondition(tokens.slice(first, index++));
  }
  const body = tokens.slice(index);
  if (body.some((token, i) => token.kind === 'bind' && (!row || !pseudo.has(token.value) || !symbol(body[i + 1], '.')))) {
    fail(4082, 'NEW or OLD references not allowed in table level triggers');
  }
  const block = anonymousProgram(body, { trigger: true, label: trigger.logical });
  const source = sql.slice(tokens[at].offset - 1).match(/[^\n]*\n|[^\n]+$/g);
  return { verb, trigger, table, timing, events, columns, condition, row, enabled, replace, block, source,
    body: sql.slice(body[0].offset - 1) };
}

const same = (a, b) => a === b || a instanceof Uint8Array && b instanceof Uint8Array && Buffer.from(a).equals(b);

export class Triggers {
  constructor(session) {
    this.session = session;
    this.db = session.security;
    this.activeRows = new Set();
    this.frames = [];
    this.suppressed = false;
  }

  name(base, event, timing) {
    return quoteName(`ORA_LITE_TRIGGER_${hash(base)}_${event}_${timing.replace(' ', '_')}`);
  }

  removeNative(base) {
    for (const event of verbs) for (const timing of rowTimings) {
      this.session.connection.exec(`DROP TRIGGER IF EXISTS ${this.name(base, event, timing)}`);
    }
  }

  has(base) {
    return Boolean(this.db.get('SELECT 1 FROM ORA_LITE_TRIGGERS WHERE BASE=? AND ENABLED LIMIT 1', base));
  }

  list(base, event, timing, row) {
    return this.db.all(`SELECT * FROM ORA_LITE_TRIGGERS WHERE BASE=? AND TIMING=? AND IS_ROW=? AND ENABLED
        AND EXISTS (SELECT 1 FROM json_each(EVENTS,'$.events') WHERE value=?) ORDER BY ID`,
    base, timing, Number(row), event);
  }

  installNative(base) {
    const { connection } = this.session;
    if (!this.db.get('SELECT 1 FROM ORA_LITE_TRIGGERS WHERE BASE=? AND IS_ROW AND ENABLED', base)) return;
    const fields = this.db.all('SELECT name,pk FROM pragma_table_info(?) ORDER BY cid', base);
    if (!fields.length) return;
    const columns = fields.map(field => quoteName(field.name));
    // One dispatcher per timing point keeps Oracle trigger order and allows
    // BEFORE triggers to share a single NEW row before constraints are checked.
    for (const event of verbs) for (const timing of rowTimings) {
      if (!this.list(base, event, timing, true).length) continue;
      const old = event === 'INSERT' ? [] : columns.map(column => 'OLD.' + column);
      const next = event === 'DELETE' ? [] : columns.map(column => 'NEW.' + column);
      const inputs = [...old, ...next];
      // A sequence of calls avoids SQLite's function argument count limit.
      const args = [];
      for (let offset = 0; offset < inputs.length; offset += 60) {
        args.push(`ORA_LITE_TRIGGER_INPUT(${offset}, ${inputs.slice(offset, offset + 60).join(', ')})`);
      }
      args.push(`ORA_LITE_TRIGGER_FIRE(${quoteString(base)}, ${quoteString(event)}, ${quoteString(timing)})`);
      const dispatch = args.join(' + ');
      const name = this.name(base, event, timing);
      const table = quoteName(base);
      if (timing === 'INSTEAD OF') {
        connection.exec(`CREATE TRIGGER ${name} INSTEAD OF ${event} ON ${table}
          BEGIN SELECT ${dispatch}; SELECT ORA_LITE_TRIGGER_REPLACED(${quoteString(base)}, ${quoteString(event)}); END;`);
        continue;
      }
      if (timing === 'AFTER' || event === 'DELETE') {
        connection.exec(`CREATE TRIGGER ${name} ${timing} ${event} ON ${table} BEGIN SELECT ${dispatch}; END;`);
        continue;
      }
      const values = columns.map((_, index) => `ORA_LITE_TRIGGER_VALUE(${index})`);
      const keys = fields.filter(field => field.pk).map(field => quoteName(field.name));
      const where = keys.length ? keys.map(column => `${column} IS OLD.${column}`).join(' AND ') : '_rowid_ IS OLD._rowid_';
      const replacement = event === 'INSERT' ? `INSERT INTO ${table}(${columns.join(', ')}) VALUES(${values.join(', ')})`
        : `UPDATE ${table} SET ${columns.map((column, index) => `${column}=${values[index]}`).join(', ')} WHERE ${where}`;
      connection.exec(`CREATE TRIGGER ${name} BEFORE ${event} ON ${table} WHEN (${dispatch}) <> 0
        BEGIN ${replacement}; SELECT ORA_LITE_TRIGGER_REPLACED(${quoteString(base)}, ${quoteString(event)});
          SELECT RAISE(IGNORE);
        END;`);
    }
  }

  change(command, { parseOnly }) {
    const { trigger, table, verb, timing, events, columns, condition, row, enabled, replace, block, body, source } = command;
    const { session, db } = this;
    session.allowDdl(trigger, verb, 'TRIGGER');
    if (table && (table.owner !== session.user || trigger.owner !== session.user)) db.require(session.permissions, 'CREATE ANY TRIGGER');
    const existing = db.get('SELECT * FROM ORA_LITE_TRIGGERS WHERE OWNER=? AND NAME=?', trigger.owner, trigger.logical);
    if (verb === 'CREATE' && existing && !replace) fail(4081, `trigger '${trigger.logical}' already exists`);
    if (verb !== 'CREATE' && !existing) fail(4080, `trigger '${trigger.logical}' does not exist`);
    if (table && columns.length) {
      const names = db.all('SELECT name FROM pragma_table_info(?)', table.unquoted).map(field => field.name);
      if (columns.some(column => !names.includes(column))) fail(904);
    }
    if (parseOnly) return;
    session.commit();
    db.atomic(() => {
      if (existing) this.removeNative(existing.BASE);
      if (verb === 'DROP') db.run('DELETE FROM ORA_LITE_TRIGGERS WHERE ID=?', existing.ID);
      else if (verb === 'ALTER') {
        if (command.action !== 'COMPILE') db.run('UPDATE ORA_LITE_TRIGGERS SET ENABLED=? WHERE ID=?',
          Number(command.action === 'ENABLE'), existing.ID);
      } else {
        if (!existing || existing.BASE !== table.unquoted) this.removeNative(table.unquoted);
        db.run(`INSERT INTO ORA_LITE_TRIGGERS (OWNER,NAME,BASE,BASE_OWNER,BASE_NAME,TIMING,IS_ROW,EVENTS,ENABLED,CONDITION,PLAN,BODY,SOURCE)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(OWNER,NAME) DO UPDATE SET BASE=excluded.BASE,BASE_OWNER=excluded.BASE_OWNER,BASE_NAME=excluded.BASE_NAME,
          TIMING=excluded.TIMING,IS_ROW=excluded.IS_ROW,EVENTS=excluded.EVENTS,ENABLED=excluded.ENABLED,
          CONDITION=excluded.CONDITION,PLAN=excluded.PLAN,BODY=excluded.BODY,SOURCE=excluded.SOURCE`,
        trigger.owner, trigger.logical, table.unquoted, table.owner, table.logical, timing, Number(row),
        JSON.stringify({ events, columns }), Number(enabled), JSON.stringify(condition), JSON.stringify(block), body, JSON.stringify(source));
      }
      if (existing) this.installNative(existing.BASE);
      if (table && table.unquoted !== existing?.BASE) this.installNative(table.unquoted);
    });
  }

  changeTable(table, enabled) {
    this.db.atomic(() => {
      this.removeNative(table.unquoted);
      this.db.run('UPDATE ORA_LITE_TRIGGERS SET ENABLED=? WHERE BASE=?', Number(enabled), table.unquoted);
      this.installNative(table.unquoted);
    });
  }

  matches(trigger, columns) {
    const expected = JSON.parse(trigger.EVENTS).columns;
    return !expected.length || !columns || expected.some(name => columns.includes(name));
  }

  context(base, event, timing, columns, names, old, values) {
    return {
      event, columns, names, old, values, timing, base,
      get: (alias, name) => {
        const index = names.indexOf(name);
        if (index === -1) fail(904);
        return (alias === 'OLD' ? old : values)[index] ?? null;
      },
      set: (alias, name, value) => {
        if (alias === 'OLD') fail(4085, 'cannot change the value of an OLD reference variable');
        if (timing !== 'BEFORE' || event === 'DELETE') fail(4084, 'cannot change NEW values for this trigger type');
        const index = names.indexOf(name);
        if (index === -1) fail(904);
        values[index] = value;
      }
    };
  }

  run(trigger, context) {
    const runtime = new ProgramRuntime(this.session, new Map(), { trigger: context });
    const active = this.session.programRuntime;
    this.session.programRuntime = runtime;
    try {
      this.session.inProgramContext({ OWNER: trigger.OWNER, AUTHID: 'DEFINER' }, () => {
        runtime.runTrigger(JSON.parse(trigger.PLAN), JSON.parse(trigger.CONDITION));
      });
    } finally {
      this.session.programRuntime = active;
    }
  }

  input(offset, values) {
    if (offset === 0n) this.inputs = [];
    this.inputs?.push(...values);
    return 0;
  }

  fire(base, event, timing) {
    const args = this.inputs ?? [];
    this.inputs = undefined;
    if (this.suppressed) return 0;
    const frame = this.frames.findLast(frame => frame.base === base && frame.event === event);
    const triggers = this.list(base, event, timing, true).filter(trigger => event !== 'UPDATE' || this.matches(trigger, frame?.columns));
    if (!triggers.length) return 0;
    const names = this.db.all('SELECT name,type FROM pragma_table_info(?) ORDER BY cid', base);
    const old = event === 'INSERT' ? [] : args.slice(0, names.length);
    const input = event === 'DELETE' ? [] : args.slice(event === 'INSERT' ? 0 : names.length);
    const values = [...input];
    const context = this.context(base, event, timing, frame?.columns, names.map(field => field.name), old, values);
    this.activeRows.add(base);
    try {
      for (const trigger of triggers) this.run(trigger, context);
    } finally {
      this.activeRows.delete(base);
    }
    if (timing !== 'BEFORE' || values.every((value, index) => same(value, input[index]))) return 0;
    const changed = names.map(({ type }, index) => same(values[index], input[index]) ? values[index] :
      this.session.fitTriggerValue(values[index], type));
    // An AFTER trigger may perform another DML statement. Replacements are
    // consumed as an argument vector before the nested statement can fire.
    this.replacement = changed;
    return 1;
  }

  replaced(base, event) {
    const frame = this.frames.findLast(frame => frame.base === base && frame.event === event);
    if (frame) frame.replacements++;
    return 0;
  }

  execute(run, object, event, columns, args) {
    const base = object.unquoted;
    const matching = timing => this.list(base, event, timing, false).filter(trigger => event !== 'UPDATE' || this.matches(trigger, columns));
    const before = matching('BEFORE');
    const after = matching('AFTER');
    const frame = { base, event, columns, replacements: 0 };
    const context = timing => this.context(base, event, timing, columns, [], [], []);
    const work = () => {
      for (const trigger of before) this.run(trigger, context('BEFORE'));
      const result = run(...args);
      for (const trigger of after) this.run(trigger, context('AFTER'));
      return { ...result, changes: result.changes + frame.replacements };
    };
    this.frames.push(frame);
    try {
      return (before.length || after.length) && !this.activeRows.size
        ? this.db.atomic(work) : work();
    } finally {
      this.frames.pop();
      this.replacement = undefined;
    }
  }

  rename(table, logical) {
    const physical = this.db.physical(table.owner, logical);
    this.db.run('UPDATE ORA_LITE_TRIGGERS SET BASE=?, BASE_NAME=? WHERE BASE=?', physical, logical, table.unquoted);
    this.installNative(physical);
  }

  removed(base) {
    this.db.run('DELETE FROM ORA_LITE_TRIGGERS WHERE BASE=?', base);
  }
}
