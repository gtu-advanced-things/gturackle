import { mkdirSync, readFileSync, writeFileSync, existsSync, cpSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Database } from '../src/database.js';
import { tokenize, splitTopLevel, quoteName, quoteString } from '../src/sql.js';

const root='/var/lib/gturackle';
const input='/migration';
const source=JSON.parse(readFileSync(input+'/students-export.json','utf8'));
const credentials=JSON.parse(readFileSync(input+'/credentials.json','utf8'));
const ddls=JSON.parse(readFileSync('/evidence/migration-ddl.json','utf8')).ddl;
const sourceInventory=JSON.parse(readFileSync(existsSync('/evidence/migration-current-constraints.json')?'/evidence/migration-current-constraints.json':'/evidence/studentdb.json','utf8'));
const reports=[];
const config={primary:null,databases:[],serviceAliases:{STUDENTDB:{}}};
const random=()=>randomBytes(24).toString('base64url');
const q=quoteName;
const qualified=(owner,name)=>q(owner)+'.'+q(name);
const literal=(value,type)=>{
  if(value===null)return 'NULL';
  if(type==='NUMBER')return String(value);
  if(type==='DATE')return `TO_DATE(${quoteString(value.replace('T',' '))},'YYYY-MM-DD HH24:MI:SS')`;
  if(type.startsWith('TIMESTAMP'))return 'TIMESTAMP '+quoteString(value.replace('T',' '));
  if(value && typeof value==='object' && value.base64)return `HEXTORAW('${Buffer.from(value.base64,'base64').toString('hex')}')`;
  return quoteString(value);
};
function initialize(service,user,password) {
  const dir=service==='ORCLPDB1'?root:`${root}/databases/db-${service}`;
  mkdirSync(dir,{recursive:true,mode:0o700});
  const file=dir+'/classroom.db';
  if(existsSync(file))throw new Error('Refusing to replace '+file);
  const settings={file,service,user,password,authKey:random(),systemPassword:random(),sysPassword:random()};
  const db=new Database(file,{bootstrap:user});db.security.configure(settings);
  db.security.run('INSERT INTO ORA_LITE_SECURITY VALUES (?,?)','cli.credentials',JSON.stringify(settings));
  return {db,settings,session:db.openSession({user,service,id:1})};
}
function execute(session,sql,label) {
  try {return session.execute(sql);}
  catch(error) {throw new Error(`${label}: ${error.message}\nSQL: ${sql}`,{cause:error});}
}
function tableConstraintParts(ddl) {
  const tokens=tokenize(ddl);
  const start=tokens.findIndex(t=>t.value==='(');
  let depth=0,end;
  for(let i=start;i<tokens.length;i++){
    if(tokens[i].value==='(')depth++;
    if(tokens[i].value===')'&&--depth===0){end=i;break;}
  }
  return splitTopLevel(tokens.slice(start+1,end)).filter(part=>['CONSTRAINT','PRIMARY','FOREIGN','CHECK','UNIQUE'].includes(part[0].value))
    .map(part=>{
      const last=part.at(-1);let tail=last.offset-1+last.value.length;
      if(last.kind==='identifier'||last.kind==='string')tail+=2;
      return ddl.slice(part[0].offset-1,tail).replace(/\bUSING\s+INDEX\b/gi,'').replace(/\bENABLE\b/gi,'').trim();
    });
}
function dataType(col) {
  let typ=col.DATA_TYPE;
  if(typ==='NUMBER'&&col.DATA_PRECISION!==null&&col.DATA_PRECISION!==undefined)typ+=`(${col.DATA_PRECISION},${col.DATA_SCALE??0})`;
  if(['VARCHAR2','CHAR'].includes(typ))typ+=`(${col.CHAR_USED==='C'?col.CHAR_LENGTH:col.DATA_LENGTH}${col.CHAR_USED==='C'?' CHAR':''})`;
  if(typ==='RAW')typ+=`(${col.DATA_LENGTH})`;
  if(typ==='LONG')typ='CLOB';
  return typ;
}
function explicitNotNull(ddl,column) {
  const tokens=tokenize(ddl);
  const start=tokens.findIndex(t=>t.value==='(');
  let depth=0,end;
  for(let i=start;i<tokens.length;i++){
    if(tokens[i].value==='(')depth++;
    if(tokens[i].value===')'&&--depth===0){end=i;break;}
  }
  const field=splitTopLevel(tokens.slice(start+1,end)).find(part=>part[0].value===column);
  if(!field)return false;
  depth=0;
  return field.some((token,i)=>{
    if(token.value==='(')depth++;
    if(token.value===')')depth--;
    return depth===0&&token.kind==='word'&&token.value==='NOT'&&field[i+1]?.value==='NULL';
  });
}
function identityOptions(identity,sequences,rows,col) {
  const seq=sequences.find(s=>s.SEQUENCE_NAME===identity.SEQUENCE_NAME);
  if(!seq)throw new Error('Missing identity sequence '+identity.SEQUENCE_NAME);
  const step=BigInt(seq.INCREMENT_BY);
  let next=BigInt(seq.LAST_NUMBER);
  const index=rows.columns.findIndex(c=>c.COLUMN_NAME===col.COLUMN_NAME);
  for(const row of rows.rows){
    if(row[index]===null)continue;
    const candidate=BigInt(row[index])+step;
    if(step>0n&&candidate>next||step<0n&&candidate<next)next=candidate;
  }
  return `START WITH ${next} INCREMENT BY ${step} MINVALUE ${seq.MIN_VALUE} MAXVALUE ${seq.MAX_VALUE} ${seq.CYCLE_FLAG==='Y'?'CYCLE':'NOCYCLE'} ${Number(seq.CACHE_SIZE)>0?'CACHE '+seq.CACHE_SIZE:'NOCACHE'} ${seq.ORDER_FLAG==='Y'?'ORDER':'NOORDER'}`;
}
function importStudent(student) {
  const owner=student.username;
  const {db,session,settings}=initialize(owner,owner,credentials[owner]);
  const foreign=[];const always=[];let rows=0;
  try {
    for(const table of student.tables){
      const name=table.table_name;
      const ddl=ddls.find(d=>d.OWNER===owner&&d.OBJECT_TYPE==='TABLE'&&d.OBJECT_NAME===name)?.DDL;
      if(!ddl)throw new Error('Source DDL missing '+owner+'.'+name);
      const fields=table.columns.map(col=>{
        let text=q(col.COLUMN_NAME)+' '+dataType(col);
        const identity=student.identities.find(i=>i.TABLE_NAME===name&&i.COLUMN_NAME===col.COLUMN_NAME);
        if(identity){
          text+=' GENERATED BY DEFAULT AS IDENTITY ('+identityOptions(identity,student.sequences,table,col)+')';
          if(identity.GENERATION_TYPE==='ALWAYS')always.push([name,col.COLUMN_NAME]);
        }else if(col.DATA_DEFAULT)text+=' DEFAULT '+col.DATA_DEFAULT.trim();
        // Primary keys already imply non-nullability. Preserve the distinction
        // between that and an independently declared NOT NULL constraint.
        if(col.NULLABLE==='N'&&explicitNotNull(ddl,col.COLUMN_NAME))text+=' NOT NULL';
        return text;
      });
      for(let part of tableConstraintParts(ddl)){
        if(/\bFOREIGN\s+KEY\b/i.test(part)){
          if(!/^CONSTRAINT\b/i.test(part)){
            const names=tokenize(part.match(/FOREIGN\s+KEY\s*\(([^)]*)\)/i)[1]).filter(t=>t.kind==='identifier'||t.kind==='word').map(t=>t.value);
            const match=sourceInventory.constraints.find(c=>c.OWNER===owner&&c.TABLE_NAME===name&&c.CONSTRAINT_TYPE==='R'&&JSON.stringify(sourceInventory.constraint_columns.filter(k=>k.OWNER===owner&&k.TABLE_NAME===name&&k.CONSTRAINT_NAME===c.CONSTRAINT_NAME).map(k=>k.COLUMN_NAME))===JSON.stringify(names));
            if(!match)throw new Error('Missing source foreign key metadata '+owner+'.'+name);
            part='CONSTRAINT '+q(match.CONSTRAINT_NAME)+' '+part;
          }
          foreign.push(`ALTER TABLE ${qualified(owner,name)} ADD ${part}`);
        }
        else fields.push(part);
      }
      execute(session,`CREATE TABLE ${qualified(owner,name)} (${fields.join(',\n')})`,owner+'.'+name+' DDL');
    }
    // All inserts precede triggers, and foreign keys are validated after all rows load.
    for(const table of student.tables){
      const columns=table.columns;
      for(const row of table.rows){
        const values=row.map((value,i)=>literal(value,columns[i].DATA_TYPE));
        execute(session,`INSERT INTO ${qualified(owner,table.table_name)} (${columns.map(c=>q(c.COLUMN_NAME)).join(',')}) VALUES (${values.join(',')})`,owner+'.'+table.table_name+' data');rows++;
      }
    }
    session.commit();
    for(const sql of foreign)execute(session,sql,owner+' foreign key');
    for(const [table,column] of always)execute(session,`ALTER TABLE ${qualified(owner,table)} MODIFY (${q(column)} GENERATED ALWAYS AS IDENTITY)`,owner+' identity mode');
    for(const type of ['INDEX','SEQUENCE','VIEW','SYNONYM','FUNCTION','TRIGGER']){
      for(const record of ddls.filter(d=>d.OWNER===owner&&d.OBJECT_TYPE===type)){
        let sql=record.DDL.trim().replace(/\b(?:FORCE|EDITIONABLE)\s+/gi,'');
        if(type==='TRIGGER')sql=sql.replace(/\s+ALTER\s+TRIGGER[\s\S]*$/i,'').replace(/SELECT\s+([A-Za-z0-9_$#]+\.NEXTVAL)\s+INTO\s+(:NEW\.[A-Za-z0-9_$#]+)\s+FROM\s+DUAL\s*;/gi,'$2 := $1;');
        execute(session,sql,owner+'.'+record.OBJECT_NAME+' '+type);
      }
    }
    const comments=JSON.parse(readFileSync('/evidence/studentdb-extra.json','utf8')).table_comments;
    for(const comment of comments.filter(c=>c.OWNER===owner))execute(session,`COMMENT ON TABLE ${qualified(owner,comment.TABLE_NAME)} IS ${quoteString(comment.COMMENTS)}`,owner+' table comment');
    const count=session.execute('SELECT COUNT(*) FROM USER_TABLES').rows[0][0];
    if(Number(count)!==student.tables.length)throw new Error('Table verification failed for '+owner);
    // Bootstrap grants are broad; replace them with captured student permissions.
    const admin=db.openSession({user:'SYSTEM',service:owner,id:2});
    execute(admin,'CREATE ROLE STUDENT_ROLE',owner+' role');
    execute(admin,'GRANT CREATE SESSION, CREATE TABLE, CREATE VIEW, CREATE SEQUENCE, CREATE PROCEDURE, CREATE TRIGGER, CREATE SYNONYM, CREATE MATERIALIZED VIEW TO STUDENT_ROLE',owner+' role privileges');
    db.security.run('DELETE FROM ORA_LITE_SYSTEM_GRANTS WHERE GRANTEE=?',owner);
    execute(admin,`GRANT STUDENT_ROLE TO ${q(owner)}`,owner+' default role');
    execute(admin,`GRANT CREATE TABLE, CREATE MATERIALIZED VIEW TO ${q(owner)}`,owner+' direct privileges');
    execute(admin,`ALTER USER ${q(owner)} QUOTA 500 M ON USERS`,owner+' quota');
    if(owner==='STUDENT05'){
      execute(admin,`GRANT CREATE ANY VIEW, UNLIMITED TABLESPACE TO ${q(owner)}`,owner+' captured exceptions');
      execute(admin,`GRANT CONNECT, RESOURCE TO ${q(owner)}`,owner+' other roles');
      execute(admin,`ALTER USER ${q(owner)} DEFAULT ROLE STUDENT_ROLE`,owner+' defaults');
    }
    reports.push({service:owner,tables:student.tables.length,rows,views:ddls.filter(d=>d.OWNER===owner&&d.OBJECT_TYPE==='VIEW').length});
    config.databases.push(settings);config.serviceAliases.STUDENTDB[owner]=owner;
    console.log(owner,student.tables.length,'tables;',rows,'rows; schema objects imported');
  }finally{db.close();}
}

for(const student of source.students)importStudent(student);
const ords=JSON.parse(readFileSync(input+'/ords-export.json','utf8'));
// ORDS tables remain queryable for administration; its Oracle package runtime is
// not implemented by this engine. Preserve the package source in the archive.
const {db,settings}=initialize('ORCLPDB1','APP',random());
try {
  const admin=db.openSession({user:'SYSTEM',service:'ORCLPDB1',id:1});
  execute(admin,'CREATE USER ORDS_METADATA NO AUTHENTICATION','ORDS owner');
  execute(admin,'ALTER USER ORDS_METADATA QUOTA UNLIMITED ON USERS','ORDS quota');
  for(const table of ords.tables){
    const fields=table.columns.map(col=>q(col.COLUMN_NAME)+' '+dataType(col)+(col.NULLABLE==='N'?' NOT NULL':''));
    execute(admin,`CREATE TABLE ${qualified('ORDS_METADATA',table.table_name)} (${fields.join(',')})`,'ORDS '+table.table_name);
    for(const row of table.rows){
      const values=table.columns.map(col=>literal(row[col.COLUMN_NAME],col.DATA_TYPE));
      execute(admin,`INSERT INTO ${qualified('ORDS_METADATA',table.table_name)} VALUES (${values.join(',')})`,'ORDS data '+table.table_name);
    }
  }
  admin.commit();
}finally{db.close();}
config.primary=settings;
mkdirSync(root+'/archive',{mode:0o700});
for(const name of ['students-export.json','ords-export.json'])cpSync(input+'/'+name,root+'/archive/'+name);
const archive=new DatabaseSync(root+'/archive/source-archive.db');
archive.exec('CREATE TABLE ORDS_TABLES (OWNER TEXT,TABLE_NAME TEXT PRIMARY KEY,COLUMNS_JSON TEXT,ROWS_JSON TEXT); CREATE TABLE ORDS_SOURCE (NAME TEXT,TYPE TEXT,LINE INTEGER,TEXT TEXT);');
const ordsInsert=archive.prepare('INSERT INTO ORDS_TABLES VALUES(?,?,?,?)');
for(const table of ords.tables)ordsInsert.run(table.owner,table.table_name,JSON.stringify(table.columns),JSON.stringify(table.rows));
const sourceInsert=archive.prepare('INSERT INTO ORDS_SOURCE VALUES(?,?,?,?)');
for(const line of ords.stored_source)sourceInsert.run(line.NAME,line.TYPE,line.LINE,line.TEXT);
archive.close();
mkdirSync(root+'/archive/source-metadata',{mode:0o700});
for(const name of ['migration-ddl.json','migration-current-constraints.json','inventory.json','physical.json'])cpSync('/evidence/'+name,root+'/archive/source-metadata/'+name);
writeFileSync(root+'/deployment.json',JSON.stringify(config,null,2),{mode:0o600});
writeFileSync(root+'/import-report.json',JSON.stringify(reports,null,2),{mode:0o600});
console.log('Archive retained; imported',reports.reduce((n,r)=>n+r.tables,0),'current tables and',reports.reduce((n,r)=>n+r.rows,0),'rows.');
