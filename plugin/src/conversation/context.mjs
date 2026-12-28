import {contextGoal,isContextSubject} from '../domain/context-subject.mjs';

const compact=text=>text.normalize('NFKC').toLowerCase().replace(/ /gu,'');
const trim=text=>text.replace(/^[,:。]+|[,:。]+$/gu,'');
const read=/^(?:查看|看看|看一下|看下|查一下|查下|查查|检查一下|检查|核对一下|核对|查询|读取|查|看)/u;
const request=/^(?:小罗,?)?(?:请|麻烦)?(?:你可以|你)?(?:帮我|给我|替我)?(?:改用|换用|使用|用|让|在)?(mac|苹果电脑|服务器|服务端|server)(?:上|端)?[,:]?(?:帮我|给我|替我)?(?:只读)?/u;
export const pageReference=/^(?:它|这个|那个|这条|那条|刚才的?|上一个|上一?条的?|之前的?)?(?:网页|链接|页面|主页|网址)?$/u;
const clarify={kind:'clarify',text:'请重新发一个不含登录信息和参数的公开 HTTPS 链接，再单独说明用 Mac 还是服务器只读查看。未派发任务。'};

// Recognition is deliberately narrower than ordinary device commands.
// A previous message supplies an object, never the authority to do work.
export function contextRequest(text) {
  if(text.length>200)return null;
  const s=compact(text).replace(/[。!]+$/u,'');
  const m=request.exec(s);
  if(!m)return null;
  const rest=s.slice(m[0].length),action=read.exec(rest);
  if(!action)return null;
  const tail=rest.slice(action[0].length);
  if(pageReference.test(tail))return {kind:'context',target:['mac','苹果电脑'].includes(m[1])?'mac':'server'};
  // Never expand a reference with a second action or an arbitrary instruction.
  if(/^[,;。:]|^(?:它|[这那]一?[个条]|刚才|[上前]一?[条个次]|之前|前面|先前|上面|该|然后|顺便|接着|并|再|之后|后|同时)/u.test(tail))return clarify;
  return null;
}

export function resolveContext(request,record) {
  const goal=record?.ref && contextGoal(record.subject,request.target);
  return goal?{kind:'work',target:request.target,goal,ref:record.ref}:clarify;
}

// Extract a single plain link and a closed list of fields. Unmatched prose,
// a quote or a second action invalidates the whole candidate.
export function pageSubject(text) {
  if(text.length>1000 || /[\p{C}\u2028\u2029]/u.test(text))return null;
  const link=/https:\/\/[a-z0-9._~/-]+/i.exec(text);
  if(!link)return null;
  const suffix=text.slice(link.index+link[0].length);
  if(suffix && !/^[ ，。、,]/u.test(suffix))return null;
  const before=trim(compact(text.slice(0,link.index)));
  const after=trim(compact(suffix));
  let detail=after;
  if(before && !/^(?:这是|这个是|以下是)?(?:我的?)?(?:公开)?(?:个人)?(?:主页|网页|页面|链接|网站)$/u.test(before)){
    // A first-person platform label is discarded, never passed to the worker.
    const description=/^(?:这是|这个是)?我的([\p{Script=Han}a-z0-9]{1,10})(?:个人)?主页$/u.exec(before);
    if(description){
      if(/[不别勿禁私密仅只无用让要先再后转发传登看点改删权]|执行|mac|server|服务器/u.test(description[1]))return null;
    }else detail=before+after;
  }
  detail=trim(trim(detail.replace(/^(?:仅限)?只读/u,'')).replace(/只读$/u,''));
  const action=/^(?:请)?(?:你)?(?:帮我)?/u;
  detail=trim(detail.replace(action,'').replace(read,''));
  const focus=detail?detail.split(/[、,和及]/u):[];
  const subject={url:link[0],restriction:'public-read',focus};
  return isContextSubject(subject)?subject:null;
}
