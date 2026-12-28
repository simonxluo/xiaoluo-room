import fields from './room.config.json' with {type:'json'};
import {requireThat} from './utils.mjs';

// This is the complete owner-editable vocabulary. No addresses, paths, keys,
// permissions, session IDs or executable fields belong on this channel.
export const schema=Object.freeze(Object.fromEntries(
  Object.entries(fields).map(([key,spec])=>[key,Object.freeze({...spec})])
));
export const defaults=Object.freeze(Object.fromEntries(Object.entries(schema).map(([k,s])=>[k,s.value])));
export function valid(k,v) {
  if (!Object.hasOwn(schema,k)) return false;
  const s=schema[k];
  return typeof s.value==='boolean' ? typeof v==='boolean' :
    Number.isSafeInteger(v) && v>=s.min && v<=s.max;
}

// The v1 policy tag hashes the ordered JSON. Keep the wire allowlist independent
// of the console field order and never include task or approval settings.
export const meetingKeys=Object.freeze(['assistantReplies','mentions','groupNotices','hourlyLimit','pauseMinutes',
  'wakeSeconds','duplicateSeconds','readSeconds','batchSize','probeSeconds']);
export const pick=(keys,values)=>Object.fromEntries(keys.map(k=>[k,values[k]]));
export const meetingPolicy=values=>pick(meetingKeys,values);
export const meetingDefaults=Object.freeze(meetingPolicy(defaults));
export function validMeetingPolicy(policy) {
  return !!policy && typeof policy==='object' && !Array.isArray(policy) &&
    Object.keys(policy).length===meetingKeys.length &&
    meetingKeys.every(k=>Object.hasOwn(policy,k) && valid(k,policy[k]));
}

export function validatePatch(patch) {
  requireThat(patch && typeof patch==='object' && !Array.isArray(patch) &&
    Object.keys(patch).length && Object.entries(patch).every(([k,v])=>valid(k,v)));
}

export function roomDefaults(handoffs=defaults.handoffs) {
  requireThat(valid('handoffs',handoffs));
  return Object.freeze({...defaults,handoffs});
}

export const mediaKeys=['previewSeconds','previewWidth','previewThreads'];
