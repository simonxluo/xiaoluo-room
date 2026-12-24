import { createPublicKey, randomUUID, sign, verify } from 'node:crypto';
import { requireThat } from './utils.mjs';

export function publicKey(key) {
  requireThat(typeof key === 'string' && /^[A-Za-z0-9_-]{59}$/.test(key));
  const pub = createPublicKey({format:'der',type:'spki',key:Buffer.from(key,'base64url')});
  requireThat(pub.asymmetricKeyType === 'ed25519' && pub.export({format:'der',type:'spki'}).toString('base64url') === key);
  return pub;
}
const signed = (time, nonce, body) => Buffer.from('xiaoluo-room-v2:mac:'+time+':'+nonce+':'+body);
export function envelope(key, data, time = Date.now()) {
  const nonce = randomUUID(), body = JSON.stringify(data);
  const sig = sign(null,signed(time,nonce,body),key).toString('base64url');
  return JSON.stringify({ time,nonce,body,sig });
}
export function authenticate(q, raw) {
  const key = publicKey(q.setting('mac'));
  const {time,nonce,body,sig} = JSON.parse(raw);
  const now = q.now();
  requireThat(Number.isSafeInteger(time) && Math.abs(now-time)<60000 && /^[a-f0-9-]{36}$/.test(nonce));
  requireThat(typeof body === 'string' && typeof sig === 'string' && sig.length===86);
  requireThat(verify(null,signed(time,nonce,body),key,Buffer.from(sig,'base64url')));
  requireThat(q.run('INSERT OR IGNORE INTO nonces VALUES(?,?)',nonce,now+120000) === 1);
  return JSON.parse(body);
}
