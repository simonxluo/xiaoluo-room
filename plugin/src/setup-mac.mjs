import { access, readFile, realpath, writeFile, mkdir } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute } from 'node:path';
import {env} from './env.mjs';
import {imClientPath,loadHarnessClient} from './execution/im-adapter.mjs';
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
  const client = await imClientPath(im);
  const adapter = join(await realpath(im),'plugin-src/host/harness-connection.mjs');
  await loadHarnessClient(client);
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
  const [endpoint,root,workspace=process.cwd(),im=join(env.paths.dshHome,'profiles/web/node_modules/@xmanrui/dsh-im')] = process.argv.slice(2);
  requireThat(endpoint && root,'usage: node src/setup-mac.mjs HTTPS_PANEL/ SHARED_MEDIA [WORKSPACE] [DSH_IM_DIR]');
  const state = env.paths.state;
  const result = await setup({endpoint,root,workspace,im,state});
  console.log('配对公钥',result.publicKey,'\n指纹',result.fingerprint,'\nDesktop 组合插件请选择 Mac 执行模式，无需 --patch。仅旧版 Web 启动方式在 profile 参数后添加 --patch',JSON.stringify(result.overlay));
  for (const bin of ['ffmpeg','ffprobe']) {
    try { execFileSync(bin,['-version'],{stdio:'ignore',timeout:5000}); }
    catch { console.warn('当前 PATH 里缺少',bin,'，请在处理视频前补齐。'); }
  }
}
