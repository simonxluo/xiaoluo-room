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
  function latest(binding,target){
    return q.one(`SELECT j.id FROM room_inbound r JOIN jobs j ON j.id=r.id
      WHERE r.binding=? AND r.route='work' AND j.target=? AND j.diagnostic=0
      ORDER BY r.at DESC,j.rowid DESC LIMIT 1`,binding,target)?.id;
  }
  function purge(before){
    q.run(`DELETE FROM room_inbound WHERE at<? AND NOT EXISTS
      (SELECT 1 FROM jobs j WHERE j.id=room_inbound.id OR j.id=room_inbound.peer)`,before);
  }
  return {route,remember,identify,select,latest,purge};
}
