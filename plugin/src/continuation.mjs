import {randomUUID} from 'node:crypto';
import {env} from './env.mjs';

// Per invocation, never persisted or handed to the other device. Only retain
// bounded call identities and a fixed vocabulary, not arguments or output.
function toolHistory(){
  const calls=new Map();
  let incomplete=false;
  function note(id,name,result){
    if(typeof id!=='string'||!id||id.length>256){incomplete=true;return}
    let call=calls.get(id);
    if(!call){
      if(result!==undefined || calls.size>=env.facts.maxTools){incomplete=true;return}
      call={kind:'其他'};calls.set(id,call);
    }
    if(name)call.kind=['bash','shell','exec','pwsh'].includes(name)?'命令':
      ['read','grep','glob','files.read'].includes(name)?'读取':
      ['write','edit','apply_patch','files.write','files.edit'].includes(name)?'写入':'其他';
    if(result!==undefined){
      if(call.result!==undefined && call.result!==result)incomplete=true;
      call.result=result;
    }
  }
  return {
    note,
    observe(type,data){
      if(type==='assistant/message'){
        for(const block of data.message?.content??[])if(block.type==='tool-call')note(block.id,block.name);
      }else if(type==='tool/call')note(data.callId,data.name);
      else if(type==='tool/result'){
        const m=data.message;
        note(m?.toolCallId??m?.source?.callId,undefined,m?.isError===false&&!data.error);
      }
    },
    get seen(){return incomplete||calls.size>0},
    get uncertain(){return incomplete||[...calls.values()].some(c=>!c.result)},
    summary(){
      const done=new Map();
      for(const {kind,result} of calls.values())if(result)done.set(kind,(done.get(kind)??0)+1);
      return [
        done.size?'本步骤工具已返回（不代表任务成功）'+[...done].map(([k,n])=>k+' '+n+' 次').join('、')+'。':'',
        this.uncertain?'存在失败或未确认的工具操作。停止执行，返回 needs_input 说明待核对事项。':''
      ].join('');
    }
  };
}

// Pressure compaction happens inside pre-step, before user/message on the first
// step. Overflow compaction runs inside an already admitted request's retry.
// Neither event by itself may start a turn or cause another RPC.
export function continuation({session,scope,signal,allowed,update,reminder,canRecover}) {
  let expected,rpc,turn,owned,admitted,otherInput,compacting,beforeAdmission,pending,completed,dispose;
  let fallbackUsed=false,blocked=false,lastSeq=-1;
  const tools=toolHistory(),seen=new Set();
  function reset(number){
    turn=number;
    owned=admitted=otherInput=beforeAdmission=pending=completed=false;
    compacting=undefined;
    seen.clear();
  }
  function begin(prompt,id){reset();expected=prompt;rpc=id}
  const mine=m=>expected!==undefined && m.source?.kind==='user' &&
    (!rpc||m.source.rpcId===rpc) && m.content?.length===1 &&
    m.content[0].type==='text' && m.content[0].text===expected;
  function observe({seq,type,data}){
    if(signal.aborted)return;
    if(Number.isSafeInteger(seq)){
      if(seq<=lastSeq)return;
      if(owned && lastSeq>=0 && seq!==lastSeq+1)blocked=true;
      lastSeq=seq;
    }
    if(!data)return;
    if(type==='turn/start'){
      if(data.turn===turn)return;
      if(owned||admitted)blocked=true;
      reset(data.turn);return;
    }
    if(type==='user/message' && data.source?.kind==='user'){
      if(data.turn!==undefined && data.turn!==turn)return;
      if(mine(data) && Number.isSafeInteger(turn) && !blocked){
        if(otherInput){blocked=true;return}
        owned=admitted=true;
        rpc??=data.source.rpcId;
      }else if(owned||admitted||rpc)blocked=true;
      else otherInput=true;
      return;
    }
    if(!owned || blocked || data.turn!==turn)return;
    switch(type){
      case 'compaction/start':
        if(typeof data.compactionId!=='string'||!data.compactionId||data.compactionId.length>256||data.sourceCommandId!==undefined)return;
        if(seen.has(data.compactionId))return;
        if(compacting || seen.size>=env.facts.maxCompactions){blocked=true;return}
        compacting=data.compactionId;seen.add(compacting);pending=false;
        beforeAdmission=!admitted;
        update?.('compacting');
        break;
      case 'compaction/end':
        if(!compacting || compacting!==data.compactionId){
          if(!seen.has(data.compactionId)||data.error!==undefined)blocked=true;
          return;
        }
        compacting=undefined;
        pending=data.error===undefined && data.sourceCommandId===undefined;
        if(!pending)blocked=true;
        update?.(pending?'compacted':'compact-failed');
        break;
      case 'assistant/message':
      case 'tool/call':
      case 'tool/result':
        // First admission already includes the full prompt. Once the model
        // proceeds it needs no reminder for that earlier compaction.
        if(beforeAdmission && type!=='tool/result')pending=false;
        tools.observe(type,data);
        break;
      case 'turn/end':
        if(seen.size && (!admitted || compacting || (data.reason?.kind??data.reason)!=='completed'))blocked=true;
        completed=!blocked && admitted && pending;
        expected=undefined;
        owned=pending=false;
        break;
    }
  }
  const hint=()=>reminder(tools.summary());
  const preStep=async ({agent,turn:number,signal:step,messages},next)=>{
    if(agent?.session?.id!==session || turn!==number || !Number.isSafeInteger(turn))return next();
    const entering=messages?.some(mine);
    if(messages?.some(m=>m.source?.kind==='user'&&!mine(m)))blocked=true;
    if(entering){
      // An older Host can emit earlier history before admitting the exact
      // claimed input. Only the native pre-step can disambiguate that case.
      otherInput=false;
      owned=true;
    }
    const decision=await next();
    if(!owned || !admitted || blocked || !pending || turn!==number || decision?.kind!=='enter' ||
        signal.aborted || step?.aborted || !allowed())return decision;
    // The original prompt is already present on first admission. Leave a
    // bounded check available if the turn subsequently ends without a reply.
    if(entering || !Array.isArray(decision.messages) || decision.messages.some(m=>m.source?.kind==='user'))return decision;
    pending=false;
    const message=Object.freeze({
      role:'user',id:randomUUID(),source:Object.freeze({kind:'xiaoluo-room'}),
      content:Object.freeze([Object.freeze({type:'text',text:hint()})])
    });
    return {...decision,messages:[...decision.messages,message]};
  };
  try{dispose=scope.on('agent/pre-step',preStep,{global:true,prepend:true})}
  catch{/* Older Hosts can still report a completed turn. */}
  return {begin,observe,
    native(id,name,result){
      if(!owned&&!admitted)return;
      if(beforeAdmission && result===undefined)pending=false;
      tools.note(id,name,result);
    },
    get reminder(){return hint()},
    get uncertain(){return blocked || otherInput || !!compacting || tools.uncertain || !allowed()},
    get unsafeResult(){return blocked || otherInput || (seen.size>0 && (owned || this.uncertain))},
    get completed(){return completed && !blocked && !signal.aborted && allowed()},
    recover(){
      // Tool-only turns may have committed side effects. Leave these to the
      // existing job registry checks, never replay the original operation.
      if(fallbackUsed || tools.seen || !this.completed || !canRecover())return false;
      fallbackUsed=true;
      return true;
    },
    close(){dispose?.()}
  };
}
