import {planIntent,relayIntent,quickIntent} from './intent.mjs';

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

export function parseCommand(text,{natural,standalone}) {
  const explicit=/^\/协作(?:\s|$)/.test(text);
  const question=/^(?:\/协作\s+|mac\s*)快问(?:\s*[:：]|\s)([\s\S]*)$/iu.exec(text.trim());
  const quick=question && /[\p{L}\p{N}\p{S}]/u.test(question[1]) ? question[1].trim() : '';
  const inspect=/^\/协作\s+(?:进度|校验)\s+([0-9a-f]{8,32})\s*$/i.exec(text);
  const info=/^\/协作\s+(状态|资源)\s*$/.exec(text);
  const status=/^(?:Mac(?:端)?(?:小罗)?|小罗[（(]Mac[）)])\s*[，,:：]?\s*(?:现在|目前)?\s*(?:在吗|(?:是否|是不是)\s*在线吗?|在线吗|状态|任务进度(?:怎么样了?)?|任务处理好了没|任务怎么样了)[？?。!！]*$/iu.test(text.trim());
  const direct=!explicit && natural===true && standalone;
  const match=/^\/协作\s+(mac|server|服务器|自动)(?:\s+([0-9]{1,3})m)?\s+(\S[\s\S]*)$/i.exec(text);
  const automatic=match?.[1]==='自动';
  return {explicit,quick,inspect,info,status,direct,match,automatic};
}

export function routeCommand(text,parsed,{bound,standalone,enabled}) {
  const {explicit,quick,direct,match,automatic}=parsed;
  const relayCommand=explicit && /^\/协作\s+接力/u.test(text);
  const classified=direct || automatic ? planIntent(automatic?match[3]:text,{automatic}) : null;
  let plan=(automatic || enabled && (bound || classified?.kind==='context'))?classified:null;
  if(relayCommand)plan=relayIntent(text,standalone);
  if(quick && (enabled || explicit))plan=quickIntent(quick);
  const legacy=!bound && enabled && (!classified || classified.kind==='work') && macIntent(text);
  return {plan,classified,legacy};
}
