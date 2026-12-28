import {requireThat} from '../utils.mjs';

const fields='id,who,text,time AS t,nonce';

export function chatRepository(q) {
  function append(who,text,nonce) {
    return q.tx(()=>{
      if(nonce){
        const prev=q.one('SELECT '+fields+' FROM room_chat WHERE who=? AND nonce=?',who,nonce);
        if(prev){requireThat(prev.text===text);return {row:prev,duplicate:true};}
      }
      const row=q.one('INSERT INTO room_chat(who,text,time,nonce) VALUES(?,?,?,?) RETURNING '+fields,who,text,q.now(),nonce);
      q.run('DELETE FROM room_chat WHERE id<=?',row.id-2000);
      return {row};
    });
  }
  return {
    append,
    recent:()=>q.db.prepare('SELECT '+fields+' FROM room_chat ORDER BY id DESC LIMIT 100').all().reverse(),
    count:()=>q.one('SELECT count(*) n FROM room_chat').n,
    after:id=>q.db.prepare('SELECT '+fields+' FROM room_chat WHERE id>? ORDER BY id LIMIT 2000').iterate(id)
  };
}
