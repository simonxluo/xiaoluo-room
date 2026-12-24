import {channel} from 'node:diagnostics_channel';
import {requireThat,hash} from './utils.mjs';
import {approvalCapable} from './protocol.mjs';

// This is the complete owner-editable vocabulary. No addresses, paths, keys,
// permissions, session IDs or executable fields belong on this channel.
const number=(value,min,max)=>({value,min,max});
const flag=value=>({value});
export const schema={
  approvalMinutes:number(60,30,240),
  waitWindows:number(3,1,6),
  reminderRetrySeconds:number(2,1,15),
  serverMinutes:number(10,10,720),macMinutes:number(180,10,720),
  extendMinutes:number(10,10,720),handoffs:number(1,0,4),
  macWorkers:number(2,1,4),serverWorkers:number(1,1,2),
  maxJobs:number(12,1,24),jobsPerMinute:number(6,1,12),
  naturalMac:flag(true),naturalMedia:flag(true),
  longPollSeconds:number(25,10,30),offlineSeconds:number(75,60,300),
  staleMinutes:number(2,1,60),selectionMinutes:number(10,5,120),
  assistantReplies:flag(true),mentions:flag(true),groupNotices:flag(true),
  hourlyLimit:number(60,1,120),pauseMinutes:number(5,1,120),
  wakeSeconds:number(5,5,120),duplicateSeconds:number(60,30,600),
  readSeconds:number(2,1,30),batchSize:number(10,1,30),probeSeconds:number(10,5,120),
  reserveMiB:number(384,320,1024),recoverySeconds:number(30,15,300),
  cpuPressure:number(20,10,40),memoryPressure:number(1,1,4),
  previewSeconds:number(60,10,90),previewWidth:number(1280,480,1920),
  previewThreads:number(2,1,4),downloadDays:number(7,1,7),
  approvalHistory:number(24,5,100),taskHistory:number(16,10,80)
};
export const defaults=Object.freeze(Object.fromEntries(Object.entries(schema).map(([k,s])=>[k,s.value])));
const meetingKeys=['assistantReplies','mentions','groupNotices','hourlyLimit','pauseMinutes','wakeSeconds',
  'duplicateSeconds','readSeconds','batchSize','probeSeconds'];
export const mediaKeys=['previewSeconds','previewWidth','previewThreads'];
export const pick=(keys,values)=>Object.fromEntries(keys.map(k=>[k,values[k]]));
export function valid(k,v) {
  if (!Object.hasOwn(schema,k)) return false;
  const s=schema[k];
  return typeof s.value==='boolean' ? typeof v==='boolean' :
    Number.isSafeInteger(v) && v>=s.min && v<=s.max;
}
export function validatePatch(patch) {
  requireThat(patch && typeof patch==='object' && !Array.isArray(patch) &&
    Object.keys(patch).length && Object.entries(patch).every(([k,v])=>valid(k,v)));
}
export function effectiveMinutes(worker,minutes) {
  if (!approvalCapable(worker)) return null;
  const [,minor,patch]=worker.version.split('.').map(Number);
  return minor>=4?minutes:patch>=1?15:5;
}
export function preferences(q,handoffs) {
  const key='room-preferences-v1';
  const initial={...defaults,handoffs};
  const read=()=>{
    const raw=q.setting(key);
    if (!raw) return {revision:0,values:Object.freeze(initial)};
    const {revision,values}=JSON.parse(raw);
    requireThat(Number.isSafeInteger(revision)&&revision>0);
    validatePatch(values);
    return {revision,values:Object.freeze({...initial,...values})};
  };
  let record=read(), macAck,serverAck;
  const values=()=>record.values;
  const meeting=()=>{
    const policy=pick(meetingKeys,values());
    return {policy,tag:hash(JSON.stringify(policy)).slice(0,24)};
  };
  function commit(data) {
    const {op,step,value,id,check}=data;
    requireThat(op==='configureRoom' && check===true && typeof id==='string' && /^[a-z0-9-]{20,64}$/i.test(id) &&
      Object.keys(data).length===5 && Number.isSafeInteger(step));
    validatePatch(value);
    record=q.tx(()=>{
      const latest=read();
      requireThat(step===latest.revision && step<Number.MAX_SAFE_INTEGER,'stale revision');
      const next={revision:step+1,values:Object.freeze({...latest.values,...value})};
      q.set(key,JSON.stringify(next));
      return next;
    });
    syncLocal();
    return '已保存房间设置。';
  }
  function syncLocal(){
    const packet={...meeting(),role:'server',applied:false};
    channel('xiaoluo-room.meeting.v1').publish(packet);
    serverAck=packet.applied===true?packet.tag:null;
  }
  function acknowledge(tag) {
    requireThat(typeof tag==='string' && /^[a-f0-9]{24}$/.test(tag));
    if (tag===meeting().tag) macAck={tag,at:q.now()};
    return {ok:meeting().tag===tag};
  }
  function state(worker) {
    const {tag}=meeting();
    return {...record,defaults:initial,schema,macMinutes:effectiveMinutes(worker,values().approvalMinutes),
      meetingServer:serverAck===tag,meetingMac:macAck?.tag===tag && q.now()-macAck.at<180000};
  }
  return {values,state,meeting,commit,syncLocal,acknowledge,clear:()=>{macAck=null}};
}
