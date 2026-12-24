import {channel} from 'node:diagnostics_channel';
import {requireThat,hash} from './utils.mjs';
import {receiverFeatures} from './features.mjs';

import {roomConfigRepository} from './room-config-repository.mjs';
import {schema} from './room-config.mjs';
export {schema,defaults,valid,validatePatch} from './room-config.mjs';
const meetingKeys=['assistantReplies','mentions','groupNotices','hourlyLimit','pauseMinutes','wakeSeconds',
  'duplicateSeconds','readSeconds','batchSize','probeSeconds'];
export const mediaKeys=['previewSeconds','previewWidth','previewThreads'];
export const pick=(keys,values)=>Object.fromEntries(keys.map(k=>[k,values[k]]));
export function effectiveMinutes(worker,minutes) {
  const features=receiverFeatures(worker);
  return features.approvals ? (features.fixedMinutes??minutes) : null;
}
export function preferences(q,handoffs,db) {
  const config=roomConfigRepository(q,db,handoffs);
  let record=config.load(),macAck,serverAck;
  const values=()=>record.values;
  const meeting=()=>{
    const policy=pick(meetingKeys,values());
    return {policy,tag:hash(JSON.stringify(policy)).slice(0,24)};
  };
  function commit(data) {
    const {op,step,value,id,check}=data;
    requireThat(op==='configureRoom' && check===true && typeof id==='string' && /^[a-z0-9-]{20,64}$/i.test(id) &&
      Object.keys(data).length===5 && Number.isSafeInteger(step));
    record=config.save(step,value);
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
    return {...record,defaults:config.initial,schema,macMinutes:effectiveMinutes(worker,values().approvalMinutes),
      meetingServer:serverAck===tag,meetingMac:macAck?.tag===tag && q.now()-macAck.at<180000};
  }
  return {values,state,meeting,commit,syncLocal,acknowledge,clear:()=>{macAck=null}};
}
