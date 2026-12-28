import {hash,requireThat} from '../utils.mjs';

// Only opaque digests are persisted. The private adapter supplies identities,
// never a tool argument, arbitrary chat id or content from the other worker.
export function bindingOf(origin) {
  const fields=[origin?.chat,origin?.session,origin?.workspace];
  requireThat(fields.every(v=>typeof v==='string' && v.length<=4096) && fields[0] && fields[1],
    'conversation unavailable');
  return hash(JSON.stringify(fields));
}
