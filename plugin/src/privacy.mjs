// A last line of defense for common credentials, not a full classifier for private data.
// Never include the matched text, task payload or remote error in a diagnostic.
const sensitive = [
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/i,
  /\b(?:gh[pousr]_|github_pat_|sk-(?:proj-|ant-)?)[\w-]{16,}\b/,
  /\b(?:AKIA|ASIA|AKID)[A-Z0-9]{16,}\b/i,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9_.~+/=-]{12,}/i,
  /(?:^|[^\w])(?:password|passwd|api[_-]?key|app[_-]?secret|client[_-]?secret|secret[_-]?key|(?:access|refresh|tenant_access)[_-]?token|authorization|cookie|密码|密钥)["']?\s*[:=：]\s*["']?[^\s"'{}<]{4,}/i,
  /(?:https?|postgres(?:ql)?|mongodb(?:\+srv)?|redis):\/\/[^/\s@]+:[^/\s@]+@/i,
  /[?&](?:token|signature|x-amz-signature|x-cos-security-token|access_token)=[^&\s]{8,}/i
];
export function safeText(text) {
  return typeof text === 'string' && !sensitive.some(re=>re.test(text));
}
// Check the entire stored value before reducing it for the owner list.
export function ownerText(value,limit) {
  if(typeof value!=='string')return null;
  if(!safeText(value))return '内容已隐藏';
  if(!limit || value.length<=limit)return value;
  return value.slice(0,limit).replace(/[\ud800-\udbff]$/,'');
}
export function permittedText(text) {
  if (!safeText(text)) throw Error('sensitive text blocked');
  return text;
}

// Rules shared by remote approval views, local checks and durable summaries.
// A keyword alone may appear in local help text. It never authorizes sending
// that text, a protected path or a credential to the remote operator.
const keyword=/password|passwd|credential|secret|token|authorization|api[._ -]?key|private[._ -]?key|cookie|bearer|密钥|密码|令牌/i;
const hidden=/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/u;
const restricted=/\.env\b|\.ssh\b|id_rsa|id_ed25519|keychain/i;
const assigned=new RegExp('(?:'+keyword.source+')["\\x27]?\\s*[:=：]|--(?:'+keyword.source+'|key)\\b','i');
export function approvalText(value,local=false) {
  if (typeof value!=='string') return false;
  const text=value.normalize('NFKC');
  return !hidden.test(text) && !restricted.test(text) && safeText(text) &&
    !(local?assigned:keyword).test(text);
}
export function locallyVerifiable(tool,raw) {
  if (!/^[\w./:-]{1,96}$/.test(tool) || !approvalText(tool) || Buffer.byteLength(raw)>1024*1024) return false;
  const inspect=value=>{
    if (typeof value==='string') return approvalText(value,true);
    if (value && typeof value==='object')return Object.entries(value).every(([k,v])=>approvalText(k)&&inspect(v));
    return typeof value!=='number'||Number.isFinite(value);
  };
  try{return inspect(JSON.parse(raw))}catch{return false}
}
