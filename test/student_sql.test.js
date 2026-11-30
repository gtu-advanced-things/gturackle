import assert from 'node:assert/strict';
import test from 'node:test';
import { Database } from '../src/database.js';
import { OracleError } from '../src/errors.js';
import cases from './student_sql_cases.json' with { type: 'json' };

test('common student SQL mistakes return Oracle error codes and preserve seeded rows', async t => {
  const database = new Database(':memory:');
  t.after(() => database.close());
  const session = database.openSession({ user: 'APP', service: 'ORCLPDB1', id: 1 });
  session.execute(`CREATE TABLE STUDENT_PARENT (
    id NUMBER(8) PRIMARY KEY, label VARCHAR2(32), amount NUMBER(6,2), created DATE, score NUMBER)`);
  session.execute('CREATE TABLE STUDENT_CHILD (id NUMBER PRIMARY KEY, parent_id NUMBER REFERENCES STUDENT_PARENT(id))');
  session.execute("INSERT INTO STUDENT_PARENT (id,label) VALUES (1,'one')");
  session.execute('INSERT INTO STUDENT_CHILD VALUES (10,1)');
  session.execute('COMMIT');
  for (const [name, template, code] of cases) {
    await t.test(name, () => {
      const sql = template.replaceAll('{table}', 'STUDENT_PARENT').replaceAll('{child}', 'STUDENT_CHILD');
      assert.throws(() => session.execute(sql), error => error instanceof OracleError && error.number === code);
      assert.deepEqual(session.execute('SELECT id,label FROM STUDENT_PARENT').rows, [[1n, 'one']]);
      assert.deepEqual(session.execute('SELECT id,parent_id FROM STUDENT_CHILD').rows, [[10n, 1n]]);
      session.execute('ROLLBACK');
    });
  }
});
