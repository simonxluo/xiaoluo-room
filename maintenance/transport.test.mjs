import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {Readable,Writable} from 'node:stream';
import https from 'node:https';
import {cos} from './cos.mjs';

test('native COS adapter signs each operation once and follows no redirect',async t=>{
  const requests=[];
  const bytes=Buffer.from('synthetic fixture');
  const md5=createHash('md5').update(bytes).digest();
  let status=200;
  t.mock.method(https,'request',(opts,done)=>{
    requests.push(opts);
    const payload=[];
    const req=new Writable({write(b,_,next){payload.push(b);next();},final(next){
      if(opts.method==='PUT')assert.deepEqual(Buffer.concat(payload),bytes);
      const range=opts.headers.range;
      const response=Readable.from(range?[bytes.subarray(0,3)]:[]);
      response.statusCode=range?206:status;
      response.headers={'content-length':String(bytes.length),etag:'"'+md5.toString('hex')+'"','x-cos-version-id':'v1'};
      done(response);next();
    }});
    req.setTimeout=()=>{};
    return req;
  });
  const client=cos({Bucket:'fixture-1234567890',Region:'ap-shanghai',SecretId:'fixture',SecretKey:'fixture'});
  const key='room-archive/v1/'+'a'.repeat(36)+'.tar';
  await client.put(key,Readable.from([bytes]),bytes.length,md5.toString('base64'));
  assert.equal(requests[0].headers['content-md5'],md5.toString('base64'));
  assert.equal((await client.inspect(key,bytes.length,md5.toString('base64'))).version,'v1');
  const range=await client.read(key,0,3);
  assert.deepEqual(Buffer.concat(await Array.fromAsync(range)),bytes.subarray(0,3));
  status=307;
  await assert.rejects(client.put(key,Readable.from([bytes]),bytes.length,md5.toString('base64')),/307/);
  status=404;assert.equal(await client.inspect(key),null);
  assert.deepEqual(requests.map(r=>r.method),['PUT','HEAD','GET','PUT','HEAD']);
  for(const request of requests)assert.ok(request.headers.authorization?.includes('q-sign-'));
});
