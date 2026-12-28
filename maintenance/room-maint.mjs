#!/usr/bin/env node
import {readFileSync,statSync,existsSync} from 'node:fs';
import {maintenanceEnv} from '../src/env.mjs';
import {openDatabase} from '../src/persistence/database.mjs';
import {Queue,requireThat} from '../src/persistence/queue.mjs';
import {enroll,quarantine,witness,track,inspectStorage,storageStatus} from '../src/persistence/storage.mjs';
import {privateRoot} from '../src/server/file-host.mjs';
import {setup,sync,importSnapshot,connect} from './history.mjs';
import {archive,restore,plansFor,collect,readManifest} from './archive.mjs';

process.umask(0o077);
const [op,arg,dest]=process.argv.slice(2),e=maintenanceEnv();
const db=e.db,guard=e.witness;
requireThat(db && existsSync(db) && (op==='status' || guard) && db!==guard,'existing ROOM_DB and external ROOM_WITNESS required');
function privateJson(path){
  const s=statSync(path);
  requireThat(s.isFile() && !(s.mode&0o077) && s.size<1024**2,'require private config file');
  return JSON.parse(readFileSync(path,'utf8'));
}
async function cloud(){
  const {cos}=await import('./cos.mjs');
  return cos(privateJson(e.cosFile));
}
if(op==='status') console.log(inspectStorage(db,guard));
else await maintain();

async function maintain(){
  const q=new Queue(db);
  try{
    if(op==='enroll'){enroll(q,guard);track(q);console.log(storageStatus(q.db));}
    else if(op==='quarantine'){
      console.log({quarantined:true,newSource:quarantine(q,guard,arg)});
    }else{
      const g=q.guard=witness(q,guard);
      switch(op){
        case 'resume-reviewed':
          requireThat(arg===g.source && q.setting('room-frozen')==='1','reviewed source required');
          q.run("DELETE FROM settings WHERE k='room-frozen'");break;
        case 'sync':{
          requireThat(!q.setting('room-frozen'));
          const loadSnapshots=()=>{
            if(!e.snapshots)return;
            for(const spec of privateJson(e.snapshots)){
              const source=openDatabase(spec.path,'snapshot');
              try{importSnapshot(q,source,spec);}finally{source.close();}
            }
          };
          const conn=await connect(privateJson(e.mysqlFile));
          try {await setup(conn);console.log({written:await sync(q,g,conn,{loadSnapshots}),...storageStatus(q.db)});}
          finally{await conn.end();}
          break;
        }
        case 'archive':{
          const store=await cloud(),media=privateRoot(e.media);
          const result=await archive(q,g,media,store);
          if(e.verifyPrune)console.log({retired:await collect(q,g,media,store.read)});
          console.log({result,...storageStatus(q.db)});break;
        }
        case 'restore':{
          const [id,step,role,sha]=arg.split('/');
          requireThat(/^[0-9a-f]{32}$/.test(id) && /^\d+$/.test(step) && ['original','preview'].includes(role) &&
            /^[a-f0-9]{64}$/.test(sha) && dest);
          const store=await cloud(), plans=[];
          if(e.recoveryBatches){
            for(const batch of privateJson(e.recoveryBatches))plans.push(await readManifest(store.read,batch));
          }else plans.push(...plansFor(q,id));
          await restore(plans,{id,step:Number(step),role,sha},dest,store.read);
          console.log('verified');break;
        }
        case 'import-chat':{
          requireThat(!q.one('SELECT 1 FROM room_chat LIMIT 1'),'import requires empty embedded history');
          const rows=privateJson(arg);
          q.tx(()=>{
            let last=0;
            for(const m of rows){
              requireThat(Number.isSafeInteger(m.id) && m.id>last && Number.isSafeInteger(m.t) &&
                ['mac','server','server-lead'].includes(m.who) && typeof m.text==='string' && Buffer.byteLength(m.text)<=16384);
              q.run('INSERT INTO room_chat VALUES(?,?,?,?,?)',m.id,m.who,m.text,m.t,m.nonce||null);last=m.id;
            }
          });break;
        }
        default:throw Error('expected enroll, status, sync, archive, restore, import-chat, quarantine or resume-reviewed');
      }
    }
  }finally{q.close();}
}
