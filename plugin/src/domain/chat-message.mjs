export const validChatText=text=>typeof text==='string' && !!text.trim() && !text.includes('\0') &&
  text.isWellFormed() && Buffer.byteLength(text)<=8192;
export const validChatNonce=nonce=>typeof nonce==='string' && /^[A-Za-z0-9_-]{8,64}$/.test(nonce);
export function validChatMessage(row){
  return !!row && Object.keys(row).length===5 &&
    Number.isSafeInteger(row.id) && row.id>0 && row.id<Number.MAX_SAFE_INTEGER &&
    Number.isSafeInteger(row.t) && row.t>0 && (row.who==='mac' || row.who==='server') &&
    validChatText(row.text) && validChatNonce(row.nonce);
}
