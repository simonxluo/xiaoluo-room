// Call on the original authenticated Feishu event, before synthesizing any DSH prompts.
import { checkRelease } from './release.mjs';
import { workerVersion } from './protocol.mjs';
import { DispatchHeld, hash } from './queue.mjs';
import { dependencyLabel } from './console-view.mjs';
// Only direct owner requests. Keep quoted text, advice and ambiguous chat in the normal conversation.
export function macIntent(text) {
  const s = text.trim();
  if (!s || s.length>2000 || /[\r\n`「『“”"]|mac\s*地址|^(?:不要|别|不用|如果|假如|为什么|怎么|如何)|(?:不要|不用|别让|别叫|别去|举例|翻译|转述|这句话)/iu.test(s)) return false;
  return /^(?:请|麻烦|帮我|请帮我)?(?:让|叫|联系|问问|问|找|交给|转给)?(?:我的?)?(?:mac(?:端|上|上的)?(?:的)?(?:小罗)?|小罗[（(]mac[）)]|苹果电脑)(?=$|[\s，,:：。！？?]|帮|请|查|看看|在吗|在线|你|现在|能否|处理|打开|导出|生成|剪|把|发|回|跑|执行)/iu.test(s) ||
    /^(?:请|麻烦)?(?:帮我|给我)?(?:看一下|看看|查一下|查查|检查|获取|读取|打开|导出|把|在|用|从|调取|统计|查看|找一下|发一下)(?:我[的这台]*|一下|下|这台|那台|本机|家里[的]?|公司[的]?|在|从|用|\s){0,8}(?:mac(?![a-z])|苹果电脑)/iu.test(s);
}
// Only an explicit auto request delegates placement. Never migrate data to the
// other environment because its peer is offline, slow, or under memory pressure.
export function placement(goal) {
  if (/(?:服务器|云端|linux|nginx|new[ -]?api)/iu.test(goal)) return 'server';
  return /(?:\bmac(?:os)?\b|苹果电脑|本地素材|视频|剪辑|转码|渲染|出图|绘图|生图|生成图片|生成图像|ffmpeg|comfyui)/iu.test(goal) ? 'mac' : 'server';
}
export function describe(state, resources=false) {
  const {online,worker,capacity:c,jobs,dispatch}=state;
  const mac=!state.paired?'Mac 未配对':!online?'Mac 最近未联系':worker?.protocol===3?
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
  if (state.approvals?.length) {
    const pending=state.approvals.filter(a=>!a.choice);
    const ids=[...new Set(state.approvals.map(a=>(a.target==='mac'?'Mac ':'服务器 ')+a.job.slice(0,8)))];
    lines.push(ids.join('、')+' · '+(pending.length?'待审批 '+pending.length+' 项，请打开小罗控制台':'审批决定等待设备确认'));
  }
  if (!resources) {
    for (const item of list.filter(j=>j.state==='running'||j.state==='queued').slice(0,8)) {
      const waiting=dependencyLabel(item);
      const progress=waiting?waiting+' '+item.dependency.id.slice(0,8):
        state.approvals?.some(a=>a.job===item.id)?'等待审批':item.progress||label[item.state];
      lines.push(item.id.slice(0,8)+' · '+(item.target==='mac'?'Mac':'服务器')+' · '+progress);
    }
    const j=list[0];
    if (!j) lines.push('暂无任务。');
    else if (!['running','queued'].includes(j.state) && (dispatch[j.target].status!=='review' || j.id!==dispatch[j.target].blockerId)) {
      const progress=state.approvals?.some(a=>a.job===j.id)?'审批处理中':
        j.state==='running'||j.state==='paused' ? j.progress : '';
      lines.push('最近任务 '+j.id.slice(0,8)+'（'+(j.target==='mac'?'Mac':'服务器')+'）'+
        (j.execution==='needs_review'?'结果待核对'+(j.delivery==='sent'?'，已投递':''):
          j.deliveryUnknown?'已回报，投递待核对':(progress||label[j.state]))+'。');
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
  const quick=/^(?:\/协作\s+|mac\s*)快问\s+([\s\S]+)$/i.exec(text.trim());
  const inspect=/^\/协作\s+(?:进度|校验)\s+([0-9a-f]{8,32})\s*$/i.exec(text);
  const info=/^\/协作\s+(状态|资源)\s*$/.exec(text);
  const status=/^(?:Mac(?:端)?(?:小罗)?|小罗[（(]Mac[）)])\s*[，,:：]?\s*(?:在吗|在线吗|是否在线|状态|任务进度|任务处理好了没|任务怎么样了)[？?。!！]*$/iu.test(text.trim());
  const route=!explicit && natural===true && room?.options?.().naturalMac!==false && !m.parent_id && !m.root_id && (status || quick || macIntent(text));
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
    else if (quick) room.create({id,target:'mac',goal:quick[1].trim(),quick:true});
    else if (info || status) tell('status',describe(room.state(),info?.[1]==='资源'));
    else if (!match) tell('error','可用 /协作 自动 任务、/协作 mac 任务、/协作 server 任务、/协作 资源 或 /协作 状态。');
    else {
      const goal=match[3].trim();
      const target=match[1]==='自动'?placement(goal):match[1].toLowerCase()==='mac'?'mac':'server';
      if (target==='mac' && !room.state().paired) tell('error','请先在控制台的双机协作中配对 Mac。');
      else {
        const job=room.create({id,target,minutes:Number(match[2]||room.options?.()[target+'Minutes']||(target==='mac'?180:10)),goal});
        if (target==='mac' && job?.first && report) {
          const lane=room.state().dispatch.mac;
          const hint={offline:'等待 Mac 连接',waiting:'等待执行器就绪',running:'等待空位'}[lane.status];
          tell('accepted','Mac 任务 '+job.id.slice(0,8)+' 已保存'+(hint?'，'+hint:'')+'。');
        }
      }
    }
  } catch (e) { tell('error',e.message==='quick unavailable'?'快问需要 Mac 接收器 2.6 以上在线。':e instanceof DispatchHeld ? e.message : '未确认任务已保存，请在控制台核对。'); }
  return true;
}
