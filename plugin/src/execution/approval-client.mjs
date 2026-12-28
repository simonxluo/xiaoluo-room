import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { locallyVerifiable } from '../domain/privacy.mjs';
import {operationKey} from './refusals.mjs';
import { hash } from '../utils.mjs';
import { approvalWindow, displayable, detailLimit, partSize } from '../domain/approval-payload.mjs';

// An approval remains bound to the original in-process DSH callback. Never
// construct an executable operation from a room message, progress or model output.
function operation(p,c,calls) {
  if (typeof p.callId!=='string' || !p.callId ||
    (c!=null && (p.callId!==c.callId || p.toolName!==c.name))) return;
  const captured=calls?.get(p.callId);
  if (captured===null || captured && (captured.signal?.aborted || captured.name!==p.toolName)) return;
  try {
    const value=c?.arguments;
    const raw=typeof value==='string'?value:JSON.stringify(value);
    if (!captured) return raw;
    const actual=JSON.stringify(captured.args);
    // A missing event is not proof of an empty call. Only the matching DSH
    // execution can supply missing arguments. Conflicting data stays hidden.
    if (value!=null && raw?.trim() && JSON.stringify(JSON.parse(raw))!==actual) return;
    return actual;
  } catch { return; }
}
// Only retransmit an immutable observation, never the native response. Keep
// draining a finished turn within the old 3.5s reporting budget.
async function reportEnd(exchange,receipt,deadline,signal) {
  const until=Math.min(deadline,Date.now()+3500);
  for (const backoff of [0,100,250]) {
    if (backoff) {
      if (signal.aborted || Date.now()+backoff>=until) return;
      await delay(backoff,undefined,{signal});
      if (signal.aborted || Date.now()>=until) return;
    }
    // A local timeout or cancellation still gets one terminal report.
    const remaining=until-Date.now();
    const timeout=AbortSignal.timeout(remaining>0?Math.min(1000,remaining):1000);
    try {
      const ack=await exchange(receipt,timeout);
      if (ack?.key===receipt.key && ack.closed===true) return;
      if (ack!=null) return; // A protocol mismatch is not a transport error.
    } catch (err) {
      if (err?.status && err.status<500) return;
    }
  }
}
export function approvalsFor({session,calls,workspace,job,signal,exchange,onRefusal,ownerReview=false,details=false,interval=2000,windowMs=approvalWindow,clock}) {
  const seen=new Set(),pending=new Map(),reports=new Set(),responses=new Set();
  const refused=new Set(),refusedCalls=new Set();
  const isolated=r=>!r.interaction.recovered &&
    (r.tool!==null || !!r.review || ['protected','repeat'].includes(r.reason));
  const repeated=r=>refusedCalls.has(r.callId) || refused.has(r.operation);
  const related=(callId,operation)=>[...pending.values()].filter(x=>
    callId && x.callId===callId || operation && x.operation===operation);
  function remember(r) {
    if (r.callId) refusedCalls.add(r.callId);
    if (r.operation) refused.add(r.operation);
  }
  let closed=false,blocked=false;
  function done(r,outcome) {
    if (pending.get(r.id)!==r) return;
    if (outcome!=='allowed-once') remember(r);
    if (outcome==='rejected' && r.refusal && Date.now()<r.deadline) {
      // Only a verified live call can explain a tool error in this turn.
      if (r.capture && r.operation) onRefusal?.(r.callId);
    } else if (outcome!=='allowed-once') blocked=true;
    r.settled.resolve();
    pending.delete(r.id);
    if (!pending.size) clock?.waiting(false);
    clearTimeout(r.timer);
    r.stop.abort();
    if (!['allowed-once','rejected','cancelled','unavailable'].includes(outcome)) outcome='unconfirmed';
    if (!r.opened) return;
    const receipt=Object.freeze({kind:'end',key:r.key,outcome});
    const end=Promise.resolve().then(()=>reportEnd(exchange,receipt,r.deadline,signal))
      .catch(()=>{}).finally(()=>reports.delete(end));
    reports.add(end);
  }
  function resolved(e) {
    if (e?.kind!=='approval' || e.sessionId!==session) return;
    const r=pending.get(e.interactionId);
    if (r) {
      if (!r.sent && e.outcome==='rejected') r.refusal=isolated(r);
      done(r,e.outcome);
    }
  }
  function respond(r,choice,reviewed=false) {
    if (pending.get(r.id)!==r || r.sent) return;
    r.sent=true;
    clearTimeout(r.timer);
    r.stop.abort();
    const reply=submit(r,choice,reviewed).finally(()=>responses.delete(reply));
    responses.add(reply);
    return reply;
  }
  async function submit(r,choice,reviewed) {
    const current=!r.capture || (!r.capture.signal?.aborted && calls?.get(r.interaction.payload.callId)===r.capture);
    const original=r.review && reviewed===true && r.matches();
    const allow=current && !repeated(r) && choice==='allowed-once' && (r.tool!==null || original) && r.deadline>Date.now() &&
      !closed && !signal.aborted && !r.interaction.recovered;
    const outcome=allow?'allowed-once':'rejected';
    if (!allow) remember(r);
    try {
      const result=await r.interaction.respond({ok:true,value:{sessionId:session,approvalId:r.id,outcome}},
        {signal:AbortSignal.timeout(5000),timeoutMs:5000});
      done(r,result?.accepted===true?outcome:'unconfirmed');
    } catch { done(r,'unconfirmed'); } // Lost receipt: never repeat a positive answer.
  }
  function arm(r) {
    clearTimeout(r.timer);
    r.timer=setTimeout(()=>void respond(r,'rejected'),Math.max(1,r.deadline-Date.now()));
    r.timer.unref();
  }
  async function run(r,prior) {
    // Only identical requests share a wait. Different calls keep all eight slots.
    if (prior.length) await Promise.all(prior.map(x=>x.settled.promise));
    if (r.stop.signal.aborted) return;
    if (repeated(r)) {
      r.tool=r.args=null;
      r.editRoot=r.review=undefined;
      r.reason='repeat';
    }
    const {key,stop,tool,args}=r;
    let open={kind:'open',key,deadline:r.deadline,tool,args,...(r.reason?{reason:r.reason}:{})};
    if (r.review) Object.assign(open,{review:r.review,bytes:r.bytes,...(r.verified?{verified:true}:{})});
    let bytes,index=0,total=0;
    if (details && args && Buffer.byteLength(args)>3000) {
      bytes=Buffer.from(args);
      total=Math.ceil(bytes.length/partSize);
      open={kind:'details',key,deadline:r.deadline,tool,digest:hash(JSON.stringify([key,r.deadline,tool,args,...(r.editRoot?[r.editRoot]:[])]))};
    }
    if(r.editRoot)open.editRoot=r.editRoot;
    let registered=false;
    while (!stop.signal.aborted) {
      if (closed || signal.aborted || Date.now()>=r.deadline) return respond(r,'rejected');
      try {
        r.opened=true;
        if (index<total) {
          const chunk=bytes.subarray(index*partSize,(index+1)*partSize).toString('base64');
          const ack=await exchange({kind:'part',key,index,total,digest:open.digest,chunk},
            AbortSignal.any([stop.signal,AbortSignal.timeout(6000)]));
          if (ack?.key!==key || ack.index!==index) return respond(r,'rejected');
          index++;
          continue;
        }
        const reply=await exchange(registered?{kind:'poll',key}:open,
          AbortSignal.any([stop.signal,AbortSignal.timeout(6000)]));
        if (stop.signal.aborted) return;
        if (reply?.key!==key || reply.closed || !Number.isSafeInteger(reply.deadline) ||
          reply.deadline>open.deadline) return respond(r,'rejected');
        registered=true;
        if (reply.deadline<r.deadline) {
          // Keep a shortened deadline even if all subsequent polls are lost.
          r.deadline=reply.deadline;
          arm(r);
        }
        r.refusal=reply.choice==='rejected' && isolated(r);
        if (r.tool===null && !r.review) return respond(r,'rejected');
        if (reply.choice!==null || r.deadline<=Date.now()) return respond(r,reply.choice,reply.reviewed);
      } catch (e) {
        if ((!r.review && r.tool===null) || e?.status===403 || e?.status===401) return respond(r,'rejected');
      }
      await delay(interval,undefined,{signal:stop.signal}).catch(()=>{});
    }
  }
  function received(e) {
    if (closed || signal.aborted || e?.sessionId!==session || typeof e.respond!=='function') return;
    if (e.kind==='question') {
      // A question is never an approval. Yield to a native provider where available.
      void Promise.resolve().then(()=>e.withdraw?e.withdraw():e.respond({ok:false,
        error:{code:'cancelled',message:'Question requires the original client',details:{}}})).catch(()=>{});
      return;
    }
    const p=e.payload,id=e.interactionId;
    if (e.kind!=='approval' || !id || typeof id!=='string' || !e.rpcId ||
        p?.type!=='approval/requested' || p.sessionId!==session || p.approvalId!==id || seen.has(id)) return;
    // Reserve valid IDs even when the first callback is immediately rejected.
    seen.add(id);
    const deadline=Math.min(Date.now()+windowMs,job.expires-10000);
    const raw=operation(p,e.toolCall,calls);
    const captured=calls?.get(p.callId);
    // A sandbox decision has its own approvalId but shares the live callId.
    // Never reuse a decision or revive a mismatched or retired snapshot.
    if (captured && (!captured.live || !raw)) calls.set(p.callId,null);
    const visible=displayable(p.toolName,raw,details?detailLimit:3000);
    let reason;
    if (details && !visible) {
      if (!raw) reason='unverified';
      else {
        try {
          const obj=JSON.parse(raw);
          reason=obj && typeof obj==='object' && !Array.isArray(obj)?(Buffer.byteLength(raw)>detailLimit?'oversize':'protected'):'invalid';
        } catch {reason='invalid'}
      }
    }
    const operationId=operationKey(p.toolName,raw,workspace);
    const prior=related(p.callId,operationId);
    const r={id,deadline,callId:p.callId,operation:operationId,settled:Promise.withResolvers(),interaction:e,key:randomUUID().replaceAll('-',''),stop:new AbortController(),
      tool:visible?p.toolName:null,args:visible?raw:null,reason,editRoot:visible?captured?.editRoot:undefined,
      capture:captured?.live?captured:undefined};
    // Keep the original on its own device. Transmit a closed vocabulary
    // only, including for custom tools whose names may contain private data.
    if (ownerReview && (reason==='protected'||reason==='oversize') &&
        typeof p.toolName==='string' && p.toolName && !e.recovered) {
      const {toolName,callId}=p;
      r.review=['read','write','edit'].includes(toolName.replace(/^files[.]/,''))?toolName.replace(/^files[.]/,''):
        ['bash','shell','exec','pwsh'].includes(toolName)?'command':'other';
      r.bytes=Buffer.byteLength(raw);
      r.verified=!!captured?.live && Object.isFrozen(captured.args) && locallyVerifiable(toolName,raw);
      // On hosts without a retirement event the map entry was consumed
      // above. Recheck that one snapshot without making it reusable.
      const original=captured && !captured.live ? new Map([[callId,captured]]) : calls;
      r.matches=()=>e.payload===p && p.sessionId===session && p.approvalId===id &&
        p.callId===callId && p.toolName===toolName && operation(p,e.toolCall,original)===raw;
    }
    pending.set(id,r);
    if (pending.size>8 || e.recovered || deadline<=Date.now()) {
      void respond(r,'rejected');
      return;
    }
    if (pending.size===1) clock?.waiting(true);
    arm(r);
    void run(r,prior).catch(()=>respond(r,'rejected'));
  }
  function close() {
    if (closed) return;
    closed=true;
    signal.removeEventListener('abort',close);
    for (const r of pending.values()) if (!r.sent) void respond(r,'rejected');
  }
  signal.addEventListener('abort',close,{once:true});
  return {onInteraction:received,onInteractionResolved:resolved,close,
    requiresReview(exec) {
      if (!calls?.size && !pending.size && !refusedCalls.size && !refused.size) return false;
      const key=operationKey(exec.name,JSON.stringify(exec.arguments),workspace);
      if (repeated({callId:exec.callId,operation:key}) || related(exec.callId,key).length) return true;
      // A native ask can be pending before its approval callback reaches us.
      for (const c of calls?.values()??[]) if (c?.name===exec.name &&
        operationKey(c.name,JSON.stringify(c.args),workspace)===key) return true;
      return false;
    },
    canContinue:()=>!closed && !blocked && !pending.size && !signal.aborted,
    async drain(){
      // The turn may finish just before the Host response receipt arrives.
      await Promise.allSettled([...responses]);
      await Promise.allSettled([...reports]);
    }};
}
