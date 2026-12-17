import { Queue, hash, requireThat } from './queue.mjs';
import { authenticate, publicKey } from './auth.mjs';
import { download, validate } from './files.mjs';
import { deliver } from './feishu.mjs';

const idle = '请先在控制台配对 Mac。';
export function host({ db, root, link, server, send, principal, ready: connected = () => true, waitMs = 25000 }) {
  // Bind the local queue to one authenticated app + owner, including across restarts.
  const identity = () => {
    const value = principal();
    requireThat(typeof value === 'string' && value.trim().length > 0);
    return hash(value);
  };
  const bound = identity();
  const ready = () => connected() && identity() === bound;
  const q = new Queue(db);
  try {
    q.tx(() => {
      const previous = q.setting('principal');
      if (!previous) {
        requireThat(!q.setting('mac') && !q.one('SELECT 1 FROM jobs LIMIT 1'), 'old database needs owner verification');
        q.set('principal',bound);
      } else requireThat(previous === bound, 'different owner');
    });
    q.recover();
  } catch (err) { q.close(); throw err; }
  let lastPoll = 0, wake, running = false, closed = false, delivery = false;
  const online = () => !!lastPoll && Date.now()-lastPoll < 75000;
  const signal = () => { wake?.(); if (!closed) setImmediate(pump); };
  const run = async job => {
    const identity = { id:job.id, step:job.step };
    q.transition('server',{...identity, op:'claim'});
    try {
      const response = job.diagnostic ? {op:'finish',text:'服务器收件正常'} : await server(job);
      requireThat(['handoff','finish'].includes(response.op) && !response.filename);
      q.transition('server',{...identity, op:response.op, text:response.text});
    } catch {
      try { q.transition('server',{...identity,op:'uncertain'}); } catch {}
    }
  };
  async function pump() {
    if (closed) return;
    try {
      if (!ready()) return;
      if (!running) {
        const job = q.offer('server');
        if (job) {
          running = true;
          void run(job).catch(()=>console.warn('[room] server dispatch unavailable')).finally(()=>{
            running = false; signal();
          });
        }
      }
      if (!delivery) {
        const job = q.reserveDelivery();
        if (job) {
          delivery = true;
          try {
            const receipt = await deliver(job,{root,link,send});
            q.settle(job.id,receipt);
          } catch { q.settle(job.id,null); }
          finally { delivery = false; signal(); }
        }
      }
    } catch { console.warn('[room] queue unavailable'); }
  }
  const timer = setInterval(()=>{
    try { q.sweep(); void pump(); } catch { console.warn('[room] maintenance unavailable'); }
  },30000);
  timer.unref();
  signal();

  function create({id, target, goal, minutes, diagnostic}) {
    requireThat(ready());
    requireThat(q.setting('mac') || target === 'server',idle);
    const job = q.create({id:hash(id).slice(0,32), target, goal, minutes, diagnostic});
    signal();
    return job;
  }
  async function device(raw) {
    requireThat(Buffer.byteLength(raw) <= 24000);
    const data = authenticate(q,raw);
    const paired = q.setting('mac');
    requireThat(ready());
    requireThat(data && ['poll','status','claim','progress','handoff','finish','uncertain'].includes(data.op));
    requireThat(Object.keys(data).every(k=>['op','id','step','text','artifact'].includes(k)));
    if (data.op === 'poll') {
      lastPoll = Date.now();
      if (!q.offer('mac') && waitMs > 0) {
        requireThat(!wake,'only one listener');
        await new Promise(resolve => {
          const t = setTimeout(()=>wake?.(),waitMs);
          wake = () => { clearTimeout(t); wake = null; resolve(); };
        });
      }
      requireThat(!closed && paired === q.setting('mac') && ready());
      return {job:q.offer('mac')};
    }
    requireThat(typeof data.id === 'string' && /^[0-9a-f]{32}$/.test(data.id) && Number.isSafeInteger(data.step));
    if (data.op === 'status') {
      lastPoll = Date.now();
      const j = q.get(data.id);
      return {active:j?.target === 'mac' && j.step === data.step && j.state === 'running' && j.expires>Date.now()};
    }
    if (data.artifact !== undefined) { requireThat(data.op === 'finish'); validate(data.artifact); }
    requireThat(paired === q.setting('mac'));
    const state = q.transition('mac',data);
    lastPoll = Date.now();
    if (data.op !== 'progress') signal();
    return {state};
  }
  function owner(data) {
    const {op,id,value,step} = data;
    requireThat(ready());
    if (op === 'pair' || op === 'unpair') {
      requireThat(!q.recent().some(x=>!['cancelled','done'].includes(x.state)));
      q.set('mac',op==='pair' ? (publicKey(value),value) : '');
      lastPoll=0; signal();
      return op==='pair' ? 'Mac 公钥已绑定。' : '已解除配对。';
    }
    if (op==='new' || op==='probe') {
      const diagnostic = op === 'probe';
      create({id,target:data.target,goal:diagnostic?'连接检查':value,minutes:data.minutes,diagnostic});
      return diagnostic ? '已提交连接检查，不会调用模型或发送消息。' : '已保存，进度见双机协作。';
    }
    q.control(value,step,op);
    signal();
    return op === 'cancel' ? '已关闭后续交接和投递。已开始的外部操作请另行核对。' : '已续期 10 分钟。';
  }
  return {
    owner,device,create,
    download:(id,res,method)=>{
      requireThat(ready());
      return download(root,q.get(id),res,method);
    },
    state() {
      requireThat(ready());
      const key = q.setting('mac');
      return {paired:key ? hash(key).slice(0,12) : '',online:online(),jobs:q.recent().map(({result,...j})=>{
        const output = result && JSON.parse(result);
        return {...j,goal:j.goal.slice(0,96),text:output?.text?.slice(0,400),
          file:!!output?.artifact && j.state==='done' && Date.now()-j.updated < 7*86400000};
      })};
    },
    close() {
      closed=true; clearInterval(timer); wake?.(); q.close();
    }
  };
}
