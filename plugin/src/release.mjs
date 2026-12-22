// Release metadata only. Neither a market label nor a chat message can authorize an install.
export const repository='https://github.com/simonxluo/xiaoluo-room'
export const indexUrl='https://raw.githubusercontent.com/simonxluo/xiaoluo-room/main/market/index.json'
export const packageName='dsh-xiaoluo-room'
export function releaseFrom(index) {
  const entries=index?.format===1 && Array.isArray(index.plugins)
    ? index.plugins.filter(p=>p?.name===packageName) : []
  const release=entries.length===1 && entries[0].versions?.[0]
  const git=release?.source
  if(typeof release?.version!=='string' || !/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(release.version) ||
      git?.type!=='git' || git.url!==repository || git.path!=='plugin' ||
      typeof git.commit!=='string' || !/^[a-f0-9]{40}$/.test(git.commit)) throw Error('Invalid release')
  return {version:release.version,commit:git.commit}
}
export async function checkRelease(request=fetch) {
  const res=await request(indexUrl,{signal:AbortSignal.timeout(6000),redirect:'error',credentials:'omit'})
  if(!res.ok) throw Error('Unavailable')
  let text=''
  const decoder=new TextDecoder('utf-8',{fatal:true})
  for await(const chunk of res.body){
    if(text.length+chunk.length>131072) throw Error('Oversized index')
    text+=decoder.decode(chunk,{stream:true})
  }
  return releaseFrom(JSON.parse(text+decoder.decode()))
}
