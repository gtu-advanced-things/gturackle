import assert from 'node:assert/strict';
import test from 'node:test';
import { Database } from '../src/database.js';
import { OracleError } from '../src/errors.js';

const oracleCode = number => error => error instanceof OracleError && error.number === number;
function sessionFor(t) {
  const database = new Database(':memory:', { now: () => new Date('2025-03-01T10:00:00.000Z') });
  t.after(() => database.close());
  return database.openSession({ user: 'APP', service: 'ORCLPDB1', id: 1 });
}

test('Oracle arithmetic, concatenation, padded literal comparisons and decimal ties', t => {
  const session = sessionFor(t);
  const result = session.execute(`SELECT 1+2||3 AS a, ('x'||NULL)||'y' AS b,
    ROUND(1.005,2) AS c, ROUND(-1.005,2) AS d, TRUNC(149,-2) AS e FROM dual
    WHERE 'v'='v ' AND '2.5'=2.5`);
  assert.deepEqual(result.rows, [['33', 'xy', 1.01, -1.01, 100n]]);
  assert.throws(() => session.execute("SELECT 'bad'+1 FROM dual"), oracleCode(1722));
  assert.throws(() => session.execute("SELECT '2024-02-29 00:00:00'+1 FROM dual"), oracleCode(1722));
  assert.deepEqual(session.execute("SELECT 1 FROM dual WHERE 'a' LIKE 'A'").rows, []);
});

test('date expressions preserve datetime types independently of the NLS display mask', t => {
  const session = sessionFor(t);
  session.execute("ALTER SESSION SET NLS_DATE_FORMAT = 'DD-MON-YYYY'");
  const { rows, columns } = session.execute(`SELECT ADD_MONTHS(DATE '2024-02-29',1) AS leap,
    DATE '2024-02-29'+0.5 AS noon, TO_CHAR(DATE '2024-02-29') AS display,
    '2024-02-29 00:00:00' AS literal FROM dual`);
  assert.deepEqual(rows, [['2024-03-31 00:00:00', '2024-02-29 12:00:00', '29-FEB-2024', '2024-02-29 00:00:00']]);
  assert.deepEqual(columns.map(column => column.type), [12, 12, 1, 96]);
  assert.throws(() => session.execute("SELECT TO_DATE('2023-02-29','YYYY-MM-DD') FROM dual"), oracleCode(1839));
});

test('nested row limiting, ROWNUM before ordering, and LEVEL root semantics', t => {
  const session = sessionFor(t);
  assert.deepEqual(session.execute(`SELECT n FROM
    (SELECT LEVEL AS n FROM dual CONNECT BY LEVEL <= :1 ORDER BY n DESC FETCH FIRST 2 ROWS ONLY)
    WHERE ROWNUM < :2 ORDER BY n`, [5, 3]).rows, [[4n], [5n]]);
  assert.deepEqual(session.execute('SELECT LEVEL FROM dual CONNECT BY LEVEL <= NULL').rows, [[1n]]);
  assert.deepEqual(session.execute(`SELECT LEVEL AS n FROM dual CONNECT BY LEVEL <= 5
    ORDER BY n FETCH FIRST 25 PERCENT ROWS ONLY`).rows, [[1n], [2n]]);
  assert.deepEqual(session.execute('SELECT 1 FROM dual WHERE ROWNUM > 1').rows, []);
});

test('compound query multiplicities and Oracle parse checks', t => {
  const session = sessionFor(t);
  const a = 'SELECT 2 AS n FROM dual UNION ALL SELECT 2 FROM dual UNION ALL SELECT NULL FROM dual';
  assert.deepEqual(session.execute(a + ' MINUS ALL SELECT 2 FROM dual ORDER BY 1').rows, [[2n], [null]]);
  assert.deepEqual(session.execute(a + ' INTERSECT ALL SELECT NULL FROM dual').rows, [[null]]);
  assert.throws(() => session.execute('SELECT 1 FROM dual UNION SELECT 1,2 FROM dual'), oracleCode(1789));
  assert.throws(() => session.execute("SELECT 1 FROM dual UNION SELECT '2' FROM dual"), oracleCode(1790));
  assert.throws(() => session.execute('SELECT (SELECT 1) FROM dual'), oracleCode(923));
  assert.throws(() => session.execute('SELECT * FROM dual AS d'), oracleCode(933));
});

test('DDL defaults, character units and atomic multi-column ALTER', t => {
  const session = sessionFor(t);
  session.execute(`CREATE TABLE "Example" (id NUMBER PRIMARY KEY, "Case" CHAR(4 CHAR) DEFAULT 'é',
    label VARCHAR2(2 CHAR) DEFAULT 'éé', created DATE DEFAULT DATE '2024-02-29', qty NUMBER DEFAULT -3)`);
  session.execute('INSERT INTO "Example"(id,label,qty) VALUES (1,DEFAULT,DEFAULT)');
  assert.deepEqual(session.execute('SELECT "Case",label,created,qty FROM "Example"').rows,
    [['é   ', 'éé', '2024-02-29 00:00:00', -3n]]);
  assert.throws(() => session.execute('SELECT "case" FROM "Example"'), oracleCode(904));
  assert.throws(() => session.execute('DELETE FROM example'), oracleCode(942));
  assert.throws(() => session.execute('ALTER TABLE "Example" ADD (added NUMBER, qty NUMBER)'), oracleCode(957));
  assert.throws(() => session.execute('SELECT added FROM "Example"'), oracleCode(904));
  session.execute('ALTER TABLE "Example" ADD (extra NUMBER DEFAULT 5, note VARCHAR2(9))');
  session.execute('ALTER TABLE "Example" RENAME COLUMN extra TO renamed');
  assert.deepEqual(session.execute('SELECT renamed,note FROM "Example"').rows, [[5n, null]]);
});

test('view replacement, Oracle dictionary index columns, and foreign-key DDL', t => {
  const session = sessionFor(t);
  session.execute('CREATE TABLE parent (id NUMBER PRIMARY KEY, n NUMBER)');
  session.execute('CREATE TABLE child (id NUMBER REFERENCES parent(id))');
  assert.throws(() => session.execute('CREATE TABLE wrong (id NUMBER REFERENCES parent(n))'), oracleCode(2270));
  assert.throws(() => session.execute('TRUNCATE TABLE parent'), oracleCode(2266));
  assert.throws(() => session.execute('DROP TABLE parent'), oracleCode(2449));
  session.execute('CREATE INDEX parent_n_idx ON parent(n)');
  assert.deepEqual(session.execute("SELECT column_name, column_position FROM user_ind_columns WHERE index_name='PARENT_N_IDX'").rows,
    [['N', 1n]]);
  session.execute('CREATE VIEW example AS SELECT id FROM parent');
  session.execute('CREATE OR REPLACE VIEW example(value) AS SELECT dummy FROM dual');
  assert.throws(() => session.execute('CREATE OR REPLACE VIEW example AS SELECT absent FROM dual'), oracleCode(904));
  assert.deepEqual(session.execute('SELECT value FROM example').rows, [['X']]);
});

test('large direct number projections preserve decimal digits for the wire codec', t => {
  const session = sessionFor(t);
  const result = session.execute('SELECT -12345678901234567890123456789012345678 AS n FROM dual');
  assert.equal(result.columns[0].type, 2);
  assert.deepEqual(result.rows, [['-12345678901234567890123456789012345678']]);
});

test('TOra session initialization and session metadata have Oracle byte limits', t => {
  const database = new Database(':memory:');
  t.after(() => database.close());
  const session = database.openSession({ user: 'APP', service: 'ORCLPDB1', id: 1 });
  const timestamp = name => name.execute(
    "SELECT value FROM nls_session_parameters WHERE parameter = 'NLS_TIMESTAMP_FORMAT'"
  ).rows[0][0];
  const setting = "ALTER SESSION SET NLS_TIMESTAMP_FORMAT = 'YYYY-MM-DD HH24:MI:SSXFF'";
  const defaultFormat = timestamp(session);
  session.execute(setting, [], { parseOnly: true });
  assert.equal(timestamp(session), defaultFormat);
  session.execute(setting);
  assert.equal(timestamp(session), 'YYYY-MM-DD HH24:MI:SSXFF');
  assert.throws(() => session.execute("ALTER SESSION SET NLS_TIMESTAMP_FORMAT = 'bad format'"), oracleCode(1821));

  const context = name => name.execute(`SELECT SYS_CONTEXT('USERENV', 'CLIENT_INFO'),
    SYS_CONTEXT('USERENV', 'MODULE'), SYS_CONTEXT('USERENV', 'ACTION') FROM DUAL`).rows[0];
  const block = `BEGIN SYS.DBMS_APPLICATION_INFO.SET_CLIENT_INFO('${'ღ'.repeat(30)}');
    DBMS_APPLICATION_INFO.SET_MODULE('${'x'.repeat(65)}', 'Access Database'); END;`;
  session.execute(block, [], { parseOnly: true });
  assert.deepEqual(context(session), [null, null, null]);
  session.execute(block);
  assert.equal(session.inTransaction, false);
  assert.deepEqual(context(session), ['ღ'.repeat(21), 'x'.repeat(48), 'Access Database']);
  session.execute('BEGIN DBMS_APPLICATION_INFO.SET_ACTION(NULL); END;');
  assert.equal(context(session)[2], null);
  assert.throws(() => session.execute('BEGIN DBMS_APPLICATION_INFO.SET_MODULE(1, NULL); END;'), oracleCode(6550));

  const next = database.openSession({ user: 'APP', service: 'ORCLPDB1', id: 2 });
  assert.deepEqual(context(next), [null, null, null]);
  assert.equal(timestamp(next), defaultFormat);
});

test('SQL*Plus initializes its application module with an input bind', t => {
  const session = sessionFor(t);
  const sql = 'BEGIN DBMS_APPLICATION_INFO.SET_MODULE(:1,NULL); END;';
  session.execute(sql, ['SQL*Plus'], { parseOnly: true });
  assert.equal(session.execute("SELECT SYS_CONTEXT('USERENV','MODULE') FROM dual").rows[0][0], null);
  session.execute(sql, ['SQL*Plus']);
  assert.equal(session.execute("SELECT SYS_CONTEXT('USERENV','MODULE') FROM dual").rows[0][0], 'SQL*Plus');
  assert.equal(session.inTransaction, false);
  assert.throws(() => session.execute(sql, [42]), oracleCode(6550));
});

test('the worksheet transaction probe observes the transaction lifecycle', t => {
  const session = sessionFor(t);
  const transactionId = () => session.execute(
    'SELECT SYS.DBMS_TRANSACTION.LOCAL_TRANSACTION_ID() AS TXID FROM DUAL'
  ).rows[0][0];
  assert.equal(transactionId(), null);
  session.execute('CREATE TABLE example (id NUMBER)');
  session.execute('INSERT INTO example VALUES (1)');
  const active = transactionId();
  assert.match(active, /^\d+\.\d+\.\d+$/);
  session.execute('SAVEPOINT before_second');
  session.execute('INSERT INTO example VALUES (2)');
  session.execute('ROLLBACK TO before_second');
  assert.equal(transactionId(), active);
  session.commit();
  assert.equal(transactionId(), null);
  session.execute('INSERT INTO example VALUES (3)');
  assert.notEqual(transactionId(), active);
  session.rollback();
  assert.equal(transactionId(), null);
});

test('FETCH WITH TIES and OFFSET preserve the projected keys and bind order', t => {
  const session = sessionFor(t);
  session.execute('CREATE TABLE ranked (id NUMBER PRIMARY KEY, score NUMBER)');
  session.execute('INSERT INTO ranked SELECT LEVEL, MOD(LEVEL, 3) FROM dual CONNECT BY LEVEL <= 6');
  const rows = session.execute(`SELECT id, score AS points FROM ranked
    WHERE id > :1 ORDER BY points, id OFFSET :2 ROW FETCH NEXT :3 ROW WITH TIES`, [0, 1, 2]);
  assert.deepEqual(rows.rows, [[6n, 0n], [1n, 1n]]);
  assert.deepEqual(rows.columns.map(column => column.name), ['ID', 'POINTS']);
  const tied = session.execute(`SELECT id, score FROM ranked ORDER BY score
    OFFSET :1 ROW FETCH NEXT :2 PERCENT ROWS WITH TIES`, [1, 50]);
  assert.deepEqual(tied.rows.map(row => row[1]), [0n, 1n, 1n]);
  assert.throws(() => session.execute(
    'SELECT id, score FROM ranked ORDER BY score FETCH NEXT ROW WITH TIES;', []
  ), oracleCode(933));
});

test('scalar subqueries distinguish no row, a null row, and multiple rows', t => {
  const session = sessionFor(t);
  session.execute('CREATE TABLE sample (id NUMBER PRIMARY KEY, n NUMBER)');
  session.execute('INSERT INTO sample VALUES (1, NULL)');
  session.execute('INSERT INTO sample VALUES (2, 10)');
  assert.deepEqual(session.execute(`SELECT (SELECT n FROM sample WHERE id=99),
    (SELECT n FROM sample WHERE id=1), (SELECT n FROM sample WHERE id=2) FROM dual`).rows, [[null, null, 10n]]);
  assert.throws(() => session.execute('UPDATE sample SET n=(SELECT n FROM sample)'), oracleCode(1427));
  assert.deepEqual(session.execute('SELECT n FROM sample ORDER BY id').rows, [[null], [10n]]);
});

test('datetime widths, punctuation and numeric overflow use Oracle errors', t => {
  const session = sessionFor(t);
  assert.deepEqual(session.execute(`SELECT TO_DATE('20240229','YYYY-MM-DD'),
    TO_DATE('2024#02#29','YYYY-MM-DD HH24:MI:SS'), 1e-131 FROM dual`).rows,
  [['2024-02-29 00:00:00', '2024-02-29 00:00:00', 0n]]);
  assert.throws(() => session.execute("SELECT TO_DATE('2024-2-29','FXYYYY-MM-DD') FROM dual"), oracleCode(1862));
  assert.throws(() => session.execute('SELECT 1e126 FROM dual'), oracleCode(1426));
});

test('constraint columns follow table renames and include inline foreign keys', t => {
  const session = sessionFor(t);
  session.execute('CREATE TABLE main_key (id NUMBER CONSTRAINT main_pk PRIMARY KEY)');
  session.execute('CREATE TABLE dependent (local_id NUMBER CONSTRAINT child_fk REFERENCES main_key(id))');
  session.execute('ALTER TABLE dependent RENAME COLUMN local_id TO ref_id');
  session.execute('ALTER TABLE dependent RENAME TO renamed_child');
  assert.deepEqual(session.execute(`SELECT c.constraint_name,c.table_name,c.column_name,c.position,d.r_constraint_name
    FROM sys.all_cons_columns c JOIN sys.user_constraints d ON c.constraint_name=d.constraint_name
    WHERE c.constraint_name='CHILD_FK'`).rows, [['CHILD_FK', 'RENAMED_CHILD', 'REF_ID', 1n, 'MAIN_PK']]);
  session.execute('DROP TABLE renamed_child');
  assert.deepEqual(session.execute("SELECT constraint_name FROM user_constraints WHERE constraint_name='CHILD_FK'").rows, []);
});
