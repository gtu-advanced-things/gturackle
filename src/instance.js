import { fail } from './errors.js';
import { identifier, keyword, symbol } from './sql.js';

const defaultOpenCursors = 300;
const settingKey = 'instance.open_cursors';
const parameterName = token => identifier(token) && token.value.toUpperCase() === 'OPEN_CURSORS';

export const instanceCatalog = new Map([
  ['V$PARAMETER', 'ORA_LITE_INSTANCE_PARAMETER'],
  ['V$SYSTEM_PARAMETER', 'ORA_LITE_INSTANCE_SYSTEM_PARAMETER'],
  ['V$INSTANCE', 'ORA_LITE_INSTANCE_INFO']
]);

export const instanceViews = `
  CREATE VIEW ORA_LITE_INSTANCE_SYSTEM_PARAMETER AS
    SELECT 1 NUM, 'open_cursors' NAME, 3 TYPE,
      CAST(ORA_LITE_OPEN_CURSORS() AS VARCHAR(10)) VALUE,
      CAST(ORA_LITE_OPEN_CURSORS() AS VARCHAR(10)) DISPLAY_VALUE,
      '300' DEFAULT_VALUE, CASE WHEN ORA_LITE_DEFAULT_CURSORS() THEN 'TRUE' ELSE 'FALSE' END ISDEFAULT,
      'FALSE' ISSES_MODIFIABLE, 'IMMEDIATE' ISSYS_MODIFIABLE, 'TRUE' ISPDB_MODIFIABLE,
      'maximum number of open cursors per session' DESCRIPTION;
  CREATE VIEW ORA_LITE_INSTANCE_PARAMETER AS SELECT * FROM ORA_LITE_INSTANCE_SYSTEM_PARAMETER;
  CREATE VIEW ORA_LITE_INSTANCE_INFO AS
    SELECT 'orcl' INSTANCE_NAME, 'OPEN' STATUS, 'ACTIVE' DATABASE_STATUS, ORA_LITE_LOGINS() LOGINS;
`;

export function systemCommand(tokens) {
  const [, , verb, parameter, ...remaining] = tokens;
  if (keyword(verb, 'ENABLE') || keyword(verb, 'DISABLE')) {
    if (!keyword(parameter, 'RESTRICTED') || !keyword(remaining[0], 'SESSION') || remaining.length !== 1) fail(933);
    return { action: 'logons', restricted: keyword(verb, 'ENABLE') };
  }
  if (keyword(verb, 'CHECKPOINT')) {
    if (remaining.length || parameter && !['LOCAL', 'GLOBAL'].some(option => keyword(parameter, option))) fail(933);
    return { action: 'checkpoint' };
  }
  const reset = keyword(verb, 'RESET');
  if (!reset && !keyword(verb, 'SET')) fail(2065);
  if (!parameterName(parameter)) fail(reset ? 922 : 2065);
  let value = null;
  let index = 0;
  if (!reset) {
    if (!symbol(remaining[index++], '=')) fail(927);
    const token = remaining[index++];
    const digits = token?.value.trim();
    if (!['number', 'string'].includes(token?.kind) || !/^\d+$/.test(digits)) fail(2017);
    const parsed = BigInt(digits);
    if (parsed > 65535n) fail(68, `invalid value ${digits} for parameter open_cursors, must be between 0 and 65535`);
    value = Number(parsed);
  }
  if (!reset && keyword(remaining[index], 'COMMENT')) {
    if (!symbol(remaining[index + 1], '=') || remaining[index + 2]?.kind !== 'string') fail(922);
    index += 3;
  }
  let scope = reset ? 'SPFILE' : 'BOTH';
  if (keyword(remaining[index], 'SCOPE')) {
    const option = remaining[index + 2];
    if (!symbol(remaining[index + 1], '=') || !['MEMORY', 'SPFILE', 'BOTH'].some(choice => keyword(option, choice))) fail(922);
    scope = option.value;
    index += 3;
  }
  if (keyword(remaining[index], 'SID')) {
    if (!symbol(remaining[index + 1], '=') || remaining[index + 2]?.kind !== 'string') fail(922);
    if (remaining[index + 2].value !== '*') fail(2065);
    index += 3;
  }
  if (index !== remaining.length) fail(922);
  return { action: 'cursors', value, scope };
}

export class InstanceSettings {
  constructor(security) {
    this.security = security;
    const stored = security.get('SELECT VALUE FROM ORA_LITE_SECURITY WHERE NAME=?', settingKey);
    this.storedLimit = stored ? Number(stored.VALUE) : null;
    this.memoryLimit = this.storedLimit;
    this.restricted = false;
    this.pending = false;
  }

  get openCursors() { return this.memoryLimit ?? defaultOpenCursors; }

  setCursorLimit(value, scope) {
    if (value === null && scope === 'SPFILE' && this.storedLimit === null) fail(32010);
    if (scope !== 'MEMORY') {
      this.storedLimit = value;
      this.pending = true;
    }
    if (scope !== 'SPFILE') this.memoryLimit = value;
    this.flush();
  }

  flush() {
    if (!this.pending || this.security.connection.isTransaction) return;
    if (this.storedLimit === null) this.security.run('DELETE FROM ORA_LITE_SECURITY WHERE NAME=?', settingKey);
    else this.security.run('INSERT OR REPLACE INTO ORA_LITE_SECURITY VALUES (?,?)', settingKey, String(this.storedLimit));
    this.pending = false;
  }
}
