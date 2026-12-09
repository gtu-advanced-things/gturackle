import { createCipheriv, createDecipheriv, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { fail } from './errors.js';
import { InstanceSettings } from './instance.js';
import { commentsTable } from './comments.js';
import { triggerPrivileges, triggerTable } from './triggers.js';
import { materializedPrivileges, materializedTables } from './materialized.js';
import { programPrivileges, programTable } from './plsql.js';
import { sequencePrivileges, sequenceTables } from './sequences.js';
import { synonymPrivileges, synonymTables } from './synonyms.js';
import { identifier, keyword, quoteName, requireName, splitTopLevel, symbol } from './sql.js';

const prefix = 'ORA_LITE_S_';
const ownerPrivileges = ['CREATE TABLE', 'CREATE VIEW', 'CREATE SYNONYM', 'CREATE SEQUENCE', 'CREATE PROCEDURE', 'CREATE MATERIALIZED VIEW', 'CREATE TRIGGER'];
const objects = new Set(['SELECT', 'READ', 'INSERT', 'UPDATE', 'DELETE', 'ALTER', 'INDEX', 'REFERENCES']);
const grantNames = new Set([...objects, 'EXECUTE']);
const columnPrivileges = new Set(['INSERT', 'UPDATE', 'REFERENCES']);
const systems = new Set([
  'CREATE SESSION', 'ALTER SESSION', 'ALTER SYSTEM', 'RESTRICTED SESSION', ...ownerPrivileges, 'CREATE USER', 'ALTER USER', 'DROP USER',
  'CREATE ROLE', 'ALTER ANY ROLE', 'DROP ANY ROLE', 'GRANT ANY PRIVILEGE', 'GRANT ANY ROLE', 'GRANT ANY OBJECT PRIVILEGE',
  'SELECT ANY DICTIONARY', 'UNLIMITED TABLESPACE', 'CREATE ANY TABLE', 'CREATE ANY VIEW', 'COMMENT ANY TABLE',
  'ALTER ANY TABLE', 'DROP ANY TABLE', 'DROP ANY VIEW', 'CREATE ANY INDEX', 'DROP ANY INDEX',
  'SELECT ANY TABLE', 'READ ANY TABLE', 'INSERT ANY TABLE', 'UPDATE ANY TABLE', 'DELETE ANY TABLE', ...synonymPrivileges, ...sequencePrivileges, ...programPrivileges, ...materializedPrivileges, ...triggerPrivileges
]);
const encodeName = value => Buffer.from(value).toString('hex').toUpperCase();
const decodeName = value => Buffer.from(value, 'hex').toString();
const tableNames = 'ORA_LITE_USERS ORA_LITE_ROLES ORA_LITE_ROLE_GRANTS ORA_LITE_SYSTEM_GRANTS ORA_LITE_OBJECT_GRANTS ORA_LITE_SECURITY'.split(' ');
export const securityTables = new Set([...tableNames, ...synonymTables, ...sequenceTables, ...materializedTables, commentsTable, programTable, triggerTable]);

const definitions = `
  CREATE TABLE IF NOT EXISTS ORA_LITE_SECURITY (NAME TEXT PRIMARY KEY, VALUE TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS ORA_LITE_USERS (
    ID INTEGER PRIMARY KEY AUTOINCREMENT, NAME TEXT UNIQUE NOT NULL, SECRET TEXT,
    LOCKED INTEGER NOT NULL, CREATED TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, BUILTIN INTEGER NOT NULL DEFAULT 0,
    QUOTA INTEGER NOT NULL DEFAULT 0, EXPIRED INTEGER NOT NULL DEFAULT 0, LOCK_DATE TEXT, EXPIRY_DATE TEXT
  );
  CREATE TABLE IF NOT EXISTS ORA_LITE_ROLES (
    NAME TEXT PRIMARY KEY, CREATOR TEXT NOT NULL, BUILTIN INTEGER NOT NULL DEFAULT 0, SECRET TEXT
  );
  CREATE TABLE IF NOT EXISTS ORA_LITE_ROLE_GRANTS (
    GRANTEE TEXT NOT NULL, ROLE TEXT NOT NULL, ADMIN INTEGER NOT NULL DEFAULT 0, ENABLED INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (GRANTEE, ROLE)
  );
  CREATE TABLE IF NOT EXISTS ORA_LITE_SYSTEM_GRANTS (
    GRANTEE TEXT NOT NULL, PRIVILEGE TEXT NOT NULL, ADMIN INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (GRANTEE, PRIVILEGE)
  );
  CREATE TABLE IF NOT EXISTS ORA_LITE_OBJECT_GRANTS (
    OWNER TEXT NOT NULL, OBJECT TEXT NOT NULL, PRIVILEGE TEXT NOT NULL, COL TEXT NOT NULL,
    GRANTOR TEXT NOT NULL, GRANTEE TEXT NOT NULL, DELEGABLE INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (OWNER, OBJECT, PRIVILEGE, COL, GRANTOR, GRANTEE)
  );
`;

const yes = expression => `CASE WHEN ${expression} THEN 'YES' ELSE 'NO' END`;
export const securityViews = new Map(Object.entries({
  ALL_USERS: `SELECT NAME USERNAME, ID USER_ID, CREATED, 'NO' COMMON,
    CASE WHEN BUILTIN THEN 'Y' ELSE 'N' END ORACLE_MAINTAINED,
    'NO' INHERITED, 'USING_NLS_COMP' DEFAULT_COLLATION, 'NO' IMPLICIT,
    'NO' ALL_SHARD, 'NO' EXTERNAL_SHARD FROM ORA_LITE_USERS`,
  DBA_USERS: `SELECT a.*, CASE WHEN u.EXPIRED AND u.LOCKED THEN 'EXPIRED & LOCKED' WHEN u.LOCKED THEN 'LOCKED'
    WHEN u.EXPIRED THEN 'EXPIRED' ELSE 'OPEN' END ACCOUNT_STATUS,
    u.LOCK_DATE, u.EXPIRY_DATE,
    'USERS' DEFAULT_TABLESPACE, 'TEMP' TEMPORARY_TABLESPACE, 'DEFAULT' PROFILE,
    CASE WHEN u.SECRET IS NULL AND NOT u.BUILTIN THEN 'NONE' ELSE 'PASSWORD' END AUTHENTICATION_TYPE FROM ALL_USERS a JOIN ORA_LITE_USERS u ON u.ID=a.USER_ID`,
  DBA_TS_QUOTAS: `SELECT NAME USERNAME, 'USERS' TABLESPACE_NAME, ORA_LITE_USED_BYTES(NAME) BYTES, QUOTA MAX_BYTES FROM ORA_LITE_USERS WHERE QUOTA<>0`,
  USER_TS_QUOTAS: 'SELECT TABLESPACE_NAME, BYTES, MAX_BYTES FROM DBA_TS_QUOTAS WHERE USERNAME=ORA_LITE_USER()',
  USER_USERS: `SELECT * FROM DBA_USERS WHERE USERNAME=ORA_LITE_USER()`,
  DBA_ROLES: `SELECT NAME ROLE, ${yes('SECRET IS NOT NULL')} PASSWORD_REQUIRED,
    CASE WHEN SECRET IS NULL THEN 'NONE' ELSE 'PASSWORD' END AUTHENTICATION_TYPE,
    'NO' COMMON, 'NO' INHERITED, CASE WHEN BUILTIN THEN 'Y' ELSE 'N' END ORACLE_MAINTAINED FROM ORA_LITE_ROLES`,
  DBA_ROLE_PRIVS: `SELECT GRANTEE, ROLE GRANTED_ROLE, ${yes('ADMIN')} ADMIN_OPTION,
    'NO' DELEGATE_OPTION, ${yes('ENABLED')} DEFAULT_ROLE, 'NO' COMMON, 'NO' INHERITED FROM ORA_LITE_ROLE_GRANTS`,
  USER_ROLE_PRIVS: `SELECT GRANTEE USERNAME, GRANTED_ROLE, ADMIN_OPTION, DELEGATE_OPTION, DEFAULT_ROLE, COMMON, INHERITED
    FROM DBA_ROLE_PRIVS WHERE GRANTEE=ORA_LITE_USER()`,
  DBA_SYS_PRIVS: `SELECT GRANTEE, PRIVILEGE, ${yes('ADMIN')} ADMIN_OPTION, 'NO' COMMON, 'NO' INHERITED
    FROM ORA_LITE_SYSTEM_GRANTS WHERE PRIVILEGE<>'SYSDBA'`,
  USER_SYS_PRIVS: `SELECT GRANTEE USERNAME, PRIVILEGE, ADMIN_OPTION, COMMON, INHERITED
    FROM DBA_SYS_PRIVS WHERE GRANTEE=ORA_LITE_USER()`,
  DBA_TAB_PRIVS: `SELECT GRANTEE, OWNER, OBJECT TABLE_NAME, GRANTOR, PRIVILEGE, ${yes('DELEGABLE')} GRANTABLE,
    'NO' HIERARCHY, 'NO' COMMON, 'NO' INHERITED FROM ORA_LITE_OBJECT_GRANTS WHERE COL=''`,
  ALL_TAB_PRIVS: `SELECT GRANTOR, GRANTEE, OWNER TABLE_SCHEMA, TABLE_NAME, PRIVILEGE, GRANTABLE, HIERARCHY, COMMON, INHERITED
    FROM DBA_TAB_PRIVS WHERE GRANTOR=ORA_LITE_USER() OR OWNER=ORA_LITE_USER() OR ORA_LITE_GRANTEE(GRANTEE)`,
  USER_TAB_PRIVS: `SELECT * FROM ALL_TAB_PRIVS WHERE GRANTOR=ORA_LITE_USER() OR GRANTEE=ORA_LITE_USER() OR TABLE_SCHEMA=ORA_LITE_USER()`,
  DBA_COL_PRIVS: `SELECT GRANTEE, OWNER, OBJECT TABLE_NAME, COL COLUMN_NAME, GRANTOR, PRIVILEGE, ${yes('DELEGABLE')} GRANTABLE,
    'NO' COMMON, 'NO' INHERITED FROM ORA_LITE_OBJECT_GRANTS WHERE COL<>''`,
  ALL_COL_PRIVS: `SELECT GRANTOR, GRANTEE, OWNER TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, PRIVILEGE, GRANTABLE, COMMON, INHERITED
    FROM DBA_COL_PRIVS WHERE GRANTOR=ORA_LITE_USER() OR OWNER=ORA_LITE_USER() OR ORA_LITE_GRANTEE(GRANTEE)`,
  USER_COL_PRIVS: `SELECT * FROM ALL_COL_PRIVS WHERE GRANTOR=ORA_LITE_USER() OR GRANTEE=ORA_LITE_USER() OR TABLE_SCHEMA=ORA_LITE_USER()`,
  SESSION_ROLES: 'SELECT NAME ROLE FROM ORA_LITE_ROLES WHERE ORA_LITE_ROLE(NAME)',
  SESSION_PRIVS: `SELECT DISTINCT PRIVILEGE FROM ORA_LITE_SYSTEM_GRANTS
    WHERE PRIVILEGE<>'SYSDBA' AND ORA_LITE_GRANTEE(GRANTEE)`,
  ROLE_ROLE_PRIVS: `SELECT GRANTEE ROLE, ROLE GRANTED_ROLE, ${yes('ADMIN')} ADMIN_OPTION, 'NO' COMMON, 'NO' INHERITED
    FROM ORA_LITE_ROLE_GRANTS WHERE GRANTEE IN (SELECT NAME FROM ORA_LITE_ROLES) AND ORA_LITE_ROLE(GRANTEE)`,
  ROLE_SYS_PRIVS: `SELECT GRANTEE ROLE, PRIVILEGE, ADMIN_OPTION, COMMON, INHERITED FROM DBA_SYS_PRIVS WHERE ORA_LITE_ROLE(GRANTEE)`,
  ROLE_TAB_PRIVS: `SELECT GRANTEE ROLE, OWNER, OBJECT TABLE_NAME, NULLIF(COL, '') COLUMN_NAME, PRIVILEGE,
    ${yes('DELEGABLE')} GRANTABLE, 'NO' COMMON, 'NO' INHERITED FROM ORA_LITE_OBJECT_GRANTS WHERE ORA_LITE_ROLE(GRANTEE)`,
  'V$PWFILE_USERS': `SELECT GRANTEE USERNAME, 'TRUE' SYSDBA, 'FALSE' SYSOPER, 'FALSE' SYSASM, 'FALSE' SYSBACKUP,
    'FALSE' SYSDG, 'FALSE' SYSKM, 'NO' COMMON FROM ORA_LITE_SYSTEM_GRANTS WHERE PRIVILEGE='SYSDBA'`
}));

function principal(token) {
  return requireName(token, 1920);
}

function password(token, sql) {
  if (!identifier(token)) fail(988, 'missing or invalid password(s)');
  const secret = token.kind === 'word' ? sql.slice(token.offset - 1, token.offset - 1 + token.value.length) : token.value;
  if (!secret || Buffer.byteLength(secret) > 128 || /[\u0000-\u001f"]/.test(secret)) fail(988, 'missing or invalid password(s)');
  return secret;
}

function is(tokens, ...words) {
  return tokens.length === words.length && words.every((word, index) => keyword(tokens[index], word));
}

function list(tokens, parse) {
  if (!tokens.length) fail(936);
  return splitTopLevel(tokens).map(parse);
}

function names(tokens) {
  return list(tokens, part => {
    if (part.length !== 1) fail(933);
    return principal(part[0]);
  });
}

function position(tokens, word) {
  let depth = 0;
  return tokens.findIndex(token => {
    if (symbol(token, '(')) depth++;
    if (symbol(token, ')')) depth--;
    return depth === 0 && keyword(token, word);
  });
}

function accountOptions(tokens, sql, create) {
  const options = {};
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index++];
    const next = tokens[index++];
    if (keyword(token, 'IDENTIFIED') && keyword(next, 'BY') && options.secret === undefined) {
      options.secret = password(tokens[index++], sql);
      if (keyword(tokens[index], 'REPLACE') && !create) {
        options.old = password(tokens[index + 1], sql);
        index += 2;
      }
    } else if (keyword(token, 'NO') && keyword(next, 'AUTHENTICATION') && options.secret === undefined) {
      options.secret = null;
    } else if (keyword(token, 'PASSWORD') && keyword(next, 'EXPIRE') && options.expired === undefined) {
      options.expired = true;
    } else if (keyword(token, 'ACCOUNT') && options.locked === undefined && (keyword(next, 'LOCK') || keyword(next, 'UNLOCK'))) {
      options.locked = keyword(next, 'LOCK');
    } else if (keyword(token, 'DEFAULT') && keyword(next, 'ROLE') && !create && options.roles === undefined) {
      options.roles = roleChoice(tokens.slice(index));
      break;
    } else if ((keyword(token, 'DEFAULT') || keyword(token, 'TEMPORARY')) && keyword(next, 'TABLESPACE')) {
      const expected = token.value === 'DEFAULT' ? 'USERS' : 'TEMP';
      const space = principal(tokens[index++]);
      if (space !== expected) fail(959, `tablespace '${space}' does not exist`);
    } else if (keyword(token, 'QUOTA') && options.quota === undefined) {
      if (keyword(next, 'UNLIMITED')) options.quota = -1;
      else {
        const units = { K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 };
        const multiplier = keyword(tokens[index], 'ON') ? 1 : units[tokens[index++]?.value];
        if (next?.kind !== 'number' || !/^\d+$/.test(next.value) || !multiplier) fail(922, 'missing or invalid option');
        options.quota = Number(next.value) * multiplier;
        if (!Number.isSafeInteger(options.quota)) fail(922, 'missing or invalid option');
      }
      if (!keyword(tokens[index++], 'ON')) fail(905);
      const space = principal(tokens[index++]);
      if (space !== 'USERS') fail(959, `tablespace '${space}' does not exist`);
    } else fail(922, 'missing or invalid option');
  }
  if (options.secret === null && options.expired) fail(922, 'missing or invalid option');
  if (options.secret === undefined && create) fail(991, 'missing IDENTIFIED keyword');
  return options;
}

function roleChoice(tokens, sql) {
  if (is(tokens, 'NONE')) return { only: [] };
  if (is(tokens, 'ALL')) return { except: [] };
  if (keyword(tokens[0], 'ALL') && keyword(tokens[1], 'EXCEPT')) return { except: names(tokens.slice(2)) };
  if (sql) return { only: list(tokens, part => {
    const name = principal(part[0]);
    if (part.length === 1) return { name };
    if (part.length !== 4 || !keyword(part[1], 'IDENTIFIED') || !keyword(part[2], 'BY')) fail(933);
    return { name, password: password(part[3], sql) };
  }) };
  return { only: names(tokens) };
}

function grantCommand(tokens, revoke) {
  const boundary = position(tokens, revoke ? 'FROM' : 'TO');
  if (boundary < 0) fail(905);
  const on = position(tokens, 'ON');
  const onObject = on > 0 && on < boundary;
  const trailing = tokens.slice(boundary + 1);
  const withOption = position(trailing, 'WITH');
  const cascade = position(trailing, 'CASCADE');
  const optionStart = withOption < 0 ? cascade : withOption;
  const grantees = names(optionStart < 0 ? trailing : trailing.slice(0, optionStart));
  const suffix = optionStart < 0 ? [] : trailing.slice(optionStart);
  const option = !revoke && is(suffix, 'WITH', onObject ? 'GRANT' : 'ADMIN', 'OPTION');
  const cascadeConstraints = revoke && onObject && is(suffix, 'CASCADE', 'CONSTRAINTS');
  if (suffix.length && !option && !cascadeConstraints) fail(933);
  const privileges = list(tokens.slice(1, onObject ? on : boundary), part => {
    if (!onObject) {
      if (part.length === 1 && identifier(part[0])) return { name: part[0].value };
      if (part.every(token => token.kind === 'word')) return { name: part.map(token => token.value).join(' ') };
      fail(990, 'missing or invalid privilege');
    }
    if (is(part, 'ALL') || is(part, 'ALL', 'PRIVILEGES')) return { name: 'ALL' };
    const name = part[0]?.value;
    if (!grantNames.has(name) || !keyword(part[0], name)) fail(990, 'missing or invalid privilege');
    if (part.length === 1) return { name };
    if (!columnPrivileges.has(name) || !symbol(part[1], '(') || !symbol(part.at(-1), ')')) fail(990, 'missing or invalid privilege');
    return { name, columns: names(part.slice(2, -1)) };
  });
  return { grantees, privileges, option, revoke, cascadeConstraints, target: onObject ? tokens.slice(on + 1, boundary) : null };
}

export function securityCommand(tokens, sql) {
  const [verb, kind, name] = tokens;
  if (keyword(verb, 'GRANT') || keyword(verb, 'REVOKE')) return { grant: grantCommand(tokens, keyword(verb, 'REVOKE')) };
  if (keyword(verb, 'SET') && keyword(kind, 'ROLE')) return { setRole: roleChoice(tokens.slice(2), sql) };
  const method = verb?.value;
  const type = kind?.value;
  if (!keyword(verb, method) || !keyword(kind, type) || !['CREATE', 'ALTER', 'DROP'].includes(method)
      || !['USER', 'ROLE'].includes(type)) return null;
  const command = { method, type, name: principal(name) };
  const rest = tokens.slice(3);
  if (type === 'USER' && method !== 'DROP') {
    if (!rest.length && method === 'ALTER') fail(922, 'missing or invalid option');
    return { ...command, ...accountOptions(rest, sql, method === 'CREATE') };
  }
  if (type === 'USER' && is(rest, 'CASCADE')) return { ...command, cascade: true };
  if (type === 'ROLE' && method !== 'DROP') {
    if (is(rest, 'NOT', 'IDENTIFIED')) return { ...command, secret: null };
    if (rest.length === 3 && keyword(rest[0], 'IDENTIFIED') && keyword(rest[1], 'BY')) {
      return { ...command, secret: password(rest[2], sql) };
    }
  }
  if (rest.length || method === 'ALTER') fail(922, 'missing or invalid option');
  return command;
}

export class Security {
  constructor(connection, bootstrap) {
    this.connection = connection;
    connection.exec(definitions);
    this.instance = new InstanceSettings(this);
    const configuration = this.get('SELECT VALUE FROM ORA_LITE_SECURITY WHERE NAME=?', 'bootstrap');
    this.bootstrap = configuration?.VALUE ?? bootstrap;
    if (!configuration) {
      this.atomic(() => {
        this.run('INSERT INTO ORA_LITE_SECURITY VALUES (?,?)', 'bootstrap', bootstrap);
        for (const [name, locked, builtin] of [['SYS', 1, 1], ['SYSTEM', 1, 1], [bootstrap, 0, 0]]) {
          this.run('INSERT INTO ORA_LITE_USERS (NAME,LOCKED,BUILTIN) VALUES (?,?,?)', name, locked, builtin);
        }
        for (const role of ['DBA', 'CONNECT', 'RESOURCE', 'SELECT_CATALOG_ROLE']) {
          this.run('INSERT INTO ORA_LITE_ROLES (NAME,CREATOR,BUILTIN) VALUES (?,?,1)', role, 'SYS');
        }
        for (const privilege of [...systems].filter(name => name !== 'UNLIMITED TABLESPACE')) this.run('INSERT INTO ORA_LITE_SYSTEM_GRANTS VALUES (?,?,1)', 'DBA', privilege);
        for (const privilege of ['CREATE SESSION', 'ALTER SESSION', 'UNLIMITED TABLESPACE', ...ownerPrivileges]) {
          this.run('INSERT INTO ORA_LITE_SYSTEM_GRANTS VALUES (?,?,0)', bootstrap, privilege);
        }
        this.run("INSERT INTO ORA_LITE_SYSTEM_GRANTS VALUES ('CONNECT','CREATE SESSION',0),('RESOURCE','CREATE TABLE',0),('SELECT_CATALOG_ROLE','SELECT ANY DICTIONARY',0),('SYS','SYSDBA',1),('SYSTEM','UNLIMITED TABLESPACE',0)");
        this.run("INSERT INTO ORA_LITE_ROLE_GRANTS VALUES ('SYSTEM','DBA',1,1)");
      });
    }
  }

  atomic(work) {
    this.connection.exec('SAVEPOINT ORA_LITE_SECURITY_TX');
    try {
      const result = work();
      this.connection.exec('RELEASE ORA_LITE_SECURITY_TX');
      return result;
    } catch (error) {
      this.connection.exec('ROLLBACK TO ORA_LITE_SECURITY_TX; RELEASE ORA_LITE_SECURITY_TX');
      throw error;
    }
  }

  run(sql, ...args) { return this.connection.prepare(sql).run(...args); }
  get(sql, ...args) { return this.connection.prepare(sql).get(...args); }
  all(sql, ...args) { return this.connection.prepare(sql).all(...args); }

  configure({ authKey, password: bootstrapPassword, sysPassword, systemPassword }) {
    this.atomic(() => {
      let salt = this.get("SELECT VALUE FROM ORA_LITE_SECURITY WHERE NAME='salt'")?.VALUE;
      if (!salt) {
        salt = randomBytes(16).toString('hex');
        this.run("INSERT INTO ORA_LITE_SECURITY VALUES ('salt',?)", salt);
      }
      this.key = scryptSync(authKey ?? bootstrapPassword, Buffer.from(salt, 'hex'), 32);
      const validation = this.get("SELECT VALUE FROM ORA_LITE_SECURITY WHERE NAME='keycheck'");
      if (validation) {
        try {
          if (this.decrypt('keycheck', validation.VALUE) !== salt) throw new Error('Invalid key verification value');
        } catch {
          throw new Error('The configured authentication key does not match this database file');
        }
      } else this.run("INSERT INTO ORA_LITE_SECURITY VALUES ('keycheck',?)", this.encrypt('keycheck', salt));
      for (const [name, secret] of [[this.bootstrap, validation ? undefined : bootstrapPassword], ['SYS', sysPassword], ['SYSTEM', systemPassword]]) {
        if (secret !== undefined) this.run('UPDATE ORA_LITE_USERS SET SECRET=?, LOCKED=0, LOCK_DATE=NULL WHERE NAME=? AND SECRET IS NULL AND (BUILTIN=1 OR NAME=?)',
          this.encrypt('user:' + name, secret), name, this.bootstrap);
      }
    });
  }

  encrypt(name, value) {
    this.key ??= randomBytes(32);
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, nonce);
    cipher.setAAD(Buffer.from(name));
    return Buffer.concat([nonce, cipher.update(value, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64');
  }

  decrypt(name, value) {
    const bytes = Buffer.from(value, 'base64');
    const cipher = createDecipheriv('aes-256-gcm', this.key, bytes.subarray(0, 12));
    cipher.setAAD(Buffer.from(name));
    cipher.setAuthTag(bytes.subarray(-16));
    return Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]).toString('utf8');
  }

  account(name) { return this.get('SELECT * FROM ORA_LITE_USERS WHERE NAME=?', name); }
  role(name) { return this.get('SELECT * FROM ORA_LITE_ROLES WHERE NAME=?', name); }
  credentials(name) {
    // TTC preserves the supplied login spelling. Oracle folds an unquoted name.
    const account = name.startsWith('"') && name.endsWith('"')
      ? this.account(name.slice(1, -1)) : this.account(name) ?? this.account(name.toUpperCase());
    if (!account?.SECRET) return null;
    return { name: account.NAME, password: this.decrypt('user:' + account.NAME, account.SECRET) };
  }

  logon(name, sysdba) {
    const account = this.account(name);
    if (!account) fail(1017);
    if (account.LOCKED && !(name === 'SYS' && sysdba)) fail(28000);
    if (name === 'SYS' && !sysdba) fail(28009);
    if (sysdba) {
      if (!this.get("SELECT 1 FROM ORA_LITE_SYSTEM_GRANTS WHERE GRANTEE=? AND PRIVILEGE='SYSDBA'", name)) fail(1017);
      return { user: 'SYS', authenticatedUser: name, sysdba: true };
    }
    const { system } = this.context(name);
    if (!system.has('CREATE SESSION')) fail(1045, `user ${name} lacks CREATE SESSION privilege; logon denied`);
    if (this.instance.restricted && !system.has('RESTRICTED SESSION')) fail(1035);
    if (account.EXPIRED) fail(28001, 'the password has expired');
    return { user: name, authenticatedUser: name, sysdba: false };
  }

  physical(owner, name) {
    const encoded = prefix + encodeName(owner) + '_' + encodeName(name);
    if (owner !== this.bootstrap) return encoded;
    // Older files used the original spelling in the bootstrap schema. Prefer
    // exact matches so both those objects and encoded neighbors remain usable.
    const existing = this.all("SELECT name FROM main.sqlite_schema WHERE type IN ('table','view','index') AND (name=? COLLATE NOCASE OR name=?)",
      name, encoded).map(row => row.name);
    if (existing.includes(encoded)) return encoded;
    if (existing.includes(name)) return name;
    return name === name.toUpperCase() && !existing.length ? name : encoded;
  }

  object(physical) {
    if (!physical.startsWith(prefix)) return { owner: this.bootstrap, name: physical };
    const [owner, name] = physical.slice(prefix.length).split('_');
    return { owner: decodeName(owner), name: decodeName(name) };
  }

  directRoles(user) {
    return this.all("SELECT * FROM ORA_LITE_ROLE_GRANTS WHERE GRANTEE=? ORDER BY ROLE", user);
  }

  roleGraph(selected, grants) {
    const roles = new Set(selected);
    for (const role of roles) {
      for (const grant of grants) if (grant.GRANTEE === role) roles.add(grant.ROLE);
    }
    return roles;
  }

  context(user, enabled, sysdba = false) {
    const grants = this.all('SELECT * FROM ORA_LITE_ROLE_GRANTS');
    const existingRoles = new Map(this.all('SELECT NAME,SECRET FROM ORA_LITE_ROLES').map(row => [row.NAME, row]));
    const selected = enabled ?? grants.filter(row => row.GRANTEE === user && row.ENABLED && !existingRoles.get(row.ROLE)?.SECRET).map(row => row.ROLE);
    const direct = new Set(grants.filter(row => row.GRANTEE === user).map(row => row.ROLE));
    const roles = this.roleGraph([...selected.filter(role => direct.has(role)), ...grants.filter(row => row.GRANTEE === 'PUBLIC').map(row => row.ROLE)], grants);
    const grantees = new Set([user, 'PUBLIC', ...roles]);
    const systemRows = this.all('SELECT * FROM ORA_LITE_SYSTEM_GRANTS').filter(row => grantees.has(row.GRANTEE));
    const system = new Set(sysdba ? systems : systemRows.filter(row => row.PRIVILEGE !== 'SYSDBA').map(row => row.PRIVILEGE));
    const objectRows = this.all('SELECT * FROM ORA_LITE_OBJECT_GRANTS').filter(row => grantees.has(row.GRANTEE));
    return { user, roles, grantees, system, systemRows, objectRows, sysdba };
  }

  allowed(context, owner, name, privilege, column = '', direct = false, allowRead = true) {
    if (context.sysdba || context.user === owner) return true;
    const alternatives = privilege === 'SELECT' && allowRead ? ['SELECT', 'READ'] : [privilege];
    if (owner !== 'SYS' && alternatives.some(value => context.system.has(value + ' ANY TABLE'))) {
      if (!direct || context.systemRows.some(row => row.GRANTEE === context.user && alternatives.some(value => row.PRIVILEGE === value + ' ANY TABLE'))) return true;
    }
    return context.objectRows.some(row => (!direct || row.GRANTEE === context.user || row.GRANTEE === 'PUBLIC')
      && row.OWNER === owner && row.OBJECT === name && alternatives.includes(row.PRIVILEGE)
      && (!row.COL || column === '*' || row.COL === column));
  }

  chooseRoles(user, choice, enable = false) {
    const allowed = new Map(this.directRoles(user).map(row => [row.ROLE, this.role(row.ROLE)]));
    const choices = choice.only ?? choice.except;
    const selected = choices.map(item => typeof item === 'string' ? { name: item } : item);
    for (const { name, password: secret } of selected) {
      if (!allowed.has(name)) fail(1924, `role '${name}' not granted or does not exist`);
      const protectedRole = allowed.get(name).SECRET;
      if (enable && choice.only && protectedRole && (secret === undefined || this.decrypt('role:' + name, protectedRole) !== secret)) {
        fail(1979, `missing or invalid password for role '${name}'`);
      }
    }
    return choice.only ? selected.map(item => item.name) : [...allowed.keys()].filter(
      role => !choice.except.includes(role) && (!enable || !allowed.get(role).SECRET));
  }

  checkQuota(owner, physical) {
    if (owner === 'SYS' || this.get("SELECT 1 FROM ORA_LITE_SYSTEM_GRANTS WHERE GRANTEE=? AND PRIVILEGE='UNLIMITED TABLESPACE'", owner)) return;
    const quota = this.account(owner).QUOTA;
    if (quota === 0) fail(1950, "no privileges on tablespace 'USERS'");
    if (quota > 0 && !this.get(`SELECT 1 FROM ${quoteName(physical)} LIMIT 1`)
        && this.usedBytes(owner) + 65536 > quota) fail(1536, "space quota exceeded for tablespace 'USERS'");
  }

  usedBytes(owner) {
    // SQLite allocates storage as rows are inserted. The root pages are an
    // approximation of Oracle's tablespace allocation for finite quotas.
    const rows = this.all("SELECT name FROM main.sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'")
      .filter(row => !securityTables.has(row.name));
    return rows.filter(row => this.object(row.name).owner === owner).reduce((size, { name }) => {
      const data = this.get(`SELECT 1 FROM ${quoteName(name)} LIMIT 1`);
      return size + (data ? 65536 : 0);
    }, 0);
  }

  execute(command, session) {
    const context = session.permissions;
    if (command.setRole) {
      session.enabledRoles = this.chooseRoles(session.user, command.setRole, true);
      return;
    }
    this.atomic(() => {
      if (command.grant) {
        this.grant(command.grant, session);
        if (command.grant.target) session.refreshSynonymViews();
      } else if (command.type === 'ROLE') this.changeRole(command, context);
      else this.changeUser(command, session);
    });
  }

  require(context, privilege) {
    if (!context.system.has(privilege)) fail(1031);
  }

  changeUser(command, session) {
    const { method, name, secret, locked, roles, old, quota, expired } = command;
    const context = session.permissions;
    if (method !== 'ALTER' || name !== session.user || secret === undefined || secret === null || locked !== undefined || roles || quota !== undefined || expired) {
      this.require(context, method + ' USER');
    }
    const account = this.account(name);
    if (method === 'CREATE') {
      if (account || name === 'PUBLIC' || this.role(name)) fail(1920, `user name '${name}' conflicts with another user or role name`);
      this.run(`INSERT INTO ORA_LITE_USERS (NAME,SECRET,LOCKED,QUOTA,EXPIRED,LOCK_DATE,EXPIRY_DATE)
        VALUES (?,?,?,?,?, CASE WHEN ? THEN CURRENT_TIMESTAMP END, CASE WHEN ? THEN CURRENT_TIMESTAMP END)`,
        name, secret === null ? null : this.encrypt('user:' + name, secret), Number(Boolean(locked)), quota ?? 0,
        Number(Boolean(expired)), Number(Boolean(locked)), Number(Boolean(expired)));
      return;
    }
    if (!account) fail(1918, `user '${name}' does not exist`);
    if (method === 'DROP') {
      if (account.BUILTIN) fail(28014, 'cannot drop administrative user or role');
      if (name === session.authenticatedUser) fail(1940, 'cannot drop a user that is currently connected');
      session.dropSchema(name, command.cascade);
      const chains = this.all('SELECT DISTINCT OWNER,OBJECT,PRIVILEGE FROM ORA_LITE_OBJECT_GRANTS WHERE GRANTEE=? OR GRANTOR=?', name, name);
      this.removeGrantee(name);
      this.run('DELETE FROM ORA_LITE_OBJECT_GRANTS WHERE OWNER=? OR GRANTOR=?', name, name);
      for (const chain of chains) this.pruneGrants(chain.OWNER, chain.OBJECT, chain.PRIVILEGE);
      this.run('DELETE FROM ORA_LITE_USERS WHERE NAME=?', name);
      return;
    }
    if (name === 'SYS' && !context.sysdba) fail(1031);
    if (old !== undefined) {
      const expected = Buffer.from(account.SECRET ? this.decrypt('user:' + name, account.SECRET) : '');
      const supplied = Buffer.from(old);
      if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) fail(28008, 'invalid old password');
    }
    if (secret === null && account.BUILTIN) fail(1031);
    if (secret !== undefined) this.run('UPDATE ORA_LITE_USERS SET SECRET=?, EXPIRED=0, EXPIRY_DATE=NULL WHERE NAME=?',
      secret === null ? null : this.encrypt('user:' + name, secret), name);
    if (locked !== undefined) this.run('UPDATE ORA_LITE_USERS SET LOCKED=?, LOCK_DATE=CASE WHEN ? THEN CURRENT_TIMESTAMP END WHERE NAME=?',
      Number(locked), Number(locked), name);
    if (expired) this.run('UPDATE ORA_LITE_USERS SET EXPIRED=1, EXPIRY_DATE=CURRENT_TIMESTAMP WHERE NAME=?', name);
    if (quota !== undefined) this.run('UPDATE ORA_LITE_USERS SET QUOTA=? WHERE NAME=?', quota, name);
    if (roles) {
      const enabled = new Set(this.chooseRoles(name, roles));
      for (const row of this.directRoles(name)) this.run('UPDATE ORA_LITE_ROLE_GRANTS SET ENABLED=? WHERE GRANTEE=? AND ROLE=?',
        Number(enabled.has(row.ROLE)), name, row.ROLE);
    }
  }

  removeGrantee(name) {
    this.run('DELETE FROM ORA_LITE_ROLE_GRANTS WHERE GRANTEE=? OR ROLE=?', name, name);
    this.run('DELETE FROM ORA_LITE_SYSTEM_GRANTS WHERE GRANTEE=?', name);
    this.run('DELETE FROM ORA_LITE_OBJECT_GRANTS WHERE GRANTEE=?', name);
  }

  changeRole({ method, name, secret }, context) {
    const role = this.role(name);
    if (method === 'CREATE') {
      this.require(context, 'CREATE ROLE');
      if (role || this.account(name) || name === 'PUBLIC') fail(1921, `role name '${name}' conflicts with another user or role name`);
      this.run('INSERT INTO ORA_LITE_ROLES (NAME,CREATOR,SECRET) VALUES (?,?,?)', name, context.user,
        secret ? this.encrypt('role:' + name, secret) : null);
      this.run('INSERT INTO ORA_LITE_ROLE_GRANTS VALUES (?,?,1,?)', context.user, name, Number(!secret));
      return;
    }
    if (!role) fail(1919, `role '${name}' does not exist`);
    if (!context.system.has(method + ' ANY ROLE') &&
        !this.directRoles(context.user).some(row => row.ROLE === name && row.ADMIN)) fail(1031);
    if (role.BUILTIN) fail(28014, 'cannot drop administrative user or role');
    if (method === 'ALTER') {
      if (secret && this.get('SELECT 1 FROM ORA_LITE_ROLE_GRANTS WHERE ROLE=? AND GRANTEE IN (SELECT NAME FROM ORA_LITE_ROLES)', name)) {
        fail(1977, 'role cannot be altered as it is assigned to another role');
      }
      this.run('UPDATE ORA_LITE_ROLES SET SECRET=? WHERE NAME=?', secret ? this.encrypt('role:' + name, secret) : null, name);
      return;
    }
    this.removeGrantee(name);
    this.run('DELETE FROM ORA_LITE_ROLES WHERE NAME=?', name);
  }

  grant(command, session) {
    const { grantees, privileges, option, revoke, target } = command;
    for (const grantee of grantees) {
      if (!(grantee === 'PUBLIC' || this.account(grantee) || this.role(grantee))) fail(1917, `user or role '${grantee}' does not exist`);
      if (option && grantee === 'PUBLIC') fail(1931, 'cannot grant privileges to a role with the GRANT OPTION');
    }
    if (target) return this.objectGrant(command, session);
    const context = session.permissions;
    for (const { name } of privileges) {
      const role = this.role(name);
      const system = systems.has(name) || name === 'SYSDBA';
      if (!role && !system) {
        if (name.includes(' ') || name === 'ALL') fail(990, 'missing or invalid privilege');
        fail(1919, `role '${name}' does not exist`);
      }
      if (role && !context.system.has('GRANT ANY ROLE') && !this.directRoles(context.user).some(row => row.ROLE === name && row.ADMIN)) fail(1031);
      if (system && name !== 'SYSDBA' && !context.system.has('GRANT ANY PRIVILEGE')
        && !context.systemRows.some(row => row.GRANTEE === context.user && row.PRIVILEGE === name && row.ADMIN)) fail(1031);
      if (name === 'SYSDBA' && !context.sysdba) fail(1031);
      for (const grantee of grantees) {
        if (name === 'SYSDBA' && !this.account(grantee)) fail(1931, 'cannot grant SYSDBA to a role');
        if (role?.SECRET && (this.role(grantee) || grantee === 'PUBLIC')) fail(1977, 'role cannot be granted to another role');
        if (name === 'SYSDBA' && grantee === 'SYS' && revoke) fail(1031);
        if (name === 'UNLIMITED TABLESPACE' && this.role(grantee)) fail(1931, 'cannot grant UNLIMITED TABLESPACE to a role');
        if (grantee === context.user && !revoke) fail(1749, 'you may not GRANT/REVOKE privileges to/from yourself');
        if (role) {
          if (!revoke) {
            if (this.roleGraph([name], this.all('SELECT * FROM ORA_LITE_ROLE_GRANTS')).has(grantee)) fail(1934, 'circular role grant detected');
            this.run(`INSERT INTO ORA_LITE_ROLE_GRANTS (GRANTEE,ROLE,ADMIN,ENABLED) VALUES (?,?,?,?)
              ON CONFLICT(GRANTEE,ROLE) DO UPDATE SET ADMIN=MAX(ADMIN,excluded.ADMIN)`, grantee, name, Number(option), Number(!role.SECRET));
          } else if (!this.run('DELETE FROM ORA_LITE_ROLE_GRANTS WHERE GRANTEE=? AND ROLE=?', grantee, name).changes) {
            fail(1951, `ROLE '${name}' not granted to '${grantee}'`);
          }
        } else if (!revoke) {
          this.run(`INSERT INTO ORA_LITE_SYSTEM_GRANTS VALUES (?,?,?)
            ON CONFLICT(GRANTEE,PRIVILEGE) DO UPDATE SET ADMIN=MAX(ADMIN,excluded.ADMIN)`, grantee, name, Number(option));
        } else if (!this.run('DELETE FROM ORA_LITE_SYSTEM_GRANTS WHERE GRANTEE=? AND PRIVILEGE=?', grantee, name).changes) {
          fail(1952, 'system privileges not granted to user or role');
        }
      }
    }
  }

  objectGrant({ grantees, privileges, option, revoke, cascadeConstraints, target }, session) {
    const object = session.resolve(target, 0, { dictionary: true, follow: true, sequences: true, programs: true });
    if (object.end !== target.length) fail(933);
    const relation = object;
    const program = ['procedure', 'function', 'package'].includes(relation.type);
    if (!relation) fail(942);
    const { owner, logical: name } = object;
    const context = session.permissions;
    const onBehalf = owner !== context.user && context.system.has('GRANT ANY OBJECT PRIVILEGE') && owner !== 'SYS';
    const grantor = onBehalf ? owner : context.user;
    const columns = program || relation.type === 'sequence' ? [] :
      this.all('SELECT name FROM pragma_table_info(?)', object.unquoted).map(row => row.name);
    const permitted = object.catalog ? ['SELECT', 'READ']
      : program ? ['EXECUTE'] : relation.type === 'sequence' ? ['SELECT', 'ALTER']
        : relation.type === 'view' ? ['SELECT', 'READ', 'INSERT', 'UPDATE', 'DELETE'] : [...objects];
    const grantable = context.objectRows.filter(row => row.OWNER === owner && row.OBJECT === name &&
      row.GRANTEE === grantor && row.DELEGABLE);
    const expanded = privileges.flatMap(entry => {
      if (entry.name !== 'ALL') return [entry];
      if (owner === grantor) return permitted.map(value => ({ name: value }));
      if (revoke) return this.all(`SELECT DISTINCT PRIVILEGE name FROM ORA_LITE_OBJECT_GRANTS
        WHERE OWNER=? AND OBJECT=? AND GRANTOR=?`, owner, name, grantor);
      const wholeObject = new Set(grantable.filter(row => !row.COL).map(row => row.PRIVILEGE));
      return grantable.filter(row => !row.COL || !wholeObject.has(row.PRIVILEGE)).map(
        row => ({ name: row.PRIVILEGE, columns: row.COL ? [row.COL] : undefined }));
    });
    if (!expanded.length) fail(revoke ? 1927 : 1031, revoke ? 'cannot REVOKE privileges you did not grant' : undefined);
    for (const entry of expanded) {
      const privilege = entry.name;
      if (!permitted.includes(privilege)) fail(990, 'missing or invalid privilege');
      for (const column of entry.columns ?? ['']) {
        if (column && !columns.includes(column)) fail(904);
        if (owner !== grantor && !grantable.some(row => row.PRIVILEGE === privilege && (!row.COL || row.COL === column))) {
          if (!revoke) fail(1031);
        }
        if (relation.type === 'view' && !object.catalog && !revoke && owner === grantor) session.checkViewGrant(object.unquoted, owner);
        for (const grantee of grantees) {
          if (option && this.role(grantee)) fail(1931, 'cannot grant privileges to a role with the GRANT OPTION');
          if (grantee === grantor) fail(1749, 'you may not GRANT/REVOKE privileges to/from yourself');
          if (!revoke) {
            this.run(`INSERT INTO ORA_LITE_OBJECT_GRANTS VALUES (?,?,?,?,?,?,?)
              ON CONFLICT(OWNER,OBJECT,PRIVILEGE,COL,GRANTOR,GRANTEE) DO UPDATE SET DELEGABLE=MAX(DELEGABLE,excluded.DELEGABLE)`,
            owner, name, privilege, column, grantor, grantee, Number(option));
          } else {
            if (privilege === 'REFERENCES' && session.referencesBy(object.unquoted, grantee)) {
              if (!cascadeConstraints) fail(1981, 'CASCADE CONSTRAINTS must be specified to perform this revoke');
              session.removeReferences(object.unquoted, owner => owner === grantee);
            }
            const removed = this.run(`DELETE FROM ORA_LITE_OBJECT_GRANTS
              WHERE OWNER=? AND OBJECT=? AND PRIVILEGE=? AND (COL=? OR ?='') AND GRANTOR=? AND GRANTEE=?`,
            owner, name, privilege, column, column, grantor, grantee);
            if (!removed.changes && !privileges.some(value => value.name === 'ALL')) fail(1927, 'cannot REVOKE privileges you did not grant');
            this.pruneGrants(owner, name, privilege);
          }
        }
      }
    }
  }

  pruneGrants(owner, name, privilege) {
    const rows = this.all('SELECT rowid,* FROM ORA_LITE_OBJECT_GRANTS WHERE OWNER=? AND OBJECT=? AND PRIVILEGE=?', owner, name, privilege);
    const valid = new Set();
    let changed;
    do {
      changed = false;
      for (const row of rows) {
        if (valid.has(row)) continue;
        if (row.GRANTOR === owner || [...valid].some(parent => parent.GRANTEE === row.GRANTOR && parent.DELEGABLE && (!parent.COL || parent.COL === row.COL))) {
          valid.add(row);
          changed = true;
        }
      }
    } while (changed);
    for (const row of rows) if (!valid.has(row)) this.run('DELETE FROM ORA_LITE_OBJECT_GRANTS WHERE rowid=?', row.rowid);
  }
}
