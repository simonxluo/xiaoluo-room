import {schema} from './room-config.mjs';
import {hash,requireThat} from './utils.mjs';
import {publicKey} from './auth.mjs';
import {download} from './files.mjs';
import {legacyProtocol,receiverFeatures} from './features.mjs';
import {effectiveMinutes} from './preferences.mjs';
import {acceptParent,dependencyView,matchedReceipt} from './dependencies.mjs';
import {dependencyLabel,deliveryLabel} from './console-view.mjs';
import {resultState} from './results.mjs';

export function ownerService({q,ready,options,prefs,settings,access,approvals,versions,signal,
  receiver,capacity,roots,pace,storage}) {
  function create({id, target, goal, minutes, diagnostic, quick=false, after}) {
    requireThat(ready());
    const key=hash(id).slice(0,32);
    const first=!q.jobs.hasRoot(key);
    if(!first && minutes==null)minutes=q.jobs.submission(key)?.minutes;
    const job = q.create({id:key, target, goal,after,
      quick,minutes:diagnostic||quick?schema.serverMinutes.min:minutes??options()[target+'Minutes'], diagnostic, handoffs:quick?0:options().handoffs},
      {rejectUnresolved:true,quickAvailable:!quick || (receiver.online() && receiver.features().pool && receiver.worker.executorReady)});
    if (job.state==='archived') return job;
    signal();
    return {...job,first};
  }
  function owner(data) {
    const {op,id,value,step} = data;
    requireThat(ready());
    if (op==='configureRoom') {
      const message=prefs.commit(data);
      signal();
      return message;
    }
    if (op==='configureAccess') {
      const next=access.configure(data);
      approvals.changeMode();
      return next.mode==='full'?'Full Access 已开启，仅用于此后创建的 Mac 任务。':'已保存 Mac 协作权限。';
    }
    if (op==='decide') return approvals.decide(data);
    if (op==='configureMac') {
      const message = settings.configure(data,receiver.worker);
      receiver.wake();
      return message;
    }
    if (op === 'pair' || op === 'unpair') {
      requireThat(!versions.locked());
      const next=op==='pair' ? (publicKey(value),value) : '';
      q.jobs.pair(next,()=>{
        versions.clear(); settings.clear(); prefs.clear(); access.reset();
      });
      receiver.reset(); signal();
      return op==='pair' ? 'Mac 公钥已绑定。' : '已解除配对。';
    }
    if(op==='accept'){
      acceptParent(q,data);
      signal();
      return '前项已验收，后续任务将按可用资源调度。';
    }
    // A separate operation ensures an older server cannot silently omit
    // the dependency and dispatch the child as ordinary independent work.
    if (op==='new' || op==='newAfter' || op==='probe') {
      requireThat(op==='newAfter'?typeof data.after==='string':data.after===undefined);
      const diagnostic = op === 'probe';
      const job = create({id,target:data.target,goal:diagnostic?'连接检查':value,minutes:data.minutes,diagnostic,quick:data.quick,after:data.after});
      if(job.state==='archived'){
        const record=q.jobs.submission(job.id);
        requireThat(record?.accepted===1,'request refused or unknown');
        return '原提交已受理，任务已归档。';
      }
      return diagnostic ? '已提交连接检查，不会调用模型或发送消息。' : '已保存，进度见双机协作。';
    }
    q.control(value,step,op);
    if(storage && op==='cancel' && q.get(value)?.target==='mac'){
      receiver.cancel(value,step);
    }
    approvals.sweep();
    signal();
    return op === 'cancel' ? '已关闭后续交接和投递。已开始的外部操作请另行核对。' : '已续期 '+options().extendMinutes+' 分钟。';
  }
  function approvalState(jobs) {
    requireThat(ready());
    const key=q.setting('mac'), contact=receiver.online();
    return {access:access.state(),reviewPolicy:1,now:Date.now(),paired:key?hash(key).slice(0,12):'',online:contact,lastContact:receiver.lastPoll,
      features:receiverFeatures(contact?receiver.worker||{protocol:legacyProtocol}:null),
      approvalMinutes:{server:options().approvalMinutes,mac:contact?effectiveMinutes(receiver.worker,options().approvalMinutes):null},
      worker:contact?receiver.worker||{protocol:legacyProtocol}:null,approvals:approvals.state(jobs),...approvals.history()};
  }
  return {
    owner,create,
    requestUpdate(data){ requireThat(ready()); return versions.request(data); },
    requestMinutes(id,target){
      requireThat(ready());
      return q.jobs.submission(hash(id).slice(0,32))?.minutes??options()[target+'Minutes'];
    },
    preferences(){
      requireThat(ready());
      return {...prefs.state(receiver.current()),versions:versions.info(),online:receiver.online(),paired:!!q.setting('mac'),
        worker:receiver.current(),features:receiverFeatures(receiver.current())};
    },
    inspect(prefix){
      requireThat(ready() && typeof prefix==='string' && /^[a-f0-9]{8,32}$/.test(prefix));
      const matches=q.jobs.matching(prefix);
      if (matches.length!==1) return '未找到唯一任务，请从控制台核对编号。';
      const j=matches[0], head=j.id.slice(0,8)+' · '+(j.target==='mac'?'Mac':'服务器');
      const issue=q.pairingIssue(j);
      if (issue) return head+' · '+issue+'。';
      if (j.state==='queued') {
        const parent=q.dependencies.parent(j.id);
        const waiting=dependencyLabel(dependencyView(q,parent,false,j));
        if (waiting) return head+' · '+waiting+' '+j.dependency.id.slice(0,8)+'，尚未领取。';
      }
      if (!j.result) return head+' · '+({running:j.progress||'执行中',queued:'等待领取',cancelled:'已关闭',
        paused:j.progress||'已暂停',expired:'已到期',unknown:'执行结果待核对'}[j.state]||'暂无结果')+'，尚无可校验的结果。';
      const {text}=JSON.parse(j.result);
      const deliveryIssue=q.jobs.deliveryIssue(j.id);
      const result=resultState({...j,quick:q.quick(j.id),deliveryIssue});
      const delivery=deliveryLabel({...result,state:j.state,deliveryIssue});
      if (result.execution==='needs_review')
        return head+' · 结果待核对，'+delivery+
          '。请核对原设备记录，未自动重跑。\n'+text.slice(0,400);
      const step=matchedReceipt(q,j);
      if (!step)
        return head+' · 缺少匹配的执行回执，无法校验。'+delivery+'。';
      const accepted=q.dependencies.acceptedReceipt(j.id,step.step,step.digest);
      const detail=accepted?'前项已验收。':result.delivery==='unsent'?'系统不会自动重发。':'仅核对回执，内容正确性仍需核对。';
      return head+' · 结果与执行回执一致，'+delivery+'。'+detail+'\n'+text.slice(0,400)+(text.length>400?'…':'');
    },
    approvalState:()=>approvalState(),
    approvalHistoryFor(query){
      requireThat(ready());
      return approvals.historyFor(query);
    },
    download:(id,res,method)=>{
      requireThat(ready());
      return download(roots(id),q.get(id),res,method,q.fileDays(id),pace,q.files?.local(id));
    },
    state(pin=null) {
      requireThat(ready());
      requireThat(pin===null||typeof pin==='string'&&/^[a-f0-9]{32}$/.test(pin));
      const key = q.setting('mac');
      const contact = receiver.online(), resources = capacity();
      const dispatch = {
        mac:q.dispatch('mac',!key?'unpaired':!contact?'offline':!receiver.worker?'legacy':
          receiver.worker.executorReady?'ready':'waiting'),
        server:q.dispatch('server',resources.pauseBackground?'pressure':'ready')
      };
      const jobs=q.recent(pin).map(({result,...j})=>{
        const output = result && JSON.parse(result);
        const storageState=output?.artifact && q.files && q.jobs.storageState(j.id);
        return {...j,...(storageState?{storageState}:{}),goal:j.goal.slice(0,96),text:output?.text?.slice(0,400),
          file:!!output?.artifact && j.state==='done' && Date.now()-j.updated < q.fileDays(j.id)*86400000};
      });
      return {...approvalState(jobs),preferences:prefs.state(receiver.current()),macSettings:settings.state(receiver.worker),capacity:resources,dispatch,jobs,dependenciesVersion:1};
    },
  };
}
