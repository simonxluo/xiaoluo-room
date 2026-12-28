import {approvalText} from './privacy.mjs';

export const approvalWindow = 300000;
export const extendedApprovalWindow = 900000;
export const detailLimit=96*1024, partSize=12*1024;

// Display the entire operation or withhold it. Never authorize a shortened preview.
export function displayable(tool,args,limit=3000) {
  if (typeof tool!=='string' || !/^[\w./:-]{1,96}$/.test(tool) || !approvalText(tool) ||
      typeof args!=='string' || !args || Buffer.byteLength(args)>Math.min(detailLimit,limit) ||
      !approvalText(args)) return false;
  try {
    const obj=JSON.parse(args);
    if (!obj || typeof obj!=='object' || Array.isArray(obj)) return false;
    const text=JSON.stringify(obj);
    // Inspect the decoded values too, including Unicode escapes in JSON strings.
    const check=value=>{
      if (typeof value==='string') return approvalText(value);
      if (value && typeof value==='object') return Object.entries(value).every(([k,v])=>check(k)&&check(v));
      return typeof value!=='number'||Number.isFinite(value);
    };
    return check(obj) && approvalText(text);
  } catch { return false; }
}
