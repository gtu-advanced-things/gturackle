const messages = new Map([
  [1, 'unique constraint violated'],
  [900, 'invalid SQL statement'],
  [902, 'invalid datatype'],
  [904, 'invalid identifier'],
  [905, 'missing keyword'],
  [907, 'missing right parenthesis'],
  [909, 'invalid number of arguments'],
  [911, 'invalid character'],
  [913, 'too many values'],
  [918, 'column ambiguously defined'],
  [923, 'FROM keyword not found where expected'],
  [926, 'missing VALUES keyword'],
  [933, 'SQL command not properly ended'],
  [936, 'missing expression'],
  [937, 'not a single-group group function'],
  [942, 'table or view does not exist'],
  [947, 'not enough values'],
  [955, 'name is already used by an existing object'],
  [957, 'duplicate column name'],
  [979, 'not a GROUP BY expression'],
  [1001, 'invalid cursor'],
  [1008, 'not all variables bound'],
  [1017, 'invalid username/password; logon denied'],
  [1045, 'user lacks CREATE SESSION privilege; logon denied'],
  [28009, 'connection as SYS should be as SYSDBA or SYSOPER'],
  [28000, 'the account is locked'],
  [1031, 'insufficient privileges'],
  [1086, 'savepoint never established in this session or is invalid'],
  [1400, 'cannot insert NULL'],
  [1403, 'no data found'],
  [1407, 'cannot update to NULL'],
  [1426, 'numeric overflow'],
  [1427, 'single-row subquery returns more than one row'],
  [1438, 'value larger than specified precision allowed for this column'],
  [1440, 'column to be modified must be empty to decrease precision or scale'],
  [1476, 'divisor is equal to zero'],
  [1722, 'invalid number'],
  [1740, 'missing double quote in identifier'],
  [1747, 'invalid user.table.column, table.column, or column specification'],
  [1756, 'quoted string not properly terminated'],
  [1789, 'query block has incorrect number of result columns'],
  [1790, 'expression must have same datatype as corresponding expression'],
  [1800, 'a literal datetime value is invalid'],
  [1861, 'literal does not match format string'],
  [2099, 'internal database error'],
  [2289, 'sequence does not exist'],
  [2290, 'check constraint violated'],
  [2291, 'integrity constraint violated - parent key not found'],
  [2292, 'integrity constraint violated - child record found'],
  [2266, 'unique/primary keys in table referenced by enabled foreign keys'],
  [2449, 'unique/primary keys in table referenced by foreign keys'],
  [1013, 'user requested cancel of current operation'],
  [6502, 'PL/SQL: numeric or value error'],
  [6550, 'PL/SQL compilation error'],
  [6576, 'not a valid function or procedure name'],
  [12899, 'value too large for column']
]);

export class OracleError extends Error {
  constructor(number, detail = messages.get(number), offset = 0) {
    super(`ORA-${String(number).padStart(5, '0')}: ${detail ?? 'database error'}`);
    this.name = 'OracleError';
    this.number = number;
    this.offset = offset;
  }
}

export function fail(number, detail, offset) {
  throw new OracleError(number, detail, offset);
}
