import {randomUUID} from 'node:crypto';

// Pressure compaction happens inside pre-step, before user/message on the first
// step. Overflow compaction runs inside an already admitted request's retry.
// Neither event by itself may start a turn or cause another RPC.
export function continuation({session,scope,signal,allowed,update,reminder}) {
  let expected,turn,owned,compacting,pending,completed,tools,dispose;
  let fallbackUsed=false;
  function reset(number){
    turn=number;
    owned=pending=completed=tools=false;
    compacting=undefined;
  }
  function begin(prompt){reset();expected=prompt}
  const mine=m=>expected!==undefined && m.source?.kind==='user' &&
    m.content?.some(b=>b.type==='text' && b.text===expected);
  function observe({type,data}){
    if(signal.aborted || !data)return;
    if(type==='turn/start'){reset(data.turn);return}
    if(type==='user/message' && data.source?.kind==='user'){
      if(mine(data) && Number.isSafeInteger(turn)){
        owned=true;expected=undefined;
      }else if(owned){reset()}
      return;
    }
    if(!owned || data.turn!==turn)return;
    switch(type){
      case 'compaction/start':
        if(!data.compactionId)return;
        compacting=data.compactionId;pending=false;
        update?.('compacting');
        break;
      case 'compaction/end':
        if(!compacting || compacting!==data.compactionId)return;
        compacting=undefined;
        pending=data.error===undefined;
        update?.(pending?'compacted':'compact-failed');
        break;
      case 'assistant/message':
        if(data.message?.content?.some(b=>b.type==='tool-call'))tools=true;
        break;
      case 'tool/result':
        tools=true;
        break;
      case 'turn/end':
        completed=pending && (data.reason?.kind??data.reason)==='completed';
        owned=pending=false;
        break;
    }
  }
  const preStep=async ({agent,turn:number,signal:step,messages},next)=>{
    if(agent?.session?.id!==session || turn!==number || !Number.isSafeInteger(turn))return next();
    const entering=messages?.some(mine);
    if(entering)owned=true;
    const decision=await next();
    if(!owned || !pending || turn!==number || decision?.kind!=='enter' ||
        signal.aborted || step?.aborted || !allowed())return decision;
    // The original prompt is already present on first admission. Leave a
    // bounded check available if the turn subsequently ends without a reply.
    if(entering || decision.messages.some(m=>m.source?.kind==='user'))return decision;
    pending=false;
    const message=Object.freeze({
      role:'user',id:randomUUID(),source:Object.freeze({kind:'xiaoluo-room'}),
      content:Object.freeze([Object.freeze({type:'text',text:reminder})])
    });
    return {...decision,messages:[...decision.messages,message]};
  };
  try{dispose=scope.on('agent/pre-step',preStep,{global:true,prepend:true})}
  catch{/* Older Hosts can still report a completed turn. */}
  return {begin,observe,reminder,
    get completed(){return completed && !signal.aborted && allowed()},
    recover(){
      // Tool-only turns may have committed side effects. Leave these to the
      // existing job registry checks, never replay the original operation.
      if(fallbackUsed || tools || !this.completed)return false;
      fallbackUsed=true;
      return true;
    },
    close(){dispose?.()}
  };
}
