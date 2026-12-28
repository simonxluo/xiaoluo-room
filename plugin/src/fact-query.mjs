import words from './facts.config.json' with {type:'json'};

// A finite read-only grammar. Unparsed suffixes never become new instructions.
// Each slot consumes one complete prefix; verbs cannot cross quote boundaries.
function take(text,terms) {
  const term=terms.find(t=>text.startsWith(t));
  return term ? text.slice(term.length) : null;
}

const viewOf=s=>['reply','replyContent','content'].find(key=>words[key].includes(s));
function taskQuery(s,target){
  const task=/^(?:协作)?任务#?([0-9a-f]{8,32})(.*)$/u.exec(s);
  if(task && (!task[2] || words.queries.includes(task[2])))return {kind:'tasks',prefix:task[1]};
  const rest=take(s,words.references)?.replace(/^的/u,'');
  if(rest!=null && (!rest || words.queries.includes(rest)))return {kind:'tasks',...(target?{target}:{})};
}
export function factQuery(s) {
  const text=s.replace(/[?。!]+$/u,'').replace(/^(?:话说,?)?(?:请)?(?:你)?(?:帮我)?(?:问下|问一下|看看|查一下|查下|查看|看下|查询|看一下|查查)?/u,'');
  if(words.context.includes(text))return {kind:'tasks'};
  const conversation=text.replace(/^(?:现在)?(?:能否|能不能|可以|能|可不可以)(?:和|跟|与)/u,'');
  if(conversation!==text){
    const contact=take(conversation,words.mac);
    if(contact!==null && words.contact.includes(contact.replace(/(?:吗|嘛|么)$/u,'')))
      return {kind:'meeting',view:'contact'};
  }
  const item=/^(?:(?:房间|room)(?:消息)?)?#([1-9][0-9]{0,14})(.*)$/u.exec(text);
  if(item && (!item[2] || viewOf(item[2])))
    return {kind:'meeting',id:Number(item[1]),view:viewOf(item[2])??'content'};
  const task=taskQuery(text);
  if(task)return task;
  for(const key of ['mac','server','indirect']){
    const other=take(text,words[key]);
    if(other===null)continue;
    const detail=other.replace(/^[,:]?(?:那边)?(?:在房间里?|在room里?)?[,:]?(?:刚才|刚刚|现在|目前|最近|最新|上次)?(?:的)?/u,'');
    const scoped=taskQuery(detail,key==='indirect'?null:key);
    if(scoped)return scoped;
    if(key!=='server'){
      const reply=/^(?:回复|答复)#([1-9][0-9]{0,14})$/u.exec(detail);
      const view=reply?'replyContent':viewOf(detail);
      if(view)return {kind:'meeting',view,ambiguous:key==='indirect',...(/房间|room/u.test(other)?{roomOnly:true}:{}),...(reply?{id:Number(reply[1])}:{})};
    }
    const q=detail.replace(/^任务/u,'');
    if(words.queries.includes(detail) || words.queries.includes(q) ||
       /^(?:今天|最近)?(?:都)?(?:跑|做)了什么(?:任务)?$/u.test(detail))
      return {kind:'tasks',...(key==='indirect'?{}:{target:key}),...(detail.startsWith('今天')?{today:true}:{})};
  }
  return null;
}
