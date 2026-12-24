import { access, readFile, realpath, writeFile, mkdir } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { init } from './mac.mjs';
import { requireThat } from './utils.mjs';

export async function setup({ endpoint, root, workspace, im, state }) {
  const url = new URL(endpoint);
  requireThat(url.protocol === 'https:' && url.pathname.endsWith('/') && !url.search && !url.hash &&
    !url.username && !url.password, 'use the HTTPS panel URL with trailing slash');
  const share = await realpath(root), work = await realpath(workspace);
  await access(share,6);
  const local = resolve(state);
  await mkdir(local,{recursive:true,mode:0o700});
  const rel = relative(share,await realpath(local));
  requireThat(rel === '..' || rel.startsWith('../') || isAbsolute(rel),'private key directory must be local');
  const client = join(await realpath(im),'src/channels/shared/harness-client.mjs');
  const adapter = join(await realpath(im),'plugin-src/host/harness-connection.mjs');
  const pkg = JSON.parse(await readFile(join(im,'package.json'),'utf8'));
  requireThat(pkg.name === '@xmanrui/dsh-im' && /^5\.14\./.test(pkg.version),'expected dsh-im 5.14.x');
  requireThat(typeof (await import(pathToFileURL(client))).HarnessClient === 'function');
  requireThat(typeof (await import(pathToFileURL(adapter))).harnessConnection === 'function');
  const identity = await init(local);
  const config = {state:local,root:share,workspace:work,endpoint:url.href,client,output:join(work,'room-exports')};
  const overlay = join(local,'room.patch.yml');
  // JSON is valid YAML. A separate overlay keeps the existing profile untouched.
  const data = JSON.stringify([{insert:[{id:'xiaoluo-room',name:fileURLToPath(new URL('./plugin.mjs',import.meta.url)),config}]}],null,2);
  try { await writeFile(overlay,data+'\n',{flag:'wx',mode:0o600}); }
  catch(err) {
    if (err.code !== 'EEXIST' || (await readFile(overlay,'utf8')).trim() !== data) throw err;
  }
  return {...identity,overlay};
}
if (import.meta.main) {
  const [endpoint,root,workspace=process.cwd(),im=join(process.env.DSH_HOME||join(homedir(),'.dsh'),'profiles/web/node_modules/@xmanrui/dsh-im')] = process.argv.slice(2);
  requireThat(endpoint && root,'usage: node src/setup-mac.mjs HTTPS_PANEL/ SHARED_MEDIA [WORKSPACE] [DSH_IM_DIR]');
  const state = join(homedir(),'Library','Application Support','XiaoluoRoom');
  const result = await setup({endpoint,root,workspace,im,state});
  console.log('配对公钥',result.publicKey,'\n指纹',result.fingerprint,'\n在原 DSH 启动命令的 profile 参数后添加 --patch',JSON.stringify(result.overlay));
  for (const bin of ['ffmpeg','ffprobe']) {
    try { execFileSync(bin,['-version'],{stdio:'ignore',timeout:5000}); }
    catch { console.warn('当前 PATH 里缺少',bin,'，请在处理视频前补齐。'); }
  }
}
