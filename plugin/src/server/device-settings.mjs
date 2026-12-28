import { hash, requireThat } from '../utils.mjs';
import { protocol, settingsVersion, settingsCapable, validateMacSettings, validateSelection } from '../protocol.mjs';

const key = 'mac-settings-v1';
const ttl = 600000;
const active = change => change?.state === 'pending' || change?.state === 'deferred';
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
const canEdit = (snapshot, worker) => settingsCapable(worker) && worker.mode !== 'headless' &&
  snapshot.supported.includes('selection');
function available(snapshot, {selection}) {
  if (selection === null) return true;
  return snapshot.models.some(m=>m.provider===selection.provider && m.model===selection.model &&
    (!selection.reasoningEffort || m.efforts.includes(selection.reasoningEffort)));
}
function mark(change, state, now) {
  if (change.state !== state) {
    change.state = state;
    change.updated = now;
  }
}

// One bounded snapshot for the currently paired device, separate from all task
// lanes. An offer is never an acknowledgement or evidence of an active session.
export function deviceSettings(q) {
  function read(now) {
    const paired = q.setting('mac'), raw = q.setting(key);
    if (!paired || !raw) return null;
    const record = JSON.parse(raw);
    if (record.binding !== hash(paired)) return null;
    const {change} = record;
    if (active(change) && now >= change.expires) mark(change,'expired',change.expires);
    return record;
  }
  const fresh = (record,worker,now) => settingsCapable(worker) && worker.mode===record.mode &&
    now >= record.reportedAt && now-record.reportedAt < 90000;
  function state(worker) {
    const now = q.now(), record = read(now);
    if (!record) return null;
    return {...record.snapshot, reportedAt:record.reportedAt, fresh:fresh(record,worker,now), change:record.change};
  }
  function configure(data,worker) {
    const {id, step, value, check} = data;
    requireThat(data.op === 'configureMac' && check === true && Number.isSafeInteger(step) &&
      Object.keys(data).every(k=>['id','op','check','step','value'].includes(k)) &&
      typeof id === 'string' && /^[-a-z0-9]{20,64}$/i.test(id) && value &&
      Object.keys(value).length === 1 && Object.hasOwn(value,'selection'));
    const patch = {selection:validateSelection(value.selection)};
    return q.tx(()=>{
      const now = q.now(), record = read(now);
      requireThat(record && fresh(record,worker,now) && canEdit(record.snapshot,worker));
      const request = hash('configure-mac:'+record.binding+':'+id).slice(0,32);
      const {change,snapshot} = record;
      if (change?.id === request) {
        requireThat(step === change.baseRevision && same(change.patch,patch),'settings conflict');
        return '请求已受理，请查看 Mac 回执。';
      }
      requireThat(!active(change) && step === snapshot.deviceRevision && step < Number.MAX_SAFE_INTEGER &&
        available(snapshot,patch) && !same(snapshot.values,patch),'settings conflict');
      record.change = {id:request,baseRevision:step,patch,state:'pending',expires:now+(q.options().selectionMinutes*60000||ttl),updated:now};
      record.offered = false;
      q.set(key,JSON.stringify(record));
      return '已提交，等待 Mac 回读确认。';
    });
  }

  // Only called after the owner binding, device signature and nonce were checked.
  function report(data,worker) {
    requireThat(settingsCapable(worker) && data.protocol === protocol && data.op === 'settings' &&
      Object.keys(data).every(k=>['op','protocol','settings'].includes(k)));
    const {ack,...snapshot} = validateMacSettings(data.settings);
    requireThat(worker.mode !== 'headless' || (!snapshot.supported.length && !snapshot.models.length && !snapshot.current));
    return q.tx(()=>{
      const now = q.now(), record = read(now) || {binding:hash(q.setting('mac')),change:null};
      const {deviceRevision:revision,values} = snapshot, prior = record.snapshot;
      requireThat(!prior || revision > prior.deviceRevision ||
        (revision === prior.deviceRevision && same(values,prior.values)),'stale settings');
      const {change} = record;
      let offer = null;
      if (active(change)) {
        const matching = ack?.id === change.id && record.offered;
        const updated = revision === change.baseRevision+1 && same(values,change.patch);
        if (matching && ack.state === 'applied') {
          requireThat(updated,'unconfirmed settings');
          mark(change,'applied',now);
        } else if (matching && ack.state === 'rejected') {
          mark(change,'rejected',now);
        } else if (revision !== change.baseRevision) {
          // An observed matching value without its signed ACK is insufficient.
          // Wait for that ACK without asking the device to execute again.
          if (!updated) mark(change,'conflict',now);
        } else if (!canEdit(snapshot,worker) || (matching && ack.state === 'deferred')) {
          mark(change,'deferred',now);
        } else if (!available(snapshot,change.patch)) {
          // A failed catalog refresh can still allow resetting an override.
          // An empty list is not evidence that a requested model was removed.
          mark(change,snapshot.models.length ? 'conflict' : 'deferred',now);
        } else {
          const {id,baseRevision,expires,patch} = change;
          offer = {id,baseRevision,expires,patch};
          record.offered = true;
        }
      } else if (change?.state === 'applied' && !same(change.patch,values)) {
        mark(change,'conflict',now);
      }
      q.set(key,JSON.stringify({...record,mode:worker.mode,snapshot,reportedAt:now}));
      return {protocol,settingsVersion,change:offer};
    });
  }
  return {state,configure,report,clear:()=>q.unset(key)};
}
