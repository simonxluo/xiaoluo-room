#!/usr/bin/env node
import {openSync,closeSync,readSync,constants,fstatSync,lstatSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {dirname,resolve} from 'node:path';
import {openDatabase} from '../src/persistence/database.mjs';
import {protectTable} from '../src/persistence/write-fence.mjs';
import {chatSchema,currentChatSchema} from '../src/persistence/chat-repository.mjs';
import {validChatMessage} from '../src/domain/chat-message.mjs';
import {inspectStorage,trackTable} from '../src/persistence/storage.mjs';
import {maintenanceEnv} from '../src/env.mjs';
import {hash,requireThat} from '../src/utils.mjs';

// Keep the migration synchronous and bounded inside one offline transaction.
// Never print a message body on malformed input.
function* records(fd){
  const decoder=new TextDecoder('utf-8',{fatal:true});
  const buffer=Buffer.allocUnsafe(65536);
  let tail='',line=0;
  for(;;){
    const n=readSync(fd,buffer);
    const lines=(tail+decoder.decode(buffer.subarray(0,n),{stream:n!==0})).split('\n');
    tail=n?lines.pop():'';
    requireThat(tail.length<=131072,'oversized chat line');
    for(const value of lines){
      line++;
      if(!value.trim())continue;
      let row;
      try{row=JSON.parse(value);}catch{throw Error('invalid JSON at chat line '+line);}
      yield row;
    }
    if(!n)return;
  }
}

function normalize(row) {
  const {id,t,text}=row??{};
  const who=row?.who==='server-lead'?'server':row?.who;
  const nonce=row?.nonce===''?null:row?.nonce;
  const m={id,who,text,t,nonce};
  requireThat(validChatMessage({...m,nonce:nonce??hash(JSON.stringify([id,who,t,text]))}),'invalid chat record');
  return m;
}

function matches(a,b) {
  return b && a.id===b.id && a.who===b.who && a.text===b.text && a.t===b.t &&
    (a.nonce==null || b.nonce==null || a.nonce===b.nonce);
}

// The old feed omitted the nonce. Verify every queued item before replacing
// it. Re-seed even delivered rows above the existing MySQL high water.
function rewriteFeed(db) {
  const find=db.prepare('SELECT id,who,text,time AS t,nonce FROM room_chat WHERE id=?');
  for(const row of db.prepare("SELECT item,payload FROM room_changes WHERE kind='room_chat'").iterate()){
    let payload;
    try{payload=JSON.parse(row.payload);}catch{throw Error('invalid queued chat record');}
    const m=normalize({...payload,t:payload?.time});
    requireThat(row.item===String(m.id) && matches(m,find.get(m.id)),'orphan or conflicting chat change');
  }
  db.exec(`DROP TRIGGER IF EXISTS room_ins_room_chat;
    DROP TRIGGER IF EXISTS room_up_room_chat;
    DELETE FROM room_changes WHERE kind='room_chat';`);
  trackTable(db,'room_chat');
}

function importChat(db,log,tracked) {
  const one=sql=>db.prepare(sql).get();
  const old=one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='room_chat'");
  const rebuild=!currentChatSchema(db);
  const fenced=one("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name IN ('room_guard_jobs_INSERT','room_guard_room_chat_INSERT')");
  if(fenced)db.exec('INSERT INTO room_write_scope VALUES(1)');
  let high=0;
  if(old && rebuild){
    if(one("SELECT 1 FROM sqlite_master WHERE name='sqlite_sequence'"))
      high=one("SELECT seq FROM sqlite_sequence WHERE name='room_chat'")?.seq??0;
    db.exec('ALTER TABLE room_chat RENAME TO room_chat_old');
  }
  db.exec(chatSchema);
  const insert=db.prepare('INSERT INTO room_chat(id,who,text,time,nonce) VALUES(?,?,?,?,?)');
  let count=0,first,last=0,inserted=0;
  function accept(m,write){
    const {id,who,text,t,nonce}=m;
    requireThat(id>last,'unordered chat record '+id);
    if(write){
      insert.run(id,who,text,t,nonce??hash(JSON.stringify([id,who,t,text])));
      inserted++;
    }
    first??=id;last=id;count++;
  }
  if(old){
    const table=rebuild?'room_chat_old':'room_chat';
    const nonce=one("SELECT 1 FROM pragma_table_info('"+table+"') WHERE name='nonce'")?'nonce':'NULL nonce';
    const sql='SELECT id,who,text,time AS t,'+nonce+' FROM '+table+' ORDER BY id';
    for(const row of db.prepare(sql).iterate()){
      const m=normalize(row);
      if(log){
        const next=log.next();
        requireThat(!next.done,'chat history size differs');
        const other=normalize(next.value);
        requireThat(matches(m,other),'chat history conflict at '+m.id);
        m.nonce??=other.nonce;
      }
      accept(m,rebuild);
    }
  }
  if(log){
    if(count)requireThat(log.next().done,'chat history size differs');
    else for(const row of log)accept(normalize(row),true);
    requireThat(count>0,'empty chat history');
  }
  if(old && rebuild){
    db.exec('DROP TABLE room_chat_old');
    if(high>last){
      db.exec("DELETE FROM sqlite_sequence WHERE name='room_chat'");
      db.prepare("INSERT INTO sqlite_sequence VALUES('room_chat',?)").run(high);
    }
  }
  if(tracked && (rebuild || one(`SELECT count(*) n FROM sqlite_master WHERE type='trigger'
    AND name IN ('room_ins_room_chat','room_up_room_chat') AND sql LIKE '%NEW.nonce%'`).n!==2))rewriteFeed(db);
  if(fenced){
    protectTable(db,'room_chat');
    db.exec('DELETE FROM room_write_scope');
  }
  if(rebuild || inserted)db.prepare("INSERT OR REPLACE INTO settings VALUES('room-chat-epoch',?)").run(randomUUID());
  return {count,first,last,inserted};
}

process.umask(0o077);
const [path,file,...extra]=process.argv.slice(2);
requireThat(path && !extra.length && (!file || resolve(path)!==resolve(file)),
  'usage: node maintenance/import-chat.mjs <existing room.sqlite> [room.log]');
const dir=lstatSync(dirname(path)),stat=lstatSync(path);
requireThat(dir.isDirectory() && dir.uid===process.getuid() && !(dir.mode&0o077) &&
  stat.isFile() && stat.nlink===1 && stat.uid===process.getuid(),'private queue required');
const db=openDatabase(path,'queue');
let fd;
try{
  if(file){
    fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    requireThat(fstatSync(fd).isFile(),'expected a regular room.log');
  }
  db.exec('BEGIN IMMEDIATE');
  const state=inspectStorage(path,maintenanceEnv().witness);
  requireThat(!state.holding && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='jobs'").get(),
    'queue missing or recovery pending');
  const result=importChat(db,file?records(fd):null,state.enrolled);
  db.exec('COMMIT');
  console.log(JSON.stringify(result));
}finally{
  if(db.isTransaction)db.exec('ROLLBACK');
  db.close();
  if(fd!==undefined)closeSync(fd);
}
