import { setTimeout as delay } from 'node:timers/promises';
import { permittedText } from './domain/privacy.mjs';
import { randomUUID } from 'node:crypto';
import { limit, validate, verified, preflight } from './files.mjs';
import { requireThat } from './utils.mjs';

// Use one non-redirecting stream; never read a movie into a multipart Buffer.
export function feishu({ appId, secret, recipient, request = fetch }) {
  const api = async (endpoint, options) => {
    const r = await request('https://open.feishu.cn/open-apis/' + endpoint, {
      redirect:'error', signal:AbortSignal.timeout(100000), ...options, method:'POST'
    });
    requireThat(r.ok, 'provider transport');
    const data = await r.json();
    if (data?.code !== 0) throw Object.assign(new Error('provider rejected request'), {
      providerRejected:Number.isInteger(data?.code)
    });
    return data;
  };
  const json = (endpoint, payload, headers, signal) => api(endpoint, {
    ...(signal?{signal}:{}),
    headers:{'Content-Type':'application/json', ...headers}, body:JSON.stringify(payload)
  });
  return async ({ id, content, msg_type, upload, signal, needed, valid, onStage }) => {
    onStage?.('prepare');
    const chat = recipient();
    requireThat(/^oc_[a-z0-9]+$/i.test(chat) && (!valid || valid(chat)));
    const auth = await json('auth/v3/tenant_access_token/internal',{app_id:appId,app_secret:secret()},undefined,signal);
    requireThat(!!auth.tenant_access_token);
    const headers = { Authorization:'Bearer ' + auth.tenant_access_token };
    if (upload) {
      requireThat(recipient()===chat && (!valid || valid(chat)));
      onStage?.('upload');
      const {f,stream,image} = upload;
      const boundary = 'room-' + randomUUID();
      const fields = image ? {image_type:'message'} :
        {file_type:f.ext === 'mp4' ? 'mp4' : 'stream',file_name:'xiaoluo-'+id.slice(0,8)+'.'+f.ext,
          ...(f.duration ? {duration:f.duration} : {})};
      const part = k => '--'+boundary+'\r\nContent-Disposition: form-data; name="'+k+'"';
      const start = Buffer.from(Object.entries(fields).map(([k,v])=>part(k)+'\r\n\r\n'+v+'\r\n').join('')+
        part(image?'image':'file')+'; filename="artifact.'+f.ext+'"\r\nContent-Type: application/octet-stream\r\n\r\n');
      const end = Buffer.from('\r\n--'+boundary+'--\r\n');
      async function* body() { yield start; yield* stream; yield end; }
      const res = await api('im/v1/'+(image?'images':'files'),{
        headers:{ ...headers, 'Content-Type':'multipart/form-data; boundary='+boundary,
          'Content-Length':String(start.length+f.size+end.length) }, duplex:'half',body:body(),signal:AbortSignal.timeout(150000)
      });
      const key = image ? 'image_key' : 'file_key';
      requireThat(!!res.data?.[key]);
      content(upload, res.data[key]);
      onStage?.('prepare');
    }
    if (needed && !needed()) throw Object.assign(new Error('reminder no longer needed'),{reminder:'skipped'});
    requireThat(recipient() === chat && (!valid || valid(chat)));
    const message={receive_id:chat, msg_type,
      content:JSON.stringify(typeof content === 'function' ? content() : content), uuid:id};
    try {
      onStage?.('message');
      const sent = await json('im/v1/messages?receive_id_type=chat_id',message,headers,signal);
      requireThat(!!sent.data?.message_id);
      return sent.data.message_id;
    } catch (cause) {
      // Once the message POST starts, a missing acknowledgement is ambiguous.
      if (!needed || cause?.providerRejected) throw cause;
      throw Object.assign(new Error('reminder unconfirmed',{cause}),{reminder:'unconfirmed'});
    }
  };
}
// A shared mount can cache a negative lookup. Retry only the local open,
// never an upload, checksum mismatch, or message dispatch.
async function visibleFile(root,id,file) {
  for (const ms of [0,250,1000,2000,2500]) {
    if(ms) await delay(ms);
    try {return await verified(root,id,file);}
    catch(err) {if(err.code!=='ENOENT' || ms===2500) throw err;}
  }
}
export async function deliver(job, { root, link, send, days=7, local=false, pace=s=>s }) {
  const { text, artifact } = JSON.parse(job.result);
  const id = job.id;
  permittedText(text);
  if (!artifact) return send({id,msg_type:'text',content:{text}});
  const { original, preview } = validate(artifact);
  const f = preview || original;
  const read=local?verified:visibleFile;
  const href = new URL('files/'+id, link);
  requireThat(href.protocol === 'https:');
  if (preview || f.size > limit(f.ext)) {
    const h = await (local?preflight:read)(root,id,original);
    await h.close();
  }
  if (f.size > limit(f.ext)) return send({id,msg_type:'text',content:{text:text+'\n下载原件（仅本人，'+days+' 天内有效） '+href.href}});
  const h = await read(root,id,f);
  try {
    const image = limit(f.ext) < 10000000;
    const post = !!preview || f.ext === 'mp4' || image;
    let message;
    const content = (_, key) => {
      if (!key) return message;
      const rows = [[{tag:'text',text}], [image ? {tag:'img',image_key:key} : {tag:'media',file_key:key}]];
      if (preview) rows.push([{tag:'a',text:'下载原件 · 仅本人，'+days+' 天内有效',href:href.href}]);
      message = post ? {zh_cn:{title:'',content:rows}} : {file_key:key};
    };
    return await send({id, msg_type:post?'post':'file',content,
      upload:{f,image,stream:pace(h.createReadStream({start:0,autoClose:false}),true)}});
  } finally { await h.close(); }
}
