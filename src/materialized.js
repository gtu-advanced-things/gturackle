import { createHash } from 'node:crypto';
import { fail, OracleError } from './errors.js';
import { removeComments } from './comments.js';
import { identifier, keyword, querySources, quoteName, quoteString, schemaName, splitTopLevel, symbol, tokenize, validateQuery } from './sql.js';

export const materializedPrivileges = ['CREATE MATERIALIZED VIEW', 'CREATE ANY MATERIALIZED VIEW',
  'ALTER ANY MATERIALIZED VIEW', 'DROP ANY MATERIALIZED VIEW', 'ON COMMIT REFRESH'];
export const materializedTables = ['ORA_LITE_MVIEWS', 'ORA_LITE_MVIEW_BASES'];
export const materializedDefinition = `
  CREATE TABLE IF NOT EXISTS ORA_LITE_MVIEWS (
    OWNER TEXT NOT NULL, NAME TEXT NOT NULL, PHYSICAL TEXT PRIMARY KEY, SELECT_TOKENS TEXT NOT NULL,
    QUERY_TEXT TEXT NOT NULL, BUILD_MODE TEXT NOT NULL, REFRESH_MODE TEXT NOT NULL, REFRESH_METHOD TEXT NOT NULL,
    BUILT INTEGER NOT NULL, DIRTY INTEGER NOT NULL DEFAULT 0, STALENESS TEXT NOT NULL,
    LAST_REFRESH DATE, UNIQUE (OWNER,NAME)
  );
  CREATE TABLE IF NOT EXISTS ORA_LITE_MVIEW_BASES (
    MVIEW TEXT NOT NULL REFERENCES ORA_LITE_MVIEWS(PHYSICAL) ON DELETE CASCADE,
    BASE TEXT NOT NULL, PRIMARY KEY(MVIEW,BASE)
  );
`;

export const materializedViews = ['USER', 'ALL', 'DBA'].map(scope => `
  CREATE VIEW ${scope}_MVIEWS AS SELECT ${scope === 'USER' ? '' : 'OWNER,'}
    NAME MVIEW_NAME, NAME CONTAINER_NAME, QUERY_TEXT QUERY, LENGTH(QUERY_TEXT) QUERY_LEN,
    'N' REWRITE_ENABLED, 'GENERAL' REWRITE_CAPABILITY,
    STALENESS AFTER_FAST_REFRESH,
    REFRESH_MODE, REFRESH_METHOD, BUILD_MODE, 'DIRLOAD_DML' FAST_REFRESHABLE,
    CASE WHEN BUILT THEN 'COMPLETE' ELSE 'NA' END LAST_REFRESH_TYPE,
    LAST_REFRESH LAST_REFRESH_DATE, STALENESS, 'N' UNKNOWN_PREBUILT,
    CASE WHEN STALENESS='NEEDS_COMPILE' THEN 'NEEDS_COMPILE' ELSE 'VALID' END COMPILE_STATE
    FROM ORA_LITE_MVIEWS WHERE ${scope === 'USER' ? 'OWNER=ORA_LITE_USER()' : scope === 'ALL' ? 'ORA_LITE_VISIBLE(OWNER,NAME)' : '1'};
`).join('');

function readOptions(tokens, allowBuild) {
  let index = 0;
  const take = word => keyword(tokens[index], word) && Boolean(++index);
  const required = word => { if (!take(word)) fail(905, undefined, tokens[index]?.offset); };
  let mode;
  let method;
  let build;
  let refresh = false;
  let rewrite = false;
  while (index < tokens.length) {
    if (allowBuild && !build && take('BUILD')) {
      build = take('IMMEDIATE') ? 'IMMEDIATE' : take('DEFERRED') ? 'DEFERRED' : null;
      if (build === null) fail(905, undefined, tokens[index]?.offset);
    } else if (!refresh && take('REFRESH')) {
      refresh = true;
      method = ['COMPLETE', 'FORCE', 'FAST'].find(value => keyword(tokens[index], value));
      if (method) index++;
      if (method === 'FAST') fail(12004, 'REFRESH FAST cannot be used for this materialized view');
      if (take('ON')) {
        mode = take('COMMIT') ? 'COMMIT' : take('DEMAND') ? 'DEMAND' : null;
        if (!mode) fail(905, undefined, tokens[index]?.offset);
      } else if (!method) fail(905, undefined, tokens[index]?.offset);
    } else if (!rewrite && take('DISABLE')) {
      rewrite = true;
      required('QUERY');
      required('REWRITE');
    } else fail(933, undefined, tokens[index]?.offset);
  }
  if (!allowBuild && !refresh && !rewrite) fail(905);
  return { build, mode, method };
}

export function materializedCommand(tokens, sql, session) {
  if (!keyword(tokens[1], 'MATERIALIZED') || !keyword(tokens[2], 'VIEW')) return null;
  const verb = tokens[0].value;
  if (!['CREATE', 'ALTER', 'DROP'].includes(verb) || !keyword(tokens[0], verb)) return null;
  if (tokens.some(token => token.kind === 'bind')) fail(1027, 'bind variables not allowed for data definition operations');
  const table = session.resolve(tokens, 3);
  const rest = tokens.slice(table.end);
  if (verb === 'DROP') {
    if (rest.length) fail(933, undefined, rest[0]?.offset);
    return { verb, table };
  }
  if (verb === 'ALTER') {
    if (rest.length === 1 && keyword(rest[0], 'COMPILE')) return { verb, table, compile: true };
    return { verb, table, ...readOptions(rest, false) };
  }
  let index = 0;
  let names = [];
  if (symbol(rest[0], '(')) {
    const close = rest.findIndex(token => symbol(token, ')'));
    if (close < 0) fail(907);
    names = splitTopLevel(rest.slice(1, close)).map(part => {
      if (part.length !== 1) fail(933);
      return schemaName(part[0]);
    });
    index = close + 1;
  }
  const at = rest.findIndex((token, pos) => pos >= index && keyword(token, 'AS'));
  if (at < 0) fail(905, 'missing AS keyword');
  const select = rest.slice(at + 1);
  validateQuery(select);
  return { verb, table, names, select, query: sql.slice(select[0].offset - 1), ...readOptions(rest.slice(index, at), true) };
}

const key = name => createHash('sha256').update(name).digest('hex').slice(0, 32);

export class MaterializedViews {
  constructor(session) {
    this.session = session;
    this.db = session.security;
  }

  find(physical) {
    return this.db.get('SELECT * FROM ORA_LITE_MVIEWS WHERE PHYSICAL=?', physical);
  }

  dependencies(select, owner) {
    const session = this.session;
    const context = session.viewContext(owner);
    session.rewriteSources(select, context, owner, true);
    if (session.resolveSequenceReferences(select, context, owner).length) fail(2287, 'sequence number not allowed here');
    const names = new Set();
    for (const { schema, object, cte } of querySources(select).sources) {
      if (cte) continue;
      const source = session.lookupRelation(schema ?? owner, object.value, schema === null);
      if (source && !source.catalog && source.type === 'table') names.add(source.unquoted);
    }
    return names;
  }

  track(physical) {
    for (const event of ['INSERT', 'UPDATE', 'DELETE']) {
      const name = quoteName(`ORA_LITE_MV_${key(physical)}_${event}`);
      this.session.connection.exec(`CREATE TRIGGER IF NOT EXISTS ${name} AFTER ${event} ON ${quoteName(physical)}
        BEGIN SELECT ORA_LITE_MVIEW_DIRTY(${quoteString(physical)}); END;`);
    }
  }

  mark(physical) {
    this.db.run(`UPDATE ORA_LITE_MVIEWS SET DIRTY=1
      WHERE PHYSICAL IN (SELECT MVIEW FROM ORA_LITE_MVIEW_BASES WHERE BASE=?)`, physical);
    return 0;
  }

  change(command, { parseOnly }) {
    const { table, verb, select, names, query, build = 'IMMEDIATE', mode, method } = command;
    const session = this.session;
    session.allowDdl(table, verb, 'MATERIALIZED VIEW');
    const row = this.find(table.unquoted);
    if (verb === 'CREATE') {
      if (session.directObject(table.owner, table.logical) || session.synonyms.find(table.owner, table.logical)) fail(955);
      const creator = session.viewContext(table.owner);
      if (!creator.system.has('CREATE ANY TABLE')) this.db.require(creator, 'CREATE TABLE');
      const bases = this.dependencies(select, table.owner);
      if (parseOnly) return;
      session.commit();
      this.db.atomic(() => {
        session.inProgramContext({ AUTHID: 'DEFINER', OWNER: table.owner },
          () => session.createTableAs({ table, names, select, empty: build === 'DEFERRED' }));
        this.db.run(`INSERT INTO ORA_LITE_MVIEWS
          (OWNER,NAME,PHYSICAL,SELECT_TOKENS,QUERY_TEXT,BUILD_MODE,REFRESH_MODE,REFRESH_METHOD,BUILT,STALENESS,LAST_REFRESH)
          VALUES(?,?,?,?,?,?,?,?,?,?,?)`, table.owner, table.logical, table.unquoted, JSON.stringify(select),
        query, build, mode ?? 'DEMAND', method ?? 'FORCE', Number(build === 'IMMEDIATE'),
        build === 'IMMEDIATE' ? 'FRESH' : 'UNUSABLE', build === 'IMMEDIATE' ? this.time() : null);
        for (const base of bases) {
          this.db.run('INSERT INTO ORA_LITE_MVIEW_BASES VALUES(?,?)', table.unquoted, base);
          this.track(base);
        }
      });
      return;
    }
    if (!row) fail(12003, `materialized view "${table.owner}"."${table.logical}" does not exist`);
    if (parseOnly) return;
    session.commit();
    if (verb === 'ALTER') {
      if (command.compile) {
        this.dependencies(JSON.parse(row.SELECT_TOKENS), row.OWNER);
        this.db.run(`UPDATE ORA_LITE_MVIEWS SET STALENESS='STALE'
          WHERE PHYSICAL=? AND STALENESS='NEEDS_COMPILE'`, row.PHYSICAL);
      }
      this.db.run('UPDATE ORA_LITE_MVIEWS SET REFRESH_MODE=?, REFRESH_METHOD=? WHERE PHYSICAL=?',
        mode ?? row.REFRESH_MODE, method ?? row.REFRESH_METHOD, row.PHYSICAL);
    } else {
      this.db.atomic(() => this.drop(row));
    }
  }

  drop(row) {
    const bases = this.db.all('SELECT BASE FROM ORA_LITE_MVIEW_BASES WHERE MVIEW=?', row.PHYSICAL);
    this.session.connection.exec('DROP TABLE ' + quoteName(row.PHYSICAL));
    removeComments(this.db, row.PHYSICAL);
    this.db.run('DELETE FROM ORA_LITE_MVIEWS WHERE PHYSICAL=?', row.PHYSICAL);
    this.db.run('DELETE FROM ORA_LITE_OBJECT_GRANTS WHERE OWNER=? AND OBJECT=?', row.OWNER, row.NAME);
    this.invalidate(row.PHYSICAL);
    for (const { BASE } of bases) {
      if (this.db.get('SELECT 1 FROM ORA_LITE_MVIEW_BASES WHERE BASE=?', BASE)) continue;
      for (const event of ['INSERT', 'UPDATE', 'DELETE']) {
        const tracking = quoteName(`ORA_LITE_MV_${key(BASE)}_${event}`);
        this.session.connection.exec(`DROP TRIGGER IF EXISTS ${tracking}`);
      }
    }
    this.session.refreshSynonymViews();
  }

  invalidate(physical) {
    this.db.run(`UPDATE ORA_LITE_MVIEWS SET DIRTY=0, STALENESS=CASE WHEN BUILT THEN 'NEEDS_COMPILE' ELSE 'UNUSABLE' END
      WHERE PHYSICAL IN (SELECT MVIEW FROM ORA_LITE_MVIEW_BASES WHERE BASE=?)`, physical);
  }

  time() {
    return (this.session.statementTime ?? this.session.now()).toISOString().slice(0, 19).replace('T', ' ');
  }

  replace(row) {
    const { session } = this;
    const select = JSON.parse(row.SELECT_TOKENS);
    const physical = quoteName(row.PHYSICAL);
    const result = session.inProgramContext({ AUTHID: 'DEFINER', OWNER: row.OWNER },
      () => session.query(select, [], { includeOrigin: true }));
    const fields = this.db.all('SELECT name,type FROM pragma_table_info(?) ORDER BY cid', row.PHYSICAL);
    if (fields.length !== result.columns.length) fail(12008, 'error in materialized view refresh path');
    this.db.run('DELETE FROM ' + physical);
    if (result.rows.length) {
      this.db.checkQuota(row.OWNER, row.PHYSICAL);
      const parameters = fields.map(({ type }) => session.storageExpression('?', type));
      const insert = session.connection.prepare(`INSERT INTO ${physical} VALUES(${parameters.join(', ')})`);
      for (const values of result.rows) {
        insert.run(...values.map(value => typeof value === 'bigint' && BigInt.asIntN(64, value) !== value ? String(value) : value));
      }
    }
    this.mark(row.PHYSICAL);
    this.db.run(`UPDATE ORA_LITE_MVIEWS SET BUILT=1, DIRTY=0, STALENESS='FRESH', LAST_REFRESH=? WHERE PHYSICAL=?`,
      this.time(), row.PHYSICAL);
  }

  refresh(list, method) {
    if (typeof list !== 'string' || !list.trim()) fail(23401, 'materialized view does not exist');
    const names = splitTopLevel(tokenize(list));
    if (method !== null && (typeof method !== 'string' || !/^[C?]+$/i.test(method))) {
      fail(method?.toUpperCase?.() === 'F' ? 12004 : 23317, 'unsupported materialized view refresh method');
    }
    const rows = names.map(tokens => {
      if (tokens.some(token => !identifier(token) && !symbol(token, '.'))) fail(23401, 'materialized view does not exist');
      const table = this.session.resolve(tokens, 0);
      const row = this.find(table.unquoted);
      if (table.end !== tokens.length || !row) fail(23401, 'materialized view does not exist');
      if (row.OWNER !== this.session.user) this.db.require(this.session.permissions, 'ALTER ANY MATERIALIZED VIEW');
      return row;
    });
    this.db.atomic(() => {
      for (const row of rows) {
        try {
          this.replace(row);
        } catch (error) {
          if (!(error instanceof OracleError) && error.code !== 'ERR_SQLITE_ERROR') throw error;
          fail(12008, 'error in materialized view refresh path');
        }
      }
    });
  }

  beforeCommit() {
    const pending = `SELECT * FROM ORA_LITE_MVIEWS WHERE DIRTY=1 AND BUILT=1 AND REFRESH_MODE='COMMIT' ORDER BY rowid LIMIT 1`;
    const refreshed = new Set();
    for (let row; (row = this.db.get(pending));) {
      if (refreshed.has(row.PHYSICAL)) fail(12008, 'error in materialized view refresh path');
      refreshed.add(row.PHYSICAL);
      this.replace(row);
    }
    this.db.run(`UPDATE ORA_LITE_MVIEWS SET DIRTY=0, STALENESS=CASE WHEN BUILT=1 THEN 'NEEDS_COMPILE' ELSE 'UNUSABLE' END WHERE DIRTY=1`);
  }
}
