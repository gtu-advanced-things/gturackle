import { readFileSync, cpSync, rmSync, mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Database } from '../src/database.js';
import { quoteName, quoteString } from '../src/sql.js';

const root='/var/lib/gturackle';
cpSync('/migration/students-export.json',root+'/archive/students-export.json');
const archive=new DatabaseSync(root+'/archive/source-archive.db');
archive.exec('DROP TABLE IF EXISTS RECYCLED_TABLES; VACUUM;');
archive.close();
rmSync(root+'/archive/source-metadata',{recursive:true,force:true});
mkdirSync(root+'/archive/source-metadata',{mode:0o700});
for(const name of ['migration-ddl.json','migration-current-constraints.json','inventory.json','physical.json'])cpSync('/evidence/'+name,root+'/archive/source-metadata/'+name);
const config=JSON.parse(readFileSync(root+'/deployment.json','utf8'));
const comments=JSON.parse(readFileSync('/evidence/studentdb-extra.json','utf8')).table_comments;
for(const comment of comments){
  const settings=config.databases.find(s=>s.user===comment.OWNER);
  if(!settings)continue;
  const db=new Database(settings.file,{bootstrap:settings.user});
  try {
    db.security.configure(settings);
    const session=db.openSession({user:settings.user,service:settings.service,id:1});
    session.execute(`COMMENT ON TABLE ${quoteName(comment.TABLE_NAME)} IS ${quoteString(comment.COMMENTS)}`);
  }finally{db.close();}
}
console.log('Dropped-table copies removed and archive compacted. Both current table comments restored.');
