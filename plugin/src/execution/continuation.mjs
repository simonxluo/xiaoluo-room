import {randomUUID} from 'node:crypto';
import {env} from '../env.mjs';

// Per invocation, never persisted or handed to the other device. Only retain
// bounded call identities and a fixed vocabulary, not arguments or output.
function toolHistory(){
  const calls=new Map();
  let incomplete=false;
  function note(id,name,result,source='nativeError'){
    if(typeof id!=='string'||!id||id.length>256){incomplete=true;return}
    let call=calls.get(id);
    if(!call){
      if(result!==undefined || calls.size>=env.facts.maxTools){incomplete=true;return}
      call={kind:'其他'};calls.set(id,call);
    }else if(result===undefined && call.result!==undefined)incomplete=true;
    if(name)call.kind=['bash','shell','exec','pwsh'].includes(name)?'命令':
      ['read','grep','glob','files.read'].includes(name)?'读取':
      ['write','edit','apply_patch','files.write','files.edit'].includes(name)?'写入':'其他';
    if(result!==undefined){
      // The native hook and session log can each report one result. A
      // refusal must never explain a second failure from the same source.
      if(call.result!==undefined && call.result!==result)incomplete=true;
      if(result===false){
        if(call[source])incomplete=true;
        call[source]=true;
      }
      call.result=result;
    }
  }
  return {
    note,
    refused(id){
      const call=calls.get(id);
      if(call)call.refused=true;
    },
    observe(type,data){
      if(type==='assistant/message'){
        for(const block of data.message?.content??[])if(block.type==='tool-call')note(block.id,block.name);
      }else if(type==='tool/call')note(data.callId,data.name);
      else if(type==='tool/result'){
        const m=data.message;
        note(m?.toolCallId??m?.source?.callId,undefined,
          !data.error && typeof m?.isError==='boolean' ? !m.isError : null,'sessionError');
      }
    },
    get seen(){return incomplete||calls.size>0},
    get uncertain(){return incomplete||[...calls.values()].some(c=>c.refused ? c.result!==false : c.result!==true)},
    summary(){
      const done=new Map();
      for(const {kind,result} of calls.values())if(result)done.set(kind,(done.get(kind)??0)+1);
      return [
        done.size?'本步骤工具已返回（不代表任务成功）'+[...done].map(([k,n])=>k+' '+n+' 次').join('、')+'。':'',
        [...calls.values()].some(c=>c.refused)?'已拒绝的操作及依赖步骤不得重试，只继续已授权的独立工作。':'',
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
  let fallbackUsed=false,blocked='',lastSeq=-1;
  const block=reason=>{blocked ||= reason};
  const changed='会话输入或轮次已变化';
  const unconfirmed='压缩过程未能完整核对';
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
      if((owned || admitted) && lastSeq>=0 && seq!==lastSeq+1)block('会话事件不连续');
      lastSeq=seq;
    }
    if(!data)return;
    if(type==='turn/start'){
      if(data.turn===turn)return;
      if(owned||admitted)block(changed);
      reset(data.turn);return;
    }
    if(type==='user/message' && data.source?.kind==='user'){
      if(data.turn!==undefined && data.turn!==turn){
        if(owned || admitted)block(changed);
        return;
      }
      if(mine(data) && Number.isSafeInteger(turn) && !blocked){
        if(otherInput){block(changed);return}
        owned=admitted=true;
        rpc??=data.source.rpcId;
      }else if(owned||admitted||rpc)block(changed);
      else otherInput=true;
      return;
    }
    if(!owned || blocked || data.turn!==turn)return;
    switch(type){
      case 'compaction/start':
        if(typeof data.compactionId!=='string'||!data.compactionId||data.compactionId.length>256||data.sourceCommandId!==undefined)return;
        if(seen.has(data.compactionId))return;
        if(compacting || seen.size>=env.facts.maxCompactions){block(unconfirmed);return}
        compacting=data.compactionId;seen.add(compacting);pending=false;
        beforeAdmission=!admitted;
        update?.('compacting');
        break;
      case 'compaction/end':
        if(!compacting || compacting!==data.compactionId){
          if(!seen.has(data.compactionId)||data.error!==undefined)block(unconfirmed);
          return;
        }
        compacting=undefined;
        pending=data.error===undefined && data.sourceCommandId===undefined;
        if(!pending)block(unconfirmed);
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
        if(seen.size && (!admitted || compacting))block(unconfirmed);
        if((data.reason?.kind??data.reason)!=='completed')block('本轮未正常结束');
        completed=!blocked && admitted && pending;
        expected=undefined;
        owned=pending=false;
        break;
    }
  }
  const hint=()=>reminder(tools.summary());
  const unexpected=m=>m.source?.kind==='user'&&!mine(m);
  const preStep=async ({agent,turn:number,signal:step,messages},next)=>{
    if(agent?.session?.id!==session || turn!==number || !Number.isSafeInteger(turn))return next();
    const entering=messages?.some(mine);
    if(messages?.some(unexpected))block(changed);
    if(entering){
      // An older Host can emit earlier history before admitting the exact
      // claimed input. Only the native pre-step can disambiguate that case.
      otherInput=false;
      owned=true;
    }
    const decision=await next();
    if(!owned || turn!==number || signal.aborted)return decision;
    if(step?.aborted)block('当前步骤已取消');
    if(decision?.messages?.some(unexpected))block(changed);
    if(!admitted || blocked || !pending || decision?.kind!=='enter' || !allowed())return decision;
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
  return {begin,observe,refused:tools.refused,
    native(id,name,result){
      // The gate is scoped to this exact session. Its execution can arrive
      // before the corresponding session event or on a legacy host without it.
      if(beforeAdmission && result===undefined)pending=false;
      tools.note(id,name,result);
    },
    get reminder(){return hint()},
    get compacted(){return seen.size>0},
    get issue(){
      if(blocked || otherInput)return blocked || changed;
      if(compacting || (owned && seen.size))return unconfirmed;
      if(tools.uncertain)return '工具返回失败或缺少可核对的回执';
      if(!allowed())return '任务归属或操作权限无法核对';
    },
    get unsafeResult(){return !!(blocked || otherInput || (seen.size && this.issue))},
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
