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
export function permittedText(text) {
  if (!safeText(text)) throw Error('sensitive text blocked');
  return text;
}
