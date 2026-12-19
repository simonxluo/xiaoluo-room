// The v2 endpoint accepts a text field on poll/status. A v2 host ignores it.
// A receiver switches to the new features only after an explicit positive reply.
export const protocol = 3;
export const workerVersion = '2.1.0';
export const hello = (mode, available) => 'xl3/'+workerVersion+'/'+mode+'/'+(available?'ready':'waiting');
export function capabilities(value) {
  const m = /^xl3\/(\d{1,3}\.\d{1,3}\.\d{1,3})\/(host|local|headless)\/(ready|waiting)$/.exec(value);
  if (!m) return;
  return {protocol, version:m[1], mode:m[2], executorReady:m[3]==='ready'};
}
// Reserve time for the result exchange even on an old server.
export function runUntil(expires, now=Date.now()) {
  return expires - Math.min(45000, Math.floor(Math.max(0,expires-now)/5));
}
