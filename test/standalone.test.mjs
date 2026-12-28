import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {chmodSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,
  statSync,symlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {prepare,plist} from '../scripts/mac-worker.mjs';
import {readWorkerConfig,standalone} from '../src/worker/standalone.mjs';

// Real process pipes, synthetic CLI. No real user files, model, login service or network.
async function fixture(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(),'worker & cli-')));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const bin = join(base,'dsh');
  writeFileSync(bin, [
    '#!/usr/bin/env node',
    'const fs = require("node:fs");',
    'const args = process.argv.slice(2);',
    'if (args.at(-1) === "--help") {',
    '  fs.appendFileSync("checks","1");',
    '  console.log("--permission-mode --approval-policy --json"); process.exit(0);',
    '}',
    'const input = fs.readFileSync(0,"utf8");',
    'const goal = JSON.parse(input.split("\\n").at(-1)).goal;',
    'const sessionId = "unique";',
    'const emit = obj => console.log(JSON.stringify(obj));',
    'fs.writeFileSync("run.json",JSON.stringify({input,args,env:process.env,cwd:process.cwd()}));',
    'emit({type:"session",sessionId,cwd:process.cwd()});',
    'emit({type:"thinking",text:"do not leak"}); console.error("do not leak");',
    'if (goal.includes("hang")) setInterval(()=>{},1000);',
    'else if (goal.includes("malformed")) console.log("do not leak");',
    'else if (goal.includes("huge")) console.log("x".repeat(300000));',
    'else if (!goal.includes("missing")) {',
    '  const reason = {kind:goal.includes("fail") ? "error" : "completed"};',
    '  const text = JSON.stringify({op:"finish",text:"完成",filename:"frame.jpg"});',
    '  emit({type:"final",sessionId:goal.includes("wrong")?"other":sessionId,reason,text});',
    '  if (goal.includes("nonzero")) process.exitCode = 1;',
    '}'
  ].join('\n'),{mode:0o700});
  const state = join(base,'state');
  mkdirSync(state,{mode:0o700});
  writeFileSync(join(state,'device.pem'),'placeholder',{mode:0o600});
  const file = join(state,'room.patch.yml');
  const original = {state,endpoint:'https://console.example.org/xiaoluo/',workspace:join(base,'old'),
    root:join(base,'media'),client:'/ignored',output:'/ignored'};
  const patch = JSON.stringify([{insert:[{id:'xiaoluo-room',name:'/never/import',config:original}]}]);
  writeFileSync(file,patch,{mode:0o600});
  const path = await prepare(file,bin);
  const config = await readWorkerConfig(path);
  writeFileSync(join(config.dshHome,'.env'),'PLACEHOLDER=true',{mode:0o600});
  let step = 0;
  function next(goal = 'once') {
    const id = 'a'.repeat(32);
    const job = {target:'mac',id,step:++step,goal,expires:Date.now()+30000};
    const out = join(config.output,id+'-'+step);
    mkdirSync(out,{mode:0o700});
    return [job,out];
  }
  return {bin,state,path,file,patch,original,config,worker:standalone(config),next};
}

test('prepare preserves pairing and old config, does not replace files or inherit the old runner',async t=>{
  const {path,file,bin,patch,config,original,state} = await fixture(t);
  assert.equal(config.runner,'headless');
  for (const key of ['state','root','endpoint','workspace']) assert.equal(config[key],original[key]);
  assert.equal(config.client,undefined);
  assert.equal(readFileSync(join(state,'device.pem'),'utf8'),'placeholder');
  assert.equal(readFileSync(file,'utf8'),patch);
  assert.equal(statSync(path).mode & 0o777,0o600);
  await assert.rejects(prepare(file,bin));
  const xml = plist(path);
  assert.match(xml,/&amp;/);
  assert.ok(xml.includes('listen') && !xml.includes('placeholder') && !xml.includes(config.endpoint));
  if (process.platform === 'darwin') execFileSync('/usr/bin/plutil',['-lint','-'],{input:xml});
  chmodSync(path,0o644);
  await assert.rejects(readWorkerConfig(path));
  const link = join(state,'link');
  symlinkSync(file,link);
  await assert.rejects(prepare(link,bin));
});

test('legacy direct config migrates without importing client paths or weakening HTTPS',async t=>{
  const {state,bin,original} = await fixture(t);
  const other = join(state,'legacy');
  mkdirSync(other,{mode:0o700});
  writeFileSync(join(other,'device.pem'),'placeholder',{mode:0o600});
  const file = join(other,'config.json');
  const save = endpoint=>writeFileSync(file,JSON.stringify({...original,state:other,endpoint}),{mode:0o600});
  save('http://console.example.org/');
  await assert.rejects(prepare(file,bin));
  save(original.endpoint);
  const config = await readWorkerConfig(await prepare(file,bin));
  assert.equal(config.state,other);
  assert.equal(config.client,undefined);
  assert.equal(await standalone(config).check(),false);
  writeFileSync(join(config.dshHome,'.env'),'PLACEHOLDER=true',{mode:0o600});
  writeFileSync(bin,'#!/bin/sh\necho "--json"\n');
  assert.equal(await standalone(config).check(),false);
});

test('preflight is cached, passes task solely via stdin and accepts only a final answer',async t=>{
  const {worker,next,config} = await fixture(t);
  assert.equal(await worker.check(),true);
  const [job,out] = next('hello --add-dir / --session-id other');
  assert.deepEqual(await worker.ask(job,out),{op:'finish',filename:'frame.jpg',text:'完成'});
  const record = JSON.parse(readFileSync(join(out,'run.json'),'utf8'));
  assert.equal(record.cwd,out);
  assert.ok(record.input.includes(job.goal));
  assert.equal(record.env.DSH_HOME,config.dshHome);
  assert.deepEqual(Object.keys(record.env).filter(k=>k!=='__CF_USER_TEXT_ENCODING').sort(),['DSH_HOME','HOME','LANG','PATH']);
  assert.deepEqual(record.args,['--profile','headless','--permission-mode','workspace-write',
    '--approval-policy','never','--json','-']);
  assert.equal(readFileSync(join(config.dshHome,'checks'),'utf8'),'1');
  await assert.rejects(worker.ask(job,out),/empty/);
});

test('preflight and execution reject unsafe directories, disabled CLI and aborted tasks',async t=>{
  const {worker,next,config,bin} = await fixture(t);
  assert.equal(await worker.check(AbortSignal.abort()),false);
  const [job,out] = next();
  await assert.rejects(worker.ask(job,config.state));
  await assert.rejects(worker.ask({...job,expires:0},out));
  await assert.rejects(worker.ask(job,out,AbortSignal.abort()));
  writeFileSync(join(out,'.env'),'unsafe');
  await assert.rejects(worker.ask(job,out),/empty/);
  for (const dshBin of ['dsh','/Volumes/shared/untrusted']) {
    assert.equal(await standalone({...config,dshBin}).check(),false);
  }
  chmodSync(bin,0o777);
  assert.equal(await worker.check(),false);
  chmodSync(bin,0o700);
  chmodSync(join(config.dshHome,'.env'),0o644);
  assert.equal(await worker.check(),false);
});

test('misleading exit states, partial streams and cancellation never produce a result',async t=>{
  const {worker,next} = await fixture(t);
  assert.equal(await worker.check(),true);
  for (const goal of ['wrong','fail','nonzero','malformed','missing','huge']) {
    await assert.rejects(worker.ask(...next(goal)),/^Error: headless execution unconfirmed$/);
  }
  await assert.rejects(worker.ask(...next('hang'),AbortSignal.timeout(300)),/unconfirmed/);
});
