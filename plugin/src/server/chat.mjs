import {chatRepository} from '../persistence/chat-repository.mjs';
import {env} from '../env.mjs';
import {requireThat} from '../utils.mjs';

// The server calls handle locally. Only the authenticated device endpoint
// calls mac. Neither caller can select an author in the request body.
export function embeddedChat(q,ready) {
  const messages=chatRepository(q),waiters=new Map();
  let closed=false,pairing=0;
  function wait(role,signal){
    waiters.get(role)?.();
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(finish,env.timing.chatPollMs);
      const abort=()=>finish(signal.reason);
      function finish(error){
        clearTimeout(timer);
        signal?.removeEventListener('abort',abort);
        waiters.delete(role);
        if(error)reject(error);
        else resolve();
      }
      waiters.set(role,finish);
      signal?.addEventListener('abort',abort,{once:true});
    });
  }
  async function exchange(role,data,signal) {
    signal?.throwIfAborted();
    requireThat(!closed && ready() && data && typeof data==='object');
    const keys=Object.keys(data);
    if(data.op==='chatSend'){
      requireThat(keys.length===3 && keys.includes('nonce') && keys.includes('text'));
      const {row,duplicate}=messages.append(role,data.text,data.nonce);
      if(!duplicate)for(const wake of waiters.values())wake();
      return row;
    }
    const {since,epoch}=data;
    requireThat(data.op==='chatPoll' && keys.every(k=>['op','since','epoch','wait'].includes(k)) &&
      Number.isSafeInteger(since) && since>=0 &&
      (epoch===undefined || typeof epoch==='string' && epoch.length>0 && epoch.length<=64) &&
      (data.wait===undefined || typeof data.wait==='boolean'));
    const page=messages.poll(since,epoch);
    if(data.wait===false || page.epoch!==epoch || page.gap || page.messages.length)return page;
    // No transaction or task slot stays open during an idle chat poll.
    const paired=role==='mac' && q.setting('mac'),generation=pairing;
    await wait(role,signal);
    signal?.throwIfAborted();
    requireThat(!closed && ready() && (role==='server' || generation===pairing && paired===q.setting('mac')));
    return messages.poll(since,epoch);
  }
  return {
    handle:(data,signal)=>exchange('server',data,signal),
    mac:(data,signal)=>exchange('mac',data,signal),
    resetMac(){pairing++;waiters.get('mac')?.(Error('chat pairing changed'));},
    close(){closed=true;for(const wake of waiters.values())wake();}
  };
}
