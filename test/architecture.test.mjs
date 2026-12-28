import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {dirname,join,normalize} from 'node:path';
import {Queue} from '../src/persistence/queue.mjs';
import {approvalRepository} from '../src/persistence/approval-repository.mjs';
import {capabilities,receiverFeatures,workerVersion} from '../src/protocol.mjs';
import {effectiveMinutes} from '../src/server/preferences.mjs';

const root=new URL('../plugin/src/',import.meta.url);
const modules=readdirSync(root,{recursive:true}).filter(path=>path.endsWith('.mjs'));
const sources=new Map(modules.map(path=>[path,readFileSync(new URL(path,root),'utf8')]));

test('only persistence modules access SQLite, including the local receiver ledger',()=>{
  for(const [name,source] of sources) {
    if(name.startsWith('persistence/'))continue;
    assert.doesNotMatch(source,/\bq\.(?:db|run|one)\b|node:sqlite|\bopenDatabase\(|\bBEGIN IMMEDIATE\b|\b(?:FROM|UPDATE|INTO)\s+jobs\b|\.version\.split\(/,name);
  }
});

test('check the import graph of each runtime including dynamic imports and re-exports',()=>{
  function walk(file,seen=new Set()){
    if(seen.has(file))return seen;
    seen.add(file);
    const source=sources.get(file);
    assert.ok(source,'unresolved module '+file);
    for(const [,spec] of source.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\bnew\s+URL\s*\(\s*)['"](\.[^'"]+\.mjs)['"]/g))
      walk(normalize(join(dirname(file),spec)),seen);
    return seen;
  }
  for(const name of sources.keys()){
    const imports=[...walk(name)];
    if(name.startsWith('worker/'))assert.deepEqual(imports.filter(x=>x.startsWith('server/')),[],name);
    if(name.startsWith('server/'))assert.deepEqual(imports.filter(x=>x.startsWith('worker/')),[],name);
    if(name.startsWith('execution/'))assert.deepEqual(imports.filter(x=>x.startsWith('conversation/')),[],name);
    if(name.startsWith('conversation/'))
      assert.deepEqual(imports.filter(x=>x.startsWith('execution/') && x!=='execution/work-scope.mjs'),[],name);
    if(name.startsWith('domain/') || name.startsWith('persistence/'))
      assert.deepEqual(imports.filter(x=>/^(server|worker|conversation|execution)\//.test(x)),[],name);
    if(name.startsWith('domain/') || name.startsWith('conversation/') || name.startsWith('execution/') ||
       ['control.mjs','agent.mjs','facts-tool.mjs','console-view.mjs'].includes(name))
      assert.deepEqual(imports.filter(x=>/^(server|worker|persistence)\//.test(x)),[],name);
  }
  const mac=[...walk('mac.mjs')];
  assert.deepEqual(mac.filter(x=>x.startsWith('server/')),[]);
  assert.deepEqual(mac.filter(x=>x.startsWith('persistence/')).sort(),
    ['persistence/database.mjs','persistence/execution-ledger.mjs']);
  assert.deepEqual([...walk('host.mjs')].filter(x=>x.startsWith('worker/')||x==='mac.mjs'),[]);
});

test('pairing and all dependent settings roll back as a unit',t=>{
  const q=new Queue(':memory:');
  t.after(()=>q.close());
  q.set('mac','first');
  q.set('options','saved');
  assert.throws(()=>q.jobs.pair('second',()=>{
    q.set('options','changed');
    throw Error('reset failed');
  }),/reset failed/);
  assert.equal(q.setting('mac'),'first');
  assert.equal(q.setting('options'),'saved');
  assert.throws(()=>q.tx(async()=>q.set('mac','late')),/synchronous/);
  assert.throws(()=>q.tx(()=>{q.set('mac','early');return Promise.resolve()}),/synchronous/);
  assert.equal(q.setting('mac'),'first');
  assert.equal(q.db.isTransaction,false);
});

test('automatic decision and receipt deadline commit together',t=>{
  const q=new Queue(':memory:');
  t.after(()=>q.close());
  const repo=approvalRepository(q);
  repo.open({id:'a',step:0,started:1,target:'mac'},{key:'k'},2,100);
  assert.equal(q.jobs.busyForUpdate(),true);
  q.db.exec("CREATE TRIGGER interrupted BEFORE UPDATE OF receipt_deadline ON approval_log BEGIN SELECT RAISE(ABORT,'interrupted'); END");
  assert.throws(()=>repo.delivered(90,'k','auto'),/interrupted/);
  const r=q.one("SELECT * FROM approval_log WHERE key='k'");
  for(const field of ['decision','decided_at','receipt_deadline'])assert.equal(r[field],null);
  q.db.exec('DROP TRIGGER interrupted');
  repo.delivered(90,'k','auto');
  assert.equal(q.one("SELECT decision FROM approval_log WHERE key='k'").decision,'auto');
});

test('only supported hosts with an explicit tiered report enable tiered handling',()=>{
  const read=(version,mode='host')=>capabilities('xl3/'+version+'/'+mode+'/ready');
  assert.equal(capabilities(['xl3/'+workerVersion+'/host/ready']),undefined);
  for(const version of [workerVersion,'2.100.0']){
    for(const mode of ['host','local','headless']){
      const worker=read(version,mode);
      for(const policy of [undefined,'strict','tiered'])
        assert.equal(receiverFeatures({...worker,approvalCapabilities:{policy}}).tiered,
          mode==='host'&&policy==='tiered');
    }
  }
  for(const v of ['2.2.0','2.3.0','2.3.1','2.9.0','2.15.99','2.16.100','2.17.0','3.10.0']){
    const worker=read(v);
    assert.equal(receiverFeatures({...worker,approvalCapabilities:{policy:'tiered'}}).tiered,false);
    assert.equal(receiverFeatures(worker).known,false);
    assert.equal(effectiveMinutes(worker,60),null);
  }
  assert.equal(effectiveMinutes(read(workerVersion),60),60);
  assert.equal(effectiveMinutes(read(workerVersion,'headless'),60),null);
});
