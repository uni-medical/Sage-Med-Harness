/* Native alpha.2 hero-slot adapter. Full registry, header and settings stay native.
 * Loaded by the owning client; this script registers no module-graph identity. */
window.QingnangNativePickerFactory = function (require) {
  const React = require('react')
  const {Menu, Toast, IconAgentPresetOutlineRegular, IconChevronDownOutlineRegular, IconWarningOutlineRegular} = require('@deepseek-ai/dsh-client-ui-primitives')
  const {useState, useEffect, useRef, useSyncExternalStore} = React, h = React.createElement
  const SLOT = 'conversation.hero.agentPreset', REVIEWER = 'qingnang-creator:reviewer', CREATOR = 'qingnang-creator:medical-create', RETRY = 'qingnang-picker:retry'
  const copy = (zh, en) => window.QingnangLocale?.get?.() === 'en' ? en : zh
  const builtin = {standard: ['presetStandardName', 'presetStandardDescription'], ptc: ['presetPtcName', 'presetPtcDescription'], minimal: ['presetMinimalName', 'presetMinimalDescription'], cordis: ['presetCordisName', 'presetCordisDescription']}
  const display = (option, t) => option.name === undefined && builtin[option.id]
    ? {name: t(builtin[option.id][0]), description: t(builtin[option.id][1])}
    : {name: option.name ?? option.id, description: option.description}
  const allowed = (id, saved, current = null) => !id.startsWith('qn-med:ephemeral:') && id !== REVIEWER && (id !== CREATOR || id === current) && (!id.startsWith('qn-med:') || saved.has(id))

  function apply(ctx) {
    const slots = ctx.slots
    if (!slots || !['entries', 'entriesOfSlot', 'register', 'subscribe'].every(name => typeof slots[name] === 'function')) throw Error('Native preset picker requires the alpha.2 SlotRegistry contract')
    let disposed = false, currentEntry = null, unshadow = null, reconciling = false, request = null, flight = null, sequence = 0
    const listeners = new Set()
    let snapshot = {status: 'idle', saved: new Set(), error: null}
    const library = {
      getSnapshot: () => snapshot,
      subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
      async refresh(force = false) {
        if (disposed) return false
        if (flight && !force) return flight
        request?.abort(); const controller = new AbortController(), generation = ++sequence
        request = controller
        snapshot = {status: 'loading', saved: new Set(), error: null}; for (const listener of [...listeners]) listener()
        const attempt = (async () => {
          await Promise.resolve()
          try {
            const response = await fetch('/api/qingnang-creator/creator', {method: 'GET', credentials: 'same-origin', cache: 'no-store', headers: {Accept: 'application/json'}, signal: controller.signal})
            if (!response.ok) throw Error('Saved agent list request failed')
            const data = await response.json()
            if (!Array.isArray(data?.agents) || !data.agents.every(row => row && typeof row.presetId === 'string' && row.presetId.trim())) throw Error('Saved agent list has an invalid format')
            if (disposed || controller.signal.aborted || generation !== sequence) return false
            snapshot = {status: 'ready', saved: new Set(data.agents.map(row => row.presetId)), error: null}
            for (const listener of [...listeners]) listener()
            return true
          } catch (error) {
            if (disposed || controller.signal.aborted || generation !== sequence) return false
            snapshot = {status: 'error', saved: new Set(), error: 'saved-agent-list-unavailable'}
            for (const listener of [...listeners]) listener()
            return false
          } finally { if (request === controller) { request = null; flight = null } }
        })()
        flight = attempt
        return attempt
      },
    }

    function QingnangSavedPresetSeat({sessionId, useSessionRetainInfo, useAgentPresetSeat, useDeveloperTools, load, select, dismissRefusal, introduced, t}) {
      const state = useAgentPresetSeat(value => value), developerTools = useDeveloperTools(value => value)
      const main = useSessionRetainInfo(info => sessionId === undefined || (info?.retainedBy.mainView ?? 0) > 0)
      const saved = useSyncExternalStore(library.subscribe, library.getSnapshot, library.getSnapshot)
      const [open, setOpen] = useState(false), [notice, setNotice] = useState(null), [, setLocale] = useState(0), alive = useRef(false)
      useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
      const loadNative = () => { Promise.resolve().then(load).catch(() => { if (alive.current) setNotice('native-roster-unavailable') }) }
      useEffect(() => { loadNative() }, [load])
      useEffect(() => window.QingnangLocale?.subscribe?.(() => setLocale(value => value + 1)), [])
      useEffect(() => { if (state.introduce) introduced() }, [state.introduce, introduced])
      useEffect(() => { setOpen(false) }, [developerTools])
      const options = state.options.filter(option => allowed(option.id, saved.saved, state.current) && (developerTools || !(option.name === undefined && ['ptc', 'minimal'].includes(option.id))))
      const chosen = state.options.find(option => option.id === state.current)
      const label = chosen ? display(chosen, t).name : state.current
      const failed = saved.status === 'error' || notice
      const retry = () => { setNotice(null); loadNative(); void library.refresh(true) }
      if (!main) return null
      // alpha.2 Menu.footer accepts MenuEntry[], not arbitrary React children.
      const footer = failed ? [{id: 'qingnang-picker:status', type: 'label', text: h('span', {role: 'status'}, copy('智能体列表暂不可用', 'Saved agents unavailable'))},
        {id: RETRY, label: copy('重试', 'Retry')}]
        : saved.status === 'loading' ? [{id: 'qingnang-picker:status', type: 'label', text: h('span', {role: 'status'}, copy('正在核对已保存智能体…', 'Checking saved agents…'))}] : undefined
      return h(React.Fragment, null,
        state.options.length > 0 && state.current !== '' ? h(Menu, {
          open, items: options.map(option => { const text = display(option, t); return {id: option.id, label: h('span', {style: {display: 'flex', flexDirection: 'column', maxWidth: 280}}, h('span', null, text.name), h('small', null, text.description ?? t('noDescription')))} }),
          selectedId: state.current, onClose: () => setOpen(false),
          onSelect: id => {
            if (id === RETRY) { retry(); return }
            // Recheck the live saved list: a removal/refresh may race an open menu.
            if (!options.some(option => option.id === id) || !allowed(id, library.getSnapshot().saved, state.current)) return
            setOpen(false)
            Promise.resolve().then(() => select(id)).catch(() => { if (alive.current) setNotice('native-selection-failed') })
          },
          align: 'start', portal: true, footer,
          anchor: h('button', {type: 'button', 'aria-haspopup': 'menu', 'aria-expanded': open,
            title: (typeof state.error === 'object' ? state.error?.reason : state.error) ?? t('seatHint'), disabled: state.busy,
            onClick: () => { if (!open) { loadNative(); void library.refresh() } setOpen(value => !value) },
            style: {display: 'inline-flex', alignItems: 'center', gap: 4, border: 0, borderRadius: 6, background: 'transparent', color: 'inherit', padding: '0 8px', minHeight: 28, maxWidth: 240, cursor: state.busy ? 'default' : 'pointer', font: 'inherit', fontSize: 13},
          }, h(IconAgentPresetOutlineRegular, null), h('span', {style: {overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap'}}, label), h(IconChevronDownOutlineRegular, null)),
        }) : failed ? h('span', {role: 'status'}, copy('智能体列表暂不可用', 'Saved agents unavailable'), ' ', h('button', {type: 'button', onClick: retry}, copy('重试', 'Retry'))) : null,
        state.error && typeof state.error === 'object' ? h(Toast, {text: t('switchRefused', {name: display(state.error.preset, t).name, reason: state.error.reason}), icon: h(IconWarningOutlineRegular, null), holdMs: 3600, onDone: () => dismissRefusal(state.error)}) : null)
    }

    function reconcile() {
      if (disposed || reconciling) return
      reconciling = true
      try {
        const entries = slots.entries(SLOT)
        const native = entries.find(entry => entry.component?.name === 'AgentPresetSeat' && typeof entry.inject === 'function')
        const winner = slots.entriesOfSlot(SLOT)[0]
        if (!native || winner && winner.component !== QingnangSavedPresetSeat && winner !== native) {
          unshadow?.(); unshadow = null; currentEntry = null
          return
        }
        if (native === currentEntry && unshadow) return
        unshadow?.(); unshadow = null; currentEntry = null
        unshadow = slots.register({name: SLOT, priority: (native.options.priority ?? 0) - 1, inject: native.inject, ...(native.locale === undefined ? {} : {locale: native.locale})}, QingnangSavedPresetSeat)
        currentEntry = native
      } finally { reconciling = false }
    }
    // SlotRegistry exposes key subscriptions; core.onMutate is not a public service API.
    const stopSlots = slots.subscribe(SLOT, reconcile)
    const refresh = () => { void library.refresh(true) }
    window.addEventListener('qingnang:agents-changed', refresh)
    window.addEventListener('focus', refresh)
    const dispose = () => {
      if (disposed) return
      disposed = true; request?.abort(); sequence += 1
      stopSlots(); window.removeEventListener('qingnang:agents-changed', refresh); window.removeEventListener('focus', refresh)
      unshadow?.(); unshadow = null; currentEntry = null; listeners.clear()
    }
    try { reconcile(); void library.refresh() } catch (error) { dispose(); throw error }
    return dispose
  }
  return {inject: ['slots'], apply}
}
