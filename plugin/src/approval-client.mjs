import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { hash } from './queue.mjs';
import { approvalWindow, displayable, detailLimit, partSize } from './approval-hub.mjs';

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
export function approvalsFor({session,calls,job,signal,exchange,details=false,interval=2000,windowMs=approvalWindow,clock}) {
  const seen=new Set(),pending=new Map(),reports=new Set(),responses=new Set();
  let closed=false,blocked=false;
  function done(r,outcome) {
    if (pending.get(r.id)!==r) return;
    if (outcome!=='allowed-once') blocked=true;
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
    if (r) done(r,e.outcome);
  }
  function respond(r,choice) {
    if (pending.get(r.id)!==r || r.sent) return;
    r.sent=true;
    clearTimeout(r.timer);
    r.stop.abort();
    const reply=submit(r,choice).finally(()=>responses.delete(reply));
    responses.add(reply);
    return reply;
  }
  async function submit(r,choice) {
    const current=!r.capture || (!r.capture.signal?.aborted && calls?.get(r.interaction.payload.callId)===r.capture);
    const allow=current && choice==='allowed-once' && r.tool!==null && r.deadline>Date.now() &&
      !closed && !signal.aborted && !r.interaction.recovered;
    const outcome=allow?'allowed-once':'rejected';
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
  async function run(r) {
    const {key,stop,tool,args}=r;
    let open={kind:'open',key,deadline:r.deadline,tool,args,...(r.reason?{reason:r.reason}:{})};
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
        if (r.tool===null) return respond(r,'rejected');
        if (reply.choice!==null || r.deadline<=Date.now()) return respond(r,reply.choice);
      } catch (e) {
        if (r.tool===null || e?.status===403 || e?.status===401) return respond(r,'rejected');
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
      else if (Buffer.byteLength(raw)>detailLimit) reason='oversize';
      else {
        try {
          const obj=JSON.parse(raw);
          reason=obj && typeof obj==='object' && !Array.isArray(obj)?'protected':'invalid';
        } catch {reason='invalid'}
      }
    }
    const r={id,deadline,interaction:e,key:randomUUID().replaceAll('-',''),stop:new AbortController(),
      tool:visible?p.toolName:null,args:visible?raw:null,reason,editRoot:visible?captured?.editRoot:undefined,
      capture:captured?.live?captured:undefined};
    pending.set(id,r);
    if (pending.size>8 || e.recovered || deadline<=Date.now()) {
      void respond(r,'rejected');
      return;
    }
    if (pending.size===1) clock?.waiting(true);
    arm(r);
    void run(r).catch(()=>respond(r,'rejected'));
  }
  function close() {
    if (closed) return;
    closed=true;
    signal.removeEventListener('abort',close);
    for (const r of pending.values()) if (!r.sent) void respond(r,'rejected');
  }
  signal.addEventListener('abort',close,{once:true});
  return {onInteraction:received,onInteractionResolved:resolved,close,
    canContinue:()=>!closed && !blocked && !pending.size && !signal.aborted,
    async drain(){
      // The turn may finish just before the Host response receipt arrives.
      await Promise.allSettled([...responses]);
      await Promise.allSettled([...reports]);
    }};
}
