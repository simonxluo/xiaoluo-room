// Native DSH Cordis plugin. Runs inside the existing Mac Host without a second server.
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { listen } from './mac.mjs';

export const name = 'xiaoluo-room';
export const inject = ['connection','credentials','typertGateway'];
export async function apply(ctx, config) {
  const adapter = resolve(dirname(config.client),'../../../plugin-src/host/harness-connection.mjs');
  const {harnessConnection} = await import(pathToFileURL(adapter));
  const connection = harnessConnection(ctx);
  const abort = new AbortController();
  ctx.effect(()=>{
    const stopped=listen(config,abort.signal,connection).catch(()=>{
      if (!abort.signal.aborted) console.warn('[room] listener stopped; check local profile and duplicate receivers');
    });
    return async()=>{ abort.abort(); await stopped; };
  }, 'xiaoluo-room: stop receiver');
}
