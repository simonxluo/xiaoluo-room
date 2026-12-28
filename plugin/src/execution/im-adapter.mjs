import {readFile,realpath} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {env} from '../env.mjs';

// Both setup and the market bundle resolve the adapter from a local IM
// installation. Reading the pairing overlay never imports its old client.
export async function imClientPath(directory) {
  const im=await realpath(directory);
  const pkg=JSON.parse(await readFile(join(im,'package.json'),'utf8'));
  const version=typeof pkg.version==='string' && /^(\d+\.\d+)\.\d+$/.exec(pkg.version);
  if (pkg.name!=='@xmanrui/dsh-im' || !version || !env.imVersions.includes(version[1]))
    throw Error('Requires @xmanrui/dsh-im '+env.imVersions.map(v=>v+'.x').join(' or '));
  return join(im,'src/channels/shared/harness-client.mjs');
}

// The independent Desktop updater preserves the paired client path. Check
// the actual API there as well before reporting a ready executor.
export async function loadHarnessClient(path) {
  const {HarnessClient}=await import(pathToFileURL(path));
  if (typeof HarnessClient!=='function' ||
      !['ensureRunning','createSession','ask'].every(k=>typeof HarnessClient.prototype?.[k]==='function'))
    throw Error('Incompatible dsh-im HarnessClient');
  return HarnessClient;
}
