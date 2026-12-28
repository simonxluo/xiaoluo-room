// Local operator only. Does not start, stop or edit Desktop or old listeners.
import {execFileSync} from 'node:child_process';
import {lstat, mkdir, readFile, readdir, realpath, unlink, writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname, isAbsolute, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {requireThat} from '../src/utils.mjs';
import {local,privateEntry,readPrivateJson,readWorkerConfig,standalone,validate,workerPath} from '../src/worker/standalone.mjs';

const label = 'io.github.simonxluo.xiaoluo-worker';
const entry = fileURLToPath(new URL('../src/mac.mjs',import.meta.url));

export async function prepare(source,bin) {
  const data = await readPrivateJson(source);
  const old = Array.isArray(data) ? data.flatMap(item=>item.insert || [])
    .find(item=>item.id === 'xiaoluo-room')?.config : data;
  requireThat(old && isAbsolute(bin) && old.runner === undefined);
  const {state,workspace,root,endpoint} = old;
  await privateEntry(state,true);
  await privateEntry(join(state,'device.pem'));
  const config = {runner:'headless',state,workspace,root,endpoint,
    dshBin:await realpath(bin),dshHome:join(state,'worker-home'),output:join(state,'worker-exports')};
  validate(config);
  for (const dir of [config.dshHome,config.output]) {
    await mkdir(dir,{recursive:true,mode:0o700});
    await privateEntry(dir,true);
  }
  const path = join(state,'worker.local.json');
  await writeFile(path,JSON.stringify(config,null,2)+'\n',{flag:'wx',mode:0o600,flush:true});
  return path;
}

export function plist(config) {
  const string = value=>'<string>'+value.replaceAll('&','&amp;').replaceAll('<','&lt;')
    .replaceAll('>','&gt;')+'</string>';
  const args = [local(process.execPath),local(entry),'listen',local(config)];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0"><dict>',
    '<key>Label</key>'+string(label),
    '<key>ProgramArguments</key><array>'+args.map(string).join('')+'</array>',
    '<key>EnvironmentVariables</key><dict><key>PATH</key>'+string(workerPath())+'</dict>',
    '<key>ThrottleInterval</key><integer>30</integer>',
    '<key>KeepAlive</key><true/>',
    '<key>Umask</key><integer>63</integer>',
    '</dict></plist>\n'
  ].join('\n');
}

async function changeAgent(action,path,config,confirm) {
  requireThat(process.platform === 'darwin' && process.getuid() !== 0 && confirm === '--idle');
  requireThat(!(await readdir(config.state)).some(f=>/^(?:pending-)?[a-f0-9]{32}-\d+\.json$/.test(f)),
    'unreconciled job journal');
  const domain = 'gui/'+process.getuid();
  const dir = join(homedir(),'Library','LaunchAgents');
  await mkdir(dir,{recursive:true,mode:0o700});
  const st = await lstat(dir);
  requireThat(st.isDirectory() && st.uid === process.getuid() && !(st.mode & 0o022) &&
    await realpath(dir) === dir);
  const file = join(dir,label+'.plist');
  const contents = plist(path);
  const run = (bin,...args)=>execFileSync(bin,args,{timeout:15000,stdio:'ignore'});
  if (action === 'uninstall') {
    await privateEntry(file);
    requireThat(await readFile(file,'utf8') === contents);
    run('/bin/launchctl','bootout',domain,file);
    await unlink(file);
    return;
  }
  // Pin the exact installed code and interpreter. Never replace an existing plist.
  requireThat(entry.startsWith(homedir()+'/') && await realpath(entry) === entry);
  for (const target of [entry,dirname(entry),dirname(dirname(entry))]) {
    const stat = await lstat(target);
    requireThat(stat.uid === process.getuid() && !(stat.mode & 0o022));
  }
  await writeFile(file,contents,{flag:'wx',mode:0o600,flush:true});
  try {
    run('/usr/bin/plutil','-lint',file);
    run('/bin/launchctl','bootstrap',domain,file);
  } catch (e) {
    await unlink(file);
    throw e;
  }
}

async function main([action,path,arg]) {
  process.umask(0o077);
  requireThat(['prepare','check','install','uninstall'].includes(action));
  if (action === 'prepare') {
    const output = await prepare(path,arg);
    console.log('Created '+output+'. Configure worker-home/.env locally before check. Nothing started.');
    return;
  }
  const config = await readWorkerConfig(path);
  if (action !== 'uninstall') {
    await privateEntry(join(config.state,'device.pem'));
    requireThat(await standalone(config).check());
  }
  if (action === 'check') {
    console.log('Local permissions and CLI flags verified. No model, queue or file transport tested.');
    return;
  }
  await changeAgent(action,path,config,arg);
  console.log(action === 'install' ? 'LaunchAgent registered. Verify signed heartbeat and a test job.' :
    'LaunchAgent removed. Pairing, profiles and exports retained.');
}
if (import.meta.main) main(process.argv.slice(2)).catch(()=>{
  console.error('Worker operation refused. Check MAC-WORKER.md, local paths, permissions, CLI and idle state.');
  process.exitCode = 1;
});
