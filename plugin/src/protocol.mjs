import { safeText } from './privacy.mjs';

// The v2 endpoint accepts a text field on poll/status. A v2 host ignores it.
// A receiver switches to the new features only after an explicit positive reply.
export const protocol = 3;
export const workerVersion = '2.10.0';
export function approvalCapable(worker) {
  if (!worker || worker.protocol!==protocol || worker.mode==='headless') return false;
  const [major,minor]=worker.version.split('.').map(Number);
  return major===2 && minor>=3;
}
export function poolCapable(worker) {
  return approvalCapable(worker) && worker.mode==='host' && Number(worker.version.split('.')[1])>=6;
}
export const settingsVersion = 1;
export const hello = (mode, available) => 'xl3/'+workerVersion+'/'+mode+'/'+(available?'ready':'waiting');
export function capabilities(value) {
  const m = /^xl3\/(\d{1,3}\.\d{1,3}\.\d{1,3})\/(host|local|headless)\/(ready|waiting)$/.exec(value);
  if (!m) return;
  return {protocol, version:m[1], mode:m[2], executorReady:m[3]==='ready'};
}
// A negotiated capability describes local behavior. It never changes the
// owner's access mode or grants a specific request.
export function canReportApprovals(worker) {
  return worker?.protocol===protocol && /^2\.\d+\./.test(worker.version) && Number(worker.version.split('.')[1])>=10;
}
export function receiverApprovals(mode,approvalMode) {
  const policy=mode==='host'?(approvalMode==='strict'?'strict':'tiered'):mode==='local'?'native':'none';
  return {policy,maxPending:mode==='headless'?0:8,maxTotal:null,
    detailsBytes:mode==='host'?98304:mode==='local'?3000:0};
}
export function checkReceiverApprovals(worker,report) {
  if (!canReportApprovals(worker) || !report || typeof report!=='object') throw Error('invalid approval capabilities');
  const expected=receiverApprovals(worker.mode,report.policy);
  if (Object.keys(report).length!==Object.keys(expected).length ||
      !Object.keys(expected).every(k=>report[k]===expected[k])) throw Error('invalid approval capabilities');
  return expected;
}
export function settingsCapable(worker) {
  if (!worker || worker.protocol !== protocol) return false;
  const [major,minor] = worker.version.split('.').map(Number);
  return major === 2 && minor >= 2;
}

// This is the entire wire vocabulary for model preferences. Never serialize an
// upstream provider object, a credential, a path or a free-form error string.
function valid(ok) {
  if (!ok) throw Error('invalid device settings');
}
function fields(value, required, optional=[]) {
  valid(value && typeof value === 'object' && !Array.isArray(value) &&
    required.every(k=>Object.hasOwn(value,k)) &&
    Object.keys(value).every(k=>required.includes(k) || optional.includes(k)));
}
function identifier(v, max) {
  valid(typeof v === 'string' && v.length <= max && /^[A-Za-z0-9][A-Za-z0-9._:+@/-]*$/.test(v) &&
    !v.includes('..') && !v.includes('//') && !v.includes(':/') && !v.endsWith('/') &&
    !(v.includes(':') && v.includes('@')) && !/@[^/]+\.[a-z]{2,}$/i.test(v) && safeText(v));
  return v;
}
function effort(v) {
  valid(typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._+-]{0,31}$/.test(v) && safeText(v));
  return v;
}
const modelId = v => ({provider:identifier(v.provider,64),model:identifier(v.model,150)});
export function validateSelection(input) {
  if (input === null) return null;
  fields(input,['provider','model'],['reasoningEffort']);
  const selection = modelId(input);
  if (Object.hasOwn(input,'reasoningEffort')) selection.reasoningEffort = effort(input.reasoningEffort);
  return selection;
}
export function validateMacSettings(report) {
  fields(report,['version','deviceRevision','values','supported','models','current'],['currentRevision','ack']);
  valid(Buffer.byteLength(JSON.stringify(report)) <= 8192 && report.version === settingsVersion);
  const {deviceRevision,supported,models,ack} = report;
  valid(Number.isSafeInteger(deviceRevision) && deviceRevision >= 0);
  valid(Array.isArray(supported) && (!supported.length || (supported.length === 1 && supported[0] === 'selection')));
  fields(report.values,['selection']);
  const values = {selection:validateSelection(report.values.selection)};
  valid(Array.isArray(models) && models.length <= 64 && Buffer.byteLength(JSON.stringify(models)) <= 6144);
  const ids = new Set();
  const catalog = models.map(m=>{
    fields(m,['provider','model','efforts']);
    const key = modelId(m), id = JSON.stringify(key);
    valid(!ids.has(id) && Array.isArray(m.efforts) && m.efforts.length <= 8 &&
      new Set(m.efforts).size === m.efforts.length);
    ids.add(id);
    return {...key,efforts:m.efforts.map(effort)};
  });
  const current = validateSelection(report.current), currentRevision = report.currentRevision ?? null;
  valid(current === null ? currentRevision === null :
    Number.isSafeInteger(currentRevision) && currentRevision >= 0 && currentRevision <= deviceRevision);
  const clean = {version:settingsVersion,deviceRevision,values,supported:[...supported],models:catalog,current,currentRevision};
  if (Object.hasOwn(report,'ack')) {
    fields(ack,['id','state']);
    valid(typeof ack.id === 'string' && /^[a-f0-9]{32}$/.test(ack.id) &&
      ['applied','rejected','deferred'].includes(ack.state));
    clean.ack = {id:ack.id,state:ack.state};
  }
  return clean;
}
// Reserve time for the result exchange even on an old server.
export function runUntil(expires, now=Date.now()) {
  return expires - Math.min(45000, Math.floor(Math.max(0,expires-now)/5));
}
