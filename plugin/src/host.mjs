import {bindingOf} from './domain/binding.mjs';
import {embeddedChat} from './server/chat.mjs';
import {provideMeetingTransport} from './conversation/meeting-transport.mjs';
import {track,witness} from './persistence/storage.mjs';
import {fileHost,fileRoute} from './server/file-host.mjs';
import {resolve} from 'node:path';
import {updates,catalog} from './server/updates.mjs';
import {Queue} from './persistence/queue.mjs';
import {hash,requireThat} from './utils.mjs';
import {bandwidth} from './files.mjs';
import {createCapacity} from './server/capacity.mjs';
import {preferences} from './server/preferences.mjs';
import {deviceSettings} from './server/device-settings.mjs';
import {accessPolicy} from './domain/access.mjs';
import {approvalHub} from './server/approval-hub.mjs';
import {deviceService} from './server/device.mjs';
import {ownerService} from './server/owner.mjs';
import {schedulerService} from './server/scheduler.mjs';
import {factsService} from './conversation/facts-service.mjs';
import {provideServerFacts} from './facts-tool.mjs';
import {deliveryService} from './server/delivery.mjs';

function approvalPage(link) {
  if (!link) return '';
  const url=new URL('?page=approvals',link);
  requireThat(url.protocol==='https:' && !url.username && !url.password);
  return '\n'+url.href;
}

export function host({ origin, protectWrites=false, storage, ownerReview=false, automationSince=0, approvalStandby=false, releaseRoot, db, root, link, server, send, principal, ready: connected = () => true, waitMs, capacity, handoffs }) {
  // Bind the local queue to one authenticated app + owner, including across restarts.
  const identity = () => {
    const value = principal();
    requireThat(typeof value === 'string' && value.trim().length > 0);
    return hash(value);
  };
  const bound = identity();
  const ready = () => connected() && identity() === bound;
  const pace=storage?.receive?bandwidth():undefined;
  const q = new Queue(db);
  function matches(id,chat){
    const source=q.requests.route(id);
    if(!source)return true;
    try{
      const current=origin();
      return ready() && (chat===undefined || chat===current.chat) && source.binding===bindingOf(current);
    }catch{return false;}
  }
  let prefs;
  q.macPaired=()=>!!q.setting('mac');
  try {
    q.jobs.bindPrincipal(bound);
    if(storage || q.setting('room-source')){
      requireThat(storage?.witness && !q.setting('room-frozen'),'storage configuration required or recovery pending');
      q.guard=witness(q,storage.witness);
      if(storage.receive || q.jobs.hasClaims())requireThat(storage.media,'keep media reader through rollback');
      if(storage.media){
        requireThat(!root || resolve(root)!==resolve(storage.media),'media must be outside shared mount');
        q.files=fileHost(q,storage,ready,pace);
      }
    }
    prefs=preferences(q,handoffs,db);
    q.recover();
    if(protectWrites)q.protectWrites();
    q.matches=matches;
  } catch (err) { q.close(); throw err; }
  const access=accessPolicy(q);
  const options=q.options=prefs.values;
  capacity??=createCapacity({policy:options});
  prefs.syncLocal();
  const settings = deviceSettings(q);
  const approvals = approvalHub(q,{ownerReview,automationSince,onWait:approvalStandby?()=>signal():null,ready,notify:({id,target,job,deadline,needed,signal})=>{
    const time=new Date(deadline).toLocaleTimeString('zh-CN',{hour12:false,timeZone:'Asia/Shanghai'});
    return send({id,msg_type:'text',valid:chat=>matches(job,chat),needed:()=>matches(job)&&(!needed||needed()),signal,content:{
      text:(target==='mac'?'Mac':'服务器')+' 任务 '+job.slice(0,8)+' 需要审批。请在北京时间 '+time+
        ' 前打开审批页核对操作。'+approvalPage(link)
    }});
  }});
  if(storage)track(q);
  const chat=embeddedChat(q,ready);
  const roots=id=>q.files?.local(id)?storage.media:root;
  const versions=updates(q,catalog(releaseRoot),()=>receiver.current());
  const shared={q,origin,ready,options,prefs,settings,access,approvals,versions,signal};
  const receiver=deviceService({...shared,chat,readFacts:data=>facts.remote(data)??{available:false},storage,root,send,waitMs,ownerReview});
  q.macRelay=()=>receiver.features().relay;
  const delivery=deliveryService({q,matches,signal,options,roots,pace,link,send,split:storage?.splitDelivery});
  const scheduler=schedulerService({q,signal,ready,options,prefs,approvals,approvalStandby,
    receiver,delivery,server,capacity,ownerReview});
  const owner=ownerService({...shared,receiver,capacity,roots,pace,storage});
  const facts=factsService({q,ready,origin,receiver,owner});
  const detach=origin?provideServerFacts(facts.local):null;
  const disconnect=provideMeetingTransport('server',chat.handle);
  function signal() {
    receiver.wake();
    scheduler.signal();
  }
  signal();
  return {
    ...owner,contact:receiver.online,device:receiver.device,options,chat:chat.handle,
    file:(raw,stream)=>q.files.exchange(raw,stream),
    handleFile:q.files ? (req,res)=>fileRoute({file:q.files.exchange},req,res) : undefined,
    close() {
      disconnect(); detach?.(); scheduler.close(); receiver.close(); chat.close(); approvals.close(); q.close();
    }
  };
}
