import {protocol} from './features.mjs';
// Call on the original authenticated Feishu event, before synthesizing any DSH prompts.
import { checkRelease } from './release.mjs';
import { workerVersion } from './protocol.mjs';
import { DispatchHeld, hash } from './queue.mjs';
import { dependencyLabel, deliveryLabel } from './console-view.mjs';
// Only direct owner requests. Keep quoted text, advice and ambiguous chat in the normal conversation.
export function macIntent(text) {
  const s = text.trim();
  if (!s || s.length>2000 || /[\r\n`「『“”"'？?]|mac\s*地址|快问|如果|假如|举例|翻译|转述|这句话/iu.test(s)) return false;
  if (/不|别|勿|暂停|暂缓|取消|停止|稍后|等等|先等|建议|解释|么|如何|何时|为何|怎样|啥|哪|多少|多久|多长|几(?:号|分|秒|时|小时|天|日|周|月|年|次|个)|是否|能否|可否|吗|嘛|呢|没有|(?:正常|异常|失败|成功|完成|了|没|出错|报错|进度|测试中|执行中|运行中|升级中|安装中)[。！!]*$/u.test(s)) return false;

  // A device name alone is never a request. Require an action addressed to it
  // or a direct action with the device as its object.
  const body=s.replace(/^(?:请|麻烦)?\s*(?:帮我|给我|替我)?\s*/u,'');
  const addressed=/^(?:让|叫|联系|找|交给|转给|在|用|从)?\s*(?:我的?)?\s*(?:mac(?![a-z0-9])(?:\s*(?:端|上))?(?:的?小罗)?|小罗[（(]mac[）)]|苹果电脑)\s*[，,:：]?\s*/iu.exec(body);
  if (addressed) {
    const action=body.slice(addressed[0].length).replace(/^(?:现在|直接|先)?\s*(?:请|麻烦)?\s*(?:帮我|给我|替我)?\s*/u,'');
    return /^(?:检查|查看|查一下|查查|看看|看一下|看下|获取|读取|列出|打开|导出|生成|剪辑|转码|渲染|处理|整理|发送|发一下|运行|执行|测试|安装|更新|升级|备份|下载|统计|调取|找一下|把|跑|查)(?=.*[\p{L}\p{N}])/u.test(action);
  }
  return /^(?:看一下|看看|查一下|查查|检查|获取|读取|打开|导出|把|调取|统计|查看|找一下|发一下)(?:我[的这台]*|一下|下|这台|那台|本机|家里[的]?|公司[的]?|在|从|用|\s){0,8}(?:mac(?![a-z0-9])|苹果电脑)/iu.test(body);
}
// Only an explicit auto request delegates placement. Never migrate data to the
// other environment because its peer is offline, slow, or under memory pressure.
export function placement(goal) {
  if (/(?:服务器|云端|linux|nginx|new[ -]?api)/iu.test(goal)) return 'server';
  return /(?:\bmac(?:os)?\b|苹果电脑|本地素材|视频|剪辑|转码|渲染|出图|绘图|生图|生成图片|生成图像|ffmpeg|comfyui)/iu.test(goal) ? 'mac' : 'server';
}
export function describe(state, resources=false) {
  const {online,worker,capacity:c,jobs,dispatch}=state;
  const mac=!state.paired?'Mac 未配对':!online?'Mac 最近未联系':worker?.protocol===protocol?
    'Mac 接收器 '+worker.version+' · '+(worker.executorReady?'执行器自检通过':'执行器未就绪'):'Mac 最近有联系，执行器状态未知';
  const label={running:'已领取',queued:'排队中',unknown:'执行待核对',expired:'已过期',paused:'已暂停',ready:'等待投递',sending:'投递中',done:'已投递',cancelled:'已关闭'};
  const list=jobs.filter(j=>!j.diagnostic).sort((a,b)=>b.updated-a.updated);
  const lane=({status,blockerId,queued})=>{
    const id=blockerId?.slice(0,8);
    const reason={review:`${id} 执行待核对，暂停接单`,running:`${id} 已领取`,
      ready:'可接单',pressure:'资源紧张，暂缓新计算',offline:'等待连接',waiting:'等待执行器',
      legacy:'可排队',unpaired:'暂不可派单'}[status];
    return reason+(queued?' · 已排队 '+queued+' 项':'');
  };
  const lines=[mac+' · '+lane(dispatch.mac),
    '服务器 · '+lane(dispatch.server)+(resources&&c?.availableMiB!=null?' · 可用 '+c.availableMiB+' MiB':'')];
  const approvals=state.approvals||[];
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
    const ids=[...new Set(approvals.map(a=>(a.target==='mac'?'Mac ':'服务器 ')+a.job.slice(0,8)))];
    lines.push(ids.join('、')+' · '+summary(approvals)+(approvals.some(a=>phase(a)==='待审批')?'，请打开小罗控制台':''));
  }
  if (!resources) {
    for (const item of list.filter(j=>j.state==='running'||j.state==='queued').slice(0,8)) {
      const waiting=dependencyLabel(item);
      const progress=waiting?waiting+' '+item.dependency.id.slice(0,8):
        requests(item).length?summary(requests(item)):item.progress||label[item.state];
      lines.push(item.id.slice(0,8)+' · '+(item.target==='mac'?'Mac':'服务器')+' · '+progress);
    }
    const j=list[0];
    if (!j) lines.push('暂无任务。');
    else if (!['running','queued'].includes(j.state) && (dispatch[j.target].status!=='review' || j.id!==dispatch[j.target].blockerId)) {
      const progress=requests(j).length?summary(requests(j)):
        j.state==='running'||j.state==='paused' ? j.progress : '';
      const delivery=deliveryLabel(j);
      const result=j.execution==='needs_review'?'结果待核对':
        !j.accepted && (j.deliveryUnknown || j.delivery==='unsent')?'已回报':'';
      lines.push('最近任务 '+j.id.slice(0,8)+'（'+(j.target==='mac'?'Mac':'服务器')+'）'+
        ([result,delivery].filter(Boolean).join('，')||progress||label[j.state])+'。');
    }
  }
  return lines.join('\n');
}
export function command(event, { owner, chat, allowed, room, report, natural=false }) {
  const m=event?.message;
  if (m?.chat_type!=='p2p'||m.message_type!=='text'||event.sender?.sender_type!=='user') return false;
  let text;
  try {text=JSON.parse(m.content).text;} catch {return false;}
  if (typeof text!=='string') return false;
  const explicit=/^\/协作(?:\s|$)/.test(text);
  const question=/^(?:\/协作\s+|mac\s*)快问(?:\s*[:：]|\s)([\s\S]*)$/iu.exec(text.trim());
  const quick=question && /[\p{L}\p{N}\p{S}]/u.test(question[1]) ? question[1].trim() : '';
  const inspect=/^\/协作\s+(?:进度|校验)\s+([0-9a-f]{8,32})\s*$/i.exec(text);
  const info=/^\/协作\s+(状态|资源)\s*$/.exec(text);
  const status=/^(?:Mac(?:端)?(?:小罗)?|小罗[（(]Mac[）)])\s*[，,:：]?\s*(?:现在|目前)?\s*(?:在吗|(?:是否|是不是)\s*在线吗?|在线吗|状态|任务进度(?:怎么样了?)?|任务处理好了没|任务怎么样了)[？?。!！]*$/iu.test(text.trim());
  const route=!explicit && natural===true && room?.options?.().naturalMac!==false && !m.parent_id && !m.root_id && !m.thread_id && (status || quick || macIntent(text));
  if (!explicit && !route) return false;
  if (!owner || event.sender.sender_id?.open_id!==owner || !allowed || !/^om_[a-z0-9_-]+$/i.test(m.message_id)
    || !m.create_time || !(Math.abs(Date.now()-Number(m.create_time))<300000)) return true;
  const id='feishu-'+m.message_id;
  const tell=(kind,text)=>void Promise.resolve().then(()=>report({id:hash(kind+id).slice(0,32),
    msg_type:'text',content:{text}})).catch(()=>console.warn('[room] status receipt uncertain'));
  const match=route ? [text,'mac',null,text] : /^\/协作\s+(mac|server|服务器|自动)(?:\s+([0-9]{1,3})m)?\s+([\s\S]+)$/i.exec(text);
  try {
    if (!m.chat_id || chat()!==m.chat_id) return true;
    if (!room) tell('error','协作暂不可用，请稍后在控制台核对。');
    else if (/^\/协作\s+(?:版本|检查更新)\s*$/.test(text)) {
      const {online,worker}=room.state();
      const devices='服务器 '+workerVersion+' · Mac '+(online?worker?.version||'版本未知':'离线');
      if(text.trim().endsWith('检查更新')) {
        void checkRelease().then(({version})=>tell('version',devices+'\n项目索引 '+version+
          ' · 在 DSH 插件 → 发现中核对并更新。先验证 Mac 回执，再更新服务器。'),
          ()=>tell('version',devices+'\n暂时无法核验项目索引。'));
      } else tell('version',devices);
    }
    else if (inspect) tell('inspect',room.inspect(inspect[1].toLowerCase()));
    else if (quick) room.create({id,target:'mac',goal:quick,quick:true});
    else if (info || status) tell('status',describe(room.state(),info?.[1]==='资源'));
    else if (!match) tell('error','可用 /协作 自动 任务、/协作 mac 任务、/协作 server 任务、/协作 资源 或 /协作 状态。');
    else {
      const goal=match[3].trim();
      const target=match[1]==='自动'?placement(goal):match[1].toLowerCase()==='mac'?'mac':'server';
      const minutes=Number(match[2]||room.requestMinutes?.(id,target)||room.options?.()[target+'Minutes']||(target==='mac'?180:10));
      const job=room.create({id,target,minutes,goal});
      if (target==='mac' && job?.first && report) {
        const lane=room.state().dispatch.mac;
        const hint={offline:'等待 Mac 连接',waiting:'等待执行器就绪',running:'等待空位'}[lane.status];
        tell('accepted','Mac 任务 '+job.id.slice(0,8)+' 已保存'+(hint?'，'+hint:'')+'。');
      }
    }
  } catch (e) {
    // Older hosts do not attach a submission hint.
    if (e.submissionHint) tell('error',e.submissionHint);
    else if (e.message==='请先在控制台配对 Mac。') tell('error','请先在控制台的双机协作中配对 Mac。');
    else if (e.message==='quick unavailable') tell('error','快问需要 Mac 接收器 2.6 以上在线。');
    else tell('error',e instanceof DispatchHeld ? e.message : '未确认任务已保存，请在控制台核对。');
  }
  return true;
}
