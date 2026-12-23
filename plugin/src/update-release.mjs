import {createPublicKey,verify} from 'node:crypto'
export const publisher='MCowBQYDK2VwAyEAudKDTpD_vmE-2R41aMRbYIoYlsNDSheDJvD46U5uB0Y'
// Only this single, pre-defined Desktop artifact is installable. No URLs,
// interpreter options, archive paths or scripts are supplied by a controller.
export const versionOK=v=>typeof v==='string'&&/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){2}$/.test(v)
export function newer(a,b){
  const number=v=>v.split('.').reduce((n,x)=>n*1000+Number(x),0)
  return versionOK(a)&&versionOK(b)&&number(a)>number(b)
}
export function releaseBytes(r){
  if(!r||!versionOK(r.version)||typeof r.commit!=='string'||!/^[a-f0-9]{40}$/.test(r.commit)||
    typeof r.sha256!=='string'||!/^[a-f0-9]{64}$/.test(r.sha256)||
    !Number.isSafeInteger(r.size)||r.size<1||r.size>8*1024*1024)throw Error('Invalid Desktop release')
  return Buffer.from(JSON.stringify(['simonxluo/xiaoluo-room/desktop/v1',r.version,r.commit,r.sha256,r.size]))
}
export function official(r){
  const key=createPublicKey({type:'spki',format:'der',key:Buffer.from(publisher,'base64url')})
  if(!r||Object.keys(r).sort().join()!=='commit,sha256,signature,size,version'||
    typeof r.signature!=='string'||!/^[a-zA-Z0-9_-]{86}$/.test(r.signature)||
    !verify(null,releaseBytes(r),key,Buffer.from(r.signature,'base64url')))throw Error('Unverified Desktop release')
  return r
}
