import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { requireThat } from './queue.mjs';

export const limit = ext => ['jpg','png','webp','gif'].includes(ext) ? 9_900_000 : 29_900_000;
export const extensions = ['jpg','png','webp','gif','mp4','mov','m4v','mkv','webm','wav','mp3','zip','pdf'];
export function validate(a) {
  requireThat(a && typeof a === 'object' && Object.keys(a).every(k=>['original','preview'].includes(k)));
  for (const f of [a.original, ...(a.preview ? [a.preview] : [])]) {
    requireThat(f && Object.keys(f).every(k=>['sha','ext','size','duration'].includes(k)));
    requireThat(f && extensions.includes(f.ext) && Number.isSafeInteger(f.size) && f.size > 0 &&
      f.size <= 20 * 1024 ** 3 && typeof f.sha === 'string' && /^[a-f0-9]{64}$/.test(f.sha));
    requireThat(f.duration === undefined || (Number.isSafeInteger(f.duration) && f.duration > 0 && f.duration < 2147483647));
  }
  if (a.preview) requireThat(['mp4','jpg'].includes(a.preview.ext) && a.preview.size <= limit(a.preview.ext));
  return a;
}
export const name = (id,f) => {
  requireThat(/^[a-f0-9]{32}$/.test(id));
  validate({original:f});
  return id + '-' + f.sha + '.' + f.ext;
};
export async function digest(stream) {
  const h = createHash('sha256');
  for await (const part of stream) h.update(part);
  return h.digest('hex');
}
// The mount and its parent must be managed by the operator. Files are flat, never user paths.
export async function verified(root, id, f) {
  requireThat(await realpath(root) === resolve(root));
  const dir = await open(root, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
  let h;
  try {
    // On Linux pin the directory descriptor rather than walking a mutable path twice.
    const base = process.platform === 'linux' ? '/proc/self/fd/' + dir.fd : root;
    requireThat(await realpath(base) === resolve(root));
    h = await open(join(base, name(id,f)), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } finally { await dir.close(); }
  try {
    const st = await h.stat();
    requireThat(st.isFile() && st.size === f.size && st.nlink === 1);
    requireThat(await digest(h.createReadStream({ autoClose:false, start:0 })) === f.sha, 'checksum mismatch');
    return h;
  } catch (err) { await h.close(); throw err; }
}
export async function download(root, job, res, method = 'GET', days=7) {
  requireThat(job?.state === 'done' && job.result && job.updated > Date.now() - days * 86400000);
  const f = validate(JSON.parse(job.result).artifact).original;
  const h = await verified(root, job.id, f);
  try {
    res.writeHead(200, {
      'Cache-Control':'private, no-store', 'X-Content-Type-Options':'nosniff',
      'Content-Type':'application/octet-stream', 'Content-Length': f.size,
      'Content-Disposition':'attachment; filename="xiaoluo-' + job.id.slice(0,8) + '.' + f.ext + '"',
      'X-Accel-Buffering':'no'
    });
    if (method === 'HEAD') res.end();
    else await pipeline(h.createReadStream({start:0,autoClose:false}), res);
  } finally { await h.close(); }
}
