import {posix} from 'node:path';
import {hash} from '../utils.mjs';

// Only the receiver compares these keys. Preserve arrays and execution parameters.
export function operationKey(tool,raw,workspace) {
  if (!raw || typeof tool!=='string') return;
  try {
    const args=JSON.parse(raw);
    if (workspace && ['read','grep','write','edit'].includes(tool)) {
      const path=tool==='grep'?'path':'file_path';
      const file=args?.[path] ?? (tool==='grep'?'.':null);
      if (typeof file==='string' && file)
        args[path]=posix.resolve(workspace,file);
    }
    if (['bash','shell','exec','pwsh'].includes(tool) && args) {
      // A new explanation or a sandbox escalation is not a new command.
      for (const k of ['description','justification','sandbox_permissions','prefix_rule']) delete args[k];
    }
    return hash(JSON.stringify([tool,args],(_,v)=>v && typeof v==='object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])) : v));
  } catch { return hash(JSON.stringify([tool,raw])); }
}
