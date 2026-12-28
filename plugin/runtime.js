// Keep the default meeting-only install independent of SQLite, device files and the IM plugin.
import {hasMeetingTransport} from './src/conversation/meeting-transport.mjs'
import {env} from './src/env.mjs'
import { isAbsolute, join, resolve } from 'node:path'
import { imClientPath } from './src/execution/im-adapter.mjs'

export async function receiverConfig(state, profile) {
  const { readPrivateJson } = await import('./src/worker/standalone.mjs')
  // setup-mac writes a private JSON overlay. Read data only, never load its old plugin path.
  const overlay = await readPrivateJson(join(state, 'room.patch.yml'))
  const rows = overlay?.[0]?.insert
  const config = rows?.[0]?.config
  if (overlay?.length !== 1 || rows?.length !== 1 || rows[0].id !== 'xiaoluo-room' ||
      config?.state !== state || ![config.root,config.workspace,config.output].every(p=>typeof p==='string' && isAbsolute(p)))
    throw Error('Invalid local pairing configuration')
  const {root,workspace,output,endpoint,mediaRoot} = config
  if(mediaRoot!==undefined && mediaRoot!==resolve(root) && mediaRoot!==resolve(root,'agent','room-media'))
    throw Error('Invalid paired media directory')
  const url = new URL(endpoint)
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.search || !url.pathname.endsWith('/'))
    throw Error('Invalid pairing endpoint')
  // Only use the IM adapter installed by the local Desktop profile, never a path from a remote job.
  const client = await imClientPath(join(profile,'node_modules','@xmanrui','dsh-im'))
  return {state,root,workspace,output,...(mediaRoot?{mediaRoot}:{}),endpoint:url.href,client}
}

export async function bindServer(ctx, bridge) {
  // Only the local authenticated integration supplies callbacks and owns the console routes.
  const [{host},{command},{dsh},{feishu}] = await Promise.all([
    import('./src/host.mjs'),import('./src/control.mjs'),import('./src/agent.mjs'),import('./src/feishu.mjs')
  ])
  if(hasMeetingTransport('server'))return
  const options = bridge.options({dsh:(h,w,s,u,options)=>dsh(h,w,s,u,{...options,scope:options?.scope??ctx}),feishu})
  if (!options?.ready?.() || typeof options.server !== 'function' || typeof options.send !== 'function' ||
      typeof bridge.attach !== 'function') throw Error('Authenticated room bridge required')
  ctx.effect(()=>{
    const room = host(options)
    try {
      const detach = bridge.attach({room,command,...(room.handleFile?{handleFile:room.handleFile}:{})})
      if(typeof detach !== 'function') throw Error('Room bridge must provide cleanup')
      return async()=>{try{await detach()}finally{room.close()}}
    } catch(error) { room.close(); throw error }
  })
}

export function startRuntime(ctx, config) {
  if (!config.execution || config.execution === 'meeting') return
  if (config.execution === 'server') {
    if (config.role !== 'server') throw Error('Choose server role for the scheduler')
    return ctx.inject(['xiaoluoBridge'], child=>{
      if(!hasMeetingTransport('server'))return bindServer(child,child.get('xiaoluoBridge'))
    })
  }
  if (config.execution !== 'mac' || config.role !== 'mac' || process.platform !== 'darwin')
    throw Error('Mac execution requires macOS and the mac role')
  return ctx.inject(['connection','credentials','typertGateway'], async child=>{
    if(hasMeetingTransport('mac'))return
    const state = env.paths.state
    const profile = env.paths.profile
    const {apply} = await import('./src/plugin.mjs')
    const receiver = await receiverConfig(state,profile)
    if(!hasMeetingTransport('mac'))await apply(child,{...receiver,approvalMode:config.approvalMode})
  })
}
