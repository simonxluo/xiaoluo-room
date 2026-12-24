// Owner history is descriptive only. Do not store executable arguments,
// approval callbacks, file bodies, shell scripts, environment or bearer data.
import {approvalText} from './privacy.mjs';

const brief=(s,n=200)=>{
  if(!s||!approvalText(s)||/[a-z0-9_]{40,}/i.test(s))return;
  const value=s.replace(/\s+/g,' ').trim();
  return value.length>n?value.slice(0,n)+'…':value;
};
const categories={read:'读取文件',write:'写入文件',edit:'修改文件',command:'执行命令',other:'工具操作'};
export function auditSnapshot(goal,{tool,args,reason,review,bytes}){
  const request=brief(goal)||'任务内容已隐藏';
  if(!tool)return {request,action:categories[review]||'工具操作',reason,bytes,hidden:true};
  const a=JSON.parse(args);
  const action=brief(tool,96)||'工具操作';
  const path=brief(a.file_path??a.path??a.file);
  const size=typeof a.content==='string'?Buffer.byteLength(a.content):undefined;
  const change=typeof a.new_string==='string'?Buffer.byteLength(a.new_string):undefined;
  const fields=[];
  if(path)fields.push('目标 '+path);
  if(size!=null)fields.push('写入 '+size+' 字节');
  if(change!=null)fields.push('替换为 '+change+' 字节');
  if(typeof a.command==='string'||typeof a.cmd==='string'){
    const command=a.command??a.cmd;
    // Keep a simple invocation. Never record inline code, assignments,
    // URLs, pipes, complex quoting or a long opaque argument.
    const simple=typeof command==='string' && /^(?:ls|stat|pwd|du|wc|find|mkdir|cp|mv|git status|git diff|npm test)(?: |$)/.test(command) && /^[\w./~-]+(?: +[\w./~-]+)*$/u.test(command) &&
      !/(?:^| )-(?:[a-z]*[ce]|p|u|H|d|K)(?: |$)|(?:auth|login|password|passwd|keyring)/i.test(command);
    fields.push(simple && brief(command)?'命令 '+brief(command):'命令正文已隐藏');
  }
  if(a.run_in_background===true)fields.push('后台执行');
  if(a.sandbox_permissions)fields.push('申请扩大文件访问');
  return {request,action,summary:fields.join(' · ')||'参数未留存',bytes:Buffer.byteLength(args)};
}
