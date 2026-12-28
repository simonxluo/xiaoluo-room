import {approvalText,ownerText} from '../domain/privacy.mjs';
import {excerpt,taskFacts,taskFactsText} from '../conversation/task-facts.mjs';
import {bindingOf} from '../domain/binding.mjs';
import {schema} from '../room-config.mjs';
import {hash,requireThat} from '../utils.mjs';
import {publicKey} from '../auth.mjs';
import {download,validate} from '../files.mjs';
import {receiverFeatures} from '../features.mjs';
import {effectiveMinutes} from './preferences.mjs';
import {acceptParent,dependencyView,matchedReceipt} from '../domain/dependencies.mjs';
import {dependencyLabel,deliveryLabel} from '../console-view.mjs';
import {readResult,resultState} from '../domain/results.mjs';

export function ownerService({q,origin,ready,options,prefs,settings,access,approvals,versions,signal,
  receiver,capacity,roots,pace,storage}) {
  function scope(source){
    requireThat(ready() && typeof origin==='function');
    const key=bindingOf(source);
    requireThat(key===bindingOf(origin()),'conversation changed');
    return key;
  }
  function relayEnabled(){
    return options().handoffs>0 && !!q.setting('mac') && receiver.presence().pollFresh &&
      receiver.features().relay && receiver.current()?.executorReady===true;
  }
  const canContinue=(id,source)=>/^feishu-om_[a-z0-9_-]+$/i.test(id) && !!source?.workspace?.trim() && options().naturalMac;
  function create({id,target,goal,minutes,diagnostic=false,quick=false,after,origin:source,localOnly=false,compare,relay=false,context}) {
    requireThat(ready());
    if(context?.ref!==undefined)requireThat(source && localOnly && !relay && !compare && !after && !quick && !diagnostic);
    requireThat(!diagnostic || (!source && !compare && goal==='连接检查'),
      'diagnostic accepts only a connection check');
    const key=hash(id).slice(0,32);
    const first=!q.jobs.hasRoot(key);
    if(relay)requireThat(source && localOnly && !quick && !after && !compare && !diagnostic &&
      approvalText(goal) && (!first || relayEnabled()),'explicit relay unavailable');
    if(!first && minutes==null)minutes=q.jobs.submission(key)?.minutes;
    const task={id:key,target,goal,after,quick,diagnostic,
      minutes:diagnostic||quick?schema.serverMinutes.min:minutes??options()[target+'Minutes'],
      relay,handoffs:relay?1:quick||localOnly||compare?0:options().handoffs,restricted:!!localOnly||!!compare};
    const policy={rejectUnresolved:true,quickAvailable:!quick || (receiver.online() && receiver.features().pool && receiver.worker.executorReady)};
    let job;
    if(source){
      const tasks=[task];
      if(compare){
        requireThat(!quick && !after && target==='mac' && typeof compare==='string');
        tasks.push({...task,id:hash(id+'/server').slice(0,32),target:'server',goal:compare,minutes:Math.min(schema.serverMinutes.max,task.minutes)});
      }
      const binding=scope(source);
      if(context?.ref!==undefined && !canContinue(id,source))context={at:context.at,ref:null};
      job=q.route(tasks,binding,{...policy,context});
    }else{
      requireThat(!compare && !q.requests.route(key));
      job=q.create(task,policy);
    }
    if(job.state==='archived') return job;
    signal();
    return {...job,first:job.first??first};
  }
  function inbound(id,source,handler,context) {
    const binding=scope(source), key=hash(id).slice(0,32);
    requireThat(handler===undefined||handler==='im'||handler==='reply');
    if(!handler)return q.requests.identify(key,binding);
    return q.requests.select(key,binding,handler,canContinue(id,source)?context:{at:context?.at});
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
      requireThat(!diagnostic || (!data.quick && !data.goal && (!value || value==='连接检查')));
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
  function lanes(resources){
    const key = q.setting('mac');
    const contact = receiver.online();
    return {
      mac:q.dispatch('mac',!key?'unpaired':!contact?'offline':receiver.worker?.executorReady?'ready':'waiting'),
      server:q.dispatch('server',resources.pauseBackground?'pressure':'ready')
    };
  }
  function approvalState(jobs) {
    requireThat(ready());
    const key=q.setting('mac'), contact=receiver.online();
    return {access:access.state(),reviewPolicy:1,now:Date.now(),presence:receiver.presence(),paired:key?hash(key).slice(0,12):'',online:contact,lastContact:receiver.lastPoll,
      features:receiverFeatures(contact?receiver.worker??null:null),
      approvalMinutes:{server:options().approvalMinutes,mac:contact?effectiveMinutes(receiver.worker,options().approvalMinutes):null},
      worker:contact?receiver.worker??null:null,approvals:approvals.state(jobs),...approvals.history()};
  }
  return {
    owner,create,
    ...(origin?{origin,inbound,relayEnabled,
      context(id,source,at){
        const binding=scope(source);
        return canContinue(id,source)?q.requests.previous(hash(id).slice(0,32),binding,at):null;
      },
      rejectUnbound(id){
        requireThat(ready());
        // Separate namespace from bindingOf([chat,session,workspace]).
        return q.requests.select(hash(id).slice(0,32),hash('unbound-inbound'),'reply');
      },
      handled:id=>{
        const key=hash(id).slice(0,32),record=q.requests.route(key);
        return record?record.route!=='im':q.jobs.hasRoot(key);
      },
      taskFacts:(source,query)=>taskFacts(q,scope(source),query),
      latest:(source,target)=>q.requests.latest(scope(source),target),
      accepted:id=>{const j=q.get(id);return !!j&&['queued','running'].includes(j.state)}
    }:{}),
    requestUpdate(data){ requireThat(ready()); return versions.request(data); },
    requestMinutes(id,target){
      requireThat(ready());
      return q.jobs.submission(hash(id).slice(0,32))?.minutes??options()[target+'Minutes'];
    },
    preferences(){
      requireThat(ready());
      return {...prefs.state(receiver.current()),presence:receiver.presence(),versions:versions.info(),online:receiver.online(),paired:!!q.setting('mac'),
        worker:receiver.current(),features:receiverFeatures(receiver.current())};
    },
    scopedState(source){
      const binding=scope(source);
      const resources=capacity(),dispatch=lanes(resources),jobs=[];
      for(const j of q.recent()){
        if(j.diagnostic)continue;
        const route=q.requests.route(j.id);
        const {id,target,state,step,updated,diagnostic}=j;
        const base={id,target,state,step,updated,diagnostic};
        if(!route){
          if(['queued','running','paused','unknown','ready','sending'].includes(state))
            jobs.push({...base,unbound:true});
        }else if(route.binding===binding){
          const {execution,delivery,deliveryIssue,deliveryUnknown,accepted}=j;
          jobs.push({...base,execution,delivery,deliveryIssue,deliveryUnknown,accepted,
            progress:j.progress?excerpt(j.progress):''});
        }
      }
      const visible=new Set(jobs.map(j=>j.id));
      for(const [target,lane] of Object.entries(dispatch)){
        if(!visible.has(lane.blockerId))lane.blockerId=null;
        lane.queued=jobs.filter(j=>j.target===target && j.state==='queued').length;
      }
      return {jobs,dispatch,now:q.now(),online:receiver.online(),presence:receiver.presence(),
        worker:receiver.current(),paired:!!q.setting('mac'),capacity:resources,
        approvals:q.jobs.openApprovals(binding).filter(a=>visible.has(a.job))};
    },
    inspect(prefix,source){
      requireThat(ready() && typeof prefix==='string' && /^[a-f0-9]{8,32}$/.test(prefix));
      if(source){
        const facts=taskFacts(q,scope(source),{prefix});
        return facts.status==='none'?'本会话未找到该任务，请从控制台核对编号。':taskFactsText(facts);
      }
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
      const deliveryIssue=q.jobs.deliveryIssue(j.id);
      const result=resultState({...j,quick:q.quick(j.id),deliveryIssue});
      const delivery=deliveryLabel({...result,state:j.state,deliveryIssue});
      if (result.execution==='needs_review')
        return head+' · 结果待核对，'+delivery+
          '。请核对原设备记录，未自动重跑。';
      const step=matchedReceipt(q,j);
      if (!step)
        return head+' · 缺少匹配的执行回执，无法校验。'+delivery+'。';
      const accepted=q.dependencies.acceptedReceipt(j.id,step.step,step.digest);
      const detail=accepted?'前项已验收。':result.delivery==='unsent'?'系统不会自动重发。':'仅核对回执，内容正确性仍需核对。';
      return head+' · 结果与执行回执一致，'+delivery+'。'+detail+'\n'+excerpt(step.text,400);
    },
    // Owner-only, read-only and per task. Never return a handoff note,
    // approval arguments, receipts or paths. A note is shown only when this
    // step recorded a real outcome for it.
    jobDetail(id){
      requireThat(ready() && typeof id==='string' && /^[a-f0-9]{32}$/.test(id));
      const j=q.get(id);
      requireThat(j && !j.diagnostic && j.goal!=='（旧记录已归档）','not found');
      const outcome=q.jobs.stepOutcome(id,j.step);
      return {id,step:j.step,target:j.target,state:j.state,updated:j.updated,outcome,
        goal:ownerText(j.goal),text:ownerText(readResult(j.result)?.text),
        outcomeNote:outcome && outcome!=='unpaired'?ownerText(j.note):null};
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
      const resources=capacity(),dispatch=lanes(resources);
      const jobs=q.recent(pin).map(({result,...j})=>{
        const output = readResult(result);
        const storageState=output?.artifact && q.files && q.jobs.storageState(j.id);
        let original;
        if(output?.artifact && j.state==='done' && Date.now()-j.updated < q.fileDays(j.id)*86400000){
          try{original=validate(output.artifact).original}catch{/* Invalid legacy attachment. */}
        }
        // Lengths let the console mark an omission. Full text is read on demand.
        return {...j,...(storageState?{storageState}:{}),goal:ownerText(j.goal,96)??'',goalChars:j.goal.length,
          text:ownerText(output?.text,400)??undefined,textChars:output?.text?.length??0,file:!!original,
          ...(original?{fileExt:original.ext,fileBytes:original.size}:{})};
      });
      return {...approvalState(jobs),preferences:prefs.state(receiver.current()),macSettings:settings.state(receiver.worker),capacity:resources,dispatch,jobs,dependenciesVersion:1};
    },
  };
}
