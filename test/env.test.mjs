import {test} from 'node:test';
import assert from 'node:assert/strict';
import {env,readEnv,maintenanceEnv,takeListenerConfig} from '../src/env.mjs';
import {openDatabase} from '../src/persistence/database.mjs';
import {workerVersion,hello,capabilities} from '../src/protocol.mjs';

test('environment selects only known bounded fields and keeps release identity immutable',()=>{
  const input={DSH_HOME:'/tmp/dsh',ROOM_SQLITE_BUSY_MS:'42',ROOM_SQLITE_CACHE_KIB:'256',
    ROOM_MYSQL_CONNECT_MS:'12000',ROOM_VERSION:'999',ROOM_DB:'db',ROOM_PASSWORD:'private'};
  const cfg=readEnv(input,'/tmp/home');
  assert.equal(cfg.version,workerVersion);
  assert.equal(capabilities(hello('host',true)).version,workerVersion);
  assert.equal(cfg.paths.profile,'/tmp/dsh/profiles/desktop');
  assert.equal(cfg.paths.defaultProfile,'/tmp/home/.dsh/profiles/desktop');
  assert.equal(cfg.sqlite.busyMs,42);
  assert.equal(cfg.sqlite.cacheKiB,256);
  assert.equal(cfg.mysql.connectTimeout,12000);
  assert.equal(cfg.mysql.multipleStatements,false);
  assert.equal(maintenanceEnv(input).db,'db');
  assert.ok(!JSON.stringify([cfg,maintenanceEnv(input)]).includes('private'));
  assert.throws(()=>{cfg.sqlite.cacheKiB=200});
  for(const raw of ['','0;','-1','1e2','5001'])assert.throws(()=>readEnv({ROOM_SQLITE_BUSY_MS:raw}),/ROOM_SQLITE_BUSY_MS/);
  const flags={XIAOLUO_CONFIG:'one'};
  assert.equal(takeListenerConfig(flags),'one');
  assert.deepEqual(flags,{XIAOLUO_LISTENER:'1'});
  assert.equal(takeListenerConfig(flags),undefined);
});
test('shared connection profiles keep lock acquisition nonblocking and the queue durable',()=>{
  for(const role of ['queue','ledger','witness','lock']){
    const db=openDatabase(':memory:',role);
    try{
      const pragma=k=>Object.values(db.prepare('PRAGMA '+k).get())[0];
      if(role==='queue'){
        assert.equal(pragma('cache_size'),-env.sqlite.cacheKiB);
        assert.equal(pragma('wal_autocheckpoint'),env.sqlite.checkpointPages);
        assert.equal(pragma('secure_delete'),1);
        assert.equal(pragma('trusted_schema'),0);
      }
      if(role!=='lock')assert.equal(pragma('synchronous'),2);
      if(role!=='ledger')assert.equal(pragma('busy_timeout'),role==='lock'?0:env.sqlite.busyMs);
    }finally{db.close()}
  }
});
