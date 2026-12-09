import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import { Database } from '../src/database.js';
function session(t){const db=new Database(':memory:');t.after(()=>db.close());return db.openSession({user:'APP',service:'ORCLPDB1',id:1});}
test('simple and searched CASE execute one branch, handle NULL and propagate signals',t=>{
 const s=session(t);s.execute('create table effects(n number)');
 s.execute('declare n number:=2;begin case n when 1 then insert into effects values(1);when 2 then insert into effects values(2);else insert into effects values(9);end case;case when n=2 then insert into effects values(3);else null;end case;end;');
 assert.deepEqual(s.execute('select * from effects order by n').rows,[[2n],[3n]]);
 assert.throws(()=>s.execute('begin case null when null then null;end case;end;'),e=>e.number===6592);
});
test('dynamic SQL executes real queries and DML with binds and preserves statement rollback',t=>{
 const s=session(t);s.execute('create table effects(n number)');
 s.execute("declare n number;begin execute immediate 'insert into effects values(:n)' using 7;execute immediate 'select n+1 from effects' into n;if n<>8 then raise_application_error(-20001,'bad dynamic query');end if;end;");
 assert.deepEqual(s.execute('select * from effects').rows,[[7n]]);
 assert.throws(()=>s.execute("begin execute immediate 'insert into effects values(:n)' using 9;raise_application_error(-20001,'undo');end;"),e=>e.number===20001);
 assert.deepEqual(s.execute('select * from effects').rows,[[7n]]);
});
test('explicit and implicit cursors support parameters, attributes, row records and automatic close',t=>{
 const s=session(t);s.execute('create table cursor_data(id number,n number)');s.execute('insert into cursor_data values(1,10)');s.execute('insert into cursor_data values(2,20)');
 s.execute(`declare cursor c(min_id number default 1) is select id,n from cursor_data where id>=min_id order by id;
 r cursor_data%rowtype;total number:=0;n cursor_data.n%type;
 begin
 if c%isopen then raise_application_error(-20001,'open');end if;
 open c(2);fetch c into r;
 if r.id<>2 or r.n<>20 or c%rowcount<>1 or not c%found then raise_application_error(-20001,'row');end if;
 fetch c into r;if not c%notfound then raise_application_error(-20001,'end');end if;close c;
 for item in c loop total:=total+item.n;end loop;
 for item in (select n from cursor_data) loop total:=total+item.n;end loop;
 n:=total;if n<>60 or c%isopen then raise_application_error(-20001,'sum');end if;
 end;`);
 assert.throws(()=>s.execute('declare cursor c is select 1 from dual;n number;begin fetch c into n;end;'),e=>e.number===1001);
 assert.throws(()=>s.execute('declare cursor c is select 1 from dual;begin open c;open c;end;'),e=>e.number===6511);
});
test('record types and collection values copy independently and expose collection methods',t=>{
 const s=session(t);
 s.execute(`declare type row_t is record(id number,note varchar2(20));a row_t;b row_t;
 type nums is table of number index by pls_integer;x nums;y nums;
 type texts is table of varchar2(20);v texts:=texts('a','b');
 begin a.id:=7;a.note:='hello';b:=a;b.id:=9;if a.id<>7 or b.id<>9 then raise_application_error(-20001,'record copy');end if;
 x(2):=20;x(-1):=10;y:=x;y(2):=99;
 if x.count<>2 or x.first<>-1 or x.last<>2 or x.next(-1)<>2 or x.prior(2)<>-1 or x(2)<>20 then raise_application_error(-20001,'array');end if;
 x.delete(-1);if x.exists(-1) then raise_application_error(-20001,'delete');end if;
 v.extend;v(3):='c';v.trim;
 if v.count<>2 or v(2)<>'b' then raise_application_error(-20001,'nested');end if;
 end;`);
 assert.throws(()=>s.execute('declare type nums is table of number;x nums;begin x.extend;end;'),e=>e.number===6531);
 assert.throws(()=>s.execute('declare type nums is table of number index by pls_integer;x nums;n number;begin n:=x(1);end;'),e=>e.number===1403);
});
test('BULK COLLECT, limited cursor fetches and FORALL use real data and row counts',t=>{
 const s=session(t);s.execute('create table bulk_data(id number primary key,n number)');
 s.execute(`declare type nums is table of number index by pls_integer;ids nums;vals nums;
 cursor c is select id,n from bulk_data order by id;total number:=0;
 begin
 for i in 1..5 loop ids(i):=i;vals(i):=i*10;end loop;
 forall i in 1..ids.count insert into bulk_data values(ids(i),vals(i));
 if sql%rowcount<>5 or sql%bulk_rowcount(3)<>1 then raise_application_error(-20001,'forall');end if;
 select id,n bulk collect into ids,vals from bulk_data order by id;
 if ids.count<>5 or vals(4)<>40 then raise_application_error(-20001,'collect');end if;
 open c;loop fetch c bulk collect into ids,vals limit 2;exit when ids.count=0;total:=total+ids.count;end loop;close c;
 if total<>5 then raise_application_error(-20001,'fetch');end if;
 select id bulk collect into ids from bulk_data where 1=0;
 if ids.count<>0 then raise_application_error(-20001,'empty');end if;
 end;`);
 assert.deepEqual(s.execute('select count(*) from bulk_data').rows,[[5n]]);
});
test('local subprograms recurse, capture outer variables and copy OUT parameters on success',t=>{
 const s=session(t);
 s.execute(`declare base number:=10;result number:=1;
 function factorial(n number) return number is begin if n<=1 then return 1;end if;return n*factorial(n-1);end;
 procedure add_base(x in out number) is begin x:=x+base;end;
 begin add_base(result);if result<>11 or factorial(5)<>120 then raise_application_error(-20001,'local routines');end if;end;`);
});
test('packages separate specification/body, maintain session state and expose SQL functions',t=>{
 const s=session(t);
 s.execute(`create package counter_pkg as n number:=0;procedure add_value(v number);function current_value return number;end;`);
 s.execute(`create package body counter_pkg as private_n number:=10;
 procedure add_value(v number) is begin n:=n+v;end;
 function current_value return number is begin return n+private_n;end;
 begin n:=1;end;`);
 s.execute('begin counter_pkg.add_value(4);if counter_pkg.current_value()<>15 then raise_application_error(-20001,\'package state\');end if;end;');
 assert.deepEqual(s.execute('select counter_pkg.current_value() from dual').rows,[[15n]]);
 assert.deepEqual(s.execute("select procedure_name from user_procedures where object_name='COUNTER_PKG' and procedure_name is not null order by procedure_name").rows,[['ADD_VALUE'],['CURRENT_VALUE']]);
 assert.deepEqual(s.execute("select argument_name from user_arguments where package_name='COUNTER_PKG' and object_name='ADD_VALUE'").rows,[['V']]);
 assert.deepEqual(s.execute("select object_type from user_objects where object_name='COUNTER_PKG' order by object_type").rows,[['PACKAGE'],['PACKAGE BODY']]);
 s.execute('begin counter_pkg.n:=7;end;');
 assert.deepEqual(s.execute('select counter_pkg.current_value() from dual').rows,[[17n]]);
 assert.throws(()=>s.execute('begin counter_pkg.private_n:=99;end;'),e=>e.number===6550);
 s.execute('drop package body counter_pkg');
 assert.throws(()=>s.execute('begin counter_pkg.add_value(1);end;'),e=>[4068,4067].includes(e.number));
 s.execute('drop package counter_pkg');
});
test('REF CURSOR variables fetch locally and bound cursor outputs carry real column metadata',t=>{
 const s=session(t);
 s.execute(`declare c sys_refcursor;n number;begin open c for select 42 n from dual;fetch c into n;close c;if n<>42 then raise_application_error(-20001,'ref cursor');end if;end;`);
 const result=s.execute('begin open :rc for select 42 n from dual;end;',[null],{returnBinds:true});
 assert.deepEqual(result.outBinds[0].cursor.rows,[[42n]]);
 assert.equal(result.outBinds[0].cursor.columns[0].name,'N');
});
test('nested dynamic PL/SQL preserves OUT values and the outer statement rollback boundary',t=>{
 const s=session(t);s.execute('create table effects(n number)');
 s.execute("declare n number:=5;begin execute immediate 'begin :v:=:v+2;end;' using in out n;if n<>7 then raise_application_error(-20001,'out');end if;end;");
 assert.throws(()=>s.execute("begin insert into effects values(1);execute immediate 'begin insert into effects values(2);end;';raise_application_error(-20001,'rollback both');end;"),e=>e.number===20001);
 assert.deepEqual(s.execute('select * from effects').rows,[]);
});
test('schema-qualified package calls, public package types and cursor anchored records resolve correctly',t=>{
 const s=session(t);s.execute('create package public_types as type nums is table of number;function twice(n number) return number;end;');s.execute('create package body public_types as function twice(n number) return number is begin return n*2;end;end;');
 s.execute(`declare v public_types.nums:=public_types.nums();cursor c is select 42 n from dual;r c%rowtype;
 begin v.extend;v(1):=app.public_types.twice(2);open c;fetch c into r;close c;if v(1)<>4 or r.n<>42 then raise_application_error(-20001,'qualified');end if;end;`);
 assert.deepEqual(s.execute('select app.public_types.twice(3) from dual').rows,[[6n]]);
});

test('SAVE EXCEPTIONS exposes each failed iteration and mapped exceptions preserve SQLCODE',t=>{
 const s=session(t);s.execute('create table bulk_errors(id number primary key)');
 s.execute(`declare type nums is table of number index by pls_integer;v nums;
 bulk_failure exception;pragma exception_init(bulk_failure,-24381);
 begin v(1):=1;v(2):=1;v(3):=2;v(4):=2;
 begin forall i in 1..4 save exceptions insert into bulk_errors values(v(i));
 exception when bulk_failure then
 if sqlcode<>-24381 or sql%bulk_exceptions.count<>2 or sql%bulk_exceptions(1).error_index<>2
 or sql%bulk_exceptions(2).error_index<>4 or sql%bulk_exceptions(1).error_code<>1
 or sql%bulk_rowcount(1)<>1 or sql%bulk_rowcount(2)<>0 or sql%rowcount<>2
 then raise_application_error(-20001,'bulk diagnostics');end if;end;
 end;`);
 assert.deepEqual(s.execute('select id from bulk_errors order by id').rows,[[1n],[2n]]);
 s.execute("declare e exception;pragma exception_init(e,-20002);begin raise e;exception when e then if sqlcode<>-20002 then raise_application_error(-20001,'mapped raise');end if;end;");
});

test('shared Oracle parity examples execute against the engine',t=>{
 const s=session(t),cases=JSON.parse(readFileSync(new URL('./plsql_advanced_cases.json',import.meta.url),'utf8'));
 for(const sql of cases.setup)s.execute(sql);
 for(const example of cases.cases)assert.doesNotThrow(()=>s.execute(example.sql),example.name);
});

test('persisted packages isolate session state, enforce EXECUTE grants and invalidate old bodies',t=>{
 const dir=mkdtempSync(join(tmpdir(),'plsql-packages-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'data.db');const first=new Database(file);t.after(()=>first.close());
 first.security.configure({authKey:'package-test-key',password:'test-password',sysPassword:'sys-test-password',systemPassword:'system-test-password'});
 const app=first.openSession({user:'APP',service:'ORCLPDB1',id:1});
 app.execute('create package state_pkg as n number:=1;procedure add_value(v number);function value_now return number;end;');
 app.execute('create package body state_pkg as procedure add_value(v number) is begin n:=n+v;end;function value_now return number is begin return n;end;end;');
 const second=new Database(file);t.after(()=>second.close());const other=second.openSession({user:'APP',service:'ORCLPDB1',id:2});
 app.execute('begin state_pkg.add_value(4);end;');
 assert.deepEqual(app.execute('select state_pkg.value_now() from dual').rows,[[5n]]);
 assert.deepEqual(other.execute('select state_pkg.value_now() from dual').rows,[[1n]]);
 const adminDb=new Database(file);t.after(()=>adminDb.close());
 const admin=adminDb.openSession({user:'SYSTEM',service:'ORCLPDB1',id:3});
 admin.execute('create user pkg_reader identified by "reader-test-password"');admin.execute('grant create session to pkg_reader');
 const readerDb=new Database(file);t.after(()=>readerDb.close());
 const reader=readerDb.openSession({user:'PKG_READER',service:'ORCLPDB1',id:4});
 assert.throws(()=>reader.execute('begin app.state_pkg.add_value(1);end;'),e=>[1031,6550].includes(e.number));
 app.execute('grant execute on state_pkg to pkg_reader');
 reader.execute('begin app.state_pkg.add_value(2);end;');
 assert.deepEqual(reader.execute('select app.state_pkg.value_now() from dual').rows,[[3n]]);
 app.execute('create or replace package body state_pkg as procedure add_value(v number) is begin n:=n+v;end;function value_now return number is begin return n+10;end;end;');
 assert.throws(()=>other.execute('begin if state_pkg.value_now()=0 then null;end if;end;'),e=>e.number===4068);
 assert.deepEqual(other.execute('select state_pkg.value_now() from dual').rows,[[11n]]);
});
