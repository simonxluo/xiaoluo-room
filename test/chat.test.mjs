import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createPublicKey,generateKeyPairSync} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {host} from '../src/host.mjs';
import {Queue,hash} from '../src/persistence/queue.mjs';
import {enroll} from '../src/persistence/storage.mjs';
import {envelope} from '../src/auth.mjs';
import {hello} from '../src/protocol.mjs';
import {env} from '../src/env.mjs';
import {meetingTransport} from '../src/conversation/meeting-transport.mjs';

const initial={op:'chatPoll',since:0,wait:false};
const next=({epoch,cursor})=>({op:'chatPoll',since:cursor,epoch});
const send=(text,nonce='test-nonce')=>({op:'chatSend',text,nonce});
function fixture(t){
  const room=host({db:':memory:',protectWrites:true,principal:()=> 'one',waitMs:0,send:async()=> 'unused'});
  let closed=false;
  const close=()=>{if(!closed)room.close();closed=true;};
  t.after(close);
  const {publicKey,privateKey}=generateKeyPairSync('ed25519');
  room.owner({op:'pair',value:publicKey.export({type:'spki',format:'der'}).toString('base64url')});
  const mac=(data,signal)=>room.device(envelope(privateKey,data),signal);
  return {room,close,mac,privateKey,server:meetingTransport('server')};
}

test('a signed chat and a local call wake both cursors without impersonating a task poll',async t=>{
  const {room,mac,server}=fixture(t);
  const empty=await mac(initial);
  assert.deepEqual(empty,await server(initial));
  assert.equal(empty.cursor,0);
  const a=server(next(empty)),b=mac(next(empty));
  const first=await mac(send('开会'));
  assert.equal(first.who,'mac');
  const page=await a;
  assert.deepEqual(await b,page);
  assert.deepEqual(page.messages,[first]);
  assert.equal(room.contact(),false);
  const waiting=mac(next(page));
  assert.equal((await mac({op:'poll',text:hello('host',true)})).job,null);
  const second=await room.chat(send('收到'));
  assert.equal(second.who,'server');
  assert.deepEqual((await waiting).messages,[second]);
  assert.deepEqual(room.state().jobs,[]);
});

test('the signature nonce is single use and the message nonce is stable per authenticated author',async t=>{
  const {room,server,mac,privateKey}=fixture(t);
  const body=envelope(privateKey,send('同一个编号'));
  const first=await room.device(body);
  await assert.rejects(room.device(body));
  assert.deepEqual(await mac(send('同一个编号')),first);
  await assert.rejects(mac(send('替换内容')),/conflict/);
  await server(initial);
  const second=await server(send('同一个编号'));
  assert.equal(second.id,first.id+1);
  for(const attempt of [{...send('伪造'),who:'server'}, {...initial,role:'server'}, {...initial,since:-1},
    {...initial,wait:1}, {...initial,epoch:{}},send('空 nonce',''),send(' '),send('x'.repeat(8193)),send('a\0b')])
    await assert.rejects(mac(attempt));
  await assert.rejects(room.chat({...send('伪造'),who:'mac'}));
  await assert.rejects(room.device(envelope(generateKeyPairSync('ed25519').privateKey,initial)));
  assert.equal((await mac(initial)).cursor,2);
});

test('one chat poll per role, bounded wait, caller cancellation, unpair and shutdown release listeners',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {mac,room,close}=fixture(t);
  const page=await mac(initial);
  const req=next(page);
  const old=mac(req),active=mac(req);
  assert.deepEqual(await old,page);
  assert.ok(env.timing.chatPollMs<15000);
  t.mock.timers.tick(env.timing.chatPollMs);
  assert.deepEqual(await active,page);
  const abort=new AbortController();
  const pending=mac(req,abort.signal);
  abort.abort();
  await assert.rejects(pending,{name:'AbortError'});
  await assert.rejects(mac(send('未写入'),abort.signal),{name:'AbortError'});
  assert.equal((await room.chat(initial)).cursor,0);
  const leaving=mac(req);
  room.owner({op:'unpair'});
  await assert.rejects(leaving,/pairing/);
  await assert.rejects(mac(initial));
  const remaining=room.chat(req);
  close();
  await assert.rejects(remaining);
});

test('an old poll cannot complete after re-pairing even if woken before the old key is restored',async t=>{
  const {room,mac,privateKey}=fixture(t);
  const bind=key=>room.owner({op:'pair',value:key.export({type:'spki',format:'der'}).toString('base64url')});
  const other=generateKeyPairSync('ed25519');
  const req=next(await mac(initial));
  const pending=mac(req);
  const sent=room.chat(send('new record'));
  bind(other.publicKey);
  bind(createPublicKey(privateKey));
  await sent;
  await assert.rejects(pending);
  const stillWaiting=mac(next(await mac(initial)));
  bind(other.publicKey);
  await assert.rejects(stillWaiting,/pairing/);
  await assert.rejects(mac(initial));
  assert.equal((await room.device(envelope(other.privateKey,initial))).cursor,1);
});

test('the bounded window signals truncation, reset and stale cursors without forgetting earlier nonces',async t=>{
  const {room}=fixture(t);
  const {epoch}=await room.chat(initial);
  const n=env.facts.meetingWindow+5;
  for(let i=1;i<=n;i++)await room.chat(send('message '+i,'message-'+i));
  const page=await room.chat(initial);
  assert.equal(page.cursor,n);
  assert.equal(page.gap,true);
  assert.equal(page.messages.length,env.facts.meetingWindow);
  assert.equal(page.messages[0].id,6);
  assert.equal((await room.chat(send('message 1','message-1'))).id,1);
  const tail=await room.chat({...initial,epoch,since:n-1});
  assert.equal(tail.gap,false);
  assert.deepEqual(tail.messages,[page.messages.at(-1)]);
  for(const request of [{...initial,epoch,since:n+1},{...initial,epoch:'other',since:n}])
    assert.deepEqual(await room.chat(request),page);
});

test('a live cursor drains a burst from zero over multiple pages while reconnect only snapshots the tail',async t=>{
  const {room,mac}=fixture(t);
  const empty=await mac(initial);
  const n=env.facts.meetingWindow*2+3;
  for(let i=1;i<=n;i++)await room.chat(send('第 '+i+' 条','message-'+i));
  let page=empty;
  for(let i=0;i<n;i+=env.facts.meetingWindow){
    page=await mac(next(page));
    assert.equal(page.epoch,empty.epoch);
    assert.equal(page.gap,false);
    assert.equal(page.cursor,Math.min(n,i+env.facts.meetingWindow));
    assert.deepEqual(page.messages.map(m=>m.id),Array.from({length:page.cursor-i},(_,j)=>i+j+1));
  }
  const reconnect=await mac(initial);
  assert.equal(reconnect.gap,true);
  assert.equal(reconnect.messages[0].id,n-env.facts.meetingWindow+1);
  assert.equal(reconnect.cursor,n);
});

const script=fileURLToPath(new URL('../maintenance/import-chat.mjs',import.meta.url));
const convert=(db,file,guard)=>spawnSync(process.execPath,[script,db,...(file?[file]:[])],
  {encoding:'utf8',env:{...process.env,ROOM_WITNESS:guard??''}});
const canonical=({id,t,who,text,nonce})=>{
  if(who==='server-lead')who='server';
  return {id,t,who,text,nonce:nonce??hash(JSON.stringify([id,who,t,text]))};
};
test('offline JSONL import maps server-lead and preserves Unicode, time, gaps and stable nonces',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'room-import-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const db=join(dir,'room.sqlite'),file=join(dir,'room.log');
  const open=()=>host({db,principal:()=> 'one',protectWrites:true,send:async()=> 'unused'});
  const empty=open();
  const before=await empty.chat(initial);
  empty.close();
  const run=rows=>{
    writeFileSync(file,rows.map(row=>JSON.stringify(row)).join('\r\n'),{mode:0o600});
    return convert(db,file);
  };
  const rows=[{id:1,t:1712345000001,who:'server-lead',text:'原文\n一'},
    {id:3,t:1712345000002,who:'mac',text:'确认 😀'},{id:4,t:1712345000003,who:'server',text:'第三条'}];
  for(const invalid of [[...rows,rows[2]],rows.toReversed(),[rows[0],{...rows[1],who:'guest'}]])
    assert.notEqual(run(invalid).status,0);
  let epoch;
  for(const inserted of [3,0]){
    const imported=run(rows);
    assert.equal(imported.status,0,imported.stderr);
    assert.deepEqual(JSON.parse(imported.stdout),{count:3,first:1,last:4,inserted});
    const q=new Queue(db);
    const current=q.setting('room-chat-epoch');
    q.close();
    assert.notEqual(current,before.epoch);
    if(epoch)assert.equal(current,epoch);
    epoch=current;
  }
  assert.notEqual(run(rows.slice(0,2)).status,0);
  assert.notEqual(run([{...rows[0],text:'不同的历史'}]).status,0);
  const room=open();
  t.after(()=>room.close());
  const page=await room.chat(next(before));
  assert.equal(page.epoch,epoch);
  assert.equal(page.gap,true);
  assert.deepEqual(page.messages.map(m=>({...m})),rows.map(canonical));
  assert.equal((await room.chat(send('新消息'))).id,5);
});

function prior(t,tracked=false){
  const dir=mkdtempSync(join(tmpdir(),'room-rewrite-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const db=join(dir,'room.sqlite'),file=join(dir,'room.log'),guard=tracked?join(dir,'witness'):null;
  const q=new Queue(db);
  if(tracked)enroll(q,guard);
  q.protectWrites();
  q.db.exec('DROP TABLE room_chat');
  q.close();
  const sql=new DatabaseSync(db);
  t.after(()=>sql.close());
  return {db,file,sql,guard,run:()=>convert(db,null,guard)};
}
const oldTable=`CREATE TABLE room_chat(id INTEGER PRIMARY KEY AUTOINCREMENT,who TEXT NOT NULL,
  text TEXT NOT NULL,time INTEGER NOT NULL,nonce TEXT,UNIQUE(who,nonce));`;

test('a pre-chat queue can import without starting a Host and the new table rejects legacy rows',t=>{
  const {db,file,sql}=prior(t);
  writeFileSync(file,JSON.stringify({id:7,who:'server-lead',text:'原文',t:1712345000004}));
  const result=convert(db,file);
  assert.equal(result.status,0,result.stderr);
  const q=new Queue(db);
  try{
    const row=q.one('SELECT * FROM room_chat');
    assert.equal(row.id,7);assert.equal(row.who,'server');
    assert.match(row.nonce,/^[a-f0-9]{64}$/);
    const add=(who,nonce)=>q.tx(()=>q.run("INSERT INTO room_chat(who,text,time,nonce) VALUES(?,'test',1,?)",who,nonce));
    for(const bad of [null,'','short','invalid nonce',row.nonce])assert.throws(()=>add('server',bad));
    assert.throws(()=>add('server-lead','valid-but-wrong-role'));
    assert.throws(()=>sql.exec('DELETE FROM room_chat'),/scheduler/);
  }finally{q.close();}
});

test('old SQLite rows, guards, high water and pending MySQL history convert atomically and only once',t=>{
  const {db,sql,run}=prior(t,true);
  sql.exec(oldTable+`
    INSERT INTO room_chat VALUES(1,'server-lead','聊天',11,NULL),(3,'mac','新消息',22,'test-existing');
    UPDATE sqlite_sequence SET seq=8 WHERE name='room_chat';
    INSERT INTO room_changes(kind,item,payload) VALUES('jobs','other','{}'),
      ('room_chat','1',json_object('id',1,'who','server-lead','text','聊天','time',11));
    CREATE TRIGGER room_ins_room_chat AFTER INSERT ON room_chat BEGIN SELECT 1; END;`);
  assert.throws(()=>new Queue(db),/offline chat conversion/);
  assert.notEqual(convert(db).status,0);
  const result=run();
  assert.equal(result.status,0,result.stderr);
  const rows=()=>sql.prepare("SELECT seq,payload FROM room_changes WHERE kind='room_chat' ORDER BY seq").all();
  const events=rows();
  assert.deepEqual(events.map(r=>JSON.parse(r.payload)),[
    {id:1,who:'server',text:'聊天',time:11,nonce:hash(JSON.stringify([1,'server',11,'聊天']))},
    {id:3,who:'mac',text:'新消息',time:22,nonce:'test-existing'}]);
  assert.ok(events[0].seq>2);
  assert.equal(sql.prepare("SELECT count(*) n FROM room_changes WHERE kind='jobs'").get().n,1);
  assert.equal(run().status,0);
  assert.deepEqual(rows(),events);
  assert.throws(()=>sql.exec('DELETE FROM room_chat'),/scheduler/);
  const q=new Queue(db);
  try{
    q.tx(()=>q.run("INSERT INTO room_chat(who,text,time,nonce) VALUES('server','hello',33,'test-next')"));
    assert.equal(q.one('SELECT max(id) n FROM room_chat').n,9);
    assert.equal(JSON.parse(rows().at(-1).payload).nonce,'test-next');
  }finally{q.close();}
});

test('colliding author nonces, conflicting logs and orphan changes roll back the original table and feed',t=>{
  const {sql,db,guard,file,run}=prior(t,true);
  sql.exec(oldTable+`INSERT INTO room_chat VALUES
    (1,'server-lead','历史',11,'conflict-1'),(2,'server','other',22,'conflict-1');`);
  assert.notEqual(run().status,0);
  sql.exec('UPDATE room_chat SET nonce=NULL WHERE id=2');
  writeFileSync(file,JSON.stringify({id:1,who:'server',text:'历史',t:11}));
  assert.notEqual(convert(db,file,guard).status,0);
  sql.exec(`INSERT INTO room_changes(kind,item,payload)
    VALUES('room_chat','3',json_object('id',3,'who','mac','text','orphan','time',33));`);
  const rejected=run();
  assert.notEqual(rejected.status,0);
  assert.match(rejected.stderr,/orphan or conflicting/);
  assert.equal(sql.prepare('SELECT who FROM room_chat WHERE id=1').get().who,'server-lead');
  assert.equal(sql.prepare('SELECT count(*) n FROM room_changes').get().n,1);
  assert.equal(sql.prepare('SELECT count(*) n FROM room_write_scope').get().n,0);
  assert.equal(sql.prepare("SELECT 1 FROM sqlite_master WHERE name='room_chat_old'").get(),undefined);
});
