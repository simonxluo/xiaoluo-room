import words from '../facts.config.json' with {type:'json'};

// Strip only complete, leading query slots. The rest of the sentence must match
// in full. Never turn an unmatched suffix into a separate action.
const ask=/^(?:问下|问一下|看看|查一下|查下|查看|看下|查询|看一下|查查|列出|读取|获取|查|看)[,:]?/u;
const when=/^(?:刚才|刚刚|现在|目前|最近|最新|上次)的?/u;
const room=/^(?:在)?(?:房间|room)(?:里|中)?的?[,:]?/u;
const viewOf=s=>['reply','replyContent','content'].find(key=>words[key].includes(s));
function take(text,terms) {
  const term=terms.find(t=>text.startsWith(t));
  return term ? text.slice(term.length) : null;
}

function taskQuery(s,key){
  const target=key && key!=='indirect'?{target:key}:{};
  const task=/^(?:协作)?任务(?:编号)?[,:]?#?([0-9a-f]{8,32})[,:]?的?(.*)$/u.exec(s);
  if(task && (!task[2] || words.queries.includes(task[2])))return {kind:'tasks',prefix:task[1],...target};
  const today=s.startsWith('今天');
  const detail=s.replace(/^今天的?/u,'').replace(when,'');
  const rest=(take(s,words.references)??take(detail,words.references))?.replace(/^的/u,'');
  if(rest!=null && (!rest || words.queries.includes(rest)) || words.records.includes(detail) ||
      key && (words.queries.includes(detail.replace(/^任务的?/u,'')) || /^(?:都)?(?:跑|做)了什么(?:任务)?$/u.test(detail)))
    return {kind:'tasks',...target,...(today?{today:true}:{})};
}

function meetingQuery(s,key,inRoom=false){
  const explicit=inRoom || room.test(s);
  const text=s.replace(room,'');
  const item=/^(?:消息[,:]?)?#([1-9][0-9]{0,14})[,:]?的?(.*)$/u.exec(text);
  if(item && (!item[2] || viewOf(item[2])))
    return {kind:'meeting',id:Number(item[1]),view:viewOf(item[2])??'content'};
  if(!key && explicit && (words.messages.includes(text) || viewOf(text)==='content'))return {kind:'meeting',view:'latest'};
  if(!key && !explicit || key==='server')return;
  const reply=/^(?:回复|答复)#([1-9][0-9]{0,14})$/u.exec(text);
  // Match 最新消息 before treating 最新 as a time modifier.
  const view=reply?'replyContent':viewOf(text)??viewOf(text.replace(when,''));
  if(view)return {kind:'meeting',view,ambiguous:key==='indirect'&&!reply,...(explicit?{roomOnly:true}:{}),...(reply?{id:Number(reply[1])}:{})};
}

export function factQuery(s) {
  const text=s.replace(/[?。!.,]+$/u,'').replace(/^(?:话说,?)?(?:请)?(?:你)?(?:帮我)?/u,'').replace(ask,'');
  if(words.context.includes(text))return {kind:'tasks'};
  const conversation=text.replace(/^(?:现在)?(?:能否|能不能|可以|能|可不可以)(?:和|跟|与)/u,'');
  if(conversation!==text){
    const contact=take(conversation,words.mac);
    if(contact!==null && words.contact.includes(contact.replace(/(?:吗|嘛|么)$/u,'')))
      return {kind:'meeting',view:'contact'};
  }
  const direct=meetingQuery(text)??taskQuery(text);
  if(direct)return direct;
  const subject=text.replace(room,'');
  for(const key of ['mac','server','indirect']){
    const other=take(subject,words[key]);
    if(other===null)continue;
    const detail=other.replace(/^[,:]?(?:那边)?[,:]?的?(?:请)?(?:帮我)?/u,'').replace(ask,'');
    return meetingQuery(detail,key,subject!==text)??taskQuery(detail,key)??null;
  }
  return null;
}
