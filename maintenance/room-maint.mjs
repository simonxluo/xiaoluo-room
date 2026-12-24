#!/usr/bin/env node
import {readFileSync,statSync,existsSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {Queue,requireThat} from '../src/queue.mjs';
import {enroll,quarantine,witness,track} from '../src/storage.mjs';
import {privateRoot} from '../src/file-host.mjs';
import {setup,sync,importSnapshot,connect} from './history.mjs';
import {archive,restore,plansFor,collect,readManifest} from './archive.mjs';

process.umask(0o077);
const [op,arg,dest]=process.argv.slice(2),e=process.env;
const db=e.ROOM_DB,guard=e.ROOM_WITNESS;
requireThat(db && guard && existsSync(db) && db!==guard,'existing ROOM_DB and external ROOM_WITNESS required');
function privateJson(path){
  const s=statSync(path);
  requireThat(s.isFile() && !(s.mode&0o077) && s.size<1024**2,'require private config file');
  return JSON.parse(readFileSync(path,'utf8'));
}
async function cloud(){
  const {cos}=await import('./cos.mjs');
  return cos(privateJson(e.ROOM_COS_CONFIG));
}
function status(q){
  return {source:q.setting('room-source'),holding:!!q.setting('room-frozen'),
    changes:q.one('SELECT count(*) n FROM room_changes').n,
    unsettled:q.one("SELECT count(*) n FROM room_volumes WHERE status!='done'").n,
    ...q.one(`SELECT count(*) files,coalesce(sum(size-archived),0) bytes,min(published) oldest
      FROM room_assets WHERE published IS NOT NULL AND archived<size`)};
}
const q=new Queue(db);
try{
  if(op==='enroll'){enroll(q,guard);track(q);console.log(status(q));}
  else if(op==='quarantine'){
    console.log({quarantined:true,newSource:quarantine(q,guard,arg)});
  }else{
    const g=q.guard=witness(q,guard);
    switch(op){
      case 'resume-reviewed':
        requireThat(arg===g.source && q.setting('room-frozen')==='1','reviewed source required');
        q.run("DELETE FROM settings WHERE k='room-frozen'");break;
      case 'status':console.log(status(q));break;
      case 'sync':{
        requireThat(!q.setting('room-frozen'));
        const before=()=>{
          if(!e.ROOM_SNAPSHOTS)return;
          for(const spec of privateJson(e.ROOM_SNAPSHOTS)){
            const source=new DatabaseSync(spec.path,{readOnly:true});
            try{importSnapshot(q,source,spec);}finally{source.close();}
          }
        };
        const conn=await connect(privateJson(e.ROOM_MYSQL_CONFIG));
        try {await setup(conn);console.log({written:await sync(q,g,conn,{before}),...status(q)});}
        finally{await conn.end();}
        break;
      }
      case 'archive':{
        const store=await cloud(),media=privateRoot(e.ROOM_MEDIA);
        const result=await archive(q,g,media,store);
        if(e.ROOM_VERIFY_PRUNE==='1')console.log({retired:await collect(q,g,media,store.read)});
        console.log({result,...status(q)});break;
      }
      case 'restore':{
        const [id,step,role,sha]=arg.split('/');
        requireThat(/^[0-9a-f]{32}$/.test(id) && /^\d+$/.test(step) && ['original','preview'].includes(role) &&
          /^[a-f0-9]{64}$/.test(sha) && dest);
        const store=await cloud(), plans=[];
        if(e.ROOM_RECOVERY_BATCHES){
          for(const batch of privateJson(e.ROOM_RECOVERY_BATCHES))plans.push(await readManifest(store.read,batch));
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
