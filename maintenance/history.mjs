import {env} from '../src/env.mjs';
import {hash,requireThat} from '../src/utils.mjs';

export async function connect(config) {
  const {default:mysql}=await import('mysql2/promise');
  return mysql.createConnection({...config,...env.mysql});
}

// Each authenticated Room has a dedicated MySQL schema. Generations never share
// a cursor. Rows from older generations are read-only after verified recovery.
export async function setup(mysql) {
  await mysql.query(`CREATE TABLE IF NOT EXISTS room_cursor (
    source CHAR(36) PRIMARY KEY, seq BIGINT NOT NULL DEFAULT 0,
    synced TIMESTAMP(3) NULL) ENGINE=InnoDB`);
  await mysql.query(`CREATE TABLE IF NOT EXISTS room_history (
    source CHAR(36) NOT NULL, kind VARCHAR(40) NOT NULL, item VARCHAR(255) NOT NULL,
    seq BIGINT NOT NULL, payload JSON, changed TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY(source,kind,item), INDEX by_kind(kind,changed)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`);
}
export function sync(q,guard,mysql,options) {
  return guard.single('sync',()=>run(q,guard,mysql,options));
}
async function run(q,guard,mysql,{limit=200,batches=64,loadSnapshots}={}) {
  const {source}=guard;
  guard.check();
  requireThat(!q.setting('room-frozen'),'recovery audit pending');
  // A broken optional panel/group export must not starve the main task feed.
  // Surface the failure after committing valid rows, without logging private input.
  let snapshotsFailed=false;
  try {loadSnapshots?.();} catch {snapshotsFailed=true;}
  await mysql.execute('INSERT IGNORE INTO room_cursor(source) VALUES(?)',[source]);
  let count=0;
  for(let n=0;n<batches;n++){
    const local=q.tx(()=>{
      guard.beforeSync();
      const high=q.one("SELECT seq FROM sqlite_sequence WHERE name='room_changes'")?.seq||0;
      return {high,ack:Number(q.setting('ack-'+source)||0)};
    });
    await mysql.beginTransaction();
    let cursor,rows;
    try{
      const [[record]]=await mysql.execute('SELECT seq FROM room_cursor WHERE source=? FOR UPDATE',[source]);
      cursor=Number(record.seq);
      requireThat(cursor>=local.ack && cursor<=local.high,'cursor rollback: stop and reconcile');
      rows=q.db.prepare('SELECT * FROM room_changes WHERE seq>? AND seq<=? ORDER BY seq LIMIT ?').all(cursor,local.high,limit);
      const group=[];
      let bytes=0;
      for(const row of rows){
        const size=Buffer.byteLength(row.payload||'')+512;
        if(group.length && bytes+size>512*1024)break;
        const key=row.kind==='approval_log'?hash(row.item):row.item;
        group.push([source,row.kind,key,row.seq,row.payload]);
        bytes+=size;
        cursor=row.seq;
      }
      if(group.length) {
        const binds=group.map(()=>'(?,?,?,?,?)').join(',');
        await mysql.execute(`INSERT INTO room_history(source,kind,item,seq,payload) VALUES ${binds}
          ON DUPLICATE KEY UPDATE seq=VALUES(seq),payload=VALUES(payload),changed=CURRENT_TIMESTAMP(3)`,group.flat());
      }
      await mysql.execute('UPDATE room_cursor SET seq=?,synced=CURRENT_TIMESTAMP(3) WHERE source=?',[cursor,source]);
      await mysql.commit();
      count+=group.length;
    }catch(err){await mysql.rollback().catch(()=>{});throw err;}
    // An ambiguous COMMIT never reaches here. Next invocation re-reads the remote cursor.
    q.tx(()=>{
      guard.check();
      q.set('ack-'+source,String(cursor));
      q.run('DELETE FROM room_changes WHERE seq<=?',cursor);
    });
    if(!rows.length)break;
  }
  if(snapshotsFailed)throw Error('optional snapshot import failed; inspect ROOM_SNAPSHOTS and source data');
  return count;
}

// Read only the explicitly selected columns of a private, consistent snapshot.
// A missing row in a rolling log is not proof of an explicit business deletion.
export function importSnapshot(q,source,{name,table,key,columns}) {
  const ident=v=>typeof v==='string' && /^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(v);
  requireThat(['panel','group'].includes(name) && [table,key,...columns].every(ident) &&
    columns.length>0 && ![key,...columns].some(c=>/token|secret|password|auth|credential|cookie|private|nonce|key/i.test(c)));
  const snapshot=source.prepare('SELECT '+[key,...columns].join(',')+' FROM '+table);
  let n=0;
  const changed=[];
  const publish=()=>q.tx(()=>{
    for(const [item,payload,digest] of changed) {
      q.run('INSERT OR REPLACE INTO room_sources VALUES(?,?,?)',name,item,digest);
      q.run('INSERT INTO room_changes(kind,item,payload) VALUES(?,?,?)',name,item,payload);
      n++;
    }
    changed.length=0;
  });
  for(const row of snapshot.iterate()){
    const item=String(row[key]),payload=JSON.stringify(row),digest=hash(payload);
    requireThat(row[key]!=null && item.length<=255 && Buffer.byteLength(payload)<128*1024);
    if(q.one('SELECT digest FROM room_sources WHERE name=? AND item=?',name,item)?.digest===digest)continue;
    changed.push([item,payload,digest]);
    if(changed.length===100)publish();
  }
  publish();
  return n;
}
