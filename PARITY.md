# Oracle 21c feature audit

The SQL suite exercises **344 cases through the Python Thin driver**. Against Oracle Database **21.3.0.0.0 Express Edition** running in Docker, all 344 matched their checked row values, selected column names and types, row counts or error numbers. This includes 33 deliberate student mistakes and 36 schema-maintenance cases. The NUMBER, synonym and CTAS suite runs another 61 checks on the same Oracle release and on Oracle Lite with Thin and Oracle Instant Client. The sequence, identity and default suite adds 122 checks on both clients. The compound DML and transaction suite adds 108 checks on both clients. The standalone PL/SQL suite adds 129 checks and the LOB suite adds 46. The schema feature suite adds 57 trigger checks, 44 materialized-view checks and 34 timestamp checks on Oracle XE and gturackle with both Thin and OCI.

| Area | Checked behavior | Known boundaries |
| --- | --- | --- |
| Lexing and grammar | Oracle alternative quotes, quoted projections, direct table and column case, and tables, views, and indexes whose names differ only by case. Includes `SELECT UNIQUE`, required `FROM` in 21c query blocks, rejection of `AS` for table aliases, inequality operators, and statement-specific trailing-delimiter errors. | Full Oracle grammar, Oracle-specific object namespaces, and two columns of the same relation whose names differ only by case. Some nested and correlated references inherit SQLite resolution. |
| Relational queries | ANSI joins, two-source legacy outer joins with `(+)`, and marked predicates on a null-generated source that follows its dependencies. Includes common aggregates, `GROUP BY` and `HAVING`, scalar subqueries with ORA-01427 for multiple rows, nonrecursive CTEs, default null ordering, `ROW_NUMBER`, and common analytic syntax. | Arbitrary source orders and full predicate semantics for legacy outer joins. Recursive subquery factoring, general analytic checks, `MODEL`, `MATCH_RECOGNIZE`, `PIVOT`, flashback, lock contention between sessions, and some view-locking rules. |
| Row limiting and hierarchies | Nested row limits, bound counts, negative and fractional counts, null offsets, and `FETCH PERCENT` with or without `OFFSET`. `FETCH WITH TIES` supports projected and unprojected sort keys in ordinary queries and wildcards over a single direct relation. Includes `ROWNUM` comparisons combined with ordinary filters, multiple bounds, and `CONNECT BY LEVEL <[=] n` over `DUAL`. | `FETCH WITH TIES` with wildcard projections over joins, inline views, or set operations, and hidden sort keys with `DISTINCT` or set operations. Complex `ROWNUM` predicates, aggregation and deduplication with `ROWNUM`, and parent-child hierarchy traversal. |
| Set operators | `UNION`, `INTERSECT`, `MINUS`, `EXCEPT` and their `ALL` forms with explicit projections. Tests cover duplicate nulls, tuple multiplicities and common arity and literal-type errors, and Oracle alias resolution in mixed `MINUS ALL` queries. | Type checking for every mix of columns, binds, expressions and nested branches. Wildcards in the operands of `MINUS ALL`, `EXCEPT ALL` and `INTERSECT ALL`. |
| Expressions | Oracle arithmetic and concatenation precedence, null and empty-string concatenation, literal blank padding, some implicit conversions, three-valued predicates, `LIKE` and `CASE`. | Complete implicit conversion, CHAR comparison against stored columns, linguistic collation and full expression type inference. |
| Numeric and string functions | Decimal tie rounding, `TRUNC`, `MOD`, `NVL`/`NVL2`, `DECODE` short-circuiting with statically typed initial arms, `GREATEST`/`LEAST`, padding and search functions, raw conversion, limited `TO_CHAR` masks and `REGEXP_LIKE` conditions. `TRANSLATE` handles deletion and duplicate mappings. `ASCII` and `CHR` support AL32UTF8 with valid non-NUL characters. | Complete Oracle format models and globalization, full POSIX regex equivalence, the full function catalog, and `CHR` with NUL, invalid UTF-8 sequences, or national character set syntax. |
| Dates and types | Gregorian `DATE` literals, date arithmetic, month-end handling, date truncation, flexible date separators and exact `FX` masks, session date and timestamp format settings, Oracle base-100 wire numbers and literal exponent bounds, exact wide `NUMBER` storage, binds, comparisons and arithmetic, and byte/character lengths, CHAR padding and RAW. | Mixed numeric representations in some set and sort operations, every implicit conversion and rounding rule, intervals, other national character types, JSON, XML and object types. |
| Timestamps | `TIMESTAMP`, `TIMESTAMP WITH TIME ZONE` and `TIMESTAMP WITH LOCAL TIME ZONE`, fixed offsets, nine fractional digits in storage, literals, binds and fetches, session time zones, selected format masks, `TO_TIMESTAMP`, `TO_TIMESTAMP_TZ`, `EXTRACT`, casts and `AT TIME ZONE`. | Named regions and daylight-saving rules, datetime interval arithmetic and the complete format model. |
| Triggers | Before and after row and statement triggers, view `INSTEAD OF` triggers, `:OLD` and `:NEW`, trigger conditions, `UPDATE OF`, enable and disable, sequences, audit writes and rollback. | Compound and DDL triggers, complete compilation diagnostics, ordering controls and statement timing for compound DML. |
| Materialized views | Stored snapshots, immediate and deferred build, complete refresh on demand or commit, `DBMS_MVIEW.REFRESH`, staleness and dictionary views. | Fast refresh, materialized view logs, query rewrite, and full dependency and refresh semantics for complex queries. |
| Large objects | CLOB, NCLOB and BLOB column storage, null and empty values, `EMPTY_CLOB` and `EMPTY_BLOB`, conversion functions, selected `LENGTH`, `DBMS_LOB.GETLENGTH` and `DBMS_LOB.SUBSTR` behavior, and Thin and OCI locator reads with offsets. | Temporary and writable locators, direct LOB binds and output buffer defines, BFILE, SecureFiles and storage clauses, and the full set of SQL operations and datatype restrictions for LOBs. |
| DDL, DML and constraints | Create tables, views and indexes, CTAS, local private and public synonyms, view replacement, multi-column ADD, rename, DROP and TRUNCATE guards, defaults including `DEFAULT ON NULL`, primary-key and foreign-key validation, checks, bound DML and basic array DML. Supports adding and dropping named table-level checks and foreign keys, renaming named constraints, preserving child data with `DROP TABLE CASCADE CONSTRAINTS`, and commenting on schema objects. | Remote synonyms and database links, `RETURNING INTO`, deferred constraints, storage clauses, adding and dropping primary and unique keys, and general `ALTER TABLE` operations. |
| Compound DML | Local table targets for `MERGE` with table or query sources, matched updates, optional post-update deletes, unmatched inserts, branch filters, basic duplicate-match handling, and column and object privileges. Unconditional and conditional `INSERT ALL`, `INSERT FIRST`, `ELSE`, defaults and per-row sequence reuse. Failed statements roll back writes across targets. | Updatable view targets, remote objects, `LOG ERRORS`, and some duplicate-match and sequence behavior from Oracle's internal retries. |
| Sequences and identity | Global and session sequences, `NEXTVAL` and `CURRVAL`, multi-row allocation, cycle and bounds, cache metadata, restart, grants, sequence defaults, and identity `ALWAYS` and `BY DEFAULT [ON NULL]`. Identity columns support adding to existing data, generation changes, `START WITH LIMIT VALUE`, rename and removal. | Scalable and sharded sequences, some dependency and cache edge cases, adding an identity together with an inline primary or unique key, and crash allocation behavior described below. |
| Account and privilege administration | Password and schema-only accounts, built-in `SYS` and `SYSTEM`, `SYSDBA` on Thin and OCI, lock and expiry flags, roles with optional passwords, nested roles, default and session role selection, direct and `PUBLIC` grants, selected system privileges, table/view and column grants, delegation, and grant revocation. | Common users and roles, proxy and external authentication, administrative modes beyond `SYSDBA`, full password profiles and lockout policies, secure application roles, auditing, privileges on unsupported object types, and exact allocation for finite tablespace quotas. |
| Transactions | Rollback of a failed statement, savepoints, pre-DDL implicit commit, autocommit, disconnect rollback, `DBMS_TRANSACTION.LOCAL_TRANSACTION_ID` in SQL, committed state after process exit or restart. `SET TRANSACTION` accepts read-only, read/write and isolation clauses. `SELECT FOR UPDATE` supports basic local queries with `OF`, `NOWAIT`, `WAIT` and `SKIP LOCKED` syntax and opens a transaction. | Separate concurrent snapshots, distributed transactions, cross-client row-lock contention, named-transaction diagnostics, some optimizer-specific view and join lock rules, and application continuity. |
| Dictionary | Selected columns in `DUAL`, `V$VERSION`, `ALL_USERS`, the table/column/object views, `USER_VIEWS`, `USER_INDEXES`, `USER_IND_COLUMNS`, `NLS_SESSION_PARAMETERS` and the `USER_`/`ALL_` constraint and constraint-column views. Constraint rows cover named and generated primary, unique, foreign, CHECK and NOT NULL constraints and reference names. Comment, synonym, sequence and identity views have `USER_*`, `ALL_*` and `DBA_*` forms. Security views include account, role, system privilege, object grant, column grant and currently enabled privilege information, plus `V$PWFILE_USERS`. | Full column coverage, Oracle-generated name numbering, remaining `DBA_*` and most `V$*` views. |
| Errors and PL/SQL | Anonymous and nested blocks, standalone procedures and functions, scalar variables, named and default arguments, local `OUT` and `IN OUT`, IF and loops, exception handlers, static SQL, `SQL%ROWCOUNT` and related attributes, and procedure, argument and source metadata. Execution covers owner and invoker rights, `EXECUTE` grants and statement rollback. | Packages, overloaded and local declarations, cursors, collections, `%TYPE` and `%ROWTYPE`, dynamic SQL, client OUT binds, compiler diagnostics and dependency invalidation, and complete rights and error-stack semantics. |
| Clients | Password authentication and SQL over Oracle Net/TTC with `python-oracledb` Thin and Oracle Instant Client 21.24 via the optional OCI listener. Both listeners route by service name and share one active session per database. Native tests cover direct server-version calls, explicit describe, fetch, re-execute and reparse on a statement handle. | Native array DML and cached execution with binds, SQL*Plus and PL/SQL Developer coverage, TLS, DRCP and advanced bind types. SQL*Plus commands such as `DESCRIBE` and `SHOW` belong to the client. |
| Instance administration | `ALTER SYSTEM SET/RESET OPEN_CURSORS` with runtime and persistent scopes, enabling and disabling restricted sessions, and `CHECKPOINT` without committing current DML. Selected `V$PARAMETER`, `V$SYSTEM_PARAMETER`, and `V$INSTANCE` columns. | Instance startup and shutdown, other initialization parameters and `ALTER SYSTEM` operations, external parameter files, and physical storage administration. |

The live run used the `gvenzl/oracle-xe:21.3.0-slim-faststart` image and the `XEPDB1` service. [Oracle XE connection reference](https://docs.oracle.com/en/database/oracle/oracle-database/21/xeinl/connecting-oracle-database-free.html)

## Student SQL mistakes

Run `npm run test:student-sql` for the syntax, quoting, type conversion, missing-object, constraint and permission cases. Each case checks the error number and the sample rows immediately after the failure. The Thin comparison runs the same fixtures against Oracle XE.

## Classroom coverage

The website scores the project against 25 equally weighted teaching topics for introductory through intermediate Oracle SQL and PL/SQL. The 20 verified topics describe specific exercises with test evidence. The five pending topics and the full checklist are public. [Classroom coverage rubric](https://gtu-advanced-things.github.io/gturackle/#education-parity)

## Schema maintenance tests

The SQL comparison exercises comments, the comment dictionary, constraint validation of existing rows, constraint names and errors, and cascade drops. Local tests also cover comment visibility across schemas, materialized-view comments, persistence after a restart, and preservation of unrelated keys and indexes. Schema comments use the database file and follow table and column renames. Replacing a view clears its comments. [COMMENT](https://docs.oracle.com/en/database/oracle/oracle-database/21/sqlrf/COMMENT.html), [ALTER TABLE](https://docs.oracle.com/en/database/oracle/oracle-database/21/sqlrf/ALTER-TABLE.html), [DROP TABLE](https://docs.oracle.com/en/database/oracle/oracle-database/21/sqlrf/DROP-TABLE.html)

## Instance administration tests

The instance tests check memory and persistent cursor settings across rollback and restart, parse-only execution, permission checks, and restricted login behavior. A Thin integration test holds one cursor open and verifies ORA-01000 for a second cursor. The OCI adapter applies the configured limit to the explicitly described cursor handles it tracks. Live Oracle XE probes checked cursor parameter scopes, error numbers, the transaction behavior of checkpoints and parameter changes, and granting and revoking restricted logon access.

Persistent settings use the database file. If the settings change during an open transaction, the process holds the pending change in memory until commit, rollback, or disconnect. An abrupt stop before that point can lose the pending change.

## TOra desktop test

TOra commit `ba20ba5` with Oracle Instant Client 21.24 connected over the OCI listener. A worksheet displayed numeric, character and DATE results from `DUAL`, the database banner from `V$VERSION`, a 53-row `CONNECT BY LEVEL` result and an empty dictionary result. `CREATE TABLE`, `INSERT` and `COMMIT` from the worksheet persisted the expected row in the database file. The isolated profile used one worksheet and disabled the background object cache. Extended UI automation also hit a TOra worksheet-close crash in Qt. The separate native test exercises the OCI calls directly, including reparse on the same handle and empty result sets.

References for the client and protocol behavior. [TOra Oracle provider source](https://github.com/tora-tool/tora/blob/ba20ba5293b36242a8f590e50e1efd63568cb271/src/connection/tooracleconnection.cpp), [OCI statement functions](https://docs.oracle.com/en/database/oracle/oracle-database/21/lnoci/statement-functions.html)

## Run the SQL comparison

Run against the expected fixtures with Python and `oracledb` installed in the chosen interpreter.

```sh
ORACLE_LITE_TEST_PYTHON="$PWD/.venv/bin/python" npm run test:parity
```

For a live comparison, set `ORACLE_LITE_REFERENCE_DSN`, `ORACLE_LITE_REFERENCE_USER` and `ORACLE_LITE_REFERENCE_PASSWORD` in the environment as well. Use a test schema on Oracle 21c with permission to create tables, views and indexes, plus tablespace quota for the fixtures. The suite creates objects with random names and drops them after the run. Set `ORACLE_LITE_PARITY_REPORT=1` to display per-case outcomes.

## Account and privilege tests

The same 86 checks passed on Oracle Lite with Thin and Oracle Instant Client 21.24, and on Oracle XE 21.3 with both clients. The cases exercise account provisioning, logon errors, `SYSDBA` grants and revocation, inherited and password-protected roles, default roles, column grants, view access after revocation, and removal of dependent foreign keys.

`npm test` runs the file migration, password persistence and schema isolation tests. It also runs the account integration cases when `ORACLE_LITE_TEST_PYTHON` or `ORACLE_LITE_TEST_OCI_PYTHON` is set. To compare directly against a local Oracle 21c PDB, export `OLT_SECURITY_SYSTEM_PASSWORD` and `OLT_SECURITY_SYS_PASSWORD` for that database, then run the following. Add `--thick` when Oracle Instant Client is available. The script creates temporary users and roles and drops them after the run.

```sh
python test/security_client.py 127.0.0.1:1521/XEPDB1
```

## NUMBER, synonym and CTAS tests

The suite checks exact numeric binds and results, signed 38-digit primary keys, fixed-scale fractions, arithmetic and aggregates, key and precision errors, rollback, synonym chains and cycles, public and private name resolution, and dependency rebinding after synonym replacement. CTAS checks data and datatype copying, alias validation and the rules for inherited constraints. Restart tests exercise the SQLite file directly. Values rounded by earlier versions retain their stored precision after migration.

To run the same checks directly against an Oracle 21c test database, export `OLT_STORAGE_PASSWORD` for its `APP` account and `OLT_STORAGE_SYSTEM_PASSWORD` for its `SYSTEM` account. `APP` needs `CREATE SESSION`, `CREATE TABLE`, `CREATE VIEW`, `CREATE SYNONYM` and tablespace quota. The script creates named fixtures and removes them after the run. Add `--thick` for Oracle Instant Client.

```sh
python test/storage_client.py 127.0.0.1:1521/XEPDB1
```

## Sequence, identity and default tests

The same 122 cases check sequence allocation, permissions, rollback and savepoints, session replacement, identity definition and alteration, default expressions, and Oracle error numbers. The process recovery test kills a writer with uncommitted rows and verifies that the recovered database rolls those rows back and does not reuse the issued numbers.

Oracle Lite persists an allocation reservation for each global sequence before opening a write transaction. A clean commit, rollback or disconnect releases the unused portion. An abrupt stop can skip unused reservations, including for `NOCACHE` sequences. Each open transaction can consume up to one million reserved values per global sequence. This keeps sequence recovery and row recovery within one database file.

To run the same cases against Oracle 21c, export `OLT_SEQUENCE_PASSWORD` for the APP test account and `OLT_SEQUENCE_SYSTEM_PASSWORD` for SYSTEM. APP needs the table and view privileges from the SQL comparison, plus `CREATE SEQUENCE` and `CREATE SYNONYM`. Add `--thick` for Oracle Instant Client. The suite removes its named fixtures after executing.

```sh
python test/sequences_client.py 127.0.0.1:1521/XEPDB1
```

## Compound DML and transaction tests

The 108 cases cover merge row counts, post-update deletes, duplicate matches, conditional and unconditional multi-table inserts, rollback across all destinations, privilege checks, sequence allocation, 38-digit values, read-only transactions and locking query syntax. Unit tests cover source snapshots, batch dispatch, and resetting transaction state when a connection is replaced.

Compound DML materializes its source rows and merge keys. Each working set is limited to 100,000 rows and 16 MiB of values. Oracle's internal retries can consume more sequence numbers after a failed merge. Lock wait options describe the single-session SQL surface. Their contention behavior requires concurrent sessions.

To run the same cases against Oracle 21c, export `OLT_COMPOUND_PASSWORD` for the APP test account and `OLT_COMPOUND_SYSTEM_PASSWORD` for SYSTEM. APP needs `CREATE SESSION`, table quota, `CREATE TABLE` and `CREATE SEQUENCE`. Add `--thick` for Oracle Instant Client.

```sh
python test/compound_dml_client.py 127.0.0.1:1521/XEPDB1
```

## Stored program and LOB tests

The PL/SQL suite compares calls, return values, argument and source metadata, privileges, exceptions and transaction outcomes. It covers signed `PLS_INTEGER` bounds, null and overflowing loop bounds, exception scope, local `OUT` assignments after failed calls, and grants inherited through enabled roles.

The LOB suite checks SQL substring boundaries for stored LOBs, empty and null values, supplementary Unicode characters, binary contents, reads across cursors and values that span packets. Temporary CLOB expressions can still differ. Oracle XE raises ORA-22923 when `DBMS_LOB.SUBSTR(TO_CLOB('é😀z'), 1, 2)` would return only the first half of the surrogate pair, while Oracle Lite returns NULL. Unit tests cover truncated LOB requests, locator validation, both cache eviction limits, parse-only routine commands, and single-file persistence and migration.

For Oracle XE 21c, export `OLT_PLSQL_PASSWORD` and `OLT_LOB_PASSWORD` for APP and `OLT_PLSQL_SYSTEM_PASSWORD` for SYSTEM. APP needs `CREATE SESSION`, `CREATE TABLE`, `CREATE PROCEDURE` and a tablespace quota. Use `--thick` with Oracle Instant Client. The scripts remove their fixture objects and accounts.

```sh
python test/plsql_client.py 127.0.0.1:1521/XEPDB1
python test/lob_client.py 127.0.0.1:1521/XEPDB1
```

Standalone PL/SQL uses a parser with bounded nesting and an interpreter with a limit of 100,000 execution steps and 64 active routine calls per invocation. LOB locators are session-scoped snapshots.

## Specification references

- SQL grammar, type system and statement semantics. [Oracle 21c SQL Language Reference](https://docs.oracle.com/en/database/oracle/oracle-database/21/sqlrf/index.html)
- Quoted names, legacy joins, cursor parameters and restricted logons. [Database object names](https://docs.oracle.com/en/database/oracle/oracle-database/21/sqlrf/Database-Object-Names-and-Qualifiers.html), [Joins](https://docs.oracle.com/en/database/oracle/oracle-database/21/sqlrf/Joins.html), [ALTER SYSTEM](https://docs.oracle.com/en/database/oracle/oracle-database/21/sqlrf/ALTER-SYSTEM.html), [OPEN_CURSORS](https://docs.oracle.com/en/database/oracle/oracle-database/21/refrn/OPEN_CURSORS.html)
- Concatenation, arithmetic precedence and null behavior. [SQL Operators](https://docs.oracle.com/en/database/oracle/oracle-database/21/sqlrf/About-SQL-Operators.html), [Concatenation](https://docs.oracle.com/en/database/oracle/oracle-database/21/sqlrf/Concatenation-Operator.html)
- Row limiting, set multiplicities and pseudocolumns. [SELECT](https://docs.oracle.com/en/database/oracle/oracle-database/21/sqlrf/SELECT.html), [Set operators](https://docs.oracle.com/en/database/oracle/oracle-database/21/sqlrf/The-UNION-ALL-INTERSECT-MINUS-Operators.html), [ROWNUM](https://docs.oracle.com/en/database/oracle/oracle-database/21/sqlrf/ROWNUM-Pseudocolumn.html)
- Date masks, null substitution and conditional evaluation. [Format Models](https://docs.oracle.com/en/database/oracle/oracle-database/21/sqlrf/Format-Models.html), [NVL](https://docs.oracle.com/en/database/oracle/oracle-database/21/sqlrf/NVL.html), [DECODE](https://docs.oracle.com/en/database/oracle/oracle-database/21/sqlrf/DECODE.html)
- Character translation and AL32UTF8 byte sequences. [TRANSLATE](https://docs.oracle.com/en/database/oracle/oracle-database/21/sqlrf/TRANSLATE.html), [ASCII](https://docs.oracle.com/en/database/oracle/oracle-database/21/sqlrf/ASCII.html), [CHR](https://docs.oracle.com/en/database/oracle/oracle-database/21/sqlrf/CHR.html)
- Compound writes and explicit transaction modes. [MERGE](https://docs.oracle.com/en/database/oracle/oracle-database/21/sqlrf/MERGE.html), [INSERT](https://docs.oracle.com/en/database/oracle/oracle-database/21/sqlrf/INSERT.html), [SET TRANSACTION](https://docs.oracle.com/en/database/oracle/oracle-database/21/sqlrf/SET-TRANSACTION.html)
- Sequence creation, allocation, and restart. [CREATE SEQUENCE](https://docs.oracle.com/en/database/oracle/oracle-database/21/sqlrf/CREATE-SEQUENCE.html), [Sequence Pseudocolumns](https://docs.oracle.com/en/database/oracle/oracle-database/21/sqlrf/Sequence-Pseudocolumns.html), [ALTER SEQUENCE](https://docs.oracle.com/en/database/oracle/oracle-database/21/sqlrf/ALTER-SEQUENCE.html)
- Decimal precision, schema aliases and copied column attributes. [Data Types](https://docs.oracle.com/en/database/oracle/oracle-database/21/sqlrf/Data-Types.html), [CREATE SYNONYM](https://docs.oracle.com/en/database/oracle/oracle-database/21/sqlrf/CREATE-SYNONYM.html), [CREATE TABLE](https://docs.oracle.com/en/database/oracle/oracle-database/21/sqlrf/CREATE-TABLE.html)
- Constraint names and column positions. [ALL_CONSTRAINTS](https://docs.oracle.com/en/database/oracle/oracle-database/21/refrn/ALL_CONSTRAINTS.html), [ALL_CONS_COLUMNS](https://docs.oracle.com/en/database/oracle/oracle-database/21/refrn/ALL_CONS_COLUMNS.html)
- Error numbers, dictionary views and DDL commit behavior. [Database Error Messages](https://docs.oracle.com/en/database/oracle/oracle-database/21/errmg/index.html), [Database Reference](https://docs.oracle.com/en/database/oracle/oracle-database/21/refrn/toc.htm), [COMMIT](https://docs.oracle.com/en/database/oracle/oracle-database/21/sqlrf/COMMIT.html)
- Standalone subprograms, static SQL and exceptions. [PL/SQL Subprograms](https://docs.oracle.com/en/database/oracle/oracle-database/21/lnpls/plsql-subprograms.html), [Static SQL](https://docs.oracle.com/en/database/oracle/oracle-database/21/lnpls/static-sql.html), [PL/SQL Error Handling](https://docs.oracle.com/en/database/oracle/oracle-database/21/lnpls/plsql-error-handling.html), [CALL](https://docs.oracle.com/en/database/oracle/oracle-database/21/sqlrf/CALL.html)
- LOB null and empty semantics, offsets and lengths. [Detailed Semantics of SQL Operations on LOBs](https://docs.oracle.com/en/database/oracle/oracle-database/21/adlob/detailed-semantics-of-SQL-operations.html), [DBMS_LOB](https://docs.oracle.com/en/database/oracle/oracle-database/21/arpls/DBMS_LOB.html)
