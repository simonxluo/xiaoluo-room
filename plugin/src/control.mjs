import {factsText} from './conversation/facts-service.mjs';
import {statusText,deviceText,mediaCandidate} from './conversation/intent.mjs';
import {bindingOf} from './domain/binding.mjs';
import {protocol} from './features.mjs';
import {defaults} from './room-config.mjs';
// Call on the original authenticated Feishu event, before synthesizing any DSH prompts.
import { checkRelease } from './release.mjs';
import { workerVersion } from './protocol.mjs';
import {DispatchHeld} from './domain/dispatch-held.mjs';
import {hash} from './utils.mjs';
import { dependencyLabel, deliveryLabel } from './console-view.mjs';
import {parseCommand,routeCommand,placement} from './conversation/routing.mjs';
import {pageSubject,resolveContext} from './conversation/context.mjs';
import {env} from './env.mjs';
export {macIntent,placement} from './conversation/routing.mjs';

export function describe(state, resources=false) {
  const {online,worker,capacity:c,jobs,dispatch}=state;
  const mac=!state.paired?'Mac 未配对':!online?'Mac 最近未联系':worker?.protocol===protocol?
    'Mac 接收器 '+worker.version+' · '+(worker.executorReady?'执行器自检通过':'执行器未就绪'):'Mac 最近有联系，执行器状态未知';
  const label={running:'已领取',queued:'排队中',unknown:'执行待核对',expired:'已过期',paused:'已暂停',ready:'等待投递',sending:'投递中',done:'已投递',cancelled:'已关闭'};
  const list=jobs.filter(j=>!j.diagnostic).sort((a,b)=>b.updated-a.updated);
  const labels=new Map(list.map(j=>[j.id,(j.unbound?'控制台单 ':'')+j.id.slice(0,8)]));
  const lane=({status,blockerId,queued})=>{
    const id=labels.get(blockerId);
    const reason={review:(id?id+' ':'')+'执行待核对，暂停接单',running:id?id+' 已领取':'执行槽已满',
      ready:'可接单',pressure:'资源紧张，暂缓新计算',offline:'等待连接',waiting:'等待执行器',
      legacy:'可排队',unpaired:'暂不可派单'}[status];
    return reason+(queued?' · 已排队 '+queued+' 项':'');
  };
  const lines=[mac+' · '+lane(dispatch.mac),
    '服务器 · '+lane(dispatch.server)+(resources&&c?.availableMiB!=null?' · 可用 '+c.availableMiB+' MiB':'')];
  const approvals=(state.approvals||[]).filter(a=>labels.has(a.job));
  const phase=a=>a.expired||a.deadline<=(state.now??Date.now())?'审批已超时':
    a.choice?'审批决定等待设备确认':a.connected===false?'审批等待设备重连':'待审批';
  const summary=rows=>{
    const counts=new Map();
    for(const row of rows)counts.set(phase(row),(counts.get(phase(row))||0)+1);
    return [...counts].map(([key,n])=>key+' '+n+' 项').join('，');
  };
  const requests=item=>approvals.filter(a=>a.job===item.id&&a.target===item.target&&
    (a.step==null||a.step===item.step));
  if (approvals.length) {
    const ids=[...new Set(approvals.map(a=>(a.target==='mac'?'Mac ':'服务器 ')+labels.get(a.job)))];
    lines.push(ids.join('、')+' · '+summary(approvals)+(approvals.some(a=>phase(a)==='待审批')?'，请打开小罗控制台':''));
  }
  if (!resources) {
    for (const item of list.filter(j=>j.state==='running'||j.state==='queued').slice(0,8)) {
      const waiting=dependencyLabel(item);
      const progress=waiting?[waiting,labels.get(item.dependency.id)].filter(Boolean).join(' '):
        requests(item).length?summary(requests(item)):item.progress||label[item.state];
      lines.push(labels.get(item.id)+' · '+(item.target==='mac'?'Mac':'服务器')+' · '+progress);
    }
    const j=list[0];
    if (!j) lines.push('暂无任务。');
    else if (!['running','queued'].includes(j.state) && (dispatch[j.target].status!=='review' || j.id!==dispatch[j.target].blockerId)) {
      const progress=requests(j).length?summary(requests(j)):
        j.state==='running'||j.state==='paused' ? j.progress : '';
      const delivery=deliveryLabel(j);
      const result=j.execution==='needs_review'?'结果待核对':
        !j.accepted && (j.deliveryUnknown || j.delivery==='unsent')?'已回报':'';
      lines.push('最近任务 '+labels.get(j.id)+'（'+(j.target==='mac'?'Mac':'服务器')+'）'+
        ([result,delivery].filter(Boolean).join('，')||progress||label[j.state])+'。');
    }
  }
  return lines.join('\n');
}
export function command(event, { owner, chat, allowed, room, report, natural=false, mediaGoal }) {
  const m=event?.message;
  if (m?.chat_type!=='p2p'||event.sender?.sender_type!=='user') return false;
  // A media post or malformed message still separates two user turns. Its
  // body must not become either a command or a retained subject.
  let text='';
  if(m.message_type==='text'){
    try{
      const value=JSON.parse(m.content)?.text;
      if(typeof value==='string')text=value;
    }catch{/* Record only the authenticated IM turn. */}
  }
  const standalone=!m.parent_id && !m.root_id && !m.thread_id;
  const parsed=parseCommand(text,{natural:!!text && natural,standalone});
  const {explicit,quick,inspect,info,status,direct,match,automatic}=parsed;
  const options=direct?room?.options?.():null;
  const enabled=direct && options?.naturalMac!==false;
  const authenticated=owner && event.sender.sender_id?.open_id===owner && allowed && /^om_[a-z0-9_-]+$/i.test(m.message_id);
  const at=Number(m.create_time);
  const fresh=Number.isSafeInteger(at) && Math.abs(Date.now()-at)<env.facts.inboundMaxAgeMs;
  const routed=routeCommand(text,parsed,{bound:!!room?.origin,standalone,enabled});
  const subject=enabled && room?.origin && authenticated && fresh && pageSubject(text);
  let plan=subject?null:routed.plan;
  // Media recognition is a fallback, never a replacement for the original
  // device assignment, a read-only request, or an explicit refusal.
  const media=direct && authenticated && fresh && options?.naturalMedia!==false && !quick && !status && !subject &&
    mediaGoal && mediaCandidate(text,routed.classified) && mediaGoal(text);
  const route=!!(media || enabled && (status||quick||plan||routed.legacy));
  if (!explicit && !route && !room?.origin) return false;
  if (!authenticated) return explicit||route;
  const id='feishu-'+m.message_id;
  let source,stamp;
  const snapshot=pin=>source && room.scopedState?room.scopedState(source):room.state(pin);
  const current=()=>{try{return chat()===m.chat_id && (!source||bindingOf(room.origin())===stamp)}catch{return false}};
  const tell=(kind,text,job)=>void Promise.resolve().then(()=>{
    const valid=recipient=>(recipient===undefined||recipient===m.chat_id) && current() && (!job || !room.accepted || room.accepted(job.id));
    if(valid())return report({id:hash(kind+id).slice(0,32),msg_type:'text',content:{text},valid});
  }).catch(()=>console.warn('[room] status receipt uncertain'));
  try {
    if (!m.chat_id || chat()!==m.chat_id) return explicit||route;
    if(room?.origin){
      try{
        source=room.origin();
        if(source?.session && source.chat===m.chat_id)stamp=bindingOf(source);
      }catch{/* A broken binding cannot become a trusted source on replay. */}
      if(!stamp){
        if(!fresh)return explicit||route;
        if(room.rejectUnbound?.(id))return true;
        if(!explicit && !route)return false;
        source=null;
        tell('error','当前会话未绑定，未提交任务。请先在这里建立对话。');
        return true;
      }
      const prior=room.inbound(id,source);
      if(prior)return prior!=='im';
      if(!fresh)return explicit||route;
      if(!explicit && !route){
        const next=subject && source.workspace.trim()?{at,subject}:{at};
        return ![null,'im'].includes(room.inbound(id,source,'im',next));
      }
    }
    if(!fresh)return explicit||route;
    if(plan?.kind==='context'){
      const record=source?.workspace.trim() && room.context?.(id,source,at);
      plan=resolveContext(plan,record);
    }
    const context=plan?.ref?{at,ref:plan.ref}:{at};
    const attach=source?{origin:source,localOnly:true,...(room.context?{context}:{})}:{};
    const relay=plan?.kind==='relay';
    const relayBlocked=relay && (!source || room.relayEnabled?.()!==true);
    const facts=plan?.kind==='meeting'||plan?.kind==='tasks';
    const isRead=inspect||info||facts||relayBlocked||plan?.kind==='status'||plan?.kind==='clarify'||(direct&&status)||
      (!quick && !match && !route && !relay);
    if(source && isRead && room.inbound(id,source,'reply',{at}))return true;
    if(relayBlocked)tell('relay','接力未开启、私聊未绑定或 Mac 接收器暂不支持接力。未派发任务。');
    else if (!room) tell('error','协作暂不可用，请稍后在控制台核对。');
    else if (/^\/协作\s+(?:版本|检查更新)\s*$/.test(text)) {
      const {online,worker}=snapshot();
      const devices='服务器 '+workerVersion+' · Mac '+(online?worker?.version||'版本未知':'离线');
      if(text.trim().endsWith('检查更新')) {
        void checkRelease().then(({version})=>tell('version',devices+'\n项目索引 '+version+
          ' · 在 DSH 插件 → 发现中核对并更新。先验证 Mac 回执，再更新服务器。'),
          ()=>tell('version',devices+'\n暂时无法核验项目索引。'));
      } else tell('version',devices);
    }
    else if (inspect) tell('inspect',room.inspect(inspect[1].toLowerCase(),source));
    else if (facts) tell('facts',source?factsText(room,source,plan):'请先在已绑定的私聊中查询。');
    else if (plan?.kind==='clarify') tell('clarify',plan.text);
    else if (quick && plan?.kind!=='status')room.create({id,target:'mac',goal:quick,quick:true,...attach});
    else if (source && (plan?.kind==='status'||direct&&status)) {
      const target=plan?.target??'mac';
      if(room.taskFacts && room.scopedState){
        const indirect=/他那边/u.test(text)&&!/mac/iu.test(text);
        const device=indirect?'':deviceText(snapshot(),target)+'。\n';
        tell('status',device+factsText(room,source,{kind:'tasks',target:indirect?undefined:target}));
        return true;
      }
      const pin=room.latest(source,target);
      const currentState=snapshot(pin??null);
      const job=pin?currentState.jobs.find(j=>j.id===pin):null;
      tell('status',statusText(currentState,job??null,target));
    }
    else if (info || direct&&status || plan?.kind==='status') tell('status',describe(snapshot(),info?.[1]==='资源'));
    else if (!match && !route && !relay) tell('error','可用 /协作 自动 任务、/协作 mac 任务、/协作 server 任务、/协作 资源 或 /协作 状态。');
    else if(plan?.kind==='compare' && !source)tell('error','当前会话未绑定，无法安全汇总两端结果。');
    else {
      const compare=plan?.kind==='compare';
      const goal=compare?plan.steps.mac:media||plan?.goal||match?.[3]?.trim()||text.trim();
      const target=compare?'mac':plan?.target??(automatic?placement(goal):!match||match[1].toLowerCase()==='mac'?'mac':'server');
      const minutes=Number(match?.[2]||room.requestMinutes?.(id,target)||room.options?.()[target+'Minutes']||defaults[target+'Minutes']);
      const job=room.create({id,target,minutes,goal,...attach,...(relay?{relay:true}:{}),...(compare?{compare:plan.steps.server}:{})});
      if ((target==='mac'||source) && job?.first && report) {
        if(relay){
          const direction=target==='mac'?'Mac → 服务器':'服务器 → Mac';
          tell('accepted',direction+' 接力任务 '+job.id.slice(0,8)+' 已保存。两端可见原目标，只交接一次文字摘要，不传文件或工具权限。',job);
          return true;
        }
        const lane=snapshot().dispatch[target];
        const hint={offline:'等待 Mac 连接',waiting:'等待执行器就绪',running:'等待空位',pressure:'等待资源恢复'}[lane.status];
        const who=compare?'双机':target==='mac'?'Mac':'服务器';
        tell('accepted',who+' 任务 '+job.id.slice(0,8)+' 已保存'+(hint?'，'+hint:'')+'。',job);
      }
    }
  } catch (e) {
    if(!explicit && !route){
      try{return room?.handled?.(id)===true}catch{return false}
    }
    if(source && stamp && !e.refused){
      try{
        if(room.inbound(id,source))return true;
        room.inbound(id,source,'reply',{at});
      }catch{return true}
    }
    // Older hosts do not attach a submission hint.
    if (e.submissionHint) tell('error',e.submissionHint);
    else if (e.message==='请先在控制台配对 Mac。') tell('error','请先在控制台的双机协作中配对 Mac。');
    else if (e.message==='explicit relay unavailable')tell('error','接力暂不可用或任务包含受保护的内容。未派发任务。');
    else if (e.message==='quick unavailable') tell('error','快问需要 Mac 接收器 2.6 以上在线。');
    else tell('error',e instanceof DispatchHeld ? e.message : '未确认任务已保存，请在控制台核对。');
  }
  return true;
}
