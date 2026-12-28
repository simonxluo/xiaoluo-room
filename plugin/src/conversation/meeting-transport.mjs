import {channel} from 'node:diagnostics_channel';

// The panel and the paired worker can be loaded from separate installation
// roots in the same Host. Publish only a lookup, never a key or a message.
const providers=channel('xiaoluo-room.meeting-transport.v1');
function lookup(role){
  if(role!=='mac' && role!=='server')throw Error('Invalid meeting role');
  const packet={role};
  providers.publish(packet);
  // Ambiguity is neither a usable provider nor permission to start a third one.
  if(packet.call===null)throw Error('Meeting provider unavailable: ambiguous role');
  return packet.call;
}

export function hasMeetingTransport(role){
  return typeof lookup(role)==='function';
}

// Keep the signed device RPC private. In particular the panel cannot claim
// work, submit results, select a recipient or supply its own display identity.
function request(role,data){
  const {op,since,wait,epoch,nonce,text,at}=data;
  const only=keys=>Object.keys(data).every(k=>k==='op'||keys.includes(k));
  if(op==='chatPoll' && only(['since','wait','epoch']) && Number.isSafeInteger(since) && since>=0 &&
      (wait===undefined || typeof wait==='boolean') && (epoch===undefined || typeof epoch==='string'))
    return {op,since,...(wait===undefined?{}:{wait}),...(epoch===undefined?{}:{epoch})};
  if(op==='chatSend' && only(['nonce','text']) && typeof text==='string' && typeof nonce==='string')
    return {op,nonce,text};
  if(role==='mac' && op==='room_limit' && only(['at']) && Number.isSafeInteger(at))return {op,at};
  throw Error('Invalid meeting operation');
}

export function provideMeetingTransport(role,send){
  if(!['mac','server'].includes(role)||typeof send!=='function')throw Error('Invalid meeting provider');
  const life=new AbortController();
  async function call(data,signal){
    const active=signal?AbortSignal.any([signal,life.signal]):life.signal;
    active.throwIfAborted();
    const value=await send(request(role,data),active);
    active.throwIfAborted();
    if(lookup(role)!==call)throw Error('Meeting provider changed');
    return value;
  }
  function offer(packet){
    if(packet?.role===role)packet.call=packet.call===undefined?call:null;
  }
  providers.subscribe(offer);
  return ()=>{providers.unsubscribe(offer);life.abort();};
}

// A hot reload may register a replacement before the old poll rejects.
// Only a fresh snapshot can bind a client to another provider.
export function meetingTransport(role){
  let bound;
  return async (data,signal)=>{
    const call=lookup(role);
    if(!call)throw Error('Meeting provider unavailable');
    const initial=data?.op==='chatPoll' && data.since===0 && data.wait===false && data.epoch===undefined;
    if(!initial && bound!==call)throw Error('Meeting provider changed');
    const result=await call(data,signal);
    if(initial)bound=call;
    return result;
  };
}
