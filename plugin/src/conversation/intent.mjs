import words from '../facts.config.json' with {type:'json'};
import {factQuery} from './fact-query.mjs';
import {contextRequest,pageReference} from './context.mjs';
import {deliveryLabel,dependencyLabel} from '../console-view.mjs';

// The bridge authenticates the original, unquoted private event. This module
// only classifies its text. Never turn a Room reply into another instruction.
const clarify=text=>({kind:'clarify',text});
const scopeQuestion='请说明要在哪台设备上检查什么。我还没有派发任务。';
const recordQuestion='请用“房间 #编号”或“任务 编号”查询记录。未派发新任务。';
const restrictions=/(?:不|(?<!分)别|勿|禁止|无需|避免|暂停|暂缓|取消|停止|稍后|等等|先等|等我|先确认|先问过?我|确认后再|仅限|只能用|只用|只允许)/u;
const quoted=/^>|[\r\n\u2028\u2029\x60「」『』“”"'‘’]|[。!?].|mac(?:地址| address\b)|快问|如果|假如|假设|举例|翻译|转述|这句话|他说|她说|群里|别人说|转发|引用|建议|解释/u;
const record=s=>words.readOnlyTerms.some(term=>s.includes(term)) ||
  /room(?:记录|#)|任务(?:的?(?:状态|结果|历史|记录|列表|清单|编号|摘要)|#)|上下文|历史会话|聊天内容|之前的?对话|执行记录|的结果$|#[0-9]/u.test(s);
const recordSubject=s=>record(s) || /(?:任务|结果|队列)/u.test(s);
const relayHelp='接力只传当前步骤的简短文字摘要，不传文件或工具权限。请在已绑定的本人私聊中另发一条独立消息，按方向选一行并替换任务内容。\n/协作 接力 server mac <任务>\n/协作 接力 mac server <任务>\n未派发任务。';

export function relayIntent(text,standalone) {
  const match=/^\/协作[ \t]+接力[ \t]+(server|mac)[ \t]+(server|mac)[ \t]+([^\r\n\u2028\u2029]+)$/iu.exec(text);
  const goal=match?.[3].trim();
  const request=goal?.normalize('NFKC').toLowerCase().replace(/\s/gu,'');
  // A limitation on local edits or file transfer is compatible with a text
  // relay. A refusal to hand off or to run the task itself is not.
  const denied=/(?:不(?:要|能|得|准|可|用|需要|允许)?|禁止|勿|别|暂缓|取消|无需)(?:再|先|继续)?(?:转交|交接|接力|转给|交给|派给|移交|执行|启动|派发)|(?:仅限|留在|只在|只看|只用)(?:本机|mac|服务器|server)|只是问问/u;
  const example=/^(?:<任务>|任务内容|\/协作|>|[“‘「『"'\x60])|引用|转述|转发(?:消息|原话)|(?:他|她|对方|别人)说/u;
  if(!standalone || !request || match[1].toLowerCase()===match[2].toLowerCase() ||
      !/[\p{L}\p{N}]/u.test(request) || denied.test(request) || example.test(request))
    return clarify(relayHelp);
  return {kind:'relay',target:match[1].toLowerCase(),goal};
}

// Keep word boundaries in "Mac CPU" without requiring spaces in Chinese requests.
const normalized=text=>text.trim().normalize('NFKC').toLowerCase()
  .replace(/([a-z0-9])[ \t]+(?=[a-z0-9])|[ \t]+/gu,(_,word)=>word?word+' ':'')
  .replace(filler,'');
// An optional media adapter may recognise additional standalone media requests.
// It cannot turn an ordinary question, quote or a refusal into a device job.
export function mediaCandidate(text,plan) {
  const s=normalized(text);
  if(plan && (plan.kind!=='work' || read.test(s) || !/本地(?:素材|视频|照片|图片|音频)/u.test(s)))return false;
  return text.length<=2000 && !!s && !s.startsWith('/') && !s.includes('://') && !quoted.test(s) && !restrictions.test(s) &&
    !question.test(s) && !recordSubject(s) && !mac.test(s) && !server.test(s) && !s.includes('接力');
}
const locationQuestion='请确认允许使用的设备和可传送的内容。我还没有派发任务。';
const mac=/(?<![a-z0-9])mac(?:os)?(?![a-z0-9])|苹果电脑|家里的?电脑/u;
const server=/(?<![a-z0-9])server(?![a-z0-9])|服务器|服务端|云端|linux|nginx|systemd/u;
const question=/为什么|怎么|怎样|何时|为何|如何|是否|能否|可否|多久|多少|多长|难道|哪|啥|几(?:号|分|秒|时|小时|天|日|周|月|年|次|个)|[?吗么嘛呢]|了没|完没|没有/u;
const read=/^(?:检查|查看|查一下|查下|查查|看看|看一下|看下|查询|获取|读取|读一下|读下|列出|统计|核对|检测|自查|自检|调取|找一下|查)/u;
const action=/^(?:打开|导出|生成|剪辑|转码|渲染|处理|整理|发送|发一下|运行|执行|测试|安装|更新|升级|备份|下载|跑|把)/u;
const filler=/^(?:小罗(?!\(),?)?(?:请|麻烦)?(?:你)?(?:帮我|给我|替我)?/u;
const address=/^(?:让|叫|联系|找|交给|转给|在|用|从|问下|问一下)?(?:我的?)?(?:mac(?:os)?(?:端|上)?(?:的?小罗)?|小罗\(mac\)|苹果电脑|家里的?电脑|服务器上?|服务端|云端|linux上?)[,:]?(?:现在|直接|先)?/u;

function snapshot(s) {
  // "不在 Mac 身边" describes the owner, not a request to avoid that device.
  const subject=s.replace(/,我(?:这边)?(?:离开家了,)?不在(?:mac身边|家里?)$/u,'')
    .replace(/^(?:和|跟)mac聊聊,?/u,'mac,')
    .replace(/^(?:问一下|问下|问问|看看|查一下|查下|查看|查询|看下)/u,'');
  const match=/^(mac(?:端)?(?:小罗)?|小罗\(mac\)|苹果电脑|家里的?电脑|他那边|服务器|服务端|云端)(?:那边)?[,:]?(?:(?:问下|问一下|问问)他|看看|查看)?的?(?:现在|目前|最近|最新)?的?(.*)$/u.exec(subject);
  if (!match) return null;
  const detail=match[2].replace(/[?。!]+$/u,'');
  if (!/^(?:在吗|能不能用|(?:是否|是不是)?在线吗?|状态|啥情况|什么情况|情况怎么样了?|任务(?:状态|情况|进度|处理)?(?:怎么样了?|好了没|到哪了|如何|咋样了?)?|队列(?:情况|状态|进度)?)$/u.test(detail)) return null;
  return {kind:'status',target:server.test(match[1])?'server':'mac'};
}

// Generate two local read-only goals from a closed set of shared measurements.
// Never give one worker the other worker's instructions, paths or credentials.
function comparison(s) {
  const pair=/mac[和与跟、及]服务器|服务器[和与跟、及]mac/u;
  s=s.replace(/苹果电脑|本地/gu,'mac').replace(/linux(?:服务器)?|服务端|云端/gu,'服务器')
    .replace(/(mac|服务器)(?:上|项目)/gu,'$1');
  if (!pair.test(s) || !/^(?:分别|只读|对比|比较|比一下|检查|查看|查下|看看|mac|服务器)/u.test(s)) return null;
  if (!/对比|比较|比一下|分别/u.test(s)) return null;
  const fields=s.replace(pair,'').replace(/^(?:分别|只读|对比|比较|比一下|检查|查看|查下|看看|一下|两边|两端|各自|的|当前|本机|,)+/u,'')
    .replace(/(?:的差异|有何差异|有什么区别|并对比|并比较)?[?。!]*$/u,'');
  const items=fields.split(/[、,和及与]/u);
  if (!items.every(item=>/^(?:cpu|gpu|可用内存|内存|显存|磁盘|硬盘|存储|磁盘空间|剩余空间|可用空间|负载|系统|操作系统|系统版本|资源|硬件|dsh|node(?:\.js)?|python|运行环境|(?:项目)?依赖版本)(?:版本|用量|使用率|占用率?|空间|余量|使用情况|情况|配置)?$/u.test(item))) return null;
  const output=fields.includes('依赖版本')?'只查当前工作区的依赖清单和锁文件，返回依赖名与版本。不安装、不运行脚本，不返回路径或文件内容。':'返回各项实测值和单位。';
  const goal=device=>'只读检查'+device+'本机的'+items.join('、')+'，'+output+'不要修改、传输文件或交接任务。';
  return {kind:'compare',steps:{mac:goal('Mac'),server:goal('服务器')}};
}

export function planIntent(text,{automatic=false}={}) {
  if (typeof text!=='string'||!text.trim()) return null;
  if (text.trim().startsWith('/')) return automatic?clarify(scopeQuestion):null;
  let s=normalized(text).replace(/[?。!.,]+$/u,end=>end.includes('?')?'?':'');
  const fallback=automatic?clarify(scopeQuestion):null;
  if (text.length>2000 || quoted.test(s))return fallback;
  const status=snapshot(s);
  if (status) return status;
  const facts=factQuery(s);
  if(facts)return facts;
  const follow=contextRequest(text);
  if(follow)return automatic?clarify(scopeQuestion):follow;
  const hasMac=mac.test(s)||/本地(?:素材|资源|视频|照片|文件|项目)/u.test(s);
  const hasServer=server.test(s);
  if(!automatic && !hasMac && !hasServer)return null;
  if (hasMac && hasServer) {
    const pair=comparison(s);
    if(pair)return pair;
    if(/(?:先|然后|之后|再|接力|交给|转给|交接)/u.test(s))return clarify(relayHelp);
    return clarify('要分别只读对比哪些指标，还是只在一台设备上执行？我还没有派发任务。');
  }
  // A device status preamble can precede a concrete local check. Revalidate
  // the remaining request; a limitation on either part cannot be discarded.
  const compound=/^([^,]+),(?:顺便|再|同时)(.+)$/u.exec(s);
  if (compound && snapshot(compound[1])) {
    s=compound[2].replace(filler,'');
    if (!read.test(s)) return clarify(scopeQuestion);
  }
  const body=s.replace(address,'').replace(filler,'').replace(/^(?:做|进行)(?:一次|个)?(?:四|4)项自[查检]/u,'自查四项');
  const check=read.exec(body);
  const op=check||action.exec(body);
  if(restrictions.test(s))return automatic || op || /禁止|只能用|只用|仅限|只允许|派发任务|(?:不要|停止|别|不能)(?:用|使用|检查|运行|执行|传输|转交)/u.test(s)
    ?clarify(locationQuestion):null;
  // An unrecognised record lookup must never fall through to a worker.
  // Explicit /协作 mac and /协作 server assignments bypass this grammar.
  if(check?recordSubject(s):record(s))return clarify(recordQuestion);
  if (!op) return fallback;
  const object=body.slice(op[0].length).replace(/^(?:一下|下|一下子)/u,'');
  if(!s.includes('://') && (pageReference.test(object) || /网页|链接|网址|页面|主页|\burl\b/u.test(object)))
    return clarify(scopeQuestion);
  if (!/[\p{L}\p{N}]/u.test(object) || /^(?:为什么|原因|怎么回事|啥情况)[?。!]*$/u.test(object)) return clarify(scopeQuestion);
  if (/(?:正常|异常|失败|成功|完成|了|没|出错|报错|进度|测试中|执行中|运行中|升级中|安装中|到哪里)[。!]*$/u.test(body)) return fallback;
  if (question.test(body) && !(check && /磁盘|硬盘|存储|cpu|内存|显存|日志|进程|目录|文件|服务状态/u.test(body)
      && /(?:还剩多少|有多少|占用多少|有哪些|是否运行|是否存在)\??$/u.test(body))) return fallback;
  if (/(?:四|4)项/u.test(body) && body.split(/[、,;和及]/u).length<4) return clarify('请列出要自查的四项内容，我再按这四项检查。');
  if (!hasMac && !hasServer)return automatic?{kind:'work',goal:text.trim()}:null;
  return {kind:'work',target:hasMac?'mac':'server',goal:text.trim()};
}

// A quick question only has the supplied text. Use the same read-only
// interpretation as the main path, never downgrade a device request to chat.
export function quickIntent(text) {
  const plan=planIntent(text);
  if(plan?.kind==='context')return clarify(scopeQuestion);
  if(plan && !['work','compare'].includes(plan.kind))return plan;
  const s=normalized(text);
  if(recordSubject(s))return clarify(recordQuestion);
  if(restrictions.test(s) && (mac.test(s) || server.test(s) || /转交|转给|发送|传输|出网/u.test(s)))return clarify(locationQuestion);
  const verb=action.exec(s)??read.exec(s);
  if(plan || verb && verb[0].length<s.length ||
    /进程|读文件|读取|执行|渲染|检查|磁盘|日志|查看|查一下|分支|插件|命令|自查|写入|目录|重启|内存|剩余空间|接收器|自检|调度器|cpu|gpu/u.test(s))
    return clarify('快问只能讨论文字。要核对设备，请直接说需要检查的内容。');
  return null;
}

export function deviceText(state,target) {
  const lane=state.dispatch?.[target];
  const busy={running:'执行槽已满',review:'有任务待核对，暂停接单',pressure:'资源紧张，暂缓接单'}[lane?.status];
  if (target==='server') return '服务器'+(busy || (lane?.status==='ready'?'可接单':'接单状态未知'));
  if (!state.paired) return 'Mac 未配对';
  const presence=state.presence;
  const at=presence?.lastContact??state.lastContact;
  const age=at>0 && state.now>=at?Math.floor((state.now-at)/1000)+' 秒前':'';
  if (!state.online) return 'Mac 最近未联系'+(age?'（上次联系在 '+age+'）':'');
  const ready=state.worker?.executorReady;
  const availability=presence?.pollOpen===false?'上次轮询时可接单':'可接单';
  const status=presence?.pollFresh===false?'接单轮询未更新':ready===false?'执行器未就绪':
    !ready?'执行器状态未知':busy || (lane?.status==='ready'?availability:'接单状态待确认');
  return 'Mac '+(age||'最近')+'有联系，'+status;
}

function phase(state,j) {
  const a=state.approvals?.find(a=>a.job===j.id && a.target===j.target && a.step===j.step);
  if (a) return a.expired||a.deadline<=state.now?'审批已超时':a.choice?'审批已提交，等待设备确认':
    a.connected===false?'审批等待设备重连':'等待审批';
  if (j.execution==='needs_review') return '执行结果待核对';
  if (j.execution==='reported') return ['设备已回报',deliveryLabel(j)].filter(Boolean).join('，');
  return dependencyLabel(j) || ({
    running:'已领取',queued:'排队中',unknown:'执行结果待核对',expired:'已过期',paused:'已暂停',
    ready:'等待投递',sending:'投递中',done:'已回报',cancelled:'已关闭',
    needs_input:'需要补充信息',needs_approval:'需要审批',failed:'执行失败'
  }[j.outcome||j.state] || '状态待核对');
}

export function statusText(state,job,target=job?.target??'mac') {
  const rows=(state.jobs||[]).filter(j=>j.target===target && !j.diagnostic);
  // A failed conversation lookup is not permission to show another session.
  const latest=job===undefined?rows.sort((a,b)=>b.updated-a.updated)[0]:job;
  const device=target==='mac'?'Mac':'服务器';
  const queue=latest?'任务 '+latest.id.slice(0,8)+' '+phase(state,latest):
    job===null?'本会话没有匹配的任务':'当前可见记录里没有任务';
  return deviceText(state,target)+'。\n仅看 '+device+' 的 Room 协作队列，'+queue+'。';
}
