import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { requireThat } from '../utils.mjs';
import { save } from './reports.mjs';
import { readPrivateJson } from './standalone.mjs';
import { protocol, settingsVersion, validateMacSettings, validateSelection } from '../protocol.mjs';

const changeId = id => typeof id==='string' && /^[a-f0-9]{32}$/.test(id);
const keys = (obj,names) => obj && typeof obj==='object' && !Array.isArray(obj) &&
  Object.keys(obj).length===names.length && names.every(k=>Object.hasOwn(obj,k));
const same = (a,b) => a.provider===b.provider && a.model===b.model;
const negotiated = reply => reply?.protocol===protocol && reply.settingsVersion===settingsVersion;
const limit = (ms,signal) => AbortSignal.any([AbortSignal.timeout(ms),...(signal ? [signal] : [])]);

// Only expose identifiers. In particular never forward provider names, descriptions,
// custom endpoints, failures, or any of the objects returned by a provider.
function identity({provider,model,reasoningEffort}) {
  const id=validateSelection({provider,model,...(reasoningEffort===undefined ? {} : {reasoningEffort})});
  requireThat(![provider,model].some(v=>/@[^/]+\.[a-z]{2,}$/i.test(v)));
  return id;
}

export function catalog({groups}) {
  const models=[];
  for (const group of groups) {
    for (const item of group.models) {
      if (models.length>=64) return models;
      try {
        const id=identity({provider:group.id,model:item.id});
        if (models.some(m=>same(m,id))) continue;
        const efforts=[];
        for (const {id:reasoningEffort} of item.reasoning?.efforts ?? []) {
          if (efforts.length>=8) break;
          try {
            validateSelection({...id,reasoningEffort});
            if (!efforts.includes(reasoningEffort)) efforts.push(reasoningEffort);
          } catch { /* omit unsupported identifiers */ }
        }
        const model={...id,efforts};
        if (Buffer.byteLength(JSON.stringify([...models,model]))<=6000) models.push(model);
      } catch { /* omit private or unsupported identifiers */ }
    }
  }
  return models;
}

function accepts(models,s) {
  return s===null || models.some(m=>same(m,s) && (!s.reasoningEffort || m.efforts.includes(s.reasoningEffort)));
}

async function read(path) {
  let data;
  try { data=await readPrivateJson(path); }
  catch (err) {
    if (err.code==='ENOENT') return {version:settingsVersion,deviceRevision:0,values:{selection:null}};
    throw err;
  }
  requireThat(keys(data,['version','deviceRevision','values','ack']) &&
    data.deviceRevision>0 && data.ack?.state==='applied');
  const {version,deviceRevision,values,ack}=validateMacSettings({...data,models:[],supported:[],current:null});
  return {version,deviceRevision,values,ack};
}

// The receiver lock serializes writers. A saved selection is tied to one paired
// endpoint and device, and never edits the user's global DSH profile.
export async function macSettings({state,call,client,signal,mode='host'}) {
  requireThat(/^[a-f0-9]{64}$/.test(call.binding));
  const path=join(await realpath(state),'mac-settings-'+call.binding+'.local.json');
  let saved, confirmed, pending, generation=0;
  let healthy=true, refreshAt=0, models=[], observed={current:null};
  const ready=()=>healthy && confirmed===saved;
  function unavailable() {
    // Never silently revert to the default provider on local storage errors.
    healthy=false;
    console.warn('[room] cannot verify local model settings, pausing new work');
  }
  try { saved=await read(path); } catch { unavailable(); }

  async function exchange() {
    const budget=limit(10000,signal);
    const harness=mode==='headless' ? undefined : client();
    const capable=['listModels','selectSessionModel','getSessionModels'].every(k=>typeof harness?.[k]==='function');
    if (capable && Date.now()>=refreshAt) {
      try {
        const discovery=limit(5000,budget);
        const listing=await harness.listModels({signal:discovery});
        discovery.throwIfAborted();
        models=catalog(listing);
        refreshAt=models.length ? Date.now()+60000 : 0;
      } catch { models=[]; }
    }
    const supported=capable && (models.length || saved.values.selection) ? ['selection'] : [];
    async function send(ack) {
      budget.throwIfAborted();
      const reply=await call({protocol,op:'settings',settings:validateMacSettings({
        ...saved,supported,models:capable ? models : [],...observed,...(ack ? {ack} : {})
      })},budget);
      budget.throwIfAborted();
      requireThat(negotiated(reply) && (reply.change===null || changeId(reply.change?.id)));
      return reply.change;
    }
    const change=await send();
    if (!change || saved.ack?.id===change.id)
      return capable || (mode==='headless' && !saved.values.selection);
    const {id,baseRevision,expires,patch}=change;
    let selection;
    try {
      requireThat(supported.length && keys(change,['id','baseRevision','expires','patch']) &&
        keys(patch,['selection']) && Number.isSafeInteger(expires) && expires>Date.now() &&
        baseRevision===saved.deviceRevision && Number.isSafeInteger(baseRevision+1));
      selection=validateSelection(patch.selection);
      requireThat(accepts(models,selection) && JSON.stringify(selection)!==JSON.stringify(saved.values.selection));
    } catch {
      await send({id,state:'rejected'});
      return;
    }
    budget.throwIfAborted();
    // Do not overwrite a local repair or a restored backup behind the listener.
    try { requireThat(JSON.stringify(await read(path))===JSON.stringify(saved)); }
    catch {
      unavailable();
      await send({id,state:'rejected'});
      return;
    }
    budget.throwIfAborted();
    if (expires<=Date.now()) return;
    const next={version:settingsVersion,deviceRevision:baseRevision+1,values:{selection},ack:{id,state:'applied'}};
    try {
      await save(path,next);
      const stored=await read(path);
      requireThat(JSON.stringify(stored)===JSON.stringify(next));
      saved=stored;
    } catch (err) { unavailable(); throw err; }
    // If this reply is lost, the next exchange replays the durable ack, never the mutation.
    const nextChange=await send();
    return !nextChange || nextChange.id===id;
  }

  function sync(reply) {
    // A poll advertises the protocol. Only acceptance of this exact snapshot
    // rules out a missing or rolled-back local file for the same pairing.
    if (!healthy || !negotiated(reply)) { generation++; confirmed=undefined; return; }
    if (!pending) {
      const started=generation;
      pending=exchange().catch(()=>false)
        .then(ok=>{confirmed=ok && started===generation ? saved : undefined})
        .finally(()=>{pending=undefined});
    }
    return pending;
  }

  // Capture the preference before opening a fresh collaboration session. A new
  // preference arriving during an approval or generation cannot modify that session.
  function prepare() {
    if (!ready()) return async()=>false;
    const {deviceRevision,values:{selection}}=confirmed;
    return async (session,active)=>{
      const harness=client();
      const options={signal:limit(12000,active)};
      observed={current:null};
      try {
        let selected;
        if (selection) {
          const result=await harness.selectSessionModel(session,{...selection},options);
          selected=identity(result.selected);
          requireThat(same(selected,selection) && (!selection.reasoningEffort ||
            selected.reasoningEffort===selection.reasoningEffort));
        }
        const result=await harness.getSessionModels(session,options);
        const current=identity(result.current);
        requireThat(result.routable===true && (!selection ||
          (same(current,selected) && current.reasoningEffort===selected.reasoningEffort)));
        options.signal.throwIfAborted();
        observed={current,currentRevision:deviceRevision};
        return true;
      } catch { return false; }
    };
  }
  return {sync,prepare,ready,drain:()=>pending};
}
