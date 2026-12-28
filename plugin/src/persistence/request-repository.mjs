import {env} from '../env.mjs';
import {hash,requireThat} from '../utils.mjs';
import {isContextSubject,contextGoal} from '../domain/context-subject.mjs';
export {bindingOf} from '../domain/binding.mjs';

export const requestSchema=`
 CREATE TABLE IF NOT EXISTS room_inbound(
   id TEXT PRIMARY KEY, binding TEXT NOT NULL, route TEXT NOT NULL,
   peer TEXT, at INTEGER NOT NULL
 ) WITHOUT ROWID;
 CREATE INDEX IF NOT EXISTS inbound_time ON room_inbound(at);
 CREATE INDEX IF NOT EXISTS inbound_scope ON room_inbound(binding,at);
 CREATE INDEX IF NOT EXISTS inbound_work ON room_inbound(binding,id) WHERE route='work';
 -- One local pointer per owner. The inbound record already owns the binding.
 -- Old binaries also invalidate a pointer on their next inbound write.
 CREATE TABLE IF NOT EXISTS room_read_context(
   singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT NOT NULL,
   at INTEGER NOT NULL, subject TEXT
 );
 CREATE TRIGGER IF NOT EXISTS replace_read_context AFTER INSERT ON room_inbound
   BEGIN DELETE FROM room_read_context; END;
 CREATE TRIGGER IF NOT EXISTS reset_read_context AFTER INSERT ON settings
   WHEN NEW.k IN ('mac','principal','room-preferences-v1','room-mac-access-v1','room-source')
   BEGIN DELETE FROM room_read_context; END;
`;

const fresh=(at,now)=>Number.isSafeInteger(at) && at>0 && Math.abs(now-at)<env.facts.inboundMaxAgeMs;

export function requestRepository(q){
  const route=id=>q.one('SELECT * FROM room_inbound WHERE id=?',id);
  function remember(id,binding,owner,peer=null,context){
    requireThat(q.db.isTransaction && /^[0-9a-f]{32}$/.test(id) &&
      /^[0-9a-f]{64}$/.test(binding) && ['im','reply','work'].includes(owner));
    const now=q.now(),previous=q.one('SELECT * FROM room_read_context');
    q.run('INSERT INTO room_inbound VALUES (?,?,?,?,?)',id,binding,owner,peer,now);
    const save=(id,at,value)=>q.run('INSERT INTO room_read_context VALUES(1,?,?,?)',id,at,value);
    // An older event must not replace a newer one. Equal timestamps cannot
    // establish an order. Keep only a watermark until the next fresh input.
    if(previous && context?.at<previous.at)return save(previous.id,previous.at,previous.subject);
    const valid=fresh(context?.at,now);
    const subject=context?.subject;
    const keep=owner==='im' && valid && context.at!==previous?.at && isContextSubject(subject);
    save(id,valid?context.at:now,keep?JSON.stringify({url:subject.url,restriction:subject.restriction,focus:subject.focus}):null);
  }
  function previous(id,binding,at){
    const now=q.now();
    if(!fresh(at,now) || identify(id,binding))return null;
    const row=q.one(`SELECT c.id,c.at,c.subject,r.at received FROM room_read_context c
      JOIN room_inbound r ON r.id=c.id WHERE r.binding=? AND r.route='im' AND c.subject IS NOT NULL`,binding);
    if(!row || at<=row.at || now<row.received ||
      Math.max(now,at)-Math.min(row.at,row.received)>=env.facts.contextTtlMs)return null;
    let subject;
    try{subject=JSON.parse(row.subject);}catch{return null;}
    if(!isContextSubject(subject))return null;
    return {subject,ref:hash(JSON.stringify([binding,row.id,row.at,row.subject,id,at]))};
  }
  function authorizes(task,binding,context){
    const prior=previous(task.id,binding,context.at);
    return prior && prior.ref===context.ref && task.goal===contextGoal(prior.subject,task.target);
  }
  function identify(id,binding) {
    const r=route(id);
    if(r)return r.binding===binding?r.route:'conflict';
    // A message accepted before upgrading cannot fall back to ordinary chat.
    return q.jobs.hasRoot(id)?'work':null;
  }
  function select(id,binding,owner,context){
    return q.tx(()=>{
      const prior=identify(id,binding);
      if(prior)return prior;
      remember(id,binding,owner,null,context);
      return null;
    });
  }
  function candidates(binding,{prefix,target,limit}) {
    const params=[binding];
    if(prefix)params.push(prefix.padEnd(32,'0'),prefix.padEnd(32,'f'));
    if(target)params.push(target);
    return q.db.prepare(`SELECT r.id,r.peer,r.at,
      l.origin_target AS originTarget
      FROM room_inbound r JOIN jobs j ON j.id=r.id JOIN job_limits l ON l.id=j.id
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
    q.run('DELETE FROM room_read_context WHERE at<=?',q.now()-env.facts.contextTtlMs);
    q.run(`DELETE FROM room_inbound WHERE at<? AND NOT EXISTS
      (SELECT 1 FROM jobs j WHERE j.id=room_inbound.id OR j.id=room_inbound.peer)`,before);
  }
  return {route,remember,identify,select,previous,authorizes,latest,candidates,shortId,purge};
}
