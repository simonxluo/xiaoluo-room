import {DatabaseSync} from 'node:sqlite';
import {env} from '../env.mjs';

// Only bounded integers enter PRAGMAs. Locks must fail immediately so the
// event loop can dispose of the previous receiver. Snapshots stay read-only.
export function openDatabase(path,role) {
  const {busyMs,cacheKiB,checkpointPages}=env.sqlite;
  if(role==='snapshot')return new DatabaseSync(path,{readOnly:true});
  const db=new DatabaseSync(path);
  try {
    if(role==='queue'||role==='witness')db.exec(`PRAGMA busy_timeout=${busyMs}; PRAGMA synchronous=FULL;`);
    switch(role){
      case 'queue':
        db.exec(`PRAGMA journal_mode=WAL;
          PRAGMA secure_delete=ON;
          PRAGMA trusted_schema=OFF;
          PRAGMA cache_size=-${cacheKiB};
          PRAGMA wal_autocheckpoint=${checkpointPages};`);
        break;
      case 'witness':break;
      case 'ledger':db.exec('PRAGMA synchronous=FULL');return db;
      case 'lock':db.exec('PRAGMA busy_timeout=0');return db;
      default:throw Error('Invalid Room database role');
    }
    return db;
  }catch(err){db.close();throw err}
}
