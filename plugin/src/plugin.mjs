// Native DSH Cordis plugin. Runs inside the existing Mac Host without a second server.
import { dirname, resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readFile, writeFile } from 'node:fs/promises';
import { workerVersion } from './protocol.mjs';
import {registerMacFacts} from './facts-tool.mjs';
import { listen,privateKey,transport } from './mac.mjs';

// A single, local receipt for a pending upgrade. Never interpret a command
// or a filename from the network. With no installation in progress, no writes.
export async function readiness(state) {
  const marker=join(state,'desktop-upgrade.pending');
  const nonce=await readFile(marker,'utf8').catch(()=>null);
  if (!/^[a-f0-9]{32}$/.test(nonce||'')) return;
  let sent=false;
  return async()=>{
    if (sent) return;
    try {
      await writeFile(join(state,'desktop-ready-'+nonce),workerVersion,{flag:'wx',mode:0o600,flush:true});
      sent=true;
    } catch { /* A missing receipt is handled by the installer. */ }
  };
}

export const name = 'xiaoluo-room';
export const inject = ['connection','credentials','typertGateway'];
export async function apply(ctx, config) {
  const adapter = resolve(dirname(config.client),'../../../plugin-src/host/harness-connection.mjs');
  const {harnessConnection} = await import(pathToFileURL(adapter));
  const connection = harnessConnection(ctx);
  const onReady = await readiness(config.state);
  const abort = new AbortController();
  ctx.inject?.(['tools'],child=>{
    let rpc;
    registerMacFacts(child,async (packet,signal)=>{
      rpc??=transport(config.endpoint,await privateKey(config.state),abort.signal);
      return rpc(packet,signal);
    });
  });
  ctx.effect(()=>{
    const stopped=listen(config,abort.signal,connection,onReady).catch(()=>{
      if (!abort.signal.aborted) console.warn('[room] listener stopped; check local profile and duplicate receivers');
    });
    return async()=>{ abort.abort(); await stopped; };
  }, 'xiaoluo-room: stop receiver');
}
