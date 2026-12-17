// Call on the original authenticated Feishu event, before synthesizing any DSH prompts.
import { hash } from './queue.mjs';
export function command(event, { owner, chat, allowed, room, report }) {
  const m = event?.message;
  if (m?.chat_type !== 'p2p' || m.message_type !== 'text' || event.sender?.sender_type !== 'user') return false;
  let text;
  try { text = JSON.parse(m.content).text; } catch { return false; }
  if (typeof text !== 'string' || !/^\/协作(?:\s|$)/.test(text)) return false;
  if (event.sender.sender_id?.open_id !== owner || !allowed || !/^om_[a-z0-9_-]+$/i.test(m.message_id)
    || !m.create_time || !(Math.abs(Date.now() - Number(m.create_time)) < 300000)) return true;
  const id = 'feishu-'+m.message_id;
  let error;
  const match = /^\/协作\s+(mac|server|服务器)(?:\s+(10|60|180)m)?\s+([\s\S]+)$/i.exec(text);
  try {
    if (!match) error = '用法为 /协作 mac 任务内容，或 /协作 server 任务内容。';
    else if (!room || !room.state().paired) error = '请先在控制台的双机协作中配对 Mac。';
    else if (chat() !== m.chat_id) error = '当前私聊未绑定。请先通过控制台核对。';
    else room.create({id,target:match[1].toLowerCase()==='mac'?'mac':'server',
      minutes:Number(match[2]||10),goal:match[3].trim()});
  } catch { error = '未确认任务已保存，请在控制台核对。'; }
  if (error) void report({id:hash('error-'+id).slice(0,32),msg_type:'text',content:{text:error}}).catch(()=>{});
  return true;
}
