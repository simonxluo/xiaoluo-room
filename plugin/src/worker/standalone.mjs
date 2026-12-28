// An on-demand CLI process per job. No Desktop connection or inherited shell.
import {spawn} from 'node:child_process';
import {constants} from 'node:fs';
import {access, lstat, open, readdir, realpath} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname, isAbsolute, join, resolve} from 'node:path';
import {answer, instruction} from '../agent.mjs';
import {requireThat} from '../utils.mjs';

export function local(path) {
  requireThat(isAbsolute(path) && resolve(path) === path && !/[\x00-\x1f]/.test(path) &&
    !/^\/(?:Volumes|Network)(?:\/|$)/.test(path), 'local absolute path required');
  return path;
}

export async function privateEntry(path, directory = false) {
  const stat = await lstat(local(path));
  requireThat((directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1) &&
    stat.uid === process.getuid() && !(stat.mode & 0o077) && await realpath(path) === path,
    'private local path required');
  return stat;
}

// Only setup imports older JSON overlays. Never interpret an overlay as code.
export async function readPrivateJson(path) {
  await privateEntry(dirname(path),true);
  await privateEntry(path);
  const file = await open(path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await file.stat();
    requireThat(st.isFile() && st.nlink === 1 && st.uid === process.getuid() &&
      !(st.mode & 0o077) && st.size <= 32768);
    const json = await file.readFile('utf8');
    try { return JSON.parse(json); }
    catch { throw Error('invalid local worker configuration'); }
  } finally { await file.close(); }
}

export function validate(c) {
  requireThat(c.runner === 'headless' && isAbsolute(c.root) && isAbsolute(c.workspace));
  local(c.dshBin);
  local(c.state);
  local(c.output);
  local(c.dshHome);
  const endpoint = new URL(c.endpoint);
  requireThat(endpoint.protocol === 'https:' && !endpoint.search && !endpoint.hash &&
    !endpoint.username && !endpoint.password && endpoint.pathname.endsWith('/'));
  // Never run in a shared media mount or reuse the user's Desktop profile.
  const inside = (dir,path) => dir === '/' || dir === path || path.startsWith(dir + '/');
  for (const path of [c.state,c.output,c.dshHome,c.dshBin]) {
    requireThat(!inside(resolve(c.root),path));
  }
  requireThat(!inside(c.output,c.state) && !inside(c.output,c.dshHome) &&
    !inside(c.output,c.dshBin) && !inside(c.dshHome,c.dshBin) &&
    !inside(c.dshHome,c.output) && !inside(c.dshHome,c.state) &&
    c.dshHome !== join(homedir(),'.dsh'));
}

export async function readWorkerConfig(path) {
  const c = await readPrivateJson(path);
  validate(c);
  return c;
}

// No command, switch, environment variable or session ID comes from the remote job.
const flags = ['--profile','headless'];
const runFlags = ['--permission-mode','workspace-write','--approval-policy','never','--json','-'];
export const workerPath = () => dirname(process.execPath) + ':/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin';

function invoke(c,cwd,signal,input) {
  signal.throwIfAborted();
  const help = input === undefined;
  return new Promise((resolve,reject) => {
    const child = spawn(c.dshBin,flags.concat(help ? ['--help'] : runFlags),{
      cwd, detached:true, stdio:['pipe','pipe','ignore'],
      env:{HOME:c.dshHome,DSH_HOME:c.dshHome,PATH:workerPath(),LANG:'en_US.UTF-8'}
    });
    let timer, stopped = false, buffer = '', session, final;
    function kill(sig) {
      if (child.pid) {
        try { process.kill(-child.pid,sig); } catch { /* Already exited. */ }
      }
    }
    function stop() {
      if (stopped) return;
      stopped = true;
      kill('SIGTERM');
      timer = setTimeout(()=>kill('SIGKILL'),2500);
    }
    signal.addEventListener('abort',stop,{once:true});
    child.on('error',stop);
    child.stdin.on('error',stop);
    child.stdout.on('error',stop);
    // Discard streaming model data immediately. Never log stdout, stderr or prompts.
    child.stdout.setEncoding('utf8').on('data',chunk=>{
      if (stopped) return;
      buffer += chunk;
      if (buffer.length > 256 * 1024) return stop();
      if (help) return;
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        try {
          const event = JSON.parse(line);
          if (final || !event?.type || event.type === 'error') return stop();
          if (!session) {
            if (event.type !== 'session' || typeof event.sessionId !== 'string' ||
              !event.sessionId || event.cwd !== cwd) return stop();
            session = event.sessionId;
          } else if (event.type === 'session') return stop();
          else if (event.type === 'final') final = event;
        } catch { return stop(); }
      }
    });
    child.on('close',code=>{
      clearTimeout(timer);
      signal.removeEventListener('abort',stop);
      if (!stopped && !signal.aborted && code === 0) {
        if (help && ['--json','--permission-mode','--approval-policy'].every(k=>buffer.includes(k))) return resolve();
        if (!help && !buffer.trim() && final?.sessionId === session &&
          final?.reason?.kind === 'completed' && typeof final.text === 'string') return resolve(final.text);
      }
      reject(new Error('headless execution unconfirmed'));
    });
    child.stdin.end(input);
  });
}

export function standalone(config) {
  const c = {...config};
  let checked;
  async function check(signal) {
    try {
      signal?.throwIfAborted();
      validate(c);
      for (const dir of [c.state,c.output,c.dshHome]) await privateEntry(dir,true);
      await access(c.output,constants.W_OK | constants.X_OK);
      const env = await privateEntry(join(c.dshHome,'.env'));
      requireThat(env.size > 0);
      const binary = await lstat(c.dshBin);
      requireThat(binary.isFile() && [0,process.getuid()].includes(binary.uid) &&
        !(binary.mode & 0o022) && await realpath(c.dshBin) === c.dshBin);
      await access(c.dshBin,constants.X_OK);
      const identity = [binary.dev,binary.ino,binary.ctimeMs].join(':');
      if (checked !== identity) {
        const timeout = AbortSignal.timeout(20000);
        await invoke(c,c.dshHome,signal ? AbortSignal.any([signal,timeout]) : timeout);
        checked = identity;
      }
      return !signal?.aborted;
    } catch { return false; }
  }
  async function ask(job,out,signal) {
    const ms = job.expires - Date.now();
    requireThat(Number.isSafeInteger(ms) && ms > 0 && ms <= 2147483647 && job.target === 'mac' &&
      /^[a-f0-9]{32}$/.test(job.id) && Number.isSafeInteger(job.step) && job.step >= 0 &&
      out === join(c.output,job.id+'-'+job.step));
    const timeout = AbortSignal.timeout(ms);
    const active = signal ? AbortSignal.any([signal,timeout]) : timeout;
    requireThat(await check(active),'headless unavailable');
    await privateEntry(out,true);
    requireThat(!(await readdir(out)).length, 'expected a new, empty task directory');
    const result = await invoke(c,out,active,instruction(job,'.'));
    active.throwIfAborted();
    return answer(result);
  }
  return {check,ask};
}
