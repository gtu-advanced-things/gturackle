import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Database } from '../src/database.js';
import { OracleError } from '../src/errors.js';

const sessionInfo = { user: 'APP', service: 'ORCLPDB1', id: 7 };
const isOra = number => error => error instanceof OracleError && error.number === number;

function setup(t, path = ':memory:') {
  const db = new Database(path, { now: () => new Date('2025-03-06T04:05:06.000Z') });
  t.after(() => db.close());
  return { db, session: db.openSession(sessionInfo) };
}

test('DUAL, expressions, Oracle text literals, and SQL comments', t => {
  const { session } = setup(t);
  const result = session.execute(`SELECT /* test */ 4 + 2*3 answer, 7 / (2+2) AS ratio,
    q'[It's ; an alternative quote]' AS message, '' AS empty, -- embedded delimiter
    dummy AS "Mixed Case" FROM sys.dual`);
  assert.deepEqual(result.rows, [[10n, 1.75, "It's ; an alternative quote", null, 'X']]);
  assert.deepEqual(result.columns.map(column => column.name), ['ANSWER', 'RATIO', 'MESSAGE', 'EMPTY', 'Mixed Case']);
  assert.equal(result.columns.at(-1).type, 96);
  assert.throws(() => session.execute('SELECT 1 / (5-5) FROM DUAL'), isOra(1476));
  assert.deepEqual(session.execute('SELECT 8 / 2 / 2 FROM DUAL').rows, [[2]]);
});

test('scalar functions and deterministic session date and identity', t => {
  const { session } = setup(t);
  session.execute("ALTER SESSION SET TIME_ZONE = '+04:00'");
  const actual = session.execute(`SELECT USER, SESSIONTIMEZONE, DBTIMEZONE, SYSDATE AS S, CURRENT_DATE,
    SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA'), SYS_CONTEXT('USERENV', 'SERVICE_NAME'),
    TO_CHAR(TO_DATE('19/08/2024', 'DD/MM/YYYY'),'YYYY-MM-DD'),
    CONCAT(NVL(NULL,'one'), SUBSTR('two', -1)), TO_NUMBER(' -12.5 '),
    MOD(7,3), ROUND(-2.55,1), TRUNC(-2.59,1), UPPER('oracle')
    FROM DUAL`);
  assert.deepEqual(actual.rows, [['APP', '+04:00', '+00:00', '2025-03-06 04:05:06',
    '2025-03-06 08:05:06', 'APP', 'ORCLPDB1', '2024-08-19', 'oneo', -12.5, 1, -2.6, -2.5, 'ORACLE']]);
  assert.equal(actual.columns[3].type, 12);
  assert.equal(actual.columns[4].type, 12);
  assert.throws(() => session.execute("SELECT DATE '2025-02-29' FROM DUAL"), isOra(1847));
  assert.throws(() => session.execute("SELECT TO_NUMBER('no') FROM DUAL"), isOra(1722));
  assert.throws(() => session.execute("ALTER SESSION SET TIME_ZONE='+15:00'"), isOra(1874));
});

test('typed DDL, positional binds, and typed result metadata', t => {
  const { session } = setup(t);
  session.execute('CREATE TABLE app.invoice (id NUMBER(10) PRIMARY KEY, price NUMBER(6,2), label VARCHAR2(40), stamp DATE, raw_data RAW(8))');
  const values = [5n, -1.005, 'ք', '2025-03-06 00:00:00', Buffer.from([0, 255])];
  assert.equal(session.execute('INSERT INTO APP.INVOICE VALUES (:id, :price, :label, :stamp, :raw)', values).count, 1);
  assert.equal(session.execute('INSERT INTO invoice (id, price) SELECT 6, 1.005 FROM DUAL').count, 1);
  assert.equal(session.execute('UPDATE invoice SET PRICE=PRICE*2 WHERE ID=:1', [6]).count, 1);
  const result = session.execute('SELECT * FROM invoice ORDER BY id');
  assert.deepEqual(result.rows, [[5n, -1.01, 'ք', '2025-03-06 00:00:00', Uint8Array.from([0, 255])], [6n, 2.02, null, null, null]]);
  assert.deepEqual(result.columns.map(({ name, type, nullable }) => [name, type, nullable]), [
    ['ID', 2, false], ['PRICE', 2, true], ['LABEL', 1, true], ['STAMP', 12, true], ['RAW_DATA', 23, true]
  ]);
  assert.throws(() => session.execute('INSERT INTO invoice VALUES (NULL,0,NULL,NULL,NULL)'), isOra(1400));
  assert.throws(() => session.execute('INSERT INTO invoice (id, price) VALUES (7,9999.995)'), isOra(1438));
  assert.throws(() => session.execute('INSERT INTO invoice (id, price) VALUES (7,\'abc\')'), isOra(1722));
  assert.throws(() => session.execute('SELECT * FROM invoice WHERE id=:id'), isOra(1008));
});

test('table constraints, composite keys, and statement atomicity', t => {
  const { session } = setup(t);
  session.execute('CREATE TABLE parent (a NUMBER, b NUMBER, PRIMARY KEY (a,b))');
  session.execute('CREATE TABLE child (id NUMBER PRIMARY KEY, a NUMBER, b NUMBER, qty NUMBER CHECK (qty > 0), FOREIGN KEY (a,b) REFERENCES parent(a,b))');
  session.execute('INSERT INTO parent VALUES (1,2)');
  session.execute('INSERT INTO parent VALUES (1,3)');
  session.execute('INSERT INTO child VALUES (4,1,2,5)');
  session.execute('INSERT INTO child VALUES (5,1,3,2)');
  assert.throws(() => session.execute('INSERT INTO parent VALUES (1,2)'), isOra(1));
  assert.throws(() => session.execute('INSERT INTO child VALUES (6,1,2,-1)'), isOra(2290));
  assert.throws(() => session.execute('INSERT INTO child VALUES (6,2,0,1)'), isOra(2291));
  assert.throws(() => session.execute('DELETE FROM parent WHERE b=2'), isOra(2292));
  assert.throws(() => session.execute('UPDATE child SET qty=qty-2'), isOra(2290));
  assert.deepEqual(session.execute('SELECT qty FROM child ORDER BY id').rows, [[5n], [2n]]);
});

test('joins, CTEs, aggregates, and OFFSET/FETCH row limiting', t => {
  const { session } = setup(t);
  session.execute('CREATE TABLE dept (id NUMBER PRIMARY KEY, name VARCHAR2(20))');
  session.execute('CREATE TABLE member (id NUMBER PRIMARY KEY, dept_id NUMBER)');
  session.executeMany('INSERT INTO dept VALUES (:1,:2)', [[1, 'Engineering'], [2, 'Support'], [3, 'Sales']], {});
  session.executeMany('INSERT INTO member VALUES (:1,:2)', [[1, 1], [2, 1], [3, 2]], {});
  const result = session.execute(`WITH totals AS (
    SELECT d.name, COUNT(m.id) AS members FROM dept d LEFT JOIN member m ON d.id=m.dept_id GROUP BY d.name
  ) SELECT name, members FROM totals ORDER BY members DESC OFFSET 1 ROWS FETCH NEXT 1 ROW ONLY`);
  assert.deepEqual(result.rows, [['Support', 1n]]);
  assert.deepEqual(session.execute('SELECT id FROM dept ORDER BY id FETCH FIRST ROW ONLY').rows, [[1n]]);
  assert.deepEqual(session.execute('SELECT NULL AS id FROM dual UNION ALL SELECT 1 FROM dual ORDER BY id').rows, [[1n], [null]]);
  assert.deepEqual(session.execute('SELECT NULL AS id FROM dual UNION ALL SELECT 1 FROM dual ORDER BY id DESC').rows, [[null], [1n]]);
  assert.deepEqual(session.execute('SELECT NULL AS id FROM dual UNION ALL SELECT 1 FROM dual ORDER BY id DESC NULLS LAST').rows, [[1n], [null]]);
});

test('views, indexes, ALTER TABLE, TRUNCATE and read-only dictionary surfaces', t => {
  const { session } = setup(t);
  session.execute('CREATE TABLE "Items" (id NUMBER PRIMARY KEY, name VARCHAR2(30) DEFAULT \'Unknown\' NOT NULL)');
  session.execute('CREATE INDEX IDX_ITEMS_NAME ON "Items" (name)');
  session.execute('CREATE VIEW item_names AS SELECT name FROM "Items"');
  session.execute('ALTER TABLE "Items" ADD (category VARCHAR2(30))');
  session.execute('INSERT INTO "Items" (ID) VALUES (1)');
  assert.deepEqual(session.execute('SELECT name FROM item_names').rows, [['Unknown']]);
  assert.deepEqual(session.execute("SELECT table_name FROM user_tables WHERE table_name='Items'").rows, [['Items']]);
  assert.deepEqual(session.execute("SELECT owner, data_type, nullable FROM all_tab_columns WHERE table_name='Items' AND column_name='NAME'").rows,
    [['APP', 'VARCHAR2', 'N']]);
  assert.deepEqual(session.execute('SELECT object_name, object_type FROM user_objects ORDER BY object_name').rows,
    [['IDX_ITEMS_NAME', 'INDEX'], ['ITEM_NAMES', 'VIEW'], ['Items', 'TABLE']]);
  assert.match(session.execute('SELECT banner FROM v$version').rows[0][0], /Oracle Database 21c/);
  assert.throws(() => session.execute('DELETE FROM DUAL'), isOra(1031));
  assert.throws(() => session.execute('DROP VIEW DUAL'), isOra(1031));
  assert.throws(() => session.execute('DROP VIEW "dual"'), isOra(942));
  session.execute('TRUNCATE TABLE "Items"');
  assert.deepEqual(session.execute('SELECT * FROM item_names').rows, []);
  session.execute('DROP VIEW item_names');
  session.execute('DROP INDEX idx_items_name');
  session.execute('ALTER TABLE "Items" DROP COLUMN category');
  session.execute('DROP TABLE "Items" PURGE');
  assert.throws(() => session.execute('SELECT * FROM "Items"'), isOra(942));
});

test('savepoints, autocommit, rollback, and implicit commit before a failing DDL', t => {
  const { session } = setup(t);
  session.execute('CREATE TABLE log_entry (id NUMBER PRIMARY KEY)');
  session.execute('INSERT INTO log_entry VALUES (1)');
  session.execute('SAVEPOINT before_next');
  session.execute('INSERT INTO log_entry VALUES (2)');
  session.execute('ROLLBACK TO SAVEPOINT before_next');
  session.execute('INSERT INTO log_entry VALUES (3)');
  assert.throws(() => session.execute('CREATE TABLE log_entry (id NUMBER)'), isOra(955));
  assert.equal(session.inTransaction, false);
  session.execute('ROLLBACK WORK');
  assert.deepEqual(session.execute('SELECT id FROM log_entry ORDER BY id').rows, [[1n], [3n]]);
  session.execute('INSERT INTO log_entry VALUES (4)', [], { autocommit: true });
  assert.equal(session.inTransaction, false);
  session.execute('INSERT INTO log_entry VALUES (5)');
  session.execute('ROLLBACK');
  assert.deepEqual(session.execute('SELECT id FROM log_entry ORDER BY id').rows, [[1n], [3n], [4n]]);
  assert.throws(() => session.execute('ROLLBACK TO before_next'), isOra(1086));
});

test('batch execution reports partial progress and leaves the transaction under caller control', t => {
  const { session } = setup(t);
  session.execute('CREATE TABLE ids (id NUMBER PRIMARY KEY)');
  assert.throws(() => session.executeMany('INSERT INTO ids values (:1)', [[10], [11], [10], [12]], {}), error => isOra(1)(error) && error.rowcount === 2);
  assert.deepEqual(session.execute('SELECT id FROM ids ORDER BY id').rows, [[10n], [11n]]);
  session.rollback();
  assert.deepEqual(session.execute('SELECT id FROM ids').rows, []);
  assert.equal(session.executeMany('INSERT INTO ids values (:1)', [[20], [21]], { autocommit: true }), 2);
  assert.equal(session.inTransaction, false);
});

test('anonymous PL/SQL subset runs atomically inside its caller transaction', t => {
  const { session } = setup(t);
  session.execute('CREATE TABLE ids (id NUMBER PRIMARY KEY)');
  session.execute('INSERT INTO ids VALUES (1)');
  assert.equal(session.execute('BEGIN NULL; END;').count, 0);
  assert.throws(() => session.execute('BEGIN INSERT INTO ids VALUES (2); INSERT INTO ids VALUES (1); END;'), isOra(1));
  assert.deepEqual(session.execute('SELECT id FROM ids').rows, [[1n]]);
  session.execute('BEGIN INSERT INTO ids VALUES (3); DELETE FROM ids WHERE id=1; END;');
  assert.deepEqual(session.execute('SELECT id FROM ids').rows, [[3n]]);
  session.rollback();
  assert.deepEqual(session.execute('SELECT id FROM ids').rows, []);
  assert.throws(() => session.execute('BEGIN NULL END;'), isOra(6550));
});

test('session replacement rolls back, committed changes survive reopening, and the database is one durable file', t => {
  const dir = mkdtempSync(join(tmpdir(), 'oracle-lite-test-'));
  const file = join(dir, 'data.db');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let db = new Database(file);
  try {
    const first = db.openSession(sessionInfo);
    first.execute('CREATE TABLE ledger(id NUMBER PRIMARY KEY)');
    first.execute('INSERT INTO ledger VALUES (1)');
    first.commit();
    first.execute('INSERT INTO ledger VALUES (2)');
    first.setTimeZone('+04:00');
    const second = db.openSession({ ...sessionInfo, id: 8 });
    assert.throws(() => first.execute('SELECT 1 FROM DUAL'), isOra(1012));
    assert.deepEqual(second.execute('SELECT id FROM ledger').rows, [[1n]]);
    assert.equal(second.timeZone, '+00:00');
  } finally {
    db.close();
  }
  assert.deepEqual(readdirSync(dir), ['data.db']);
  db = new Database(file);
  try {
    assert.deepEqual(db.openSession(sessionInfo).execute('SELECT id FROM ledger').rows, [[1n]]);
  } finally {
    db.close();
  }
});

test('recognized parse and schema errors use Oracle error numbers', t => {
  const { session } = setup(t);
  session.execute('CREATE TABLE example (id NUMBER, name VARCHAR2(3))');
  const cases = [
    ['', 900], ['SELECT 1', 923], ['SELECT 1 FROM DUAL;', 933], ['SELECT 1 FROM DUAL LIMIT 1', 933],
    ['SELECT (1 FROM DUAL', 907], ['SELECT missing FROM DUAL', 904], ['SELECT * FROM nobody.items', 942],
    ["SELECT 'oops FROM DUAL", 1756], ['SELECT "oops FROM DUAL', 1740], ['SELECT * FROM sqlite_master', 942],
    ["SELECT * FROM 'sqlite_master'", 942], ["SELECT * FROM dual, 'sqlite_master'", 942],
    ['SELECT * FROM "pragma_table_info"', 942], ['CREATE TABLE t (a BOOLEAN)', 902],
    ['CREATE TABLE t (a NUMBER,a NUMBER)', 957], ['INSERT INTO example VALUES (1)', 947],
    ['INSERT INTO example VALUES (1,2,3)', 913], ['INSERT INTO example VALUES (1,\'long\')', 12899],
    ['UPDATE example SET invalid = 1', 904], ['REPLACE INTO example VALUES (2,3)', 900],
    ['CREATE TABLE bad (a NUMBER UNIQUE ON CONFLICT ROLLBACK)', 933]
  ];
  for (const [sql, number] of cases) assert.throws(() => session.execute(sql), isOra(number), sql);
  assert.deepEqual(session.execute("SELECT 1, 'sqlite_master' FROM dual").rows, [[1n, 'sqlite_master']]);
});
