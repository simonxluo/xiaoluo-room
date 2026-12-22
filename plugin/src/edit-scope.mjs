import {posix} from 'node:path';

const textFile=/\.(?:md|txt|csv|tsv|rst|js|jsx|mjs|cjs|ts|tsx|py|go|rs|java|kt|swift|css|html|vue|svelte|c|cpp|h)$/i;
const protectedName=/(?:^\.|^~|[\\:\x00-\x1f]|credenti|password|secret|token|cookie|privat|personal|auth|backup|rollback|keychain|id_rsa|id_ed25519|^agents?\.|^claude\.|^references\.|^memory$|^node_modules$|^library$|^vendor$|^dist$|^config\.|\.config\.|^settings\.|\.local\.|密钥|隐私|档案)/i;
const only=(o,...keys)=>Object.keys(o).every(k=>keys.includes(k));

// Both peers check the declared scope. Only the Mac can verify the physical target.
export function projectFile(root,name,path) {
  if(typeof path!=='string'||!path||path.split('/').includes('..')||path.trim()!==path)return;
  const target=posix.resolve(root,path),rel=posix.relative(root,target);
  if(!rel || posix.isAbsolute(rel) || rel.split('/').some(s=>protectedName.test(s.normalize('NFKC'))) ||
      !(textFile.test(posix.basename(rel)) || name==='read' && posix.basename(rel)==='package.json'))return;
  return target;
}

export function eligibleEdit(root,name,a){
  if(!a || !projectFile(root,name,a.file_path))return false;
  if(name==='write')return only(a,'file_path','content') && typeof a.content==='string' && a.content.length>0;
  return name==='edit' && only(a,'file_path','old_string','new_string','replace_all') &&
    (a.replace_all===undefined||a.replace_all===false) && typeof a.old_string==='string' && a.old_string.length>0 &&
    typeof a.new_string==='string' && a.new_string.trim().length>0;
}
