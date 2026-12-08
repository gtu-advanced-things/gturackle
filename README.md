# gturackle

gturackle is a JavaScript Oracle SQL compatibility project for Georgian Technical University research and education. It speaks a subset of Oracle Net over TCP. An unmodified `python-oracledb` driver can connect in Thin mode without Oracle Client libraries or an Oracle server. See the [project page](https://gtu-advanced-things.github.io/gturackle/) and [compatibility audit](PARITY.md).

Each database accepts one client across Thin and OCI. A listener with one database replaces the incumbent as soon as a new socket connects. On a listener with several databases, a successful login replaces the existing session for its service. Replacement and network loss roll back uncommitted work. A clean OCI logoff commits an open transaction unless the client rolls back first.

## Student installation

The Windows installer runs as Administrator and installs for all users. The Linux installer runs per user. Both include Node.js. The web guides give the one-line commands and the full CLI reference. [English](https://gtu-advanced-things.github.io/gturackle/cli.html), [ქართული](https://gtu-advanced-things.github.io/gturackle/cli-ka.html), [Русский](https://gtu-advanced-things.github.io/gturackle/cli-ru.html)

For development or self-hosting, follow the [local build instructions](BUILDING.md) or the [Docker deployment guide](DOCKER.md). Packaged releases are available on [GitHub Releases](https://github.com/gtu-advanced-things/gturackle/releases).

Use `gturackle start` to launch the local Oracle listener in the background. Interactive launches offer per-user autostart at sign-in. Add `--seed classroom.sql` to load an exercise on first launch. Run `gturackle credentials` for the initial APP password. Run `gturackle stop` before a reset, which replaces the database and replays the saved SQL. A failing replacement seed leaves the existing database in place. [Sample exercise](docs/classroom.sql)

## Shared classroom listener

An instructor can provision a database for each student or group. The listener serves up to 32 databases, including the default `ORCLPDB1`. Each service has its own database file, Oracle accounts, schema objects, credentials, transactions, and seed. Give students the service name and its APP password. For a remote classroom, bind `--host` to the classroom interface and use that host address in students' connection settings. Oracle Net traffic uses TCP without TLS.

```sh
gturackle stop
gturackle provision STUDENT01 --seed classroom.sql
gturackle provision STUDENT02 --seed classroom.sql
gturackle start --port 1521
gturackle services
gturackle credentials --database STUDENT01
```

Students can connect as `APP` to `127.0.0.1:1521/STUDENT01` and `127.0.0.1:1521/STUDENT02` on the host. Services are case-insensitive. Use the `--database NAME` option with `credentials`, `status`, `sql`, `reset`, `backup`, and `restore`. The `stop` command stops the whole listener. For JavaScript deployments, `startServer()` accepts additional `{ file, service, password, sysPassword, systemPassword, authKey }` entries in `databases` for both listeners.

## Backup and recovery

```sh
gturackle backup student01.db --database STUDENT01
gturackle stop
gturackle restore student01.db --database STUDENT01 --yes
gturackle start
```

The CLI makes a checked SQLite snapshot of committed data, including tables, accounts, credentials, and the saved reset seed. Backups work while the listener is running and require a new destination file. Restore validates the image and service name before replacing the stopped database. The same backup can initialize its named service on another installation. Restrict access to backups because they contain the keys needed to open their database.

Background starts supervise the database worker. After a crash, the supervisor retries at most five times with increasing delays and keeps the same port, even when the first launch used `--port 0`. Clients must reconnect. If a named database fails to open, `services` marks it unavailable and the other databases can still start. Failure to open the default database stops startup. A deliberate `gturackle stop` shuts down the listener and the supervisor. The log rotates at 1 MiB with three previous files retained. Foreground mode runs in the terminal. Login autostart can start the supervisor again when its user signs in.

## Run

Use Node.js 24.12 or later on the 24.x line, or Node.js 25.1 or later. The server uses Node's built-in SQLite module and has zero npm dependencies.

```sh
ORACLE_LITE_PASSWORD=local-dev-password npm start
```

| Environment variable | Default |
| --- | --- |
| `ORACLE_LITE_PASSWORD` | Required |
| `ORACLE_LITE_USER` | `APP` for new files and legacy upgrades |
| `ORACLE_LITE_SYSTEM_PASSWORD` | Unset. `SYSTEM` remains locked until provisioned |
| `ORACLE_LITE_SYS_PASSWORD` | Unset. `SYS` remains locked until provisioned |
| `ORACLE_LITE_AUTH_KEY` | Uses the initial `ORACLE_LITE_PASSWORD` for compatibility. Set a separate stable value of at least 16 characters for new files |
| `ORACLE_LITE_SERVICE` | `ORCLPDB1` |
| `ORACLE_LITE_HOST` | `127.0.0.1` |
| `ORACLE_LITE_PORT` | `1521` |
| `ORACLE_LITE_FILE` | `./oracle-lite.db` |
| `ORACLE_LITE_OCI_PORT` | Unset to disable the OCI listener |
| `ORACLE_LITE_OCI_PYTHON` | `python3` |

The server keeps committed data in one SQLite file. SQLite can create a temporary `-journal` sibling during a write or recovery. Keep both files together if a process stops mid-transaction.

## Connect from Python

Install `oracledb` with `python -m pip install oracledb`. Run the following with the server listening.

```python
import getpass
import oracledb

with oracledb.connect(
    user="APP",
    password=getpass.getpass("Database password: "),
    dsn="127.0.0.1:1521/ORCLPDB1",
) as connection:
    with connection.cursor() as cursor:
        cursor.execute("select user, sysdate, dummy from dual")
        print(cursor.fetchone())
```

Try the following statements individually. Omit SQL client terminators from SQL statements passed to `cursor.execute()`. Keep the semicolons inside anonymous blocks and stored PL/SQL definitions.

```sql
CREATE TABLE ledger (id NUMBER PRIMARY KEY, note VARCHAR2(100), entered DATE)
INSERT INTO ledger VALUES (1, 'First entry', DATE '2025-01-05')
COMMIT
SELECT * FROM ledger ORDER BY id
SELECT column_name, data_type FROM user_tab_columns WHERE table_name = 'LEDGER'
BEGIN NULL; END;
```

`CREATE TABLE backup AS SELECT * FROM ledger` copies rows and column types. `CREATE SYNONYM active_ledger FOR app.ledger` creates a schema alias for queries and DML. Synonym access follows the target’s grants. Wide `NUMBER` columns preserve Oracle decimal digits in the database file and through Thin and OCI.

## Sequences and identity columns

```sql
CREATE SEQUENCE ledger_seq START WITH 100 INCREMENT BY 5 NOCACHE
SELECT ledger_seq.NEXTVAL FROM dual
CREATE TABLE invoice (
  id NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  amount NUMBER DEFAULT ON NULL 0
)
INSERT INTO invoice (amount) VALUES (NULL)
```

A sequence number is consumed when generated. Rolling back the insert leaves the number consumed. `CURRVAL` reports the last number issued in the current session. Use `USER_SEQUENCES` and `USER_TAB_IDENTITY_COLS` to inspect definitions.

## Stored programs and LOBs

Run each statement as a separate call.

```sql
CREATE TABLE documents (id NUMBER PRIMARY KEY, body CLOB)
CREATE PROCEDURE save_document(p_id NUMBER, p_body CLOB) AS
BEGIN
  INSERT INTO documents VALUES (p_id, p_body);
END;
CALL save_document(1, TO_CLOB('Oracle Lite'))
SELECT id, DBMS_LOB.GETLENGTH(body), body FROM documents
```

Standalone procedures and functions are stored in the database file. Their definitions and signatures appear in the procedure, argument and source dictionary views. Other users can invoke a routine with `GRANT EXECUTE`. Anonymous blocks and procedures can read and write tables, and compatible functions can be called from `SELECT`.

CLOB, NCLOB and BLOB columns distinguish `NULL` from initialized empty values. Thin and OCI clients can fetch LOB locators and read their contents. Use SQL inserts and updates to persist changes. Fetched locators refer to snapshots held in a session cache of up to 8,192 locators or 16 MiB. The cache evicts the least recently used values first.

## Users, roles and privileges

Oracle Lite creates `SYSTEM` and `SYS` in every database file. Supply `ORACLE_LITE_SYSTEM_PASSWORD` and `ORACLE_LITE_SYS_PASSWORD` at startup to provision their passwords. Each setting applies when the account has no password. Further password and lock changes made with `ALTER USER` persist across restarts. Keep the same authentication key for the life of the file.

Sign in as `SYSTEM` for day-to-day administration. The account has the `DBA` role. For `SYS`, choose the `SYSDBA` connection mode in an Oracle client or pass `mode=oracledb.SYSDBA` in Python. A user with a direct `SYSDBA` grant can also choose this mode. The resulting session runs as `SYS`.

Run these statements individually as `SYSTEM` to create a login and a role that reads a table owned by `APP`. The example assumes `APP.LEDGER` already exists.

```sql
CREATE USER analyst IDENTIFIED BY "Example-Analyst-42"
CREATE ROLE ledger_reader
GRANT CREATE SESSION, ledger_reader TO analyst
GRANT SELECT ON app.ledger TO ledger_reader
```

The analyst can read `APP.LEDGER` immediately. `SET ROLE NONE` disables the role for the current session. `SET ROLE ledger_reader` enables it again. `ALTER USER analyst DEFAULT ROLE NONE` changes the default for future sessions. To let the analyst own tables, grant `CREATE TABLE` and add `QUOTA UNLIMITED ON USERS` through `ALTER USER`.

Object grants include `SELECT`, `READ`, `INSERT`, `UPDATE`, `DELETE`, `ALTER`, `INDEX` and `REFERENCES` where applicable. The catalog tracks direct grants, nested roles, grants to `PUBLIC`, column-level grants and grant delegation. Tables and views resolve in the current schema. Changing the current schema changes name resolution without changing the acting user or their privileges.

## Connect from TOra and other OCI clients

Enable the optional OCI listener on Linux using Python 3.10 or newer. The pinned seerdb dependency handles OCI framing and authentication. The Node server owns the sockets, session, SQL engine, transactions, and database file. Oracle Instant Client is required on the client machine.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements-oci.txt
ORACLE_LITE_PASSWORD=local-dev-password ORACLE_LITE_OCI_PORT=1522 \
  ORACLE_LITE_OCI_PYTHON="$PWD/.venv/bin/python" npm start
```

In TOra, choose **Oracle (Instant Client)** and enter host `127.0.0.1`, port `1522`, database `ORCLPDB1`, and user `APP` with the configured password. Set the database preference to **Never read object cache** and use one worksheet at a time. If TOra opens another socket for background work or another tool, the new socket replaces the active one.

Run individual statements in the worksheet.

```sql
SELECT 42 AS answer FROM dual;
SELECT banner FROM v$version;
SELECT LEVEL AS n FROM dual CONNECT BY LEVEL <= 100;
```

Native clients can run scalar statements, describe and re-execute supported unbound queries, and page through results. OCI array DML is rejected before applying any row. Cached executions with binds and queries whose result type cannot be determined at describe time remain limited.

## Compatibility

| Surface | Implemented subset |
| --- | --- |
| Transport | Oracle Net/TTC with password authentication, one service and multiple persisted accounts, ping, statement execution, result metadata, paged fetches, scalar binds, and basic Thin array DML. |
| Queries | `SELECT`, ANSI joins, common legacy outer joins with `(+)`, nonrecursive CTEs, grouping, set operators, `ROW_NUMBER`, and Oracle null ordering. Includes `FETCH PERCENT` with offsets, `FETCH WITH TIES` on projected and unprojected sort keys in ordinary queries, direct-source wildcards, `ROWNUM` conjunctions, and `CONNECT BY LEVEL` from `DUAL`. |
| Schema and writes | `CREATE TABLE`, `CREATE [OR REPLACE] VIEW`, `CREATE [UNIQUE] INDEX`, `ALTER TABLE ADD/DROP/RENAME` for covered forms, `DROP`, `TRUNCATE TABLE`, `INSERT`, `UPDATE`, `DELETE`, local-table `MERGE`, `INSERT ALL`, `INSERT FIRST`, and column defaults. Tables, views, and indexes can coexist with names that differ only by case. |
| Schema maintenance | Add and drop named table-level checks and foreign keys, rename named constraints, and use `DROP TABLE CASCADE CONSTRAINTS` to remove dependent foreign keys while keeping the child rows. `COMMENT ON` documents tables, views, materialized views, and columns in the comment dictionary. |
| Types | `NUMBER`, `VARCHAR2`, `CHAR`, `DATE`, `RAW`, `CLOB`, `NCLOB`, and `BLOB`. Character columns support `BYTE` and `CHAR` length declarations and fixed-width padding. |
| Transactions | `COMMIT`, `ROLLBACK`, `SAVEPOINT`, rollback to a savepoint, client autocommit, implicit commits around supported DDL, `SET TRANSACTION`, and the single-session `SELECT FOR UPDATE` behavior. |
| Instance administration | `ALTER SYSTEM SET/RESET OPEN_CURSORS` with `MEMORY`, `SPFILE`, and `BOTH` scopes, restricted-session login control, and `CHECKPOINT [LOCAL\|GLOBAL]`. Selected columns are available in `V$PARAMETER`, `V$SYSTEM_PARAMETER`, and `V$INSTANCE`. |
| System views | `DUAL`, `V$VERSION`, `ALL_USERS`, `USER_TABLES`, `ALL_TABLES`, `USER_TAB_COLUMNS`, `ALL_TAB_COLUMNS`, `USER_OBJECTS`, `ALL_OBJECTS`, `USER_VIEWS`, `USER_INDEXES`, `USER_IND_COLUMNS`, `NLS_SESSION_PARAMETERS`, and selected `USER_*`, `ALL_*`, `DBA_*` and `SESSION_*` security and object views. Dictionary rows follow schema ownership and the current session’s privileges. |
| Expressions | Oracle precedence for arithmetic and `||`, null-aware concatenation, selected implicit comparisons, `NVL`, `NVL2`, `DECODE`, date arithmetic, `ADD_MONTHS`, `LAST_DAY`, `MONTHS_BETWEEN`, limited date and number formats, and common string and numeric functions. |
| PL/SQL | Anonymous blocks and standalone procedures and functions, scalar declarations, named and default parameters, nested blocks, IF and loops, exceptions, SQL cursor attributes, static DML, `SELECT INTO`, and transaction control. Local PL/SQL variables can receive `OUT` and `IN OUT` values. |
| Errors | Oracle error numbers for common syntax, missing objects and columns, constraint violations, invalid numbers, failed authentication, and other covered cases. |

This is an Oracle 21c compatibility subset. The negotiated version is 21.3.0.0.0. SQLite executes the translated SQL. Wide `NUMBER` values use an exact decimal representation. The [feature audit](PARITY.md) describes the supported forms, known differences, and areas outside the current scope.

The server buffers query results with a per-query limit of 100,000 rows and 16 MiB of value data. The Thin listener limits a request to 1 MiB and supports up to 1,000 array DML iterations per call.

`OPEN_CURSORS` starts at 300, matching the Oracle XE test instance. Persistent scope writes the setting to the database file. When issued during a transaction, the setting is written to disk when the transaction ends, including after a rollback.

## Tests

```sh
npm test
```

Run just the 33 classroom error cases with `npm run test:student-sql`. The suite checks the Oracle error numbers and verifies that failed statements leave the sample rows intact. The same cases also run through the Python Thin driver in the Oracle comparison suite.

To include the real-client test, create an isolated Python environment and supply its interpreter. The integration test was verified with `python-oracledb` 3.4.2 and 26.1.0.

```sh
python -m venv .venv
.venv/bin/python -m pip install oracledb==26.1.0
ORACLE_LITE_TEST_PYTHON="$PWD/.venv/bin/python" npm run test:coverage
```

The optional native-driver test uses the same Oracle client libraries as TOra. Make Oracle Instant Client available on the client library search path, install the adapter in the test interpreter, and enable both Python suites.

```sh
.venv/bin/python -m pip install -r requirements-oci.txt oracledb==26.1.0
ORACLE_LITE_TEST_PYTHON="$PWD/.venv/bin/python" \
  ORACLE_LITE_TEST_OCI_PYTHON="$PWD/.venv/bin/python" npm test
```

With the Instant Client SDK extracted alongside the libraries, set `ORACLE_LITE_TEST_OCI_HOME` to that directory as well. The suite uses `cc` to build a C client that tests the explicit OCI describe and re-execute calls used by TOra.

Tests cover SQL parsing, error numbers, scalar types, transactions, recovery after process termination, Oracle packet boundaries, password and SYSDBA logins, schema isolation, nested roles, revoked grants, connection replacement, and persistence after restart. The [SQL comparison suite](PARITY.md#run-the-sql-comparison) can also run the same statements against a real Oracle 21c schema.

## References

- Oracle 21c syntax and transaction behavior. [SQL Language Reference](https://docs.oracle.com/en/database/oracle/oracle-database/21/sqlrf/toc.htm)
- Client serialization and server message fields. [python-oracledb Thin implementation](https://github.com/oracle/python-oracledb/tree/v3.4.2/src/oracledb/impl/thin), [seerdb protocol notes](https://github.com/seerdb/seerdb/blob/51a6cd058abbcc360a98b8616cb185c409e1b2fb/docs/PROTOCOL.md)
- OCI cursor behavior. [Using SQL Statements in OCI](https://docs.oracle.com/en/database/oracle/oracle-database/21/lnoci/using-sql_statements-in-oci.html)
- OCI transaction lifecycle and package semantics. [OCI Programming Basics](https://docs.oracle.com/en/database/oracle/oracle-database/21/lnoci/oci-programming-basics.html), [DBMS_TRANSACTION](https://docs.oracle.com/en/database/oracle/oracle-database/21/arpls/DBMS_TRANSACTION.html), [DBMS_APPLICATION_INFO](https://docs.oracle.com/en/database/oracle/oracle-database/21/arpls/DBMS_APPLICATION_INFO.html), [NLS_TIMESTAMP_FORMAT](https://docs.oracle.com/en/database/oracle/oracle-database/21/refrn/NLS_TIMESTAMP_FORMAT.html)
- Account creation, grants and role activation. [Oracle 21c security guide](https://docs.oracle.com/en/database/oracle/oracle-database/21/dbseg/configuring-privilege-and-role-authorization.html)
- Storage and prepared statements. [Node.js SQLite API](https://nodejs.org/api/sqlite.html)

## License

MIT. See [LICENSE](LICENSE).
