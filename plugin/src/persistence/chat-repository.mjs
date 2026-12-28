import {randomUUID} from 'node:crypto';
import {env} from '../env.mjs';
import {requireThat} from '../utils.mjs';
import {validChatNonce,validChatText} from '../domain/chat-message.mjs';

// Both the live writer and offline conversion use one canonical schema.
export const chatSchema=`
  CREATE TABLE IF NOT EXISTS room_chat(
    id INTEGER PRIMARY KEY AUTOINCREMENT CHECK(id BETWEEN 1 AND 9007199254740990),
    who TEXT NOT NULL CHECK(who IN ('mac','server')),
    text TEXT NOT NULL CHECK(length(CAST(text AS BLOB)) BETWEEN 1 AND 8192 AND instr(text,char(0))=0),
    time INTEGER NOT NULL CHECK(time BETWEEN 1 AND 9007199254740991),
    nonce TEXT NOT NULL CHECK(length(nonce) BETWEEN 8 AND 64 AND instr(nonce,char(0))=0
      AND nonce NOT GLOB '*[^A-Za-z0-9_-]*'),
    UNIQUE(who,nonce)
  ) STRICT;`;
export function currentChatSchema(db){
  const row=db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='room_chat'").get();
  return row?.sql===chatSchema.trim().replace(' IF NOT EXISTS','').slice(0,-1);
}
export function assertChatSchema(q){
  requireThat(currentChatSchema(q.db),'offline chat conversion required: maintenance/import-chat.mjs');
}
const fields='id,who,text,time AS t,nonce';
const epochKey='room-chat-epoch';

export function chatRepository(q) {
  if(!q.setting(epochKey))q.tx(()=>{
    q.run('INSERT OR IGNORE INTO settings VALUES (?,?)',epochKey,randomUUID());
  });
  function append(who,text,nonce) {
    requireThat((who==='mac'||who==='server') && validChatText(text) && validChatNonce(nonce));
    return q.tx(()=>{
      const prev=q.one('SELECT '+fields+' FROM room_chat WHERE who=? AND nonce=?',who,nonce);
      if(prev){requireThat(prev.text===text,'chat nonce conflict');return {row:prev,duplicate:true};}
      const row=q.one('INSERT INTO room_chat(who,text,time,nonce) VALUES(?,?,?,?) RETURNING '+fields,who,text,q.now(),nonce);
      return {row};
    });
  }
  function poll(since,previous) {
    const {epoch,last}=q.one(`SELECT v epoch,coalesce((SELECT max(id) FROM room_chat),0) last
      FROM settings WHERE k=?`,epochKey);
    const reset=(previous!==undefined && previous!==epoch) || since>last;
    const after=reset?0:since;
    // A fresh connection snapshots the tail. Live cursors must drain every
    // page, even if a burst starts immediately after joining an empty room.
    const snapshot=reset || (since===0 && previous===undefined);
    const messages=q.db.prepare('SELECT '+fields+' FROM room_chat WHERE id>? ORDER BY id '+
      (snapshot?'DESC':'ASC')+' LIMIT ?').all(after,env.facts.meetingWindow);
    if(snapshot)messages.reverse();
    const gap=reset || messages.some((m,i)=>m.id!==(i?messages[i-1].id:after)+1);
    return {epoch,cursor:messages.at(-1)?.id??last,messages,gap};
  }
  return {append,poll};
}
