// Run with the listener stopped. Database startup applies versioned catalog migrations.
import { readFileSync } from 'node:fs';
import { Database } from '../src/database.js';
const root='/var/lib/gturackle';
const config=JSON.parse(readFileSync(root+'/deployment.json','utf8'));
for(const settings of [config.primary,...config.databases]){
 const db=new Database(settings.file,{bootstrap:settings.user});
 try{
  db.security.configure(settings);
  db.openSession({user:settings.user,service:settings.service,id:1});
  const integrity=db.connection.prepare('pragma integrity_check').get().integrity_check;
  if(integrity!=='ok')throw new Error(settings.user+': '+integrity);
  console.log(JSON.stringify({user:settings.user,version:db.connection.prepare('pragma user_version').get().user_version,integrity}));
 }finally{db.close();}
}
