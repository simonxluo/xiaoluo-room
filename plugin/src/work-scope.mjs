// Only live normal work can lend a task identity to a tool call. The tool
// never accepts a session or job id from generated text. Fail closed on overlap.
const sessions=new Map();
export function bindWork(session,job,signal){
  const rows=sessions.get(session)??new Set();
  const row=Object.freeze({id:job.id,step:job.step,target:job.target,signal});
  rows.add(row);
  sessions.set(session,rows);
  return ()=>{
    rows.delete(row);
    if(!rows.size && sessions.get(session)===rows)sessions.delete(session);
  };
}
export function currentWork(session){
  const rows=sessions.get(session);
  if(!rows)return null;
  if(rows.size!==1)return false;
  const [row]=rows;
  return row.signal?.aborted?false:row;
}
