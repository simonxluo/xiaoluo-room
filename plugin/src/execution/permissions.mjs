// Room policy can narrow a native allow. It must never promote an ask or a denial.
import {lstat,realpath} from 'node:fs/promises';
import {isAbsolute,dirname,sep} from 'node:path';
import {homedir} from 'node:os';
import {displayable,detailLimit} from '../domain/approval-payload.mjs';

import {eligibleEdit,projectFile} from '../domain/edit-scope.mjs';
const only=(o,...keys)=>Object.keys(o).every(k=>keys.includes(k));
const positive=v=>v===undefined || Number.isSafeInteger(v)&&v>0;
const manual={kind:'once'};

export async function classify(exec,workspace,scope) {
  const {name,arguments:a,definition}=exec;
  if(exec.host || exec.parent || definition?.name!==name || !a || typeof a!=='object' ||
      !Object.isFrozen(a) || Array.isArray(a))return manual;
  if(name==='job_list' && definition.host==='independent' && only(a))return {kind:'routine'};
  if(name==='room_facts' && only(a))return {kind:'routine'};
  if(name==='xiaoluo_room' && a.action==='status' && only(a,'action'))return {kind:'routine'};
  if(definition.host!=='bound' || !['read','grep','write','edit'].includes(name))return manual;
  try {
    if(!displayable(name,JSON.stringify(a),detailLimit))return manual;
    const cwd=scope.get('workingDirectory'), session=exec.agent.session;
    if(!session || cwd.host(session) || cwd.get(session)!==workspace || !isAbsolute(workspace) ||
        workspace===sep || workspace===homedir() || await realpath(workspace)!==workspace)return manual;
    const path=name==='grep'?a.path:a.file_path;
    const target=projectFile(workspace,name,path);
    if(!target)return manual;
    const root=await lstat(workspace);
    if(!root.isDirectory() || await realpath(dirname(target))!==dirname(target))return manual;
    let file;
    try {file=await lstat(target)}catch(e){if(e.code!=='ENOENT'||name!=='write')return manual}
    if(file && (!file.isFile() || file.nlink!==1 || file.dev!==root.dev || await realpath(target)!==target))return manual;
    if(!file && (await lstat(dirname(target))).dev!==root.dev)return manual;
    if(cwd.host(session)||cwd.get(session)!==workspace)return manual;
    if(name==='read' && only(a,'file_path','offset','limit') && positive(a.offset) && positive(a.limit))return {kind:'routine'};
    if(name==='grep' && only(a,'path','pattern') && typeof a.pattern==='string')return {kind:'routine'};
    // New files and narrow literal replacements only. Overwrites, bulk edits and deletions stay manual.
    if((!file || name!=='write') && eligibleEdit(workspace,name,a)){
      if(displayable('workspace',JSON.stringify({workspace}),1024))return {kind:'edit',workspace};
    }
  } catch { /* Missing local context or a failed physical-path check is never a grant. */ }
  return manual;
}
