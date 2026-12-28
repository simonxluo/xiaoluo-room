import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {Queue} from '../src/persistence/queue.mjs';
import {approvalHub} from '../src/server/approval-hub.mjs';
import {feishu} from '../src/feishu.mjs';
import {receiptStatus,receiptTone} from '../src/console-view.mjs';

const token=()=>randomUUID().replaceAll('-','');
const windowMs=120*60000;
function fixture(t,notify) {
  let now=1800000000000;
  const q=new Queue(':memory:',()=>now);
  const job=q.create({id:token(),target:'mac',goal:'review',minutes:180});
  const {id,step}=job;
  q.transition('mac',{id,step,op:'claim'});
  const hub=approvalHub(q,{ready:()=>true,notify,retryMs:10});
  t.after(()=>{hub.close();q.close()});
  const {exchange}=hub.start(job,windowMs,windowMs*3,true);
  const open=(ttl=windowMs)=>exchange({kind:'open',key:token(),tool:'write',editRoot:'/work',
    args:'{"file_path":"example.md","content":"draft"}',deadline:now+ttl});
  const decide=({key},choice='allow-step')=>hub.decide({id:token(),step,op:'decide',check:true,value:{job:id,key,choice}});
  const poll=({key})=>exchange({kind:'poll',key});
  const end=({key},outcome='allowed-once')=>exchange({kind:'end',key,outcome});
  return {q,hub,job,open,decide,poll,end,tick:ms=>now+=ms};
}

test('the receipt clock starts only on delivery, polls never renew it and missing end releases time',t=>{
  const {q,hub,job,open,decide,poll,end,tick}=fixture(t);
  const a=open();
  tick(600000);
  assert.equal(poll(a).choice,null);
  decide(a);
  tick(600000);
  assert.equal(hub.state()[0].deadline,a.deadline);
  const delivery=q.now();
  assert.equal(poll(a).deadline,a.deadline);
  assert.equal(hub.state()[0].deadline,delivery+60000);
  assert.equal(q.get(job.id).expires,job.expires+1260000);
  tick(59999);
  assert.equal(poll(a).choice,'allowed-once');
  assert.equal(hub.state()[0].deadline,delivery+60000);
  tick(540001);
  const {taskGrants,approvalHistory:[r]}=hub.history();
  assert.deepEqual(taskGrants,[]);
  assert.equal(r.grantActivated,false);
  assert.equal(r.outcome,'unconfirmed');
  assert.equal(r.receiptExpired,true);
  assert.equal(r.ended,delivery+60000);
  assert.equal(r.deadline,a.deadline);
  assert.equal(receiptTone(r),'warn');
  assert.match(receiptStatus(r),/回执超时.*授权未生效.*核对/);
  assert.equal(poll(a).closed,true);
  const jobs=q.recent();
  assert.deepEqual(hub.state(jobs),[]);
  assert.equal(jobs[0].approvalTiming.waitMs,1260000);
  assert.equal(jobs[0].approvalTiming.grantActivated,false);
  const b=open();
  assert.equal(b.choice,null);
  assert.equal(hub.state()[0].stepGoal,job.goal);
  decide(b);poll(b);
  end(a);end(a);
  assert.equal(hub.history().taskGrants[0].active,false);
  assert.equal(hub.history().approvalHistory[0].lateAt,q.now());
  assert.equal(hub.history().approvalHistory[0].grantActivated,false);
  end(b);
  assert.equal(hub.history().taskGrants[0].active,true);
});

test('only a timely device confirmation of the current grant can mark its origin as activated',t=>{
  for (const choice of ['allow-step','allow-task']) {
    for (const event of ['local','withdraw','timeout','original-limit','confirmed']) {
      const {q,hub,open,decide,poll,end,tick}=fixture(t);
      const a=open(event==='original-limit'?4000:windowMs);
      decide(a,choice);
      if (event!=='local') poll(a);
      if (event==='withdraw') decide(hub.history().taskGrants[0],'revoke-task');
      if (event==='timeout') tick(60000);
      if (event==='original-limit') tick(4000);
      if (event==='confirmed') tick(59999);
      end(a);
      const r=hub.history().approvalHistory[0];
      assert.equal(r.grantActivated,event==='confirmed',event);
      assert.equal(r.outcome,'allowed-once');
      assert.equal(receiptTone(r),event==='confirmed'?'ok':'warn');
      assert.match(receiptStatus(r),event==='confirmed'?/允许一次.*授权曾生效/:/允许一次.*授权未生效/);
      assert.equal(open().choice,event==='confirmed'?'allowed-once':null);
      hub.close();
      const restored=approvalHub(q,{ready:()=>true});
      assert.deepEqual(restored.history().taskGrants,[]);
      const history=restored.history().approvalHistory.find(x=>x.decision===r.decision);
      assert.equal(history.grantActivated,r.grantActivated);
      assert.equal(history.lateAt,r.lateAt);
      restored.close();
    }
  }
  const legacy={decision:'step',outcome:'allowed-once'};
  assert.match(receiptStatus(legacy),/是否生效未知/);
  assert.notEqual(receiptTone(legacy),'ok');
});

test('one shot and automatic receipts expire, a late conflict stays auditable',t=>{
  for (const choice of ['allowed-once','rejected','auto']) {
    const {hub,open,decide,poll,end,tick}=fixture(t);
    let a=open();
    if (choice==='auto') {
      decide(a);poll(a);end(a);
      a=open();
      assert.equal(a.choice,'allowed-once');
    } else {
      decide(a,choice);poll(a);
    }
    tick(60000);
    hub.sweep();
    assert.deepEqual(hub.state(),[]);
    assert.deepEqual(hub.history().taskGrants,[]);
    assert.equal(poll(a).closed,true);
    assert.equal(end(a).conflict,undefined);
    assert.equal(end(a).conflict,undefined);
    assert.equal(end(a,'rejected').conflict,true);
    const r=hub.history().approvalHistory[0];
    assert.equal(r.firstOutcome,'allowed-once');
    assert.equal(r.secondOutcome,'rejected');
    assert.equal(r.outcome,'unconfirmed');
    assert.equal(r.receiptExpired,true);
  }
});

test('the first device report after an uncollected approval expires is late evidence, not a conflict',t=>{
  for (const delay of [5000,21000]) {
    const {q,hub,job,open,decide,poll,end,tick}=fixture(t);
    const a=open(5000);
    decide(a,'allowed-once');
    tick(delay);
    hub.sweep();
    if (delay>20000) {
      const next=open();
      decide(next);poll(next);end(next);
    }
    assert.equal(end(a).conflict,undefined);
    const late=hub.historyFor({job:job.id,step:job.step,target:job.target}).rows.find(r=>r.decision==='once');
    assert.equal(late.ended,a.deadline);
    assert.equal(late.lateAt,q.now());
    assert.equal(late.expired,true);
    assert.equal(late.outcome,'allowed-once');
    assert.equal(receiptTone(late),'warn');
    assert.match(receiptStatus(late),/超时.*迟到.*允许一次/);
    assert.equal(end(a).conflict,undefined);
    if(delay>20000)assert.equal(hub.history().taskGrants[0].active,true);
    assert.equal(end(a,'rejected').conflict,true);
    assert.deepEqual(hub.history().taskGrants,[]);
  }
});

test('refusal grace does not change overlapping wait credit when device reports arrive out of order',t=>{
  const {q,hub,job,open,end,tick}=fixture(t);
  const first=open(5000),second=open(8000);
  tick(10000);
  end(second,'rejected');
  tick(1000);
  end(first,'rejected');
  const jobs=q.recent();
  hub.state(jobs);
  assert.equal(jobs[0].approvalTiming.waitMs,8000);
  assert.equal(jobs[0].expires,job.expires+8000);
});

test('closing a task before the next sweep preserves elapsed approval and receipt deadlines',t=>{
  const {q,hub,job,open,decide,poll,tick}=fixture(t);
  const a=open(),b=open(5000);
  decide(a);poll(a);
  tick(70000);
  q.control(job.id,job.step,'cancel');
  const [delivered,uncollected]=hub.history().approvalHistory;
  assert.equal(delivered.receiptExpired,true);
  assert.equal(delivered.ended,delivered.receiptDeadline);
  assert.equal(uncollected.ended,b.deadline);
  const jobs=q.recent();
  hub.state(jobs);
  assert.equal(jobs[0].approvalTiming.waitMs,60000);
});

test('crash recovery closes an outstanding decision at restart or its actual receipt deadline, whichever comes first',t=>{
  for (const elapsed of [59999,60000,600000]) {
    const {q,job,open,decide,poll,tick}=fixture(t);
    tick(2000);
    const a=open();
    decide(a);
    tick(1000);
    const delivery=q.now();
    poll(a);
    tick(elapsed);
    // No close or sweep on the original instance.
    const restored=approvalHub(q,{ready:()=>true});
    const {taskGrants,approvalHistory:[r]}=restored.history();
    const expired=elapsed>=60000;
    assert.deepEqual(taskGrants,[]);
    assert.equal(r.receiptDeadline,delivery+60000);
    assert.equal(r.ended,delivery+Math.min(elapsed,60000));
    assert.equal(r.expired,expired);
    assert.equal(r.receiptExpired,expired?true:undefined);
    assert.equal(r.outcome,'unconfirmed');
    assert.equal(r.grantActivated,false);
    assert.equal(q.one('SELECT ended_by FROM approval_log').ended_by,expired?'receipt-timeout':'restart');
    const jobs=q.recent();
    assert.deepEqual(restored.state(jobs),[]);
    const timing=jobs[0].approvalTiming;
    assert.equal(timing.waitMs,1000+Math.min(elapsed,60000));
    assert.equal(timing.activeMs,2000+Math.max(0,elapsed-60000));
    assert.equal(timing.receiptExpired,r.receiptExpired);
    restored.close();
    tick(600000);
    const again=approvalHub(q,{ready:()=>true});
    const after=q.recent();
    again.state(after);
    assert.deepEqual(after[0].approvalTiming,timing);
    assert.deepEqual(again.historyFor({job:job.id,step:job.step,target:job.target}).rows,[r]);
    again.close();
  }
});

test('crash recovery respects original limits, overlapping waits and unknown legacy deadlines',t=>{
  const {q,open,decide,poll,tick}=fixture(t);
  const short=open(12000);
  decide(short);poll(short);
  tick(3000);
  const waiting=open(20000);
  decide(waiting,'allowed-once');
  tick(30000);
  const restored=approvalHub(q,{ready:()=>true});
  const [uncollected,delivered]=restored.history().approvalHistory;
  assert.equal(delivered.receiptDeadline,short.deadline);
  assert.equal(delivered.ended,short.deadline);
  assert.equal(delivered.receiptExpired,true);
  assert.equal(uncollected.ended,waiting.deadline);
  assert.equal(uncollected.expired,true);
  assert.equal(uncollected.receiptExpired,undefined);
  const jobs=q.recent();
  restored.state(jobs);
  assert.equal(jobs[0].approvalTiming.waitMs,23000);
  assert.equal(jobs[0].approvalTiming.activeMs,10000);
  restored.close();

  const legacy=fixture(t);
  legacy.open();
  legacy.q.run('UPDATE approval_log SET deadline=NULL');
  legacy.tick(600000);
  const recovered=approvalHub(legacy.q,{ready:()=>true});
  const [row]=recovered.history().approvalHistory;
  assert.equal(row.ended,legacy.q.now());
  assert.equal(row.expired,false);
  recovered.close();
});

test('a direct history read expires overlapping receipts in delivery order even after a delayed sweep',t=>{
  const {q,hub,job,open,decide,poll,tick}=fixture(t);
  const a=open(),b=open();
  decide(b,'allowed-once');poll(b);
  tick(9000);decide(a,'allowed-once');poll(a);
  tick(90000);
  const {rows}=hub.historyFor({job:job.id,step:job.step,target:job.target});
  assert.equal(rows.length,2);
  assert.ok(rows.every(r=>r.receiptExpired));
  assert.equal(rows[0].ended-rows[1].ended,9000);
  const jobs=q.recent();
  assert.deepEqual(hub.state(jobs),[]);
  assert.equal(jobs[0].approvalTiming.waitMs,69000);
  assert.equal(jobs[0].expires,job.expires+69000);
});

const flush=()=>new Promise(resolve=>setImmediate(resolve));
test('auth races skip unneeded reminders, retries preserve earlier failed or uncertain attempts',async t=>{
  for (const scenario of ['skipped','failed','unconfirmed','ambiguous-then-rejected','confirmed']) {
    const messages=[];
    let auth=0;
    const send=feishu({recipient:()=>'oc_test',appId:'test',secret:()=>'test',request:async (url,opts)=>{
      const reply=data=>({ok:true,json:async()=>data});
      if (url.includes('/auth/')) {
        auth++;
        if (scenario==='skipped' || auth===2 && ['failed','unconfirmed'].includes(scenario)) {
          decide(a,'allowed-once');poll(a);end(a);
        }
        return reply({code:0,tenant_access_token:'mock'});
      }
      messages.push(JSON.parse(opts.body).uuid);
      if (scenario==='failed' || scenario==='ambiguous-then-rejected' && messages.length===2)
        return reply({code:123});
      if (messages.length===1) throw Error('no acknowledgement');
      return reply({code:0,data:{message_id:'test'}});
    }});
    const {hub,open,decide,poll,end}=fixture(t,args=>send({...args,msg_type:'text',content:{text:'review'}}));
    const a=open();
    await flush();
    await new Promise(resolve=>setTimeout(resolve,40));
    await flush();
    if (hub.state().length) {decide(a,'allowed-once');poll(a);end(a)}
    const r=hub.history().approvalHistory[0];
    const expected={'ambiguous-then-rejected':'unconfirmed',confirmed:'sent'}[scenario]??scenario;
    assert.equal(r.reminder,expected);
    assert.equal(receiptTone(r),['sent','skipped'].includes(expected)?'ok':'warn');
    assert.equal(messages.length,scenario==='skipped'?0:['failed','unconfirmed'].includes(scenario)?1:2);
    assert.ok(messages.every(id=>id===messages[0]));
    assert.equal(auth,scenario==='skipped'?1:2);
    hub.close();
  }
});
