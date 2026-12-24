// Load in the DSH host only. Do not pass this flag through NODE_OPTIONS to children.
import { readFile } from 'node:fs/promises';
import {takeListenerConfig} from './env.mjs';
const path=takeListenerConfig();
if(path){
  setImmediate(async () => {
    try {
      const { listen } = await import('./mac.mjs');
      await listen(JSON.parse(await readFile(path,'utf8')));
    } catch { console.warn('[room] could not start Mac listener'); }
  });
}
