import defaults from './runtime.config.json' with {type:'json'};
import {homedir} from 'node:os';
import {join,resolve} from 'node:path';

// Process configuration is read once. No network data or arbitrary environment
// keys can override protocol, policy, durability or the identity of a release.
export function readEnv(source=process.env,home=homedir()) {
  function integer(key,fallback,min,max) {
    const raw=source[key]??String(fallback);
    if(!/^\d+$/.test(raw) || Number(raw)<min || Number(raw)>max)
      throw Error('Invalid Room setting '+key);
    return Number(raw);
  }
  const {desktop,sqlite,mysql,timing,version}=defaults;
  const defaultHome=join(home,desktop.home),dshHome=resolve(source.DSH_HOME||defaultHome);
  return Object.freeze({
    version,
    paths:Object.freeze({
      defaultHome,dshHome,state:join(home,desktop.state),profile:join(dshHome,desktop.profile),
      defaultProfile:join(defaultHome,desktop.profile),releases:join(defaultHome,desktop.releases)
    }),
    facts:Object.freeze({...defaults.facts}),
    imVersions:Object.freeze([...desktop.imVersions]),
    sqlite:Object.freeze({
      busyMs:integer('ROOM_SQLITE_BUSY_MS',sqlite.busyMs,0,5000),
      cacheKiB:integer('ROOM_SQLITE_CACHE_KIB',sqlite.cacheKiB,128,65536),
      checkpointPages:integer('ROOM_SQLITE_CHECKPOINT_PAGES',sqlite.checkpointPages,1,16384)
    }),
    mysql:Object.freeze({
      connectTimeout:integer('ROOM_MYSQL_CONNECT_MS',mysql.connectMs,1000,60000),
      enableKeepAlive:mysql.keepAlive, multipleStatements:false,charset:'utf8mb4'
    }),
    timing:Object.freeze({...timing,sweepMs:integer('ROOM_SWEEP_MS',timing.sweepMs,5000,60000)})
  });
}
export const env=readEnv();

// The maintenance CLI alone needs these paths. Never load credentials in the
// long-running host or copy the environment into a public state response.
export function maintenanceEnv(source=process.env) {
  return Object.freeze({
    db:source.ROOM_DB,witness:source.ROOM_WITNESS,media:source.ROOM_MEDIA,
    snapshots:source.ROOM_SNAPSHOTS,mysqlFile:source.ROOM_MYSQL_CONFIG,cosFile:source.ROOM_COS_CONFIG,
    recoveryBatches:source.ROOM_RECOVERY_BATCHES,verifyPrune:source.ROOM_VERIFY_PRUNE==='1'
  });
}
export function takeListenerConfig(source=process.env){
  if(!source.XIAOLUO_CONFIG || source.XIAOLUO_LISTENER)return;
  source.XIAOLUO_LISTENER='1';
  const file=source.XIAOLUO_CONFIG;
  delete source.XIAOLUO_CONFIG;
  return file;
}
