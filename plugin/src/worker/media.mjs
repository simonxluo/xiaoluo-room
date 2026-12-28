import { createReadStream, createWriteStream, constants } from 'node:fs';
import { open, realpath, rename, unlink, mkdtemp, rm } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { digest, extensions, limit, name, validate } from '../files.mjs';
import { requireThat } from '../utils.mjs';

const exec = promisify(execFile);
const movie = ext => ['mp4','m4v','mov','mkv','webm'].includes(ext);
const videoProtocol = ['-protocol_whitelist','file','-format_whitelist','mov,matroska,webm'];
async function publish(input, root, id, ext, signal) {
  requireThat(extensions.includes(ext) && await realpath(root) === resolve(root));
  const file = await open(input, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const temp = join(root, '.' + randomUUID() + '.part');
  try {
    const stat = await file.stat();
    requireThat(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= 20 * 1024 ** 3);
    await pipeline(file.createReadStream({autoClose:false}), createWriteStream(temp,{flags:'wx',mode:0o600}), {signal});
    const sha = await digest(createReadStream(temp,{signal}));
    const f = {ext,sha,size:stat.size};
    if (movie(ext)) {
      const {stdout} = await exec('ffprobe',['-v','error',...videoProtocol,'-show_entries','format=duration',
        '-of','default=nw=1:nk=1',temp],{timeout:30000,signal});
      f.duration = Math.round(Number(stdout.trim()) * 1000);
      requireThat(f.duration > 0);
    }
    await rename(temp, join(root,name(id,f)));
    return f;
  } finally {
    await file.close();
    await unlink(temp).catch(()=>{});
  }
}
// Only files produced inside this task's output directory can be published.
export async function prepare({ out, filename, root, id, signal, media={} }) {
  requireThat(typeof filename === 'string' && /^[^/\\.\0][^/\\\0]{0,159}$/u.test(filename));
  requireThat(await realpath(out) === resolve(out));
  let ext = extname(filename).slice(1).toLowerCase();
  if (ext === 'jpeg') ext = 'jpg';
  const original = await publish(join(out,filename), root, id, ext, signal);
  if (original.size <= limit(ext) && (!movie(ext) || ext === 'mp4')) return { original };
  if (!movie(ext) && limit(ext) > 10_000_000) return { original };
  const dir = await mkdtemp(join(tmpdir(),'room-'));
  const kind = movie(ext) ? 'mp4' : 'jpg', preview = join(dir,'preview.'+kind);
  try {
    const source = join(root,name(id,original));
    const args = movie(ext)
      ? [...videoProtocol,'-i', source,'-t',String(media.previewSeconds??60),'-vf',"scale='min("+ (media.previewWidth??1280) +",iw)':-2,pad=ceil(iw/2)*2:ceil(ih/2)*2",
        '-map','0:v:0','-map','0:a:0?','-c:v','libx264','-pix_fmt','yuv420p','-preset','veryfast',
        '-threads',String(media.previewThreads??2),'-b:v','2200k','-maxrate','2700k','-bufsize','3500k','-c:a','aac','-b:a','96k','-movflags','+faststart']
      : ['-protocol_whitelist','file','-format_whitelist','png_pipe,jpeg_pipe,webp_pipe,gif','-i',source,
        '-vf',"scale='min(1920,iw)':-2",'-frames:v','1','-q:v','3'];
    await exec('ffmpeg',['-nostdin','-v','error',...args,'-map_metadata','-1',preview],{timeout:300000,signal});
    return validate({original,preview:await publish(preview,root,id,kind,signal)});
  } finally { await rm(dir,{recursive:true,force:true}); }
}
