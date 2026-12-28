import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,realpath,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {imClientPath,loadHarnessClient} from '../src/execution/im-adapter.mjs';
import {setup} from '../src/setup-mac.mjs';
import {receiverConfig} from '../plugin/runtime.js';

async function fixture(t,version,name='@xmanrui/dsh-im') {
  const base=await realpath(await mkdtemp(join(tmpdir(),'room-im-')));
  t.after(()=>rm(base,{recursive:true,force:true}));
  const im=join(base,'node_modules','@xmanrui','dsh-im');
  const state=join(base,'private'),root=join(base,'media'),workspace=join(base,'tasks');
  for (const dir of [root,workspace,join(im,'src/channels/shared'),join(im,'plugin-src/host')])
    await mkdir(dir,{recursive:true,mode:0o700});
  const client=join(im,'src/channels/shared/harness-client.mjs');
  const adapter=join(im,'plugin-src/host/harness-connection.mjs');
  await writeFile(join(im,'package.json'),JSON.stringify({name,version}));
  const configure=()=>setup({endpoint:'https://example.invalid/room/',root,workspace,im,state});
  return {im,base,state,client,adapter,configure};
}

for (const version of ['5.14.1','5.16.1']) {
  test('setup and market receiver use the same locally installed IM '+version,async t=>{
    const {client,adapter,state,base,configure}=await fixture(t,version);
    await writeFile(client,'export class HarnessClient { ensureRunning(){} createSession(){} ask(){} }');
    await writeFile(adapter,'export function harnessConnection(){}');
    await configure();
    const cfg=await receiverConfig(state,base);
    assert.equal(cfg.client,client);
    assert.equal(typeof await loadHarnessClient(cfg.client),'function');
  });
}

test('unknown package identities and unverified IM series are not loaded',async t=>{
  for(const [version,name] of [['5.14.1','other'],['5.15.0'],['5.16.1-beta'],['5.160.1'],['6.0.0'],[null]]){
    const {im}=await fixture(t,version,name);
    await assert.rejects(imClientPath(im),/Requires @xmanrui\/dsh-im/);
  }
});

test('an incomplete IM client or connection adapter does not pass setup',async t=>{
  const bad=await fixture(t,'5.16.1');
  await writeFile(bad.client,'export class HarnessClient { ensureRunning(){} }');
  await assert.rejects(bad.configure(),/Incompatible dsh-im HarnessClient/);
  const second=await fixture(t,'5.14.0');
  await writeFile(second.client,'export class HarnessClient { ensureRunning(){} createSession(){} ask(){} }');
  await writeFile(second.adapter,'export const harnessConnection = null');
  await assert.rejects(second.configure());
});
