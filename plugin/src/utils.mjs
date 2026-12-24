import { createHash } from 'node:crypto';

export const hash = x => createHash('sha256').update(x).digest('hex');
export function requireThat(ok, reason = 'invalid request') {
  if (!ok) throw new Error(reason);
}
