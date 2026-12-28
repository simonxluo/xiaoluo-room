// Only the authenticated owner endpoint writes this record. A job, a chat
// message or a device poll cannot set an approval mode.
import {hash,requireThat} from '../utils.mjs';
const key='room-mac-access-v1';
const modes=['auto','ask','full'];
export function accessPolicy(q){
  function state(){
    const pair=q.setting('mac');
    const device=pair?hash(pair):'';
    const raw=q.setting(key);
    const saved=raw?JSON.parse(raw):{revision:0};
    requireThat(Number.isSafeInteger(saved.revision)&&saved.revision>=0);
    const current=device && saved.device===device && modes.includes(saved.mode) &&
      Number.isSafeInteger(saved.since) && saved.since>0;
    return {device,revision:saved.revision,mode:current?saved.mode:'auto',since:current?saved.since:0};
  }
  function reset(){
    const {revision}=state();
    q.set(key,JSON.stringify({revision:revision+1}));
  }
  function configure(data){
    const {id,op,step,value,check}=data;
    requireThat(op==='configureAccess' && check===true && typeof id==='string' &&
      /^[-a-z0-9]{20,64}$/i.test(id) && Object.keys(data).length===5 &&
      value && Object.keys(value).length===3 && modes.includes(value.mode) &&
      value.confirm===(value.mode==='full'?'grant-future-mac-approvals':'change-mode'));
    return q.tx(()=>{
      const prior=state();
      requireThat(prior.device && prior.device===value.device && prior.revision===step &&
        step<Number.MAX_SAFE_INTEGER && prior.mode!==value.mode,'stale access mode');
      const next={revision:step+1,mode:value.mode,device:prior.device,since:q.now()};
      q.set(key,JSON.stringify(next));
      return next;
    });
  }
  return {state,configure,reset};
}
