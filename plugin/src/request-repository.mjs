import {hash,requireThat} from './utils.mjs';

// Only opaque digests are persisted. The private adapter supplies identities,
// never a tool argument, arbitrary chat id or content from the other worker.
export function bindingOf(origin) {
  const fields=[origin?.chat,origin?.session,origin?.workspace];
  requireThat(fields.every(v=>typeof v==='string' && v.length<=4096) && fields[0] && fields[1],
    'conversation unavailable');
  return hash(JSON.stringify(fields));
}
export const requestSchema=`
 CREATE TABLE IF NOT EXISTS room_inbound(
   id TEXT PRIMARY KEY, binding TEXT NOT NULL, route TEXT NOT NULL,
   peer TEXT, at INTEGER NOT NULL
 ) WITHOUT ROWID;
 CREATE INDEX IF NOT EXISTS inbound_time ON room_inbound(at);
 CREATE INDEX IF NOT EXISTS inbound_scope ON room_inbound(binding,at);
 CREATE INDEX IF NOT EXISTS inbound_work ON room_inbound(binding,id) WHERE route='work';
`;

export function requestRepository(q){
  const route=id=>q.one('SELECT * FROM room_inbound WHERE id=?',id);
  function remember(id,binding,owner,peer=null){
    requireThat(q.db.isTransaction && /^[0-9a-f]{32}$/.test(id) &&
      /^[0-9a-f]{64}$/.test(binding) && ['im','reply','work'].includes(owner));
    q.run('INSERT INTO room_inbound VALUES (?,?,?,?,?)',id,binding,owner,peer,q.now());
  }
  function identify(id,binding) {
    const r=route(id);
    if(r)return r.binding===binding?r.route:'conflict';
    // A message accepted before upgrading cannot fall back to ordinary chat.
    return q.jobs.hasRoot(id)?'work':null;
  }
  function select(id,binding,owner){
    return q.tx(()=>{
      const prior=identify(id,binding);
      if(prior)return prior;
      remember(id,binding,owner);
      return null;
    });
  }
  // Expiry and delivery renewals can increment the step without switching
  // devices. Only handoffs spend the immutable budget, including a resumed
  // handoff. Without that evidence an older origin is unknown.
  function candidates(binding,{prefix,target,limit}) {
    const params=[binding];
    if(prefix)params.push(prefix.padEnd(32,'0'),prefix.padEnd(32,'f'));
    if(target)params.push(target);
    return q.db.prepare(`SELECT r.id,r.peer,r.at,
      CASE WHEN j.step=0 THEN j.target
        WHEN l.handoffs>=j.left_count THEN
          CASE WHEN (l.handoffs-j.left_count)%2=0 THEN j.target
            WHEN j.target='mac' THEN 'server' ELSE 'mac' END
      END AS originTarget
      FROM room_inbound r JOIN jobs j ON j.id=r.id LEFT JOIN job_limits l ON l.id=j.id
      WHERE r.binding=? AND r.route='work' AND j.diagnostic=0
        ${prefix?'AND r.id BETWEEN ? AND ?':''}
        ${target?'AND originTarget=?':''}
      ${prefix?'':'ORDER BY r.at DESC,j.rowid DESC'} LIMIT ?`).all(...params,limit);
  }
  // Only the two neighbouring IDs can share the longest prefix. A limit or
  // device filter must not make a displayed short ID ambiguous on lookup.
  function shortId(binding,id) {
    let size=8;
    for(const [op,order] of [['<','DESC'],['>','ASC']]){
      const neighbour=q.one(`SELECT r.id FROM room_inbound r JOIN jobs j ON j.id=r.id
        WHERE r.binding=? AND r.route='work' AND r.id ${op} ? AND j.diagnostic=0
        ORDER BY r.id ${order} LIMIT 1`,binding,id);
      while(neighbour && size<id.length && neighbour.id.startsWith(id.slice(0,size)))size++;
    }
    return id.slice(0,size);
  }
  function latest(binding,target){
    // The legacy device snapshot shows the current queue, unlike a request
    // about work originally assigned to that device.
    return q.one(`SELECT j.id FROM room_inbound r JOIN jobs j ON j.id=r.id
      WHERE r.binding=? AND r.route='work' AND j.target=? AND j.diagnostic=0
      ORDER BY r.at DESC,j.rowid DESC LIMIT 1`,binding,target)?.id;
  }
  function purge(before){
    q.run(`DELETE FROM room_inbound WHERE at<? AND NOT EXISTS
      (SELECT 1 FROM jobs j WHERE j.id=room_inbound.id OR j.id=room_inbound.peer)`,before);
  }
  return {route,remember,identify,select,latest,candidates,shortId,purge};
}
