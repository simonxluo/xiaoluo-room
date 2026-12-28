// Reserve space and register ownership in the caller's existing queue transaction.
// Disk and network I/O stay with the transfer service.
export function assetRepository(q) {
  const locate=(id,step,role)=>q.one('SELECT * FROM room_assets WHERE id=? AND step=? AND role=?',id,step,role);
  return {
    locate,
    claim:(id,step)=>q.one('SELECT device FROM room_claims WHERE id=? AND step=?',id,step),
    bind:(id,step,device)=>q.run('INSERT INTO room_claims VALUES(?,?,?)',id,step,device),
    reserved:()=>q.one(`SELECT coalesce(sum(a.size-a.committed),0) n FROM room_assets a
      JOIN jobs j ON j.id=a.id AND j.step=a.step WHERE j.state='running' AND a.committed<a.size`).n,
    reserve(id,step,role,f){
      q.run('INSERT INTO room_assets(id,step,role,sha,ext,size) VALUES(?,?,?,?,?,?)',id,step,role,f.sha,f.ext,f.size);
      return locate(id,step,role);
    },
    commit:(id,step,role,end)=>q.run('UPDATE room_assets SET committed=? WHERE id=? AND step=? AND role=?',end,id,step,role),
    publish:(id,step,role)=>q.run('UPDATE room_assets SET published=? WHERE id=? AND step=? AND role=?',q.now(),id,step,role),
    local:id=>!!q.one('SELECT 1 FROM room_assets WHERE id=? AND published IS NOT NULL',id)
  };
}
