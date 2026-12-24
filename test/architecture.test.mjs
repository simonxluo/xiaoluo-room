import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {Queue} from '../src/queue.mjs';
import {approvalRepository} from '../src/approval-repository.mjs';
import {capabilities,receiverFeatures} from '../src/protocol.mjs';
import {effectiveMinutes} from '../src/preferences.mjs';

test('orchestration has no raw SQLite calls or version thresholds',()=>{
  for(const name of ['host','device','owner','scheduler','delivery','approval-hub','updates','dependencies','preferences','console-view']) {
    const source=readFileSync(new URL('../src/'+name+'.mjs',import.meta.url),'utf8');
    assert.doesNotMatch(source,/\bq\.(?:db|run|one)\b|\.version\.split\(|\b(?:FROM|UPDATE|INTO)\s+jobs\b/,name);
  }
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

test('only validated modern host reports can enable tiered handling after 2.10',()=>{
  const read=(version,mode='host')=>capabilities('xl3/'+version+'/'+mode+'/ready');
  for(const version of ['2.10.0','2.13.0','2.100.0']){
    for(const mode of ['host','local','headless']){
      const worker=read(version,mode);
      for(const policy of [undefined,'strict','tiered'])
        assert.equal(receiverFeatures({...worker,approvalCapabilities:{policy}}).tiered,
          mode==='host'&&policy==='tiered');
    }
  }
  assert.equal(receiverFeatures(read('2.9.0')).tiered,true);
  assert.equal(receiverFeatures(read('2.7.0')).tiered,false);
  assert.equal(receiverFeatures(read('3.10.0')).pool,false);
  assert.equal(receiverFeatures(read('2.2.0','headless')).settings,true);
  for(const [v,n] of [['2.2.0',null],['2.3.0',5],['2.3.1',15],['2.4.0',60]])
    assert.equal(effectiveMinutes(read(v),60),n);
});
