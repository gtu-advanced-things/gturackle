import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Database } from '../src/database.js';
import assert from 'node:assert/strict';

const root='/var/lib/gturackle';
const config=JSON.parse(readFileSync(root+'/deployment.json','utf8'));
const expected=JSON.parse(readFileSync('/evidence/migration-current-constraints.json','utf8'));
const report={databases_checked:0,constraints_checked:0,archive_checked:false,export_hashes:{}};
for(const settings of [config.primary,...config.databases]){
  const db=new Database(settings.file,{bootstrap:settings.user});
  try {
    db.security.configure(settings);
    const session=db.openSession({user:settings.user,service:settings.service,id:1});
    assert.deepEqual(db.connection.prepare('PRAGMA integrity_check').all().map(r=>r.integrity_check),['ok']);
    assert.equal(db.connection.prepare('PRAGMA foreign_key_check').all().length,0);
    if(settings.service.startsWith('STUDENT')){
      const counts={};
      for(const c of expected.constraints.filter(c=>c.OWNER===settings.user))counts[c.CONSTRAINT_TYPE]=(counts[c.CONSTRAINT_TYPE]??0)+1;
      const actual=Object.fromEntries(session.execute('select constraint_type,count(*) from user_constraints group by constraint_type').rows.map(([type,n])=>[type,Number(n)]));
      assert.deepEqual(actual,counts,settings.user+' constraint counts');
      report.constraints_checked+=Object.values(actual).reduce((n,v)=>n+v,0);
    }
    report.databases_checked++;
  }finally{db.close();}
}
const archive=new DatabaseSync(root+'/archive/source-archive.db');
try {
  assert.equal(archive.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  assert.equal(archive.prepare("select count(*) n from sqlite_master where name='RECYCLED_TABLES'").get().n,0);
  report.dropped_tables_excluded=true;
  report.ords_tables=archive.prepare('select count(*) n from ORDS_TABLES').get().n;
  report.ords_rows=archive.prepare('select sum(json_array_length(ROWS_JSON)) n from ORDS_TABLES').get().n;
  report.archive_checked=true;
}finally{archive.close();}
for(const name of ['students-export.json','ords-export.json']){
  const expectedHash=createHash('sha256').update(readFileSync('/migration/'+name)).digest('hex');
  const actualHash=createHash('sha256').update(readFileSync(root+'/archive/'+name)).digest('hex');
  assert.equal(actualHash,expectedHash,name+' archive checksum');report.export_hashes[name]=actualHash;
}
writeFileSync(root+'/offline-verification.json',JSON.stringify(report,null,2)+'\n',{mode:0o600});
console.log(JSON.stringify(report,null,2));
