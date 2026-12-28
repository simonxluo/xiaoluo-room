import {bindingOf} from '../domain/binding.mjs';
import {env} from '../env.mjs';
import {invitations,meetingFacts} from './meeting-facts.mjs';
import {currentWork} from '../execution/work-scope.mjs';
import {approvalText} from '../domain/privacy.mjs';
import {taskFactsText} from './task-facts.mjs';

const server=m=>m.who==='server'||m.who==='server-lead';
const mac=m=>m.who==='mac';
const invited=invitations({wakeNames:env.facts.macWakeNames},'mac');
const addressed=m=>server(m)&&invited(m.text);
const reference=m=>/^(?:@server(?:-lead)?(?:\s+codex)?[,，:：\s]+)?(?:mac\s*)?(?:答|回复|回应|re)\s*(#\d+(?:\s*[/、]\s*#\d+)*)(?=$|[，,：:\s。])/iu.exec(m.text.trim())?.[1].match(/\d+/g)?.map(Number)??[];
const meta=(m,now)=>m?{id:m.id,who:m.who,t:m.t,stale:!recent(m,now)}:null;
const read=()=>meetingFacts('server',{includeMessages:true,limit:env.facts.meetingWindow});
const recent=(m,now)=>m && Number.isSafeInteger(m.t) && m.t<=now && now-m.t<=env.facts.meetingMaxAgeMs;

// A room label records what a participant wrote. It is never a job receipt.
function meeting(snapshot,id,now=Date.now()) {
  if(!snapshot)return {state:'unknown'};
  const {state,generation,observedAt,gap,cursor,messages}=snapshot;
  const data={state,generation,observedAt,gap,cursor};
  if(state!=='online'||gap && gap!=='window')return data;
  const item=id==null?messages.findLast(addressed):messages.find(m=>m.id===id);
  const latest=messages.findLast(mac);
  const question=item && server(item)?meta(item,now):null;
  const reply=question && !question.stale && messages.findLast(m=>m.id>item.id && m.t>=item.t && mac(m) &&
    recent(m,now) && reference(m).includes(item.id));
  return {...data,question,lastMac:meta(latest,now),markedReply:meta(reply,now)};
}
const when=m=>'#'+m.id+'（'+new Date(m.t).toLocaleString('zh-CN',{timeZone:env.facts.timeZone,hour12:false})+'）';
function quote(m){
  if(!approvalText(m.text))return '内容已隐藏。';
  const chars=Array.from(m.text.trim().replace(/\s+/gu,' '));
  return '发言摘录「'+chars.slice(0,env.facts.summaryChars).join('')+(chars.length>env.facts.summaryChars?'…':'')+'」';
}
export function meetingText(plan,snapshot=read(),now=Date.now()) {
  const {id,view}=plan;
  const facts=meeting(snapshot,id,now);
  if(facts.state!=='online')return '服务器当前无法核对会议记录，暂时无法判断 Mac 是否看到了消息或回复。';
  if(view==='contact')return '服务器已连上 Room，可以给 Mac 留言。收到回复前无法确认对方已读。';
  if(facts.gap && facts.gap!=='window')return '会议记录有断层或编号已重置，暂时无法确认，请核对房间原文。';
  const {lastMac,question,markedReply}=facts;
  if(view==='latest'){
    const last=snapshot.messages.at(-1);
    if(!last || !server(last)&&!mac(last))return '当前会议窗口没有可核对的最近发言。';
    return (recent(last,now)?'':'历史记录，')+(mac(last)?'Mac':'服务器')+' '+when(last)+' '+quote(last);
  }
  const item=id==null?lastMac:snapshot.messages.find(m=>m.id===id);
  if(id && (!item || !server(item) && !mac(item)))return '当前会议窗口无法核对 #'+id+'，不能据此判断是否回复。';
  if(id && mac(item) && view==='reply')
    return '房间 #'+id+' 是 Mac 发言，无法据此确认后续是否有人回复。';
  if(view==='content' || id && mac(item) && view==='replyContent'){
    if(!item)return '当前会议窗口没有可核对的 Mac 发言。';
    const label=mac(item)?'Mac':'服务器';
    return (recent(item,now)?'':'历史记录，')+label+' '+when(item)+' '+quote(snapshot.messages.find(m=>m.id===item.id));
  }
  if(!question || question.stale)return (lastMac?'可见的最近 Mac 发言是 '+when(lastMac)+'。':'')+'没有可匹配的近期提问。请指定房间编号。';
  if(markedReply){
    const reply='Mac 在房间 '+when(markedReply)+' 标注回复了 #'+question.id+'。';
    return reply+(view==='replyContent'?quote(snapshot.messages.find(m=>m.id===markedReply.id)):
      '仅能确认发言，任务执行和投递请按任务编号查询。');
  }
  const other=lastMac && lastMac.id>question.id?'之后有 Mac 发言 '+when(lastMac)+'，但未明确对应。':'目前没有匹配到明确的答复。';
  return '就房间 #'+question.id+'，'+other+'无法确认是否已读或已回复。';
}

export function factsText(room,source,plan) {
  if(plan.kind==='tasks')return (plan.today?'本会话今天提交的':'本会话最近的')+' Room 协作记录'+(plan.target?'（最初派给'+(plan.target==='mac'?' Mac':'服务器')+'）':'')+'。\n'+
    taskFactsText(room.taskFacts(source,plan));
  if(!plan.id && (plan.ambiguous || plan.view==='reply' && !plan.roomOnly)){
    const note=plan.ambiguous?'你指的是哪条消息或任务？请发“房间 #编号”或“任务 编号”。\n':'';
    const tasks=room.taskFacts(source,plan.ambiguous?{}:{target:'mac'});
    return note+meetingText({view:'reply'})+'\n'+taskFactsText(tasks,{brief:true});
  }
  const text=meetingText(plan);
  if(plan.view!=='contact')return text;
  return text+(room.contact()?'\nMac 接收器近期有联系。':'\nMac 接收器近期联系状态未确认。');
}

export function factsService({q,ready,origin,receiver,owner}) {
  const snapshot=(step,target)=>{
    if(!ready() || step===false)return null;
    const at=q.now();
    let work;
    if(step){
      const job=q.get(step.id);
      if(!job || job.target!==target || job.step!==step.step || job.state!=='running' ||
          job.expires<=at || job.diagnostic || q.quick(job.id) || !q.matches(job.id))return null;
      work={id:job.id,step:job.step,ordinal:job.step+1,target,state:job.state,expires:job.expires};
    }
    return {available:true,at,validForMs:Math.min(env.facts.validForMs,work?work.expires-at:Infinity),
      meeting:meeting(read()),receiverContact:receiver.online(),...(work?{work}:{})};
  };
  return {
    remote(data){
      const keys=Object.keys(data);
      if(keys.length===1)return snapshot(null,'mac');
      if(keys.length!==3 || typeof data.id!=='string' || !/^[a-f0-9]{32}$/.test(data.id) || !Number.isSafeInteger(data.step))return null;
      return snapshot(data,'mac');
    },
    local(session){
      const step=currentWork(session);
      const source=!step && origin?.();
      const binding=source?.session===session?bindingOf(source):null;
      return ()=>{
        if(step!==currentWork(session) || binding && binding!==bindingOf(origin()))return null;
        const result=snapshot(step,'server');
        if(result && binding)result.tasks=owner.taskFacts(source);
        return result;
      };
    }
  };
}
