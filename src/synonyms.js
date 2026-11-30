import { fail } from './errors.js';
import { keyword, quoteName, schemaName, symbol } from './sql.js';

export const synonymTables = ['ORA_LITE_SYNONYMS', 'ORA_LITE_SYNONYM_VIEWS'];
export const synonymPrivileges = ['CREATE SYNONYM', 'CREATE ANY SYNONYM', 'DROP ANY SYNONYM',
  'CREATE PUBLIC SYNONYM', 'DROP PUBLIC SYNONYM'];

function nameAt(tokens, index, schema) {
  const first = schemaName(tokens[index]);
  const qualified = symbol(tokens[index + 1], '.');
  return qualified
    ? { owner: first, name: schemaName(tokens[index + 2]), end: index + 3, qualified }
    : { owner: schema, name: first, end: index + 1, qualified };
}

export function synonymCommand(tokens, schema) {
  const create = keyword(tokens[0], 'CREATE');
  if (!create && !keyword(tokens[0], 'DROP')) return null;
  let index = 1;
  const replace = create && keyword(tokens[index], 'OR') && keyword(tokens[index + 1], 'REPLACE');
  if (replace) index += 2;
  if (create && ['EDITIONABLE', 'NONEDITIONABLE'].some(word => keyword(tokens[index], word))) index++;
  const shared = keyword(tokens[index], 'PUBLIC');
  if (shared) index++;
  if (!keyword(tokens[index], 'SYNONYM')) return null;
  const alias = nameAt(tokens, index + 1, shared ? 'PUBLIC' : schema);
  if (shared && alias.qualified) fail(933);
  if (!create) {
    if (alias.end !== tokens.length && !(alias.end === tokens.length - 1 && keyword(tokens[alias.end], 'FORCE'))) fail(933);
    return { alias, method: 'DROP', shared };
  }
  if (!keyword(tokens[alias.end], 'FOR')) fail(905);
  const target = nameAt(tokens, alias.end + 1, schema);
  if (target.end !== tokens.length) fail(933);
  if (alias.owner === target.owner && alias.name === target.name) fail(1471, 'cannot create a synonym with same name as object');
  return { alias, target, method: 'CREATE', shared, replace };
}

const catalog = `
  CREATE TABLE IF NOT EXISTS ORA_LITE_SYNONYMS (
    OWNER TEXT NOT NULL, NAME TEXT NOT NULL, TARGET_OWNER TEXT NOT NULL, TARGET_NAME TEXT NOT NULL,
    QUALIFIED INTEGER NOT NULL, PRIMARY KEY (OWNER, NAME)
  );
  CREATE TABLE IF NOT EXISTS ORA_LITE_SYNONYM_VIEWS (
    PHYSICAL TEXT PRIMARY KEY, TOKEN_SQL TEXT NOT NULL, EXPLICIT_COLUMNS TEXT NOT NULL,
    LAST_COLUMNS TEXT NOT NULL, INVALID INTEGER NOT NULL DEFAULT 0
  );
`;

export const synonymViews = `
  CREATE VIEW DBA_SYNONYMS AS SELECT OWNER, NAME SYNONYM_NAME, TARGET_OWNER TABLE_OWNER,
    TARGET_NAME TABLE_NAME, NULL DB_LINK, 0 ORIGIN_CON_ID FROM ORA_LITE_SYNONYMS;
  CREATE VIEW ALL_SYNONYMS AS SELECT * FROM DBA_SYNONYMS WHERE ORA_LITE_SYNONYM_VISIBLE(OWNER,SYNONYM_NAME);
  CREATE VIEW USER_SYNONYMS AS SELECT SYNONYM_NAME,TABLE_OWNER,TABLE_NAME,DB_LINK,ORIGIN_CON_ID
    FROM DBA_SYNONYMS WHERE OWNER=ORA_LITE_USER();
`;

export class Synonyms {
  constructor(connection, security) {
    this.connection = connection;
    this.security = security;
    connection.exec(catalog);
  }

  find(owner, name) {
    return this.security.get('SELECT * FROM ORA_LITE_SYNONYMS WHERE OWNER=? AND NAME=?', owner, name);
  }

  lookup(owner, name, allowPublic, direct) {
    const visited = new Set();
    while (true) {
      const relation = direct(owner, name);
      if (relation) return { ...relation, synonym: visited.size > 0 };
      const alias = this.find(owner, name) ?? (allowPublic ? this.find('PUBLIC', name) : undefined);
      if (!alias) {
        if (visited.size) fail(980, 'synonym translation is no longer valid');
        return null;
      }
      const key = JSON.stringify([alias.OWNER, alias.NAME]);
      if (visited.has(key)) fail(1775, 'looping chain of synonyms');
      visited.add(key);
      owner = alias.TARGET_OWNER;
      name = alias.TARGET_NAME;
      allowPublic = !alias.QUALIFIED;
    }
  }

  execute({ alias, target, method, shared, replace }, session) {
    const { owner, name } = alias;
    if (shared) this.security.require(session.permissions, method + ' PUBLIC SYNONYM');
    else {
      if (!this.security.account(owner)) fail(1918, `user '${owner}' does not exist`);
      if (method === 'CREATE' && owner === session.user && !session.permissions.system.has('CREATE ANY SYNONYM')) {
        this.security.require(session.permissions, 'CREATE SYNONYM');
      } else if (owner !== session.user) this.security.require(session.permissions, method + ' ANY SYNONYM');
      if (owner === 'SYS' && !session.sysdba) fail(1031);
    }
    this.security.atomic(() => {
      if (method === 'DROP') {
        if (!this.security.run('DELETE FROM ORA_LITE_SYNONYMS WHERE OWNER=? AND NAME=?', owner, name).changes) {
          fail(shared ? 1432 : 1434, shared ? 'public synonym to be dropped does not exist' : 'private synonym to be dropped does not exist');
        }
      } else {
        if ((!shared && session.directObject(owner, name)) || (!replace && this.find(owner, name))) fail(955);
        this.security.run(`INSERT INTO ORA_LITE_SYNONYMS VALUES (?,?,?,?,?)
          ON CONFLICT(OWNER,NAME) DO UPDATE SET TARGET_OWNER=excluded.TARGET_OWNER,TARGET_NAME=excluded.TARGET_NAME,
            QUALIFIED=excluded.QUALIFIED`, owner, name, target.owner, target.name, Number(target.qualified));
      }
      session.refreshSynonymViews();
    });
  }

  rememberView(physical, select, explicit, actual, invalid = false) {
    this.security.run(`INSERT INTO ORA_LITE_SYNONYM_VIEWS VALUES (?,?,?,?,?)
      ON CONFLICT(PHYSICAL) DO UPDATE SET TOKEN_SQL=excluded.TOKEN_SQL,EXPLICIT_COLUMNS=excluded.EXPLICIT_COLUMNS,
        LAST_COLUMNS=excluded.LAST_COLUMNS,INVALID=excluded.INVALID`,
    physical, JSON.stringify(select), JSON.stringify(explicit), JSON.stringify(actual), Number(invalid));
  }

  removeView(physical) {
    this.security.run('DELETE FROM ORA_LITE_SYNONYM_VIEWS WHERE PHYSICAL=?', physical);
  }

  dropSchema(owner) {
    this.security.run('DELETE FROM ORA_LITE_SYNONYMS WHERE OWNER=?', owner);
    for (const row of this.security.all('SELECT PHYSICAL FROM ORA_LITE_SYNONYM_VIEWS')) {
      if (this.security.object(row.PHYSICAL).owner === owner) this.removeView(row.PHYSICAL);
    }
  }

  viewDefinition(physical, columns, sql) {
    const names = columns.length ? '(' + columns.map(quoteName).join(', ') + ')' : '';
    return `CREATE VIEW ${quoteName(physical)}${names} AS ${sql}`;
  }
}
