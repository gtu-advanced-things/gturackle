// Read-only logical snapshot for checking classroom data across engine updates.
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { dictionaryViews } from '../src/sql.js';
import { instanceCatalog } from '../src/instance.js';
import { commentsCatalog } from '../src/comments.js';
const root=process.argv[2]??'/var/lib/gturackle';
const config=JSON.parse(readFileSync(root+'/deployment.json','utf8'));
const dictionary=new Set([...dictionaryViews,...instanceCatalog.values(),...commentsCatalog.values()]);
const preserve=new Set(['sqlite_sequence','ORA_LITE_PROGRAMS','ORA_LITE_SEQUENCES','ORA_LITE_SYNONYMS','ORA_LITE_COMMENTS','ORA_LITE_TRIGGERS','ORA_LITE_MVIEWS',
 'ORA_LITE_USERS','ORA_LITE_ROLES','ORA_LITE_ROLE_GRANTS','ORA_LITE_SYSTEM_GRANTS','ORA_LITE_OBJECT_GRANTS','ORA_LITE_SECURITY']);
const userObject=name=>!dictionary.has(name)&&(!name.startsWith('ORA_LITE_')||name.startsWith('ORA_LITE_S_'))&&!name.startsWith('sqlite_');
const stringify=value=>JSON.stringify(value,(_,v)=>typeof v==='bigint'?{integer:String(v)}:v instanceof Uint8Array?{blob:Buffer.from(v).toString('hex')}:v);
const quote=name=>'"'+name.replaceAll('"','""')+'"';
const result=[];
for(const settings of [config.primary,...config.databases]){
 const file=settings.file.replace('/var/lib/gturackle',root);
 const db=new DatabaseSync(file,{readOnly:true});
 try{
  const integrity=db.prepare('PRAGMA integrity_check').get().integrity_check;
  if(integrity!=='ok')throw new Error(settings.user+' integrity: '+integrity);
  const hash=createHash('sha256');let rows=0,tables=0;
  const objects=db.prepare("select type,name,tbl_name,sql from sqlite_schema where type in ('table','index','view','trigger') order by name").all();
  for(const object of objects){
   if(userObject(object.name))hash.update(stringify(object)+'\n');
   if(object.type!=='table'||!userObject(object.name)&&!preserve.has(object.name))continue;
   const q=db.prepare('select * from '+quote(object.name));q.setReadBigInts(true);
   const data=q.all().map(stringify).sort();
   hash.update(object.name+'\n'+data.join('\n')+'\n');
   if(userObject(object.name)){tables++;rows+=data.length;}
  }
  result.push({user:settings.user,tables,rows,sha256:hash.digest('hex'),integrity});
 }finally{db.close();}
}
console.log(JSON.stringify(result,null,2));
