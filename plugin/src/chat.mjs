import {requireThat} from './queue.mjs';

// Attach behind the existing local bridge. The caller supplies an authenticated role.
export function embeddedChat(q,ready) {
  const peers=new Set();
  const fields='id,who,text,time AS t,nonce';
  const frame=(res,m)=>{
    if(!res.write('data: '+JSON.stringify(m)+'\n\n') && res.writableLength>2*1024*1024)res.destroy();
  };
  const ping=setInterval(()=>{
    for(const res of peers){
      if(!ready() || res.writableLength>2*1024*1024)res.destroy();
      else res.write(': ping\n\n');
    }
  },25000);
  ping.unref();
  async function handle(req,res,role) {
    try{
      requireThat(ready() && ['mac','server','server-lead'].includes(role));
      res.setHeader('cache-control','private, no-store');
      res.setHeader('content-type','application/json');
      if(req.method==='GET' && req.url==='/health')return res.end('{"ok":true}');
      if(req.method==='GET' && req.url==='/events'){
        const list=q.db.prepare('SELECT '+fields+' FROM room_chat ORDER BY id DESC LIMIT 100').all().reverse();
        res.writeHead(200,{'content-type':'text/event-stream','x-accel-buffering':'no'});
        for(const m of list)frame(res,m);
        frame(res,{hello:true,stableNonce:true,kept:q.one('SELECT count(*) n FROM room_chat').n});
        peers.add(res);res.once('close',()=>peers.delete(res));return;
      }
      const after=/^\/messages\?since=(\d+)$/.exec(req.url);
      if(req.method==='GET' && after){
        const since=Number(after[1]);
        requireThat(Number.isSafeInteger(since));
        res.write('[');
        let first=true;
        for(const row of q.db.prepare('SELECT '+fields+' FROM room_chat WHERE id>? ORDER BY id LIMIT 2000').iterate(since)){
          if(res.writableLength>2*1024*1024)return res.destroy();
          res.write((first?'':',')+JSON.stringify(row));first=false;
        }
        return res.end(']');
      }
      requireThat(req.method==='POST' && req.url==='/messages');
      const chunks=[];let size=0;
      for await(const chunk of req){size+=chunk.length;requireThat(size<=65536);chunks.push(chunk);}
      const {who,text,nonce=null}=JSON.parse(Buffer.concat(chunks));
      requireThat(ready() && who===role && typeof text==='string' && text.trim() && Buffer.byteLength(text)<=16384 &&
        (nonce===null || typeof nonce==='string' && /^[A-Za-z0-9_-]{8,64}$/.test(nonce)));
      const m=q.tx(()=>{
        if(nonce){
          const prev=q.one('SELECT '+fields+' FROM room_chat WHERE who=? AND nonce=?',who,nonce);
          if(prev){requireThat(prev.text===text);return {row:prev,duplicate:true};}
        }
        const row=q.one('INSERT INTO room_chat(who,text,time,nonce) VALUES(?,?,?,?) RETURNING '+fields,who,text,q.now(),nonce);
        q.run('DELETE FROM room_chat WHERE id<=?',row.id-2000);
        return {row};
      });
      if(!m.duplicate)for(const peer of peers)frame(peer,m.row);
      res.end(JSON.stringify(m.row));
    }catch{if(!res.headersSent)res.writeHead(400);res.end();}
  }
  return {handle,close(){clearInterval(ping);for(const p of peers)p.end();peers.clear();}};
}
