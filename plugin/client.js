window.__ModuleLoader__.load({
  id: 'dsh-xiaoluo-room',
  factory(require) {
    const { createElement: h, useEffect, useLayoutEffect, useState, useRef } = require('react')
    const id = 'dsh-xiaoluo-room'
    const header = 'conversation.session.header.actions'
    const body = 'sidebar.right.pane.tab'
    const labels = {
      zh: {
        build: '版本 / 协议', gap: '检测到历史缺口或编号重置，请核对记录。', cursor: '最近编号', volatile: '断点尚未保存', issue:'连接需检查，身份或凭据不匹配。',
        grant:'恢复助手', revoke:'暂停助手', budget:'近一小时已用', alert:'发言超限，自动暂停至 ', last:'最近超限：',sent:'飞书已受理',pending:'飞书发送中',unconfirmed:'飞书未确认',
        local:'仅本机提示，未配置飞书提醒',suppressed:'已限频，未重复提醒',alertUnavailable:'提醒配置不可用，未发送',
        policy:'点名提醒未开启。', invitations:'点名提醒已开启。',groups:'接收群消息。',disabled:'房间设置已暂停助手。',pause:'达到上限后暂停', unit:'分钟',
        queue:'聊天室只用于会议。请在飞书私聊小罗查询接单情况。', statusHelp:'查任务进度', resourcesHelp:'查设备能力',
        meetingError:'未确认会议授权，请检查本端剩余次数。',legacyOver:'旧房间最多支持 4000 个字符。',
        title: '小罗的房间', open: '打开小罗的房间', room: '房间', loading: '读取中…', idle: '未连接',
        online: '聊天室已连接', offline: '聊天室已断开', connecting: '聊天室连接中…', retry: '下次重连', unknown: '状态不可用',
        address: '地址', role: '身份', unset: '未设置', setup: '在 DSH 插件设置中修改连接信息。',
        probe: '检查聊天室', probing: '探测中…', success: '聊天室连接正常', failed: '探测失败，请检查连接设置。',
        messages: '消息记录', empty: '还没有消息', placeholder: '给房间发消息', waiting: '连接后可发送',
        send: '发送', sending: '发送中…', over: '消息不能超过 8192 字节。',
        error: '未确认发送结果，请先查看消息记录。', unavailable: '暂时读不到房间状态，正在重试。',
      },
      en: {
        build: 'Version / protocol', gap: 'History gap or reset detected. Check the log.',cursor:'Last ID',volatile:'Checkpoint not saved', issue:'Check connection, role and credentials.',
        grant:'Resume assistant', revoke:'Pause assistant', budget:'Last hour',alert:'Paused until ',last:'Last limit: ',sent:'Feishu accepted',pending:'Feishu pending',unconfirmed:'Feishu unconfirmed',
        local:'Local notice only. Feishu alerts are not configured.',suppressed:'Duplicate alert suppressed',alertUnavailable:'Alert configuration unavailable. No alert sent.',
        policy:'Mentions off.', invitations:'Mentions on.',groups:'Group notifications on.',disabled:'Assistant paused by room settings.',pause:'Pause on excess',unit:'min',
        queue:'This room is for meetings. Message Xiaoluo privately in Feishu to check jobs.', statusHelp:'Job status', resourcesHelp:'Device capabilities',
        meetingError:'Meeting change unconfirmed. Check the remaining replies.',legacyOver:'Legacy rooms accept 4,000 characters.',
        title: 'Xiaoluo’s room', open: 'Open Xiaoluo’s room', room: 'Room', loading: 'Loading…', idle: 'Not connected',
        online: 'Chat connected', offline: 'Chat offline', connecting: 'Connecting chat…', retry: 'Next retry', unknown: 'Unavailable',
        address: 'Address', role: 'Identity', unset: 'Not set', setup: 'Edit the connection in DSH plugin settings.',
        probe: 'Check chat', probing: 'Testing…', success: 'Chat connected', failed: 'Test failed. Check connection settings.',
        messages: 'Messages', empty: 'No messages yet', placeholder: 'Message the room', waiting: 'Connect to send messages',
        send: 'Send', sending: 'Sending…', over: 'Messages must be at most 8192 bytes.',
        error: 'Delivery unconfirmed. Check messages before retrying.', unavailable: 'Could not read room status. Retrying…',
      },
    }
    const css = `
      .xlr-open,.xlr button {display:inline-flex;align-items:center;justify-content:center;gap:5px;min-height:28px;padding:4px 9px;border-radius:7px;font:inherit;font-size:13px;color:var(--dsw-alias-label-primary);background:transparent;cursor:pointer;border:1px solid var(--dsw-alias-border-l2);white-space:nowrap}
      .xlr-open {border:none;padding:4px 6px;-webkit-app-region:no-drag}
      .xlr-open:focus-visible,.xlr :focus-visible {outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
      .xlr button:disabled {opacity:.55;cursor:default}
      .xlr button.xlr-send {background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-base);padding-inline:15px}
      @media(hover:hover){.xlr-open:hover,.xlr button:enabled:hover {background:var(--dsw-alias-bg-layer-2)} .xlr .xlr-send:enabled:hover {background:var(--dsw-alias-label-primary);opacity:.86}}
      @media(prefers-reduced-motion:no-preference){.xlr-open:active,.xlr button:enabled:active {transform:scale(.97)}}
      @media(max-width:800px){.xlr-open span {display:none}}
      .xlr {height:100%;box-sizing:border-box;display:flex;flex-direction:column;overflow:auto;font-size:13px;line-height:1.55;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere;--muted:var(--dsw-alias-label-secondary);--rule:var(--dsw-alias-border-l1);--accent:var(--dsw-alias-brand-primary);scrollbar-color:var(--dsw-alias-border-l2) transparent}
      .xlr header,.xlr footer {padding:14px 16px}
      .xlr header {border-bottom:1px solid var(--rule)}
      .xlr .xlr-jobs {margin:9px 0;padding:8px 10px;background:var(--dsw-alias-bg-layer-2);border-radius:7px}
      .xlr .xlr-jobs code {font:inherit;font-weight:600;user-select:all;white-space:nowrap}
      .xlr .xlr-jobs .xlr-row {justify-content:start;gap:4px 12px;margin-top:4px}
      .xlr .xlr-row {display:flex;align-items:center;gap:8px;justify-content:space-between;flex-wrap:wrap}
      .xlr strong {display:flex;align-items:center;gap:7px;font-size:14px;font-weight:600}
      .xlr i {width:8px;height:8px;border-radius:50%;background:var(--dsw-alias-state-idle-primary)}
      .xlr i[data-state=online] {background:var(--dsw-alias-state-success-primary)}
      .xlr i[data-state=offline],.xlr i[data-state=connecting] {background:var(--dsw-alias-state-warn-primary)}
      .xlr dl {display:grid;grid-template-columns:auto minmax(0,1fr);gap:4px 12px;margin:10px 0 6px}
      .xlr dd,.xlr p {margin:0;white-space:pre-wrap;user-select:text}
      .xlr dt,.xlr small,.xlr time {font-size:12px;color:var(--muted)}
      .xlr time {font-variant-numeric:tabular-nums;flex-shrink:0}
      .xlr h3 {margin:12px 16px 0;font-size:13px;font-weight:600}
      .xlr .xlr-log {flex:1;overflow:auto;min-height:96px;padding:0 16px 12px;overscroll-behavior:contain}
      .xlr article {padding:12px 0 2px}
      .xlr article b {font-weight:600}
      .xlr article[data-self=true] b {color:var(--accent)}
      .xlr article p {margin-top:3px;font-size:14px}
      .xlr .xlr-empty {display:grid;place-items:center;height:100%;color:var(--muted)}
      .xlr footer {border-top:1px solid var(--rule)}
      .xlr textarea {display:block;box-sizing:border-box;width:100%;min-height:54px;background:transparent;border:0;color:inherit;font:inherit;font-size:14px;padding:4px;resize:vertical;caret-color:var(--accent);margin-bottom:8px}
      .xlr textarea::placeholder {color:var(--muted)}
      .xlr .xlr-error {color:var(--dsw-alias-state-error-primary)}
      .xlr progress {width:100%;height:3px;accent-color:var(--accent)}
    `
    // Never render credentials, query parameters, fragments or arbitrary URL paths.
    function address(raw) {
      try {
        const u = new URL(raw)
        if (['ssh:', 'wss:', 'ws:', 'http:'].includes(u.protocol) && u.host) {
          return `${u.protocol}//${u.host}${u.pathname === '/ws' ? '/ws' : ''}`
        }
      } catch { /* not configured */ }
    }
    function clock(t) {
      const date = new Date(t)
      return date.toDateString() === new Date().toDateString()
        ? date.toLocaleTimeString([], { hour12: false }) : date.toLocaleString()
    }
    return {
      inject: ['slots', 'locale', 'connection', 'sidebarRight', 'sidebarRightTabs'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(id, labels))
        const t = ctx.locale.bind(id)
        ctx.effect(() => ctx.sidebarRightTabs.register({ id, kind: id, title: () => t('title') }))
        ctx.effect(() => ctx.slots.inject(header, () => ctx.slots.register({ name: header, id, order: -20, locale: id }, Launch)))
        ctx.effect(() => ctx.slots.inject(body, () => ctx.slots.register({ name: body, key: id, locale: id }, Room)))

        function Launch() {
          return h('button', { type: 'button', className: 'xlr-open', title: t('open'), 'aria-label': t('open'),
            onClick: () => ctx.sidebarRight.openTab(id) }, h('style', null, css),
            h('svg', { 'aria-hidden': true, viewBox: '0 0 24 24', width: 17, height: 17, fill: 'none',
              stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' },
              h('path', { d: 'M3 10 12 3l9 7v8a2 2 0 0 1-2 2h-8l-5 2v-2H5a2 2 0 0 1-2-2ZM8 13h.5m3.25 0h.5m3.25 0h.5' })),
            h('span', null, t('room')))
        }

        async function call(method, args, signal) {
          const result = await ctx.connection.rpc.call('/api', `xiaoluoRoom/${method}`, { args }, signal)
          if (!result.ok) throw new Error('Room RPC failed')
          return result.value
        }

        // The DSH loader accepts one factory. Keep the transport, timing and
        // React views separate inside it, without additional network requests.
        function useRoomStatus(tab, revision) {
          const [data, setData] = useState(null)
          const [stale, setStale] = useState(false)
          const lastRevision = useRef(null)
          useEffect(() => {
            if (!tab.visible) return
            let timer, current
            const stop = () => { clearTimeout(timer); current?.abort() }
            async function poll() {
              stop()
              if (document.hidden || tab.signal.aborted) return
              current = new AbortController()
              const { signal } = current
              try {
                const value = await call('status', {known:lastRevision.current}, signal)
                if (!signal.aborted) { lastRevision.current=value.revision; setData(old=>({...value,messages:value.messages??old?.messages??[]})); setStale(false) }
              } catch {
                if (!signal.aborted) setStale(true)
              } finally {
                if (!signal.aborted) timer = setTimeout(poll, 3000)
              }
            }
            document.addEventListener('visibilitychange', poll)
            tab.signal.addEventListener('abort', stop)
            poll()
            return () => {
              stop()
              document.removeEventListener('visibilitychange', poll)
              tab.signal.removeEventListener('abort', stop)
            }
          }, [tab.visible, tab.signal, revision])

          return { data, stale }
        }

        function useRoomActions(tab) {
          const [draft, setDraft] = useState('')
          const [busy, setBusy] = useState('')
          const [notice, setNotice] = useState('')
          const [revision, refresh] = useState(0)
          const { data, stale } = useRoomStatus(tab, revision)
          const pinned = useRef(true)
          const active = useRef(null)
          useEffect(() => () => active.current?.abort(), [])
          const online = data?.state === 'online' && !stale
          const wakeEnabled = online && data?.waking && !data.manual && !data.pausedUntil
          const text = draft.trim()
          const tooLong=data?.protocol==='sse/1' && text.length>4000
          const over = tooLong || new TextEncoder().encode(text).length > 8192
          const canSend = online && text && !over && !busy
          async function run(method) {
            if (active.current || (method === 'send' && !canSend)) return
            const controller = new AbortController()
            active.current = controller
            setBusy(method)
            setNotice('')
            try {
              const result = await call(method, method === 'send' ? { text } : method === 'allow' ? {enabled:!!data?.manual} : {}, controller.signal)
              if (controller.signal.aborted) return
              if (!result?.ok) throw new Error('Room action failed')
              if (method === 'probe') setNotice('success')
              else if(method==='send') { setDraft(old => old === draft ? '' : old); pinned.current = true }
            } catch {
              if (!controller.signal.aborted) setNotice(method === 'probe' ? 'failed' : method === 'allow' ? 'meetingError' : 'error')
            } finally {
              active.current = null
              if (!controller.signal.aborted) { setBusy(''); refresh(n => n + 1) }
            }
          }
          const state = stale ? 'unknown' : data?.state || 'loading'
          return { data, stale, state, online, wakeEnabled, busy, notice, run, pinned,
            draft, setDraft, tooLong, over, canSend }
        }

        function Status({ data, stale, state, online, wakeEnabled, busy, notice, run }) {
          return h('header', null,
              h('div', { className: 'xlr-row' },
                h('strong', { role: 'status' }, h('i', { 'data-state': state }), t(state)),
                h('button', { type: 'button', disabled: !!busy, onClick: () => run('probe') }, t(busy === 'probe' ? 'probing' : 'probe'))),
              h('div', {className:'xlr-jobs'},
                h('p', null, t('queue')),
                h('div', {className:'xlr-row'},
                  h('span',null,h('code',null,'/协作 状态'),' ',h('small',null,t('statusHelp'))),
                  h('span',null,h('code',null,'/协作 资源'),' ',h('small',null,t('resourcesHelp'))))),
              h('dl', null,
                h('dt', null, t('address')), h('dd', null, address(data?.url) || t('unset')),
                h('dt', null, t('role')), h('dd', null, data?.role || t('unset')),
                h('dt', null, t('build')), h('dd', null, [data?.version,data?.protocol].filter(Boolean).join(' / ')),
                h('dt', null, t('cursor')), h('dd', null, data?.cursor ?? '—'),
                data?.nextRetry && !stale ? h('dt', null, t('retry')) : null,
                data?.nextRetry && !stale ? h('dd', null, clock(data.nextRetry)) : null),
              data?.gap && h('p',{role:'alert',className:'xlr-error'},t('gap')),
              data?.problem && data.problem!=='network' && h('p',{role:'alert',className:'xlr-error'},t('issue')),
              online && data?.persisted===false && h('p',{role:'alert'},t('volatile')),
              h('div',{className:'xlr-row'},
                h('small',null,t('budget')+' '+(data?.used??0)+' / '+(data?.policy?.hourlyLimit??60)),
                h('button',{type:'button',disabled:!!busy||!data||stale,onClick:()=>run('allow')},t(data?.manual?'grant':'revoke'))),
              data?.pausedUntil>0 && h('p',{role:'alert',className:'xlr-error'},t('alert')+clock(data.pausedUntil)),
              data?.lastAlert>0 && h('small',null,t('last')+new Date(data.lastAlert).toLocaleString()+' · '+t(data.notification)),
              h('small', null, data?.policy?.assistantReplies===false?t('disabled'):[t(wakeEnabled&&data?.policy?.mentions!==false?'invitations':'policy'),data?.groupWake&&wakeEnabled&&data?.policy?.groupNotices?t('groups'):'',t('pause'),data?.policy?.pauseMinutes??5,t('unit')].join(' ')),
              stale && h('p', { role: 'alert', className: 'xlr-error' }, t('unavailable')),
              notice && notice !== 'error' && h('p', { role: 'status', className: notice !== 'success' ? 'xlr-error' : '' }, t(notice)),
              (busy || (!data && !stale)) && h('progress', { 'aria-label': t(busy === 'send' ? 'sending' : busy ? 'probing' : 'loading') }))
        }

        function Messages({ data, state, pinned, visible }) {
          const log = useRef(null)
          const messages = data?.messages || []
          useLayoutEffect(() => {
            if (visible && pinned.current) log.current.scrollTop = log.current.scrollHeight
          }, [messages.at(-1)?.id, visible])
          return h('div', { className: 'xlr-log', ref: log, role: 'log', tabIndex: 0, 'aria-label': t('messages'),
              onScroll: e => { const el = e.currentTarget; pinned.current = el.scrollHeight - el.clientHeight - el.scrollTop < 32 } },
              messages.length ? messages.map(m => h('article', { key: m.id, 'data-self': m.who === data.role },
                h('div', { className: 'xlr-row' }, h('b', { dir: 'auto' }, m.who), h('time', null, clock(m.t))),
                h('p', { dir: 'auto' }, m.text))) : h('div', { className: 'xlr-empty' }, data ? t('empty') : t(state)))
        }

        function Composer({ online, busy, notice, run, draft, setDraft, tooLong, over, canSend }) {
          return h('footer', null,
              h('textarea', { rows: 2, value: draft, 'aria-label': t('placeholder'), placeholder: t(online ? 'placeholder' : 'waiting'),
                onChange: e => setDraft(e.target.value), onKeyDown: e => {
                  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
                    e.preventDefault(); run('send')
                  }
                } }),
              h('div', { className: 'xlr-row' },
                h('small', { role: 'status', className: over || notice === 'error' ? 'xlr-error' : '' },
                  over ? t(tooLong?'legacyOver':'over') : notice === 'error' ? t('error') : online ? '⌘ / Ctrl + Enter' : t('waiting')),
                h('button', { type: 'button', className: 'xlr-send', disabled: !canSend, onClick: () => run('send') },
                  t(busy === 'send' ? 'sending' : 'send'))))
        }

        function Room({ useTabInfo }) {
          const { tab } = useTabInfo()
          const model = useRoomActions(tab)
          return h('section', { className: 'xlr', 'aria-label': t('title') }, h('style', null, css),
            h(Status, model),
            h('h3', null, t('messages')),
            h(Messages, { ...model, visible: tab.visible }),
            h(Composer, model))
        }
      },
    }
  },
})
