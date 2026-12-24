import https from 'node:https';
import {pipeline} from 'node:stream/promises';
import {createHash} from 'node:crypto';
import COS from 'cos-nodejs-sdk-v5';
import {requireThat} from '../src/queue.mjs';

export function cos({Bucket,Region,SecretId,SecretKey,SecurityToken}){
  requireThat(/^[a-z0-9-]+-\d+$/.test(Bucket) && /^[a-z]+-[a-z0-9-]+$/.test(Region) && SecretId && SecretKey);
  const host=Bucket+'.cos.'+Region+'.myqcloud.com';
  // SDK signing only. Exactly one native request, without redirects or automatic multipart.
  async function request(Method,Key,headers={},body){
    requireThat(/^room-archive\/v1\/[a-f0-9-]{36}\.tar$/.test(Key));
    const Headers={host,...headers};
    if(SecurityToken)Headers['x-cos-security-token']=SecurityToken;
    const authorization=COS.getAuthorization({SecretId,SecretKey,Method,Key,Headers,Expires:3600});
    let upload;
    const res=await new Promise((resolve,reject)=>{
      const req=https.request({hostname:host,path:'/'+Key,method:Method,headers:{...Headers,authorization},
        signal:AbortSignal.timeout(55*60000)},resolve);
      req.once('error',reject);
      req.setTimeout(90000,()=>req.destroy(Error('COS stalled')));
      if(body){upload=pipeline(body,req);upload.catch(reject);}
      else req.end();
    });
    if(res.statusCode===404 && Method==='HEAD'){res.resume();return null;}
    if(res.statusCode!==(headers.range?206:200)){res.resume();throw Error('COS HTTP '+res.statusCode);}
    if(upload)await upload;
    return res;
  }
  return {
    async put(key,body,length,digest){
      const res=await request('PUT',key,{'content-length':String(length),'content-md5':digest},body);
      for await(const _ of res){} // finish response before verification
    },
    async inspect(key,length,digest){
      const head=await request('HEAD',key);
      if(!head)return null;
      head.resume();
      requireThat(Number(head.headers['content-length'])===length,'archive size mismatch');
      const etag=head.headers.etag?.replaceAll('"','');
      if(etag!==Buffer.from(digest,'base64').toString('hex')){
        const h=createHash('md5');
        for await(const b of await request('GET',key))h.update(b);
        requireThat(h.digest('base64')===digest,'archive checksum mismatch');
      }
      return {verified:true,version:head.headers['x-cos-version-id']};
    },
    read:(key,start,bytes)=>request('GET',key,{range:'bytes='+start+'-'+(start+bytes-1)})
  };
}
