import {spawnSync} from 'node:child_process';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {mkdtemp,realpath,mkdir,rm,readFile,writeFile,readdir} from 'node:fs/promises';
import {createPrivateKey,randomBytes} from 'node:crypto';
import {backup,DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {Queue,hash} from '../src/persistence/queue.mjs';
import {embeddedChat} from '../src/server/chat.mjs';
import {enroll,witness,track,quarantine,inspectStorage} from '../src/persistence/storage.mjs';
import {host} from '../src/host.mjs';
import {once,init} from '../src/mac.mjs';
import {envelope} from '../src/auth.mjs';
import {hello} from '../src/protocol.mjs';
import {flushReports} from '../src/worker/reports.mjs';
import {progressBuffer} from '../src/worker/progress.mjs';
import {name} from '../src/files.mjs';
import {archive,restore,readManifest,collect} from '../maintenance/archive.mjs';
import {sync,setup,importSnapshot,connect} from '../maintenance/history.mjs';

const id='b'.repeat(32),H=3600000;
async function env(t) {
  const dir=await realpath(await mkdtemp(join(tmpdir(),'room-pilot-')));
  const db=join(dir,'tasks.sqlite'),media=join(dir,'disk'),guard=join(dir,'external.sqlite');
  await mkdir(media,{mode:0o700});
  const q=new Queue(db);
  enroll(q,guard);q.guard=witness(q,guard);track(q);
  t.after(async()=>{if(q.db.isOpen)q.close();await rm(dir,{recursive:true,force:true});});
  return {dir,db,media,guard,q};
}
test('dispatch fence refuses older queue and rotates a quarantined generation',async t=>{
  const {q,dir,guard}=await env(t);
  q.create({id,target:'mac',goal:'test'});
  const old=join(dir,'old');
  await backup(q.db,old);
  q.transition('mac',{id,step:0,op:'claim'});
  q.submit('mac',{id,step:0,op:'finish',text:'ok'});
  q.close();
  const copy=new Queue(old);
  assert.throws(()=>witness(copy,guard),/rollback/);
  const source=copy.setting('room-source');
  const next=quarantine(copy,guard,source);
  assert.notEqual(next,source);
  assert.equal(copy.offer('mac'),null);
  assert.equal(copy.reserveDelivery(),undefined);
  assert.equal(copy.setting('room-frozen'),'1');
  copy.guard=witness(copy,guard);copy.close();
});
test('progress excludes heartbeats and terminal cancels trailing value',async t=>{
  const {q}=await env(t);
  q.create({id,target:'mac',goal:'test'});
  q.transition('mac',{id,step:0,op:'claim'});
  const high=()=>q.one('SELECT max(seq) n FROM room_changes').n;
  const start=high();
  const sent=[];
  const b=progressBuffer(async text=>{sent.push(text);q.transition('mac',{id,step:0,op:'progress',text});},100);
  b.push('a');b.push('b');b.push('c');q.heartbeat(id,0);
  await delay(135);
  assert.deepEqual(sent,['a','c']);assert.equal(high(),start);
  b.push('late');b.close();
  q.submit('mac',{id,step:0,op:'finish',text:'ok'});
  assert.throws(()=>q.transition('mac',{id,step:0,op:'progress',text:'stale'}));
  await delay(120);assert.deepEqual(sent,['a','c']);
});
function remote(){
  const data=new Map();
  return {data,attempts:0,drop:true,
    async put(key,stream,size,digest){
      this.attempts++;
      const bytes=Buffer.concat(await Array.fromAsync(stream));
      assert.equal(bytes.length,size);
      data.set(key,{bytes,digest});
      if(this.drop){this.drop=false;throw Error('lost reply');}
    },
    async inspect(key,len,digest){
      if(!data.has(key))return null;
      assert.equal(data.get(key).digest,digest);
      return {verified:true};
    },
    read(key,start,n){return [data.get(key).bytes.subarray(start,start+n)];}
  };
}
test('hourly TAR handles ambiguous PUT, reverse restore, missing/duplicate/corrupt segments',async t=>{
  const {q,dir,media}=await env(t);
  const bytes=randomBytes(20*1024**2),a={id,step:0,role:'original',sha:hash(bytes),ext:'pdf',size:bytes.length};
  await writeFile(join(media,name(id,{sha:a.sha,size:a.size,ext:a.ext})),bytes);
  const s=remote();let hour=1;
  const run=()=>archive(q,q.guard,media,s,{now:()=>hour*H,max:4*1024**2});
  assert.equal(await run(),'empty');
  q.run('INSERT INTO room_assets VALUES(?,?,?,?,?,?,?,?,0)',id,0,a.role,a.sha,a.ext,a.size,a.size,1);
  await assert.rejects(run(),/lost reply/);
  assert.equal(await run(),'confirmed');assert.equal(await run(),'used');assert.equal(s.attempts,1);
  for(hour=2;hour<=6;hour++)assert.equal(await run(),'confirmed');
  assert.equal(await run(),'empty');assert.equal(s.attempts,6);
  assert.equal(q.one("SELECT count(*) n FROM room_changes WHERE kind='room_volumes'").n,6);
  const plans=await Promise.all([...s.data.keys()].reverse().map(key=>readManifest(s.read,key.split('/').at(-1).slice(0,-4))));
  const path=join(dir,'recover');
  await restore(plans,a,path,s.read);
  assert.deepEqual(await readFile(path),bytes);
  await assert.rejects(restore(plans.slice(1),a,path+'2',s.read));
  await assert.rejects(restore([...plans,plans[0]],a,path+'3',s.read));
  await assert.rejects(restore(plans,a,path+'4',(_k,_o,n)=>[Buffer.alloc(n)]));
  await assert.rejects(collect(q,q.guard,media,(_k,_o,n)=>[Buffer.alloc(n)]));
  assert.equal(await collect(q,q.guard,media,s.read),1);
  assert.equal(await collect(q,q.guard,media,s.read),0);
});
test('stable snapshot diff ignores cleanup, emits updates',async t=>{
  const {q}=await env(t);
  const src=new DatabaseSync(':memory:');
  src.exec("CREATE TABLE logs(id text primary key, body text, token text);INSERT INTO logs VALUES('a','first','hidden')");
  const spec={name:'group',table:'logs',key:'id',columns:['body']};
  assert.equal(importSnapshot(q,src,spec),1);
  assert.equal(importSnapshot(q,src,spec),0);
  assert.throws(()=>importSnapshot(q,src,{...spec,columns:['token']}));
  src.exec("UPDATE logs SET body='next'");assert.equal(importSnapshot(q,src,spec),1);
  src.exec('DELETE FROM logs');assert.equal(importSnapshot(q,src,spec),0);src.close();
});
test('MySQL commits records and cursor together, handles dropped COMMIT reply and rollback',
 {skip:!process.env.ROOM_TEST_MYSQL_PORT},async t=>{
  const {q}=await env(t);
  const c=await connect({host:'127.0.0.1',port:Number(process.env.ROOM_TEST_MYSQL_PORT),user:'root',database:'room'});
  t.after(()=>c.end());
  await setup(c);
  q.create({id,target:'mac',goal:'test'});
  const chat=embeddedChat(q,()=>true);
  t.after(()=>chat.close());
  const message=await chat.handle({op:'chatSend',text:'同步聊天',nonce:'meeting-test'});
  const commit=c.commit.bind(c);
  c.commit=async()=>{await commit();throw Error('ambiguous');};
  await assert.rejects(sync(q,q.guard,c),/ambiguous/);
  c.commit=commit;
  assert.ok(q.one('SELECT 1 FROM room_changes'));
  assert.equal(await sync(q,q.guard,c),0);
  assert.ok(!q.one('SELECT 1 FROM room_changes'));
  q.transition('mac',{id,step:0,op:'claim'});
  q.submit('mac',{id,step:0,op:'finish',text:'hello'});
  await sync(q,q.guard,c);
  const [[row]]=await c.execute("SELECT payload FROM room_history WHERE kind='jobs' AND source=?",[q.guard.source]);
  assert.equal(row.payload.state,'ready');
  const [[stored]]=await c.execute("SELECT payload FROM room_history WHERE kind='room_chat' AND source=?",[q.guard.source]);
  assert.deepEqual(stored.payload,{id:message.id,who:'server',text:message.text,time:message.t,nonce:message.nonce});
  await c.execute('UPDATE room_cursor SET seq=0 WHERE source=?',[q.guard.source]);
  await assert.rejects(sync(q,q.guard,c),/rollback/);
});

async function pilot(t,extra={}){
  const {q,db,media,guard,dir}=await env(t); q.close();
  const state=join(dir,'mac');
  const {publicKey}=await init(state);
  const key=createPrivateKey(await readFile(join(state,'device.pem')));
  const room=host({db,root:join(dir,'missing-legacy-mount'),link:'https://example.org/room/',principal:()=> 'fixture',
    capacity:()=>({pauseBackground:false}),waitMs:0,send:async()=> 'ok',
    storage:{witness:guard,media,reserveBytes:0,receive:true,progressMs:100,splitDelivery:true,...extra.storage},
    ...(extra.send?{send:extra.send}:{})});
  t.after(()=>room.close());
  room.owner({op:'pair',value:publicKey});
  const call=d=>room.device(envelope(key,d));
  call.binding='fixture';
  call.file=(d,b)=>room.file(envelope(key,d),b?[b]:[]);
  return {room,call,mac:{state,call},media,db,dir};
}
async function until(fn){
  for(let n=0;n<200;n++){if(fn())return;await delay(10);}
  assert.fail('timed out');
}
test('signed file path: lost chunk response, restart, idempotent finish, no mount needed',async t=>{
  let runs=0,posted=0,drop=true;
  const {room,mac,media,call}=await pilot(t,{send:async()=>{posted++;return 'delivered';}});
  const {id}=room.create({id:'attachment',goal:'test',target:'mac'});
  const bytes=randomBytes(1200000);
  const offsets=[];
  const file=call.file;
  call.file=async(d,b)=>{
    const r=await file(d,b);
    if(d.op==='put'){
      offsets.push(d.offset);
      if(drop){drop=false;throw Error('connection lost');}
    }
    return r;
  };
  const ask=async(j,out)=>{runs++;await writeFile(join(out,'test.pdf'),bytes);return {op:'finish',text:'done',filename:'test.pdf'};};
  await assert.rejects(once({...mac,ask}),/connection lost/);
  assert.equal(posted,0);
  await flushReports(mac.state,call);
  await until(()=>room.state().jobs.find(x=>x.id===id)?.state==='done');
  const f={ext:'pdf',sha:hash(bytes),size:bytes.length};
  assert.deepEqual(await readFile(join(media,name(id,f))),bytes);
  assert.deepEqual(offsets,[0,1048576]);
  await call({protocol:3,op:'finish',id,step:0,text:'done',artifact:{original:f}});
  await flushReports(mac.state,call);
  assert.deepEqual([posted,runs],[1,1]);
  room.owner({op:'probe',id:'probe',target:'mac'});
  await once(mac);
  assert.equal((await readdir(media)).length,1);
});
test('server-authorized input cache reuses only intact copies',async t=>{
  let reads=0,path;
  const data=randomBytes(64000),f={ext:'pdf',sha:hash(data),size:data.length,version:'v1'};
  const {room,mac,call,dir}=await pilot(t,{storage:{inputs:()=>[{...f,path}]}});
  path=join(dir,'input.pdf');await writeFile(path,data);
  const file=call.file;
  call.file=(d,b)=>{if(d.op==='get')reads++;return file(d,b);};
  const ask=async j=>{
    assert.deepEqual(await readFile(j.inputs[0]),data);
    await writeFile(j.inputs[0],'edited local copy');
    return {op:'finish',text:'done'};
  };
  for(let i=0;i<3;i++){
    const j=room.create({id:'cache'+i,target:'mac',goal:'read input '+i});
    await once({...mac,ask});
    await until(()=>room.state().jobs.find(x=>x.id===j.id)?.state==='done');
    if(i===1){
      assert.equal(reads,1);
      await writeFile(join(mac.state,'cache',hash(call.binding),f.sha),'corrupt');
    }
    await assert.rejects(file({op:'list',id:j.id,step:0}));
  }
  assert.equal(reads,2);
});
test('photo waiting for receipt cannot hold a plain text delivery',async t=>{
  const gate=Promise.withResolvers(),seen=[];
  const {room,mac}=await pilot(t,{send:async m=>{seen.push(m.msg_type);if(m.msg_type!=='text')await gate.promise;return 'ok';}});
  room.create({id:'photo',target:'mac',goal:'produce photo'});
  await once({...mac,ask:async(j,out)=>{
    await writeFile(join(out,'p.png'),'fixture');
    return {op:'finish',text:'photo',filename:'p.png'};
  }});
  await until(()=>seen.length===1);
  try{
    room.create({id:'text',target:'mac',goal:'text only'});
    await once({...mac,ask:async()=>({op:'finish',text:'hello'})});
    await until(()=>seen.length===2);
    assert.equal(seen[1],'text');
  }finally{gate.resolve();}
  await until(()=>room.state().jobs.every(x=>x.state==='done'));
});
test('a Mac tombstone blocks a stale offer before claim',async t=>{
  const {room,mac}=await pilot(t);
  const job=room.create({id:'tomb',target:'mac',goal:'test'});
  const ledger=new DatabaseSync(':memory:');
  ledger.exec('CREATE TABLE executed(mark TEXT PRIMARY KEY,at INTEGER)');
  ledger.prepare('INSERT INTO executed VALUES (?,0)').run(hash(JSON.stringify([mac.call.binding,job.id,0])));
  await assert.rejects(once({...mac,ledger,ask:()=>assert.fail()}),/already executed/);
  assert.equal(room.state().jobs[0].state,'queued');
  ledger.close();
});
test('restoring only history cannot reuse a previously exported sequence',async t=>{
  const {dir,q,guard}=await env(t);
  const old=join(dir,'old-history');
  q.run("INSERT INTO room_chat(who,text,time,nonce) VALUES ('mac','one',1,'message-1')");
  await backup(q.db,old);
  q.run("INSERT INTO room_chat(who,text,time,nonce) VALUES ('mac','two',2,'message-2')");
  q.tx(()=>q.guard.beforeSync());
  const copy=new Queue(old);
  assert.throws(()=>witness(copy,guard),/rollback/);
  copy.close();
});
test('cancel between long polls is returned on the next contact',async t=>{
  const {room,call}=await pilot(t);
  const j=room.create({id:'cancel',target:'mac',goal:'stop'});
  const text=hello('host',true);
  await call({op:'poll',text});
  await call({protocol:3,op:'claim',id:j.id,step:0,fileV1:1});
  room.owner({op:'cancel',value:j.id,step:0});
  const reply=await call({op:'poll',text});
  assert.deepEqual(reply.cancelled,[{id:j.id,step:0}]);
  await assert.rejects(call.file({op:'list',id:j.id,step:0}));
});
test('concurrent readers can cancel independently and missing grants fail closed',async t=>{
  const {materialize}=await import('../src/worker/file-mac.mjs');
  const {dir}=await env(t);
  const a=join(dir,'a'),b=join(dir,'b');await mkdir(a);await mkdir(b);
  const gate=Promise.withResolvers(),started=Promise.withResolvers(),data=Buffer.from('fixture');
  const f={sha:hash(data),size:data.length,ext:'pdf',version:'1'};
  let n=0;
  const call={binding:'test',file:async d=>{
    if(d.op==='list')return {files:[f]};
    n++;started.resolve();await gate.promise;return data;
  }};
  const ctl=new AbortController();
  const cancelled=materialize(dir,call,{id:'a'},a,ctl.signal);
  await started.promise;
  const ok=materialize(dir,call,{id:'b'},b);
  await delay(30);ctl.abort();await assert.rejects(cancelled);gate.resolve();
  assert.deepEqual(await readFile((await ok)[0]),data);
  assert.equal(n,1);
  call.file=async()=>{throw Error('revoked');};
  await assert.rejects(materialize(dir,call,{id:'c'},a),/revoked/);
});
test('upload retry does not block text, 403 resolves only through terminal protocol',async t=>{
  const {report}=await import('../src/worker/reports.mjs');
  const {dir}=await env(t);
  const off=async()=>{throw Error('offline');};
  off.file=off;off.binding='demo';
  const e={protocol:3,id,step:0,op:'finish',text:'ok'};
  const artifact={original:{sha:'1'.repeat(64),ext:'pdf',size:11}};
  await assert.rejects(report(dir,off,{...e,artifact},true),/offline/);
  await assert.rejects(report(dir,off,{...e,id:'a'.repeat(32)}),/offline/);
  const gate=Promise.withResolvers(),sent=[];
  const online=async e=>{sent.push(e.id);return {protocol:3,state:e.artifact?'unknown':'done'};};
  online.binding='demo';online.file=async()=>{await gate.promise;throw Object.assign(Error('inactive'),{status:403});};
  const busy=flushReports(dir,online,'file');
  await flushReports(dir,online,'text');assert.deepEqual(sent,['a'.repeat(32)]);
  gate.resolve();await busy;assert.equal(sent[1],id);
  assert.ok((await readdir(dir)).some(x=>x.endsWith('.review')));
});
test('chat commits once to the storage feed and keeps its epoch and nonce across restart',async t=>{
  const {q,db}=await env(t);
  let chat=embeddedChat(q,()=>true);
  const post=text=>chat.handle({op:'chatSend',text,nonce:'stable-1'});
  const first=await post('hello');
  const snapshot=await chat.handle({op:'chatPoll',since:0,wait:false});
  assert.equal(first.id,1);
  assert.deepEqual(snapshot.messages,[first]);
  assert.deepEqual(await post('hello'),first);
  await assert.rejects(post('conflict'),/conflict/);
  chat.close();q.close();
  const copy=new Queue(db);t.after(()=>copy.close());
  chat=embeddedChat(copy,()=>true);
  t.after(()=>chat.close());
  assert.deepEqual(await chat.handle({op:'chatPoll',since:0,wait:false}),snapshot);
  assert.deepEqual(await post('hello'),first);
  const rows=copy.db.prepare("SELECT payload FROM room_changes WHERE kind='room_chat'").all();
  assert.equal(rows.length,1);
  assert.deepEqual(JSON.parse(rows[0].payload),{id:first.id,who:'server',text:'hello',time:first.t,nonce:first.nonce});
});
test('multiple processes share the lock; archive cannot hold sync or freeze a valid generation',async t=>{
  const {q,guard,media,db}=await env(t);
  const second=new Queue(db);
  second.guard=witness(second,guard);t.after(()=>second.close());
  const s=remote(),gate=Promise.withResolvers(),entered=Promise.withResolvers();
  const bytes=Buffer.from('concurrent file'),a={sha:hash(bytes),ext:'zip',size:bytes.length};
  await writeFile(join(media,name(id,a)),bytes);
  q.run("INSERT INTO room_assets VALUES(?,0,'original',?,?,?,?,0,0)",id,a.sha,a.ext,a.size,a.size);
  s.drop=false;
  const put=s.put.bind(s);
  s.put=async(...args)=>{entered.resolve();await gate.promise;return put(...args);};
  const first=archive(q,q.guard,media,s);
  await entered.promise;
  try{
    assert.equal(await archive(second,second.guard,media,s),'busy');
    assert.equal(await second.guard.single('sync',async()=>42),42);
    q.guard.check();second.guard.check();
  }finally{gate.resolve();}
  assert.equal(await first,'confirmed');
  second.guard.check();assert.equal(s.attempts,1);
});
test('failed cache fetch frees its slot even with a single cancelled consumer',async t=>{
  const {materialize}=await import('../src/worker/file-mac.mjs');
  const {dir}=await env(t);
  const data=Buffer.from('cached'),f={ext:'pdf',size:data.length,version:'a',sha:hash(data)};
  const begin=Promise.withResolvers(),ctl=new AbortController();
  const call={binding:'sole',file:async(d,b,signal)=>{
    if(d.op==='list')return {files:[f]};
    if(d.id==='retry')return data;
    begin.resolve();
    return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Error('aborted')),{once:true}));
  }};
  const work=materialize(dir,call,{id:'initial'},dir,ctl.signal);
  await begin.promise;ctl.abort();
  await assert.rejects(work);
  const paths=await materialize(dir,call,{id:'retry'},dir);
  assert.deepEqual(await readFile(paths[0]),data);
});
test('urgent approval bypasses fixed window, completion aborts the in-flight notice',async()=>{
  const sent=[];
  const p=progressBuffer(async(value,signal)=>{sent.push({value,signal});},100);
  p.push('starting');await Promise.resolve();p.push('old');p.urgent('approval');
  assert.deepEqual(sent.map(x=>x.value),['starting','approval']);p.close();
  assert.equal(sent[1].signal.aborted,true);
});
test('bounded bandwidth prioritizes IM ahead of queued bulk blocks',async()=>{
  const {bandwidth}=await import('../src/files.mjs');
  const pace=bandwidth(8*1024**2),order=[];
  const keep=setInterval(()=>{},1000);
  try{
    const bulk=async()=>{for await(const _ of pace([Buffer.alloc(4*65536)]))order.push('bulk');};
    const send=async()=>{for await(const _ of pace([Buffer.alloc(65536)],true))order.push('im');};
    const live=bulk();await delay(1);await Promise.all([live,send()]);
    assert.equal(order.filter(x=>x==='bulk').length,4);assert.ok(order.indexOf('im')<4);
  }finally{clearInterval(keep);}
});
test('file transfer uses the reserved end of the job while execution is finished',async t=>{
  const {dir}=await env(t);
  const job={id,step:0,target:'mac',expires:Date.now()+1200};
  const call=async d=>d.op==='poll'?{protocol:3,job,fileV1:1}:d.op==='claim'?{state:'running',fileV1:1}:
    d.op==='status'?{protocol:3,active:true}:{protocol:3,state:'ready'};
  call.binding='near-expiry';
  call.file=async(d,b,signal)=>{
    if(d.op==='offset')return {offset:0};
    await delay(1020,undefined,{signal});
    signal.throwIfAborted();return {offset:b.length};
  };
  await once({state:dir,call,ask:async(j,out)=>{
    await writeFile(join(out,'ok.pdf'),'ready');
    return {op:'finish',text:'ok',filename:'ok.pdf'};
  }});
});
test('archive refuses a missing or unconfirmed receipt and never retries in the same hour',async t=>{
  const {q,media}=await env(t);
  const bytes=Buffer.from('missing'),a={sha:hash(bytes),ext:'zip',size:bytes.length};
  await writeFile(join(media,name(id,a)),bytes);
  q.run("INSERT INTO room_assets VALUES(?,0,'original',?,?,?,?,0,0)",id,a.sha,a.ext,a.size,a.size);
  let slot=1,count=0;
  const store={inspect:async()=>null,async put(_k,b){count++;for await(const _ of b){}throw Error('lost');}};
  const attempt=()=>archive(q,q.guard,media,store,{now:()=>slot*H});
  await assert.rejects(attempt(),/lost/);assert.equal(await attempt(),'used');
  assert.equal(count,1);
  slot++;await assert.rejects(attempt(),/lost/);assert.equal(count,2);
  assert.equal(q.one('SELECT count(*) n FROM room_volumes').n,1);
  assert.equal(q.one('SELECT archived FROM room_assets').archived,0);
});
test('queued downloader immediately releases its slot on disconnect',async()=>{
  const {bandwidth}=await import('../src/files.mjs');
  const pace=bandwidth(65536);
  const ctl=new AbortController();
  await Array.fromAsync(pace([Buffer.alloc(65536)],true));
  const aborting=Array.fromAsync(pace([Buffer.alloc(1)],false,ctl.signal));
  await delay(5);
  ctl.abort();
  await assert.rejects(Promise.race([aborting,delay(150).then(()=>{throw Error('stalled');})]),{name:'AbortError'});
});
test('sync lock covers snapshot import even on a manual second invocation',async t=>{
  const {q}=await env(t);
  const result=await q.guard.single('sync',()=>sync(q,q.guard,{}, {loadSnapshots(){assert.fail('overlap');}}));
  assert.equal(result,'busy');
});
test('real HTTP adapter accepts signed file checks only on a running negotiated claim',async t=>{
  const {createServer}=await import('node:http');
  const {room,mac,call}=await pilot(t);
  const {privateKey}=await import('../src/mac.mjs');
  const key=await privateKey(mac.state);
  const server=createServer(room.handleFile);
  await new Promise(done=>server.listen(0,'127.0.0.1',done));
  t.after(()=>{server.closeAllConnections();server.close();});
  const j=room.create({id:'probe-http',diagnostic:true,goal:'连接检查',target:'mac'});
  await call({op:'poll',text:hello('host',true)});
  await call({protocol:3,op:'claim',id:j.id,step:0,fileV1:1});
  const req={method:'POST',headers:{'x-room-envelope':Buffer.from(envelope(key,{op:'probe',id:j.id,step:0})).toString('base64url')}};
  const url='http://127.0.0.1:'+server.address().port+'/file';
  const reply=await fetch(url,req);
  assert.equal(reply.status,200);assert.equal((await reply.json()).ok,true);
  assert.equal((await fetch(url,req)).status,403);
});
test('archive-only and sync-only run without shared transaction lock',async t=>{
  const {q,media}=await env(t);
  const s=remote();
  assert.equal(await q.guard.single('sync',()=>archive(q,q.guard,media,s)),'empty');
  assert.equal(s.attempts,0);
});

test('audit fields migrate once, export a bounded summary, and keep payloads out of the change feed',async t=>{
  const {q}=await env(t);
  const {approvalHub}=await import('../src/server/approval-hub.mjs');
  const hub=approvalHub(q,{ownerReview:true,ready:()=>true});
  track(q);
  q.create({id,goal:'save report',target:'mac'});
  q.transition('mac',{op:'claim',id,step:0});
  const c=hub.start(q.get(id)),key='a'.repeat(32);
  c.exchange({kind:'open',key,tool:'write',args:JSON.stringify({file_path:'report.md',content:'do-not-export'}),deadline:Date.now()+50000});
  hub.decide({id:'c'.repeat(32),op:'decide',step:0,check:true,value:{job:id,key,choice:'allowed-once'}});
  const events=()=>q.db.prepare("SELECT payload FROM room_changes WHERE kind='approval_log'").all();
  const rows=events();
  assert.equal(rows.length,2);
  assert.equal(JSON.parse(rows[1].payload).decision,'once');
  assert.match(rows[1].payload,/report.md/);
  assert.doesNotMatch(JSON.stringify(rows),/do-not-export/);
  track(q);assert.equal(events().length,2);
  hub.close();
});

test('restoring a queued task after cancellation is detected before the next sync',async t=>{
  const {q,dir,guard}=await env(t);
  q.protectWrites();
  q.create({id,target:'mac',goal:'cancel me'});
  const old=join(dir,'before-cancel');
  await backup(q.db,old);
  q.control(id,0,'cancel');
  q.close();
  assert.throws(()=>inspectStorage(old,guard),/rollback/);
  const copy=new Queue(old);
  t.after(()=>copy.close());
  assert.throws(()=>{copy.guard=witness(copy,guard);},/rollback/);
});

test('reviewed recovery starts a new snapshot baseline with write protection enabled',async t=>{
  const {q,db,guard}=await env(t);
  q.protectWrites();
  const src=new DatabaseSync(':memory:');
  t.after(()=>src.close());
  src.exec("CREATE TABLE logs(id text primary key,body text);INSERT INTO logs VALUES('a','unchanged')");
  const spec={name:'group',table:'logs',key:'id',columns:['body']};
  assert.equal(importSnapshot(q,src,spec),1);
  q.guard.close(); q.guard=undefined;
  const source=quarantine(q,guard,q.setting('room-source'));
  q.close();
  const resume=spawnSync(process.execPath,['maintenance/room-maint.mjs','resume-reviewed',source],
    {env:{...process.env,ROOM_DB:db,ROOM_WITNESS:guard},encoding:'utf8'});
  assert.equal(resume.status,0,resume.stderr);
  const copy=new Queue(db);
  t.after(()=>copy.close());
  copy.guard=witness(copy,guard);
  assert.ok(!copy.setting('room-frozen'));
  assert.equal(importSnapshot(copy,src,spec),1);
  assert.equal(importSnapshot(copy,src,spec),0);
});

test('maintenance status checks an unenrolled queue without migrating or creating a witness',async t=>{
  const {q,db,dir,guard}=await env(t);
  const old=join(dir,'legacy.sqlite'),external=join(dir,'missing.sqlite');
  const legacy=new DatabaseSync(old);
  legacy.exec('CREATE TABLE settings(k TEXT PRIMARY KEY,v TEXT)');
  legacy.close();
  const before=await readFile(old);
  const probe=spawnSync(process.execPath,['maintenance/room-maint.mjs','status'],
    {env:{...process.env,ROOM_DB:old,ROOM_WITNESS:external},encoding:'utf8'});
  assert.equal(probe.status,0,probe.stderr);
  assert.match(probe.stdout,/enrolled: false/);
  assert.deepEqual(await readFile(old),before);
  assert.ok(!(await readdir(dir)).includes('missing.sqlite'));
  q.create({id,target:'mac',goal:'test'});
  assert.throws(()=>inspectStorage(old,guard),/reconcile before enrollment/);
  const state=inspectStorage(db,guard);
  assert.equal(state.enrolled,true);
  assert.equal(state.changes,1);
  assert.ok(state.high>state.ack);
  assert.throws(()=>inspectStorage(db,external),/ROOM_WITNESS/);
});

test('an invalid optional snapshot reports a failure without blocking the MySQL task feed',
 {skip:!process.env.ROOM_TEST_MYSQL_PORT},async t=>{
  const {q}=await env(t);
  const c=await connect({host:'127.0.0.1',port:Number(process.env.ROOM_TEST_MYSQL_PORT),user:'root',database:'room'});
  t.after(()=>c.end());
  await setup(c);
  q.create({id,target:'mac',goal:'preserve task history'});
  const src=new DatabaseSync(':memory:');
  t.after(()=>src.close());
  src.exec("CREATE TABLE logs(id TEXT,body TEXT);INSERT INTO logs VALUES('a',hex(zeroblob(65536)))");
  const loadSnapshots=()=>importSnapshot(q,src,{name:'panel',table:'logs',key:'id',columns:['body']});
  await assert.rejects(sync(q,q.guard,c,{loadSnapshots}),/optional snapshot import failed/);
  const rows=async()=> (await c.execute('SELECT kind FROM room_history WHERE source=? ORDER BY kind',[q.guard.source]))[0].map(r=>r.kind);
  assert.deepEqual(await rows(),['jobs']);
  assert.equal(q.one('SELECT count(*) n FROM room_changes').n,0);
  src.exec("UPDATE logs SET body='corrected'");
  assert.equal(await sync(q,q.guard,c,{loadSnapshots}),1);
  assert.deepEqual(await rows(),['jobs','panel']);
});
