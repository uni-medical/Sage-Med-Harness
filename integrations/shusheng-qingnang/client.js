/** 书生·青囊 · Qingnang — client entry (single-file module factory, no build step).
 * Registers: sidebar panel icon + main keyed panel 'qingnang'.
 * Data comes from the host web API (/api/qingnang-creator/*) — real CLI/catalog data. */
window.__ModuleLoader__.load({
  id: 'sagemed-harness',
  factory(require) {
    const React = require('react')
    const { useState, useEffect, useMemo, useRef, useCallback } = React
    const h = React.createElement
    const uiText = source => window.QingnangLocale?.text(source) ?? source
    // Keep authored notices separate from user and backend text until render.
    const uiMessage = key => ({ uiMessageKey: key })
    const messageText = value => value?.uiMessageKey ? uiText(value.uiMessageKey)+(value.detail||'') : value
    function mountNativePicker(ctx) {
      let disposed=false,cleanup,script,notice,timer,retryTimer,sequence=0,autoRetries=0,unsubscribe,retryButton,renderNotice
      const clearRetry=()=>{window.clearTimeout?.(retryTimer);retryTimer=null}
      const removeNotice=()=>{notice?.remove();notice=null;retryButton=null;renderNotice=null;unsubscribe?.();unsubscribe=null}
      const removeScript=()=>{window.clearTimeout?.(timer);timer=null;if(script){script.onload=null;script.onerror=null;script.remove?.();script=null}}
      const failed=attempt=>{
        if(disposed||attempt!==sequence)return
        sequence++;removeScript()
        if(!notice&&autoRetries<2){
          const delay=autoRetries===0?1000:3000
          autoRetries++
          clearRetry()
          retryTimer=window.setTimeout?.(()=>{retryTimer=null;load()},delay)
          return
        }
        removeNotice()
        notice=document.createElement('div');notice.className='qnc-native-picker-warning';notice.setAttribute('role','alert')
        Object.assign(notice.style,{position:'fixed',left:'16px',bottom:'16px',zIndex:'1000',maxWidth:'calc(100vw - 32px)',boxSizing:'border-box',display:'flex',alignItems:'center',gap:'10px',padding:'10px 12px',border:'1px solid #c9c2ad',borderRadius:'8px',background:'#fff8e8',color:'#443b29',font:'13px/1.5 system-ui',boxShadow:'0 2px 10px #0002'})
        const text=document.createElement('span'),retry=document.createElement('button'),close=document.createElement('button')
        retryButton=retry;retry.type='button';retry.addEventListener('click',load)
        close.type='button';close.textContent='×';Object.assign(close.style,{border:'0',background:'transparent',color:'inherit',cursor:'pointer',fontSize:'16px',lineHeight:'1',padding:'0 4px'})
        close.addEventListener('click',removeNotice)
        const render=()=>{const en=window.QingnangLocale?.get()==='en';text.textContent=en?'Saved-agent menu could not load. All presets are temporarily shown.':'智能体菜单筛选未加载，暂时显示全部预设。';retry.textContent=retry.disabled?(en?'Retrying…':'正在重试…'):(en?'Retry':'重试');close.setAttribute('aria-label',en?'Close':'关闭')}
        renderNotice=render;render();const warning=notice
        const bindLocale=store=>{if(disposed||notice!==warning)return;unsubscribe?.();unsubscribe=store?.subscribe?.(render);render()}
        if(window.QingnangLocale)bindLocale(window.QingnangLocale)
        else void loadUiLocale().then(bindLocale).catch(()=>{})
        notice.appendChild(text);notice.appendChild(retry);notice.appendChild(close);document.body.appendChild(notice)
      }
      const load=()=>{
        if(disposed||retryButton?.disabled)return
        clearRetry();removeScript();if(retryButton){retryButton.disabled=true;renderNotice?.()}const attempt=++sequence
        script=document.createElement('script');script.src='/api/qingnang-creator/native-picker.js'
        script.onload=()=>{
          if(disposed||attempt!==sequence)return
          window.clearTimeout?.(timer);timer=null
          try {const release=window.QingnangNativePickerFactory(require).apply(ctx);if(typeof release!=='function')throw Error('Picker lifecycle unavailable');cleanup=release;autoRetries=0;removeScript();removeNotice()}
          catch {failed(attempt)}
        }
        script.onerror=()=>failed(attempt)
        timer=window.setTimeout?.(()=>failed(attempt),15000)
        document.head.appendChild(script)
      }
      load()
      return ()=>{disposed=true;sequence++;clearRetry();removeScript();removeNotice();cleanup?.()}
    }
    function loadUiLocale() {
      if (window.QingnangLocale) return Promise.resolve(window.QingnangLocale)
      if (window.__qingnangLocaleReady) return window.__qingnangLocaleReady
      window.__qingnangLocaleReady = new Promise(resolve => {
        const script = document.createElement('script')
        script.src = '/api/qingnang-creator/ui-locale.js'
        script.onload = () => resolve(window.QingnangLocale)
        script.onerror = () => { window.__qingnangLocaleReady = null; resolve(null) }
        document.head.appendChild(script)
      })
      return window.__qingnangLocaleReady
    }
    function useUiLocale() {
      const [locale, setLocale] = useState(() => window.QingnangLocale?.get() || 'zh')
      useEffect(() => {
        let disposed = false, unsubscribe
        loadUiLocale().then(store => { if (!disposed && store) { setLocale(store.get()); unsubscribe = store.subscribe(setLocale) } })
        return () => { disposed = true; unsubscribe?.() }
      }, [])
      return [locale, value => { loadUiLocale().then(store=>store?.set(value)) }]
    }

    /* ---------------- palette & styles ---------------- */
    const CSS = `
.qnc-root { display:flex; flex-direction:column; width:100%; max-width:100%; height:100%; min-width:0; min-height:0; overflow:hidden; background:#f7f3ea; color:#22302b; font-size:14px; }
.qnc-root * { box-sizing:border-box; }
.qnc-header { display:flex; align-items:center; gap:14px; padding:10px 16px 8px; border-bottom:1px solid #d8d2c2; flex-wrap:wrap; }
.qnc-brand { display:flex; align-items:center; gap:8px; font-weight:600; letter-spacing:0.5px; }
.qnc-brand svg { display:block; }
.qnc-locale { margin-left:auto; display:flex; align-items:center; gap:2px; white-space:nowrap; }
.qnc-locale button { font:inherit; font-size:12px; background:transparent; color:#758279; border:0; border-radius:5px; padding:5px 7px; cursor:pointer; }
.qnc-locale button[aria-pressed="true"] { color:#285b4c; background:#e5eee8; font-weight:600; }
.qnc-locale button:focus-visible { outline:2px solid #397b68; outline-offset:2px; }
.qnc-tabs { display:flex; gap:2px; }
.qnc-tab { border:1px solid transparent; background:transparent; color:#5a6b60; padding:6px 12px; border-radius:8px; cursor:pointer; font-size:14px; }
.qnc-tab:hover { background:#efe9da; }
.qnc-tab[data-active="1"] { background:#e7efe9; color:#1f4a3d; border-color:#bcd6c8; font-weight:600; }
.qnc-meta { margin-left:auto; color:#7a8177; font-size:12px; }
.qnc-body { flex:1; min-height:0; min-width:0; position:relative; display:flex; }
.qnc-root { min-height:0; overflow:hidden; }
.qnc-tabs { min-width:0; overflow-x:auto; max-width:100%; }
.qnc-tab { flex-shrink:0; }
.qnc-task { position:relative; display:flex; flex:1; min-width:0; min-height:0; overflow:hidden; }
.qnc-task-frame { display:block; border:0; width:100%; height:100%; min-width:0; min-height:0; flex:1; background:#f7f8f6; }
.qnc-task-status { position:absolute; inset:0; display:flex; align-items:center; justify-content:center; gap:10px; padding:20px; background:#f7f8f6; color:#52685d; font-size:13px; z-index:1; }
@media(max-width:700px) { .qnc-header { gap:8px; padding:8px 10px; } .qnc-tabs { flex:1 1 100%; } .qnc-meta { font-size:11px; } }
.qnc-toolbar { display:flex; gap:8px; align-items:center; padding:8px 12px; border-bottom:1px solid #e2dcc9; flex-wrap:wrap; }
.qnc-input { border:1px solid #c9c2ad; background:#fffdf6; border-radius:8px; padding:6px 10px; font-size:13px; min-width:220px; color:#22302b; }
.qnc-input:focus { outline:2px solid #2f8f7a55; border-color:#2f8f7a; }
.qnc-btn { border:1px solid #c9c2ad; background:#fffdf6; color:#22302b; border-radius:8px; padding:5px 12px; cursor:pointer; font-size:13px; }
.qnc-btn:hover { background:#efe9da; }
.qnc-btn[data-variant="primary"] { background:#2f8f7a; border-color:#26705f; color:#f6f2e7; }
.qnc-btn[data-variant="primary"]:hover { background:#26705f; }
.qnc-btn[data-active="1"] { background:#e7efe9; border-color:#2f8f7a; color:#1f4a3d; }
.qnc-btn:disabled { opacity:0.5; cursor:default; }
.qnc-chip { display:inline-flex; align-items:center; gap:4px; border:1px solid #c9c2ad; border-radius:999px; padding:2px 10px; font-size:12px; background:#fffdf6; color:#4d5c52; cursor:pointer; }
.qnc-chip[data-active="1"] { background:#2f8f7a; color:#f6f2e7; border-color:#26705f; }
.qnc-scroll { overflow:auto; padding:14px 16px; }
.qnc-cards { display:grid; grid-template-columns:repeat(auto-fill,minmax(280px,1fr)); gap:12px; }
.qnc-card { border:1px solid #ddd6c4; background:#fffdf6; border-radius:10px; padding:12px 14px; cursor:pointer; display:flex; flex-direction:column; gap:6px; }
.qnc-card:hover { border-color:#2f8f7a; box-shadow:0 1px 6px #2f8f7a22; }
.qnc-card-title { display:flex; align-items:baseline; gap:8px; flex-wrap:wrap; }
.qnc-card-name { font-weight:600; font-size:14px; word-break:break-all; }
.qnc-muted { color:#7a8177; font-size:12px; }
.qnc-badges { display:flex; gap:6px; flex-wrap:wrap; }
.qnc-badge { font-size:11px; border-radius:6px; padding:1px 7px; border:1px solid; }
.qnc-badge[data-kind="type"] { border-color:#9db8ac; color:#2f5d53; background:#e7efe9; }
.qnc-badge[data-kind="star"] { border-color:#d8c48f; color:#7c6420; background:#f6edd6; }
.qnc-badge[data-kind="static"] { border-color:#9db8ac; color:#1f4a3d; background:#e7efe9; }
.qnc-badge[data-kind="judge-hold"] { border-color:#c98d7c; color:#8a3d24; background:#f7e3da; }
.qnc-badge[data-kind="judge-review"] { border-color:#d8b96f; color:#7c6420; background:#f6ecd4; }
.qnc-badge[data-kind="judge-ok"] { border-color:#9db8ac; color:#2f5d53; background:#e7efe9; }
.qnc-badge[data-kind="cand"] { border-color:#c9c2ad; color:#6b7368; background:#f1ecdd; }
.qnc-cap { font-size:12px; color:#5a6b60; line-height:1.5; }
.qnc-cap b { color:#3c4a41; font-weight:600; }
.qnc-id { font-family:ui-monospace,Consolas,monospace; font-size:12px; color:#5a6b60; word-break:break-all; }
.qnc-drawer { position:absolute; top:0; right:0; bottom:0; width:min(420px,92%); background:#fffdf6; border-left:1px solid #d8d2c2; box-shadow:-6px 0 24px #22302b14; display:flex; flex-direction:column; z-index:30; }
.qnc-drawer-head { display:flex; align-items:center; gap:8px; padding:10px 14px; border-bottom:1px solid #e2dcc9; }
.qnc-drawer-head h3 { margin:0; font-size:15px; flex:1; word-break:break-all; }
.qnc-drawer-body { flex:1; overflow:auto; padding:12px 16px 24px; }
.qnc-section { margin:14px 0; }
.qnc-section h4 { margin:0 0 6px; font-size:13px; color:#1f4a3d; border-bottom:1px dashed #c9c2ad; padding-bottom:4px; }
.qnc-kv { display:grid; grid-template-columns:88px 1fr; gap:4px 10px; font-size:13px; }
.qnc-kv dt { color:#7a8177; } .qnc-kv dd { margin:0; word-break:break-all; }
.qnc-domains { display:flex; flex-direction:column; gap:3px; }
.qnc-domain { display:grid; grid-template-columns:210px 1fr 34px; gap:8px; font-size:12px; align-items:center; }
.qnc-bar { height:8px; background:#e7e0cd; border-radius:4px; overflow:hidden; }
.qnc-bar>span { display:block; height:100%; border-radius:4px; }
.qnc-dims { display:grid; grid-template-columns:repeat(auto-fill,minmax(150px,1fr)); gap:8px; }
.qnc-dim { border:1px solid #ddd6c4; border-radius:8px; padding:6px 8px; font-size:12px; background:#f7f3ea; }
.qnc-dim b { display:block; font-size:14px; margin-top:2px; }
.qnc-rating { display:inline-grid; grid-template-columns:repeat(5,12px); gap:2px; vertical-align:-1px; }
.qnc-rating i { width:12px; height:12px; border-radius:3px; background:#e0d9c4; }
.qnc-rating i[data-on="1"] { background:#2f8f7a; }
.qnc-rating i[data-on="1"][data-low="1"] { background:#b5853b; }
.qnc-map-workspace { display:flex; flex:1; min-height:0; min-width:0; background:#0c1722; }
.qnc-map-stage { position:relative; flex:1; min-width:0; min-height:0; background:#0c1722; overflow:hidden; }
.qnc-map { position:absolute; inset:0; width:100%; height:100%; display:block; cursor:grab; touch-action:none; }
.qnc-map[data-boxing="1"] { cursor:crosshair; }
.qnc-map-topics { position:absolute; z-index:2; top:10px; left:12px; right:190px; display:flex; gap:5px; overflow-x:auto; scrollbar-width:thin; pointer-events:none; }
.qnc-map-caption { position:absolute; z-index:2; top:12px; right:12px; text-align:right; pointer-events:none; }
.qnc-map-caption-main { color:#e3edf1; font-size:13px; font-weight:600; letter-spacing:.4px; }
.qnc-map-caption-sub { color:#7894a3; font-size:9px; letter-spacing:2.4px; text-transform:uppercase; margin-top:1px; }
.qnc-map-topic { pointer-events:auto; flex:0 0 auto; border:1px solid rgba(140,170,185,.18); border-radius:9px; color:#bac8cd; background:rgba(13,25,38,.66); backdrop-filter:blur(10px); padding:5px 9px; font-size:11px; cursor:pointer; transition:border-color .15s,color .15s; }
.qnc-map-topic:hover { border-color:rgba(95,216,192,.55); color:#e3eee9; }
.qnc-map-topic[data-active="1"] { border-color:#5fd8c0aa; color:#eafff7; background:rgba(40,69,63,.75); }
.qnc-map-topic small { display:block; opacity:.68; font-size:10px; }
.qnc-map-controls { position:absolute; z-index:2; left:12px; bottom:48px; display:flex; gap:5px; }
.qnc-map-controls .qnc-btn { color:#cad5d5; background:rgba(13,25,38,.66); backdrop-filter:blur(10px); border-color:rgba(140,170,185,.18); }
.qnc-map-controls .qnc-btn:hover { border-color:rgba(95,216,192,.55); }
.qnc-map-hud { position:absolute; left:12px; bottom:10px; color:#9fb3a8; font-size:12px; background:rgba(13,25,38,.66); backdrop-filter:blur(10px); border:1px solid rgba(140,170,185,.16); border-radius:10px; padding:4px 10px; pointer-events:none; }
.qnc-map-legend { position:absolute; right:12px; bottom:10px; color:#9fb3a8; font-size:11px; background:rgba(13,25,38,.66); backdrop-filter:blur(10px); border:1px solid rgba(140,170,185,.16); border-radius:10px; padding:5px 10px; display:flex; gap:8px; pointer-events:none; }
.qnc-map-legend i { display:inline-block; width:8px; height:8px; border-radius:50%; margin-right:4px; }
.qnc-map-inspector { width:320px; flex:0 0 320px; overflow:auto; background:linear-gradient(180deg,#faf7ef,#f4efe2); color:#22302b; border-left:1px solid #35434a; padding:16px 14px; }
.qnc-map-inspector h3 { margin:3px 0 10px; font-size:17px; line-height:1.35; letter-spacing:.2px; }
.qnc-map-inspector h4 { margin:16px 0 6px; font-size:11.5px; color:#49645b; text-transform:uppercase; letter-spacing:.7px; border-bottom:1px solid #e2dac6; padding-bottom:4px; }
.qnc-map-inspector p { margin:6px 0; font-size:12px; line-height:1.55; color:#617067; }
.qnc-map-inspector section.qnc-cap { background:#ffffffd9; border:1px solid #e6dfcd; border-radius:10px; padding:10px 12px; margin:8px 0; box-shadow:0 1px 3px #22302b14; }
.qnc-map-inspector .qnc-id { font-size:10px; background:#22302b0a; border-radius:5px; padding:2px 6px; display:inline-block; margin:1px 0; word-break:break-all; }
.qnc-map-inspector .qnc-btn { margin-top:6px; }
.qnc-map-topicrow { display:flex; justify-content:space-between; align-items:center; gap:8px; width:100%; border:1px solid #e6dfcd; border-radius:8px; padding:7px 10px; margin:4px 0; background:#ffffffb3; text-align:left; color:#1f4a3d; cursor:pointer; font-size:12.5px; transition:background .15s,border-color .15s; }
.qnc-map-topicrow:hover { border-color:#2f8f7a; background:#eef5ef; }
.qnc-map-topicrow span:last-child { color:#8a9a90; font-size:11px; }
.qnc-basket-row { display:flex; align-items:center; gap:8px; padding:6px 9px; margin:4px 0; border:1px solid #e6dfcd; border-radius:8px; background:#ffffffb3; font-size:12px; }
.qnc-basket-row span { flex:1; min-width:0; word-break:break-word; }
.qnc-map-inspector .qnc-empty { color:#97a69c; font-size:12px; font-style:italic; }
.qnc-selinfo { position:absolute; left:12px; top:54px; background:#f7f3eaee; border:1px solid #d8d2c2; border-radius:6px; padding:8px 10px; font-size:12px; color:#22302b; max-width:min(340px,76%); max-height:40%; overflow:auto; z-index:3; }
.qnc-selinfo .qnc-btn { margin-top:6px; }
@media (max-width:760px) {
  .qnc-map-inspector { width:170px; flex-basis:170px; padding:10px 8px; }
  .qnc-map-topic { padding:4px 6px; font-size:10px; }
  .qnc-map-legend { display:none; }
}
@media (max-width:520px) {
  .qnc-map-workspace { flex-direction:column; }
  .qnc-map-stage { flex:1 1 58%; min-height:240px; }
  .qnc-map-topics { flex-wrap:wrap; overflow-x:visible; }
  .qnc-map-inspector { width:auto; flex:0 0 36%; min-height:150px; border-left:0; border-top:1px solid #35434a; }
}
.qnc-table { width:100%; border-collapse:collapse; font-size:13px; }
.qnc-table th { text-align:left; color:#5a6b60; font-weight:600; border-bottom:1px solid #d8d2c2; padding:6px 8px; font-size:12px; }
.qnc-table td { border-bottom:1px solid #e7e0cd; padding:6px 8px; vertical-align:top; }
.qnc-agents { display:flex; gap:16px; height:100%; min-height:0; }
.qnc-root-creator {
 --qc-bg:light-dark(#f7f8f5,#171d19); --qc-paper:light-dark(#fff,#202922); --qc-text:light-dark(#26352d,#e8eee9);
 --qc-muted:light-dark(#65766a,#b0c0b4); --qc-line:light-dark(#dce3dc,#39483d); --qc-soft:light-dark(#edf2ec,#2a382d);
 --qc-accent:light-dark(#295c46,#abd0b6); --qc-on:light-dark(#fff,#162a1c);
 background:var(--qc-bg); color:var(--qc-text); font-family:'Segoe UI','Microsoft YaHei',sans-serif; container-type:inline-size; container-name:qnc-panel;
}
.qnc-root-creator .qnc-header { padding:14px 24px; gap:28px; border-color:var(--qc-line); background:var(--qc-paper); }
.qnc-root-creator .qnc-brand { letter-spacing:2px; }
.qnc-root-creator .qnc-tab { font-size:12px; color:var(--qc-muted); border:0; border-radius:6px; padding:6px 10px; }
.qnc-root-creator .qnc-tab:hover,.qnc-root-creator .qnc-tab[data-active="1"] { background:var(--qc-soft); color:var(--qc-accent); }
.qnc-creator { display:flex; flex:1; flex-direction:column; min-width:0; min-height:0; line-height:1.65; }
.qnc-creator button,.qnc-creator input,.qnc-creator textarea,.qnc-creator summary { font-family:inherit; }
.qnc-creator button:focus-visible,.qnc-creator input:focus-visible,.qnc-creator summary:focus-visible { outline:2px solid var(--qc-accent); outline-offset:3px; }
.qnc-creator button:disabled { opacity:.45; cursor:default; }
.qnc-creator-toolbar { display:flex; align-items:center; gap:8px; flex-wrap:wrap; padding:10px 24px; min-height:52px; }
.qnc-creator-toolbar-actions { margin-left:auto; display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
.qnc-creator-mode,.qnc-creator-icon-button,.qnc-creator-contract { display:inline-flex; align-items:center; justify-content:center; gap:6px; border:0; border-radius:7px; padding:6px 9px; background:transparent; color:var(--qc-muted); font-size:12px; cursor:pointer; }
.qnc-creator-mode:hover,.qnc-creator-icon-button:hover,.qnc-creator-contract:hover { background:var(--qc-soft); color:var(--qc-accent); }
.qnc-creator-mode[aria-pressed="true"],.qnc-creator-mode[aria-expanded="true"] { color:var(--qc-accent); background:var(--qc-soft); }
.qnc-creator-more { position:relative; z-index:5; }
.qnc-creator-more summary { list-style:none; cursor:pointer; padding:0 10px; font-weight:700; border-radius:6px; }
.qnc-creator-more > div { position:absolute; right:0; width:172px; padding:6px; background:var(--qc-paper); border:1px solid var(--qc-line); border-radius:10px; box-shadow:0 8px 24px #0001; }
.qnc-creator-more button { display:block; border:0; background:transparent; color:var(--qc-text); padding:9px; width:100%; text-align:left; cursor:pointer; border-radius:5px; font-size:12px; }
.qnc-creator-more button:hover { background:var(--qc-soft); }
.qnc-creator-layout { display:grid; grid-template-columns:minmax(0,1fr); flex:1; min-height:0; position:relative; }
.qnc-creator-layout[data-records="open"] { grid-template-columns:minmax(0,1fr) 320px; }
.qnc-creator-chat { display:flex; flex-direction:column; min-width:0; min-height:0; position:relative; }
.qnc-creator-native { display:flex; flex:1; min-height:0; min-width:0; overflow:hidden; }
.qnc-creator-native > * { flex:1; min-width:0; min-height:0; }
.qnc-creator-welcome { flex:1; min-height:0; overflow:auto; padding:44px 28px 28px; }
.qnc-creator-welcome-inner { max-width:684px; margin:0 auto; }
.qnc-creator-eyebrow { display:flex; align-items:center; gap:12px; color:var(--qc-accent); font-size:11px; letter-spacing:3px; margin:0 0 20px; }
.qnc-creator-eyebrow:before { content:''; width:28px; height:1px; background:var(--qc-accent); }
.qnc-creator-welcome h2 { font:400 clamp(26px,3vw,36px)/1.5 'Noto Serif SC','Source Han Serif SC','SimSun',serif; margin:0; letter-spacing:1px; overflow-wrap:anywhere; }
.qnc-creator-welcome h2 span { color:var(--qc-accent); }
.qnc-creator-subtitle { font-size:13px; color:var(--qc-muted); margin:18px 0 26px; max-width:540px; }
.qnc-creator-suggestions { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:10px; margin:0 0 26px; }
.qnc-creator-suggestions button { display:grid; gap:7px; align-content:start; min-width:0; text-align:left; padding:15px 14px; border:1px solid var(--qc-line); border-radius:11px; background:var(--qc-paper); color:var(--qc-text); cursor:pointer; }
.qnc-creator-suggestions button:hover { border-color:var(--qc-accent); background:var(--qc-soft); }
.qnc-creator-suggestions svg { color:var(--qc-accent); margin-bottom:4px; }
.qnc-creator-suggestions span { font-size:13px; font-weight:500; }
.qnc-creator-suggestions small { font-size:11px; color:var(--qc-muted); line-height:1.65; }
.qnc-creator-composer { border:1px solid light-dark(#bccbbf,#607566); border-radius:15px; background:var(--qc-paper); box-shadow:0 5px 18px #29452c08; padding:16px 14px 10px; }
.qnc-creator-composer:focus-within { border-color:var(--qc-accent); box-shadow:0 0 0 2px var(--qc-soft); }
.qnc-creator-composer textarea { display:block; width:100%; min-height:76px; max-height:240px; resize:vertical; border:0; outline:0; background:transparent; color:var(--qc-text); padding:0 3px; font-size:13px; line-height:1.8; }
.qnc-creator-composer textarea::placeholder { color:var(--qc-muted); opacity:.85; }
.qnc-creator-composer-tools { display:flex; align-items:center; gap:5px; flex-wrap:wrap; margin-top:12px; }
.qnc-creator-composer-tools button { display:inline-flex; align-items:center; justify-content:center; gap:5px; border:0; border-radius:7px; background:transparent; color:var(--qc-muted); font-size:11px; padding:5px 7px; cursor:pointer; min-height:30px; }
.qnc-creator-composer-tools button:hover { background:var(--qc-soft); }
.qnc-creator-composer-tools .qnc-creator-send { margin-left:auto; width:34px; height:34px; background:var(--qc-accent); color:var(--qc-on); border-radius:9px; }
.qnc-creator-send .qnc-spinner { margin:0; border-color:currentColor; border-right-color:transparent; }
.qnc-creator-under { display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap; font-size:11px; color:var(--qc-muted); padding:10px 2px 0; }
.qnc-creator-under button { border:0; background:transparent; color:var(--qc-muted); font-size:11px; padding:3px 0; cursor:pointer; }
.qnc-creator-under button:hover { text-decoration:underline; }
.qnc-creator-settings { border:1px solid var(--qc-line); background:var(--qc-paper); border-radius:12px; padding:16px; margin-bottom:12px; font-size:12px; }
.qnc-creator-settings-head { display:flex; align-items:center; justify-content:space-between; gap:10px; margin-bottom:10px; }
.qnc-creator-settings-head b { font-weight:500; }
.qnc-creator-settings p { margin:10px 0 0; color:var(--qc-muted); font-size:11px; }
.qnc-creator-round-options { display:flex; gap:7px; align-items:center; flex-wrap:wrap; }
.qnc-creator-round-options button { border:1px solid var(--qc-line); border-radius:7px; background:transparent; color:var(--qc-text); padding:5px 12px; cursor:pointer; }
.qnc-creator-round-options button[aria-pressed="true"] { background:var(--qc-accent); color:var(--qc-on); border-color:var(--qc-accent); }
.qnc-creator-round-options label { display:flex; align-items:center; gap:8px; font-size:11px; color:var(--qc-muted); }
.qnc-creator-round-options input { border:1px solid var(--qc-line); background:var(--qc-bg); border-radius:6px; color:var(--qc-text); width:60px; padding:5px 7px; }
.qnc-creator-session-bar { display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap; padding:8px 24px; color:var(--qc-muted); font-size:12px; border-bottom:1px solid var(--qc-line); }
.qnc-creator-contract { font-size:11px; }
.qnc-creator-note { padding:10px 24px; font-size:12px; color:var(--qc-muted); border-bottom:1px solid var(--qc-line); overflow-wrap:anywhere; }
.qnc-creator-alert { margin:0 14px 8px; border-radius:8px; padding:12px 14px; background:light-dark(#fff2df,#3a3020); color:light-dark(#78471b,#eed6ad); line-height:1.6; overflow-wrap:anywhere; font-size:12px; max-height:200px; overflow:auto; }
.qnc-creator-alert ul { margin:6px 0; padding-left:20px; }
.qnc-creator-side { overflow:auto; border-left:1px solid var(--qc-line); padding:18px; background:var(--qc-paper); }
.qnc-creator-side-head { display:flex; align-items:center; justify-content:space-between; font-size:14px; font-weight:500; margin:0 0 24px; }
.qnc-creator-side .qnc-muted { color:var(--qc-muted); line-height:1.7; font-size:11px; }
.qnc-creator-side h4 { margin:4px 0 10px; font-size:12px; font-weight:500; }
.qnc-creator-side section + section { margin-top:24px; }
.qnc-creator-record { display:block; width:100%; text-align:left; border:1px solid var(--qc-line); background:var(--qc-paper); color:inherit; border-radius:9px; padding:12px; margin:8px 0; overflow-wrap:anywhere; font-size:12px; }
button.qnc-creator-record { cursor:pointer; }
.qnc-studio button.qnc-creator-record { display:block; text-align:left; }
.qnc-creator-record[data-active="1"] { border-color:var(--qc-accent); background:var(--qc-soft); }
.qnc-creator-record-title { display:flex; gap:8px; flex-wrap:wrap; justify-content:space-between; align-items:baseline; font-weight:500; margin-bottom:5px; }
.qnc-creator-tag { border-radius:5px; background:var(--qc-soft); color:var(--qc-accent); font-size:10px; padding:2px 6px; }
.qnc-creator-history { list-style:none; padding:0; margin:8px 0; }
.qnc-creator-history li { border-left:2px solid var(--qc-line); padding:6px 0 10px 10px; margin:0 0 6px; font-size:12px; overflow-wrap:anywhere; }
.qnc-creator-json { white-space:pre-wrap; overflow-wrap:anywhere; max-height:220px; overflow:auto; font-size:11px; background:var(--qc-soft); padding:8px; border-radius:5px; }
.qnc-creator-side .qnc-btn { background:var(--qc-soft); color:var(--qc-accent); border-color:var(--qc-line); font-size:11px; }
@media(max-width:1050px) { .qnc-creator-layout[data-records="open"] { grid-template-columns:minmax(0,1fr) 280px; } }
@media(max-width:760px) { .qnc-creator-layout[data-records="open"] { grid-template-columns:minmax(0,1fr); } .qnc-creator-side { position:absolute; inset:0 0 0 auto; z-index:4; width:min(360px,100%); box-shadow:-8px 0 28px #0001; } .qnc-creator-welcome { padding:28px 22px; } .qnc-root-creator .qnc-header { padding:12px 16px; gap:12px; } }
@media(max-width:480px) { .qnc-creator-welcome { padding:24px 16px; } .qnc-creator-toolbar { padding:10px 12px; gap:4px; } .qnc-creator-suggestions { gap:6px; } .qnc-creator-suggestions button { padding:12px 9px; } .qnc-creator-suggestions span { font-size:12px; } .qnc-creator-suggestions small { display:none; } .qnc-creator-composer-tools { gap:2px; } .qnc-creator-composer-tools button { padding:5px; } }
@container qnc-panel (max-width:760px) { .qnc-creator-layout[data-records="open"] { grid-template-columns:minmax(0,1fr); } .qnc-creator-side { position:absolute; inset:0 0 0 auto; z-index:4; width:min(360px,100%); box-shadow:-8px 0 28px #0001; } .qnc-creator-welcome { padding:28px 22px; } .qnc-root-creator .qnc-header { padding:12px 16px; gap:12px; } .qnc-root-creator .qnc-tabs { max-width:100%; overflow:auto; } }
@container qnc-panel (max-width:480px) { .qnc-creator-welcome { padding:24px 16px; } .qnc-creator-welcome h2 { font-size:26px; } .qnc-creator-toolbar { padding:10px 12px; gap:4px; } .qnc-creator-suggestions { gap:6px; } .qnc-creator-suggestions button { padding:12px 9px; } .qnc-creator-suggestions span { font-size:12px; } .qnc-creator-suggestions small { display:none; } .qnc-creator-composer-tools { gap:2px; } .qnc-creator-composer-tools button { padding:5px; } }
.qnc-agent-list { width:300px; border-right:1px solid #e2dcc9; overflow:auto; padding:10px 8px; }
.qnc-agent-item { border:1px solid #ddd6c4; background:#fffdf6; border-radius:10px; padding:10px 12px; margin-bottom:8px; cursor:pointer; }
.qnc-agent-item[data-active="1"] { border-color:#2f8f7a; background:#e7efe9; }
.qnc-agent-editor { flex:1; overflow:auto; padding:14px 18px; min-width:0; }
.qnc-field { display:flex; flex-direction:column; gap:4px; margin:10px 0; }
.qnc-field label { font-size:12px; color:#5a6b60; }
.qnc-textarea { border:1px solid #c9c2ad; background:#fffdf6; border-radius:8px; padding:8px 10px; font-size:13px; min-height:110px; resize:vertical; color:#22302b; font-family:inherit; }
.qnc-versions { font-size:12px; }
.qnc-versions li { margin:2px 0; }
.qnc-empty { color:#7a8177; padding:24px; text-align:center; }
.qnc-spinner { display:inline-block; width:14px; height:14px; border:2px solid #2f8f7a44; border-top-color:#2f8f7a; border-radius:50%; animation:qnc-spin 0.9s linear infinite; vertical-align:-2px; margin-right:6px; }
@keyframes qnc-spin { to { transform:rotate(360deg); } }
.qnc-state { display:inline-block; font-size:12px; border-radius:6px; padding:1px 8px; border:1px solid #c9c2ad; }
.qnc-state[data-s="adopted"] { background:#e7efe9; color:#1f4a3d; border-color:#9db8ac; }
.qnc-state[data-s="evaluated"] { background:#f6ecd4; color:#7c6420; border-color:#d8b96f; }
.qnc-state[data-s="rejected"],.qnc-state[data-s="failed"] { background:#f7e3da; color:#8a3d24; border-color:#c98d7c; }
.qnc-iconbtn { width:32px; height:32px; display:flex; align-items:center; justify-content:center; border-radius:8px; border:none; background:transparent; cursor:pointer; color:inherit; }
.qnc-iconbtn:hover { background:#ffffff22; }
.qnc-iconbtn[data-active="1"] { background:#e7efe9; }

/* Approved task-first studio (Direction 3 refined · Option B unified workbench). Native conversation controls retain the Host's own behavior. */
.qnc-root-studio{--qnc-studio-bg:light-dark(#f8faf8,#141916);--qnc-studio-paper:light-dark(#ffffff,#1d2420);--qnc-studio-ink:light-dark(#152620,#e8efe9);--qnc-studio-muted:light-dark(#64776e,#9db0a4);--qnc-studio-line:light-dark(#dfe8e2,#2f3d35);--qnc-studio-line-soft:light-dark(#edf2ef,#25312a);--qnc-studio-soft:light-dark(#ebf4ef,#25342b);--qnc-studio-pine:light-dark(#195440,#6ec49e);--qnc-studio-pine-deep:light-dark(#113b2d,#8bd4b3);--qnc-studio-pine-line:light-dark(#b7d5c7,#385a49);--qnc-studio-on:light-dark(#ffffff,#10241b);--dsw-alias-button-info-fill:light-dark(#195440,#398465);--dsw-alias-button-info-hover:light-dark(#113b2d,#489977);background:var(--qnc-studio-bg);color:var(--qnc-studio-ink);font-family:'Segoe UI','Microsoft YaHei UI','Microsoft YaHei',sans-serif;container-type:inline-size}
.qnc-root-studio .qnc-header{padding:0 24px;gap:26px;min-height:54px;background:var(--qnc-studio-paper);border-bottom:1px solid var(--qnc-studio-line);flex-shrink:0}
.qnc-root-studio .qnc-brand{border:0;padding:0;background:transparent;color:inherit;font-size:15.5px;font-weight:600;letter-spacing:1.4px;cursor:pointer}
.qnc-root-studio[lang="en"] .qnc-brand{letter-spacing:-0.01em;font-weight:600;font-family:'Segoe UI',-apple-system,BlinkMacSystemFont,sans-serif}
.qnc-root-studio .qnc-tabs{gap:18px;align-self:stretch;overflow:visible;align-items:stretch}
.qnc-root-studio .qnc-tab{position:relative;border:0;border-radius:0;min-height:54px;padding:0 3px;color:var(--qnc-studio-muted);font-size:13px;background:transparent;white-space:nowrap;transition:color .14s}
.qnc-root-studio .qnc-tab[data-active="1"]{font-weight:600;color:var(--qnc-studio-pine);background:transparent}
.qnc-root-studio .qnc-tab[data-active="1"]:after{content:'';position:absolute;bottom:-1px;left:2px;right:2px;height:2px;border-radius:2px 2px 0 0;background:var(--qnc-studio-pine)}
.qnc-root-studio .qnc-tab:hover{background:transparent;color:var(--qnc-studio-ink)}
.qnc-header-right{margin-left:auto;display:flex;align-items:center;gap:10px;position:relative}
.qnc-version-btn{border:1px solid var(--qnc-studio-line);background:transparent;color:var(--qnc-studio-muted);border-radius:999px;padding:3px 9px;font-size:11px;cursor:pointer;line-height:1.4}
.qnc-version-btn:hover{color:var(--qnc-studio-ink);border-color:var(--qnc-studio-pine)}
.qnc-version-pop{position:absolute;right:0;top:calc(100% + 8px);width:260px;z-index:35;background:var(--qnc-studio-paper);border:1px solid var(--qnc-studio-line);border-radius:12px;padding:14px;box-shadow:0 12px 32px #142e2118;display:flex;flex-direction:column;gap:10px;font-size:12px}
.qnc-version-pop-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.qnc-version-pop-head strong{font-size:13px;font-weight:600}
.qnc-version-pop p{margin:0;color:var(--qnc-studio-muted);line-height:1.6;overflow-wrap:anywhere}
.qnc-version-pop-actions{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.qnc-version-pop button{border:1px solid var(--qnc-studio-line);background:var(--qnc-studio-soft);color:var(--qnc-studio-ink);border-radius:7px;padding:5px 10px;font-size:12px;cursor:pointer}
.qnc-version-pop button:disabled{opacity:.5;cursor:default}
.qnc-version-pop a{color:var(--qnc-studio-pine);font-size:12px;text-decoration:none}
.qnc-version-pop a:hover{text-decoration:underline}
.qnc-studio-host{display:flex;flex:1;width:100%;max-width:100%;min-width:0;min-height:0;overflow:hidden}
.qnc-studio-host[hidden]{display:none!important}
.qnc-task-authorization{display:flex;flex-direction:column;gap:6px;max-width:740px;width:calc(100% - 48px);margin:8px auto;padding:12px 14px;border:1px solid var(--qnc-studio-line);border-radius:12px;background:var(--qnc-studio-paper);font-size:12px;max-height:240px;overflow:auto}.qnc-task-authorization>span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.qnc-task-authorization>small{font-size:11px;color:var(--qnc-studio-muted)}.qnc-task-authorization .qnc-studio-actions{justify-content:flex-end}.qnc-authorization-limits{display:flex;gap:16px;flex-wrap:wrap}.qnc-authorization-limits label{display:flex;gap:6px;align-items:center}.qnc-authorization-limits input{width:72px;background:transparent;color:inherit;border:1px solid var(--qnc-studio-line);border-radius:6px;padding:5px}.qnc-configuration-ready{display:flex;gap:12px;align-items:center;justify-content:space-between;padding:8px 14px;margin:8px 24px;background:var(--qnc-studio-soft);border-radius:9px;font-size:12px}.qnc-api-configuration{width:100%}.qnc-api-inline{padding:0 24px;max-width:780px;margin:0 auto}.qnc-api-inline .qnc-api-form{padding:12px 14px;gap:8px;max-height:240px;overflow:auto;margin:8px 0}.qnc-api-inline .qnc-api-form>small{font-size:11px}.qnc-api-inline .qnc-api-form input{padding:7px 10px}.qnc-api-inline .qnc-studio-actions{justify-content:flex-end}.qnc-api-form{display:flex;flex-direction:column;gap:12px;padding:16px;margin-top:10px;border:1px solid var(--qnc-studio-line);border-radius:12px;background:var(--qnc-studio-bg)}.qnc-api-form>small{overflow-wrap:anywhere;line-height:1.6}.qnc-api-form label{display:flex;flex-direction:column;gap:6px}.qnc-api-form input{width:100%;box-sizing:border-box;border:1px solid var(--qnc-studio-line);border-radius:8px;padding:9px 12px;background:transparent;color:inherit;font:inherit}.qnc-api-form input:focus{outline:2px solid var(--qnc-studio-pine);outline-offset:2px}
.qnc-studio{display:flex;flex-direction:column;flex:1;width:100%;max-width:100%;min-width:0;min-height:0;position:relative;overflow:hidden}
.qnc-studio :where(button):not(:where(.qnc-studio-composer *, .qnc-studio-live *)){font:inherit;font-size:13px;color:inherit;display:inline-flex;align-items:center;justify-content:center;gap:7px;border:1px solid transparent;border-radius:8px;padding:7px 10px;background:transparent;cursor:pointer;line-height:1.5}
.qnc-studio :where(button):not(:where(.qnc-studio-composer *, .qnc-studio-live *)):hover{background:var(--qnc-studio-soft)}
.qnc-studio :where(button):not(:where(.qnc-studio-composer *, .qnc-studio-live *)):disabled{opacity:.45;cursor:default}
.qnc-studio .qnc-studio-primary{background:var(--qnc-studio-pine);color:var(--qnc-studio-on);padding:9px 13px;border-color:var(--qnc-studio-pine)}
.qnc-studio .qnc-studio-primary:hover{filter:brightness(1.06)}
.qnc-studio .qnc-save-dialog{margin:auto;width:min(340px,90vw);padding:20px;border:1px solid var(--qnc-studio-line);border-radius:14px;background:var(--qnc-studio-paper);color:var(--qnc-studio-ink);font:inherit;font-size:14px;line-height:1.6;white-space:normal;text-align:left}
.qnc-save-dialog::backdrop{background:rgb(0 0 0 / 28%)}
.qnc-save-dialog .qnc-studio-actions{justify-content:flex-end;margin-top:18px}
.qnc-studio .qnc-studio-link{color:var(--qnc-studio-pine);font-size:12px;padding:4px 6px}
.qnc-studio :where(h1):not(:where(.qnc-studio-composer *, .qnc-studio-live *)),.qnc-studio :where(h2):not(:where(.qnc-studio-composer *, .qnc-studio-live *)),.qnc-studio :where(h3):not(:where(.qnc-studio-composer *, .qnc-studio-live *)),.qnc-studio :where(p):not(:where(.qnc-studio-composer *, .qnc-studio-live *)){margin:0}
.qnc-studio :where(h2):not(:where(.qnc-studio-composer *, .qnc-studio-live *)){font-size:18px;font-weight:500}.qnc-studio :where(h3):not(:where(.qnc-studio-composer *, .qnc-studio-live *)){font-size:14px;font-weight:500}
.qnc-studio :where(small):not(:where(.qnc-studio-composer *, .qnc-studio-live *)){font-size:12px;color:var(--qnc-studio-muted)}
.qnc-studio-shell{display:flex;flex:1;min-width:0;min-height:0;position:relative;overflow:hidden}
.qnc-studio-main{display:flex;flex-direction:column;flex:1;min-width:0;min-height:0;position:relative;overflow:hidden}
.qnc-studio-main[data-welcome="1"]{background:radial-gradient(64% 48% at 50% 0%,light-dark(rgba(25,84,64,.08),rgba(110,196,158,.11)),transparent 72%)}
.qnc-rail{width:238px;flex-shrink:0;background:light-dark(#f2f6f3,#111613);border-right:1px solid var(--qnc-studio-line);display:flex;flex-direction:column;min-height:0;overflow:hidden;transition:width .18s ease,opacity .14s ease}
.qnc-rail[data-open="0"]{width:0;border-right-color:transparent;opacity:0;pointer-events:none}
.qnc-rail-scrim{display:none}
.qnc-rail-top{padding:11px 10px 8px;display:flex;align-items:center;gap:5px;flex-shrink:0}
.qnc-studio .qnc-rail-new{flex:1;height:32px;padding:0 10px;border:1px solid var(--qnc-studio-line);border-radius:8px;background:var(--qnc-studio-paper);color:var(--qnc-studio-ink);font-size:12px;font-weight:500;justify-content:flex-start;box-shadow:0 1px 2px light-dark(#113b2d0a,#00000033);transition:border-color .14s,color .14s}
.qnc-studio .qnc-rail-new:hover{border-color:var(--qnc-studio-pine-line);color:var(--qnc-studio-pine);background:var(--qnc-studio-paper)}
.qnc-studio .qnc-rail-icon{width:30px;height:30px;padding:0;border-radius:7px;color:var(--qnc-studio-muted);flex-shrink:0}
.qnc-studio .qnc-rail-icon[aria-pressed="true"]{background:var(--qnc-studio-soft);color:var(--qnc-studio-pine)}
.qnc-rail-search{padding:0 10px 8px;flex-shrink:0}
.qnc-rail-search input{width:100%;height:30px;padding:0 9px;border:1px solid var(--qnc-studio-line);border-radius:7px;background:var(--qnc-studio-paper);color:inherit;font:inherit;font-size:12px;outline:0}
.qnc-rail-search input:focus{border-color:var(--qnc-studio-pine)}
.qnc-rail-scroll{flex:1;min-height:0;overflow:auto;padding:4px 8px 12px;display:flex;flex-direction:column;gap:4px}
.qnc-rail-ws-head{display:flex;align-items:center;gap:4px;border-radius:7px;padding:2px 4px 2px 2px;transition:background .12s}
.qnc-rail-ws-head:hover{background:var(--qnc-studio-soft)}
.qnc-studio .qnc-rail-ws-toggle{flex:1;min-width:0;justify-content:flex-start;padding:4px 5px;gap:6px;font-size:12px;font-weight:500;color:var(--qnc-studio-muted);border-radius:6px}
.qnc-studio .qnc-rail-ws-toggle svg{flex-shrink:0}
.qnc-studio .qnc-rail-ws-toggle:hover{background:transparent;color:var(--qnc-studio-ink)}
.qnc-rail-ws-head[data-active="1"] .qnc-rail-ws-toggle{color:var(--qnc-studio-pine);font-weight:600}
.qnc-rail-ws-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.qnc-rail-ws-acts{display:flex;align-items:center;gap:1px;opacity:0;transition:opacity .12s;flex-shrink:0}
.qnc-rail-ws-head:hover .qnc-rail-ws-acts,.qnc-rail-ws-head:focus-within .qnc-rail-ws-acts,.qnc-rail-ws-head[data-active="1"] .qnc-rail-ws-acts{opacity:1}
.qnc-studio .qnc-rail-mini{width:22px;height:22px;padding:0;border-radius:5px;color:var(--qnc-studio-muted);font-size:11px;flex-shrink:0}
.qnc-studio .qnc-rail-mini:hover{background:var(--qnc-studio-paper);color:var(--qnc-studio-pine)}
.qnc-studio .qnc-rail-mini[aria-pressed="true"]{color:light-dark(#a47724,#e3be75)}
.qnc-rail-threads{display:flex;flex-direction:column;gap:1px;padding-left:14px;margin-top:2px}
.qnc-rail-thread{display:flex;align-items:center;gap:4px;border-radius:7px;padding:2px 4px 2px 2px;transition:background .12s}
.qnc-rail-thread:hover{background:var(--qnc-studio-soft)}
.qnc-rail-thread[data-active="1"]{background:light-dark(#e3f0ea,#22352b)}
.qnc-studio .qnc-rail-thread-btn{flex:1;min-width:0;justify-content:flex-start;padding:3px 5px;gap:6px;font-size:12px;line-height:1.35;color:var(--qnc-studio-ink);border-radius:6px;text-align:left}
.qnc-studio .qnc-rail-thread-btn:hover{background:transparent}
.qnc-rail-thread[data-active="1"] .qnc-rail-thread-btn{color:var(--qnc-studio-pine);font-weight:500}
.qnc-rail-thread-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;min-width:0}
.qnc-rail-thread-acts{display:none;align-items:center;gap:1px;flex-shrink:0}
.qnc-rail-thread:hover .qnc-rail-thread-acts,.qnc-rail-thread:focus-within .qnc-rail-thread-acts{display:flex}
.qnc-studio .qnc-rail-more{width:100%;justify-content:flex-start;padding:3px 6px;margin-top:1px;font-size:11px;color:var(--qnc-studio-muted);border-radius:6px}
.qnc-studio .qnc-rail-more:hover{color:var(--qnc-studio-pine);background:var(--qnc-studio-soft)}
.qnc-rail-empty{font-size:11px;color:var(--qnc-studio-muted);padding:3px 7px;opacity:.75}
.qnc-rail-foot{padding:8px 10px 10px;border-top:1px solid var(--qnc-studio-line);display:flex;flex-direction:column;gap:6px;flex-shrink:0}
.qnc-studio .qnc-rail-add{width:100%;justify-content:flex-start;padding:5px 8px;font-size:12px;color:var(--qnc-studio-muted);border-radius:7px}
.qnc-studio .qnc-rail-add:hover{color:var(--qnc-studio-pine);background:var(--qnc-studio-soft)}
.qnc-rail-foot-form{display:flex;gap:4px}
.qnc-rail-foot-form input{flex:1;min-width:0;height:28px;padding:0 8px;border:1px solid var(--qnc-studio-line);border-radius:6px;background:var(--qnc-studio-paper);color:inherit;font:inherit;font-size:11.5px;outline:0}
.qnc-rail-foot-form input:focus{border-color:var(--qnc-studio-pine)}
.qnc-rail-wait{flex-shrink:0;font-size:11px;color:light-dark(#925608,#e3b560)}
.qnc-live-dot{width:6px;height:6px;border-radius:999px;background:#2f966a;flex-shrink:0}
.qnc-notify-dot{width:6px;height:6px;border-radius:999px;background:var(--qnc-studio-pine);flex-shrink:0}
.qnc-notify-dot[data-tone="warn"]{background:light-dark(#c78622,#e3b560)}
.qnc-studio-session-tools{display:flex;align-items:center;gap:10px;justify-content:space-between;padding:8px 18px 4px;min-height:44px;flex-shrink:0;font-size:12px;color:var(--qnc-studio-muted);flex-wrap:nowrap;position:relative;z-index:22;container-type:inline-size;container-name:qnc-session-bar}
.qnc-studio-session-tools[data-active-session="1"]{padding:8px 18px;background:light-dark(rgba(255,255,255,.74),rgba(24,31,27,.78));backdrop-filter:blur(8px);border-bottom:1px solid var(--qnc-studio-line-soft)}
.qnc-studio .qnc-ghost-util,.qnc-studio .qnc-util-btn{height:30px;border:1px solid transparent;border-radius:8px;padding:0 9px;font-size:12px;background:transparent;color:var(--qnc-studio-muted);box-shadow:none;transition:border-color .14s,color .14s,background .14s}
.qnc-studio .qnc-ghost-util:hover,.qnc-studio .qnc-ghost-util[aria-expanded="true"],.qnc-studio .qnc-util-btn:hover,.qnc-studio .qnc-util-btn[aria-expanded="true"]{background:var(--qnc-studio-soft);color:var(--qnc-studio-pine);border-color:transparent}
.qnc-studio-session-tools[data-active-session="1"] .qnc-util-btn{border-color:var(--qnc-studio-line);background:var(--qnc-studio-paper);color:var(--qnc-studio-ink);box-shadow:0 1px 2px light-dark(#113b2d08,#00000028)}
.qnc-studio-session-tools[data-active-session="1"] .qnc-util-btn:hover,.qnc-studio-session-tools[data-active-session="1"] .qnc-util-btn[aria-expanded="true"]{border-color:var(--qnc-studio-pine-line);background:var(--qnc-studio-soft);color:var(--qnc-studio-pine)}
.qnc-session-crumb{display:inline-flex;align-items:center;gap:6px;min-width:0;max-width:100%;flex:0 1 auto}
.qnc-session-crumb-sep{opacity:.45;flex-shrink:0}
.qnc-session-crumb-title{color:var(--qnc-studio-ink);font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:260px;min-width:0;flex:0 1 auto}
.qnc-component-jobs{display:flex;flex-direction:column;gap:8px}.qnc-component-job{padding:11px 12px;border:1px solid var(--qnc-studio-line);border-radius:10px;background:var(--qnc-studio-bg)}.qnc-component-job>div:first-child{display:flex;gap:6px 8px;align-items:center;justify-content:space-between;flex-wrap:wrap;font-size:12px}.qnc-component-job strong{overflow-wrap:anywhere;font-weight:600;font-size:12.5px}.qnc-component-job small{color:var(--qnc-studio-muted);font-size:11px}.qnc-component-job pre{max-height:180px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;font-size:11px;margin:6px 0 0;padding:7px 8px;border-radius:6px;background:var(--qnc-studio-paper);border:1px solid var(--qnc-studio-line)}.qnc-component-job summary{cursor:pointer;font-size:11.5px;color:var(--qnc-studio-muted);margin-top:6px}.qnc-component-job .qnc-studio-actions{justify-content:flex-start;flex-wrap:wrap;margin-top:8px;gap:5px}.qnc-component-job .qnc-studio-actions>details{flex-basis:100%}
.qnc-current-agent{display:flex;align-items:center;gap:11px;margin:6px 20px 0;padding:9px 13px;border:1px solid var(--qnc-studio-line);border-radius:12px;background:var(--qnc-studio-paper);flex-shrink:0;min-width:0}.qnc-current-agent .qnc-studio-avatar{width:30px;height:30px;border-radius:8px}.qnc-current-agent-copy{min-width:0;flex:1;display:flex;flex-direction:column;gap:2px}.qnc-current-agent-copy strong{font-size:13px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.qnc-current-agent-copy small{font-size:11.5px;line-height:1.4}.qnc-current-agent-actions{display:flex;gap:6px;flex-shrink:0;align-items:center}.qnc-current-agent-actions button{font-size:12px!important;padding:5px 10px!important;white-space:nowrap}
.qnc-studio-side-panel{position:absolute;top:0;bottom:0;right:0;width:min(392px,calc(100% - 16px));z-index:26;display:flex;flex-direction:column;min-height:0;background:var(--qnc-studio-paper);border-left:1px solid var(--qnc-studio-line);box-shadow:-14px 0 38px #142e2112}.qnc-studio-panel-head{display:flex;flex-direction:column;gap:10px;padding:14px 16px 10px;border-bottom:1px solid var(--qnc-studio-line);flex-shrink:0}.qnc-studio-panel-head-top{display:flex;align-items:center;justify-content:space-between;gap:10px}.qnc-studio-panel-head strong{font-size:14px;font-weight:600}.qnc-studio-panel-head-top button{padding:4px!important;flex-shrink:0}.qnc-drawer-tabs{display:grid;grid-template-columns:repeat(2,1fr);gap:3px;padding:3px;border-radius:9px;background:var(--qnc-studio-bg);border:1px solid var(--qnc-studio-line)}.qnc-studio .qnc-drawer-tabs button{padding:5px 8px;border-radius:6px;font-size:12px;color:var(--qnc-studio-muted);border:0;gap:5px}.qnc-studio .qnc-drawer-tabs button[aria-selected="true"]{background:var(--qnc-studio-paper);color:var(--qnc-studio-pine);font-weight:600;box-shadow:0 1px 2px #142e2110}.qnc-studio-panel-body{overflow:auto;min-height:0;flex:1;padding:14px 16px 24px;display:flex;flex-direction:column;gap:10px}.qnc-d-summary{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;padding:2px 2px 8px;border-bottom:1px solid var(--qnc-studio-line);font-size:12px;color:var(--qnc-studio-muted);flex-wrap:wrap}.qnc-d-summary b{color:var(--qnc-studio-ink);font-weight:600}.qnc-d-summary details{text-align:right}.qnc-d-summary summary{cursor:pointer;font-size:11.5px;color:var(--qnc-studio-muted);list-style:none}.qnc-d-summary summary:hover{color:var(--qnc-studio-pine)}.qnc-d-kv{display:grid;grid-template-columns:96px 1fr;gap:4px 8px;font-size:11.5px;margin-top:8px;text-align:left}.qnc-d-kv span:nth-child(odd){color:var(--qnc-studio-muted)}.qnc-d-card{padding:11px 12px;border:1px solid var(--qnc-studio-line);border-radius:10px;background:var(--qnc-studio-bg);display:flex;flex-direction:column;gap:6px;font-size:12px}.qnc-d-card[data-active="1"]{border-color:color-mix(in srgb,var(--qnc-studio-pine) 32%,var(--qnc-studio-line));background:var(--qnc-studio-soft)}.qnc-d-card-top{display:flex;align-items:center;justify-content:space-between;gap:8px}.qnc-d-card-top strong{font-size:13px;font-weight:600;display:inline-flex;align-items:center;gap:6px}.qnc-d-badge{font-size:10.5px;font-weight:500;padding:1px 7px;border-radius:999px;background:var(--qnc-studio-paper);color:var(--qnc-studio-muted);border:1px solid var(--qnc-studio-line);white-space:nowrap}.qnc-d-badge[data-tone="ok"]{background:var(--qnc-studio-soft);color:var(--qnc-studio-pine);border-color:color-mix(in srgb,var(--qnc-studio-pine) 28%,var(--qnc-studio-line))}.qnc-d-badge[data-tone="warn"]{background:light-dark(#faf2e1,#302819);color:light-dark(#84591c,#e8c785);border-color:light-dark(#e5d2a8,#574627)}.qnc-d-metrics{display:flex;align-items:center;gap:9px;flex-wrap:wrap;font-size:12px;color:var(--qnc-studio-muted);font-variant-numeric:tabular-nums}.qnc-d-metrics b{color:var(--qnc-studio-pine);font-weight:600}.qnc-d-card p{margin:0;font-size:12px;color:var(--qnc-studio-ink);line-height:1.5;overflow-wrap:anywhere}.qnc-d-card details{font-size:11.5px;color:var(--qnc-studio-muted)}.qnc-d-card details summary{cursor:pointer}.qnc-d-card pre{margin:6px 0 0;padding:8px;border-radius:7px;background:var(--qnc-studio-paper);border:1px solid var(--qnc-studio-line);font:10.5px/1.55 Consolas,ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere;max-height:190px;overflow:auto}.qnc-d-flat-row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:9px 2px;border-bottom:1px solid var(--qnc-studio-line);font-size:12px}.qnc-d-flat-row:last-child{border-bottom:0}.qnc-d-flat-left{min-width:0;display:flex;flex-direction:column;gap:2px}.qnc-d-flat-left strong{font-size:12.5px;font-weight:500;overflow-wrap:anywhere}.qnc-d-flat-left small{font-size:11px;color:var(--qnc-studio-muted)}.qnc-d-exp-pills{display:flex;flex-wrap:wrap;flex:none;gap:5px;min-width:0;padding-bottom:2px}.qnc-studio .qnc-d-exp-pills button{padding:4px 9px;border-radius:7px;border:1px solid var(--qnc-studio-line);font-size:11.5px;color:var(--qnc-studio-muted);max-width:100%;height:auto;white-space:normal;overflow-wrap:anywhere;text-align:left}.qnc-studio .qnc-d-exp-pills button[data-active="1"]{border-color:var(--qnc-studio-pine);background:var(--qnc-studio-soft);color:var(--qnc-studio-pine);font-weight:500}.qnc-d-sec-title{font-size:11.5px;font-weight:600;color:var(--qnc-studio-muted);margin:4px 0 -2px}.qnc-studio-panel-empty{padding:20px 6px;font-size:12.5px;color:var(--qnc-studio-muted);text-align:center}.qnc-studio-count{display:inline-flex;align-items:center;justify-content:center;min-width:17px;height:17px;box-sizing:border-box;padding:0 4px;border-radius:5px;background:var(--qnc-studio-soft);color:var(--qnc-studio-pine);font-size:10px;font-weight:600}
@container(max-width:680px){.qnc-rail[data-open="1"]{position:absolute;top:0;bottom:0;left:0;z-index:24;box-shadow:12px 0 32px #142e2116}.qnc-rail-scrim{display:block;position:absolute;inset:0;z-index:23;background:#0d1a131f}}
@container(max-width:660px){.qnc-current-agent{margin:6px 14px 0;gap:8px;flex-wrap:wrap}.qnc-current-agent-copy{min-width:180px}.qnc-current-agent-actions{margin-left:auto}.qnc-studio-side-panel{width:min(360px,calc(100% - 12px))}}
.qnc-studio-session-tools>div{display:flex;gap:4px;margin-left:auto;flex-wrap:nowrap;align-items:center;flex-shrink:0}.qnc-studio-session-tools>.qnc-session-left{margin-left:0;align-items:center;gap:6px;min-width:0;flex:1}.qnc-studio-session-tools>div>button,.qnc-studio-session-tools>.qnc-session-left>button,.qnc-studio-session-tools .qnc-ws-dock-btn,.qnc-studio-session-tools .qnc-opt-trigger>button{font-size:12px;white-space:nowrap}
.qnc-workspace-ctrl{position:relative;display:inline-flex;align-items:center;min-width:0;max-width:100%;flex:0 1 auto}
.qnc-studio .qnc-ws-dock-btn{height:27px;padding:0 9px 0 7px;border:0;border-radius:7px;background:transparent;color:var(--qnc-studio-muted);font-size:12.5px;font-weight:500;min-width:0;max-width:min(340px,100%);overflow:hidden;gap:5px;transition:background .13s,color .13s}
.qnc-studio .qnc-ws-dock-btn svg{flex-shrink:0}
.qnc-studio .qnc-ws-dock-btn:hover,.qnc-studio .qnc-ws-dock-btn[aria-expanded="true"]{background:var(--qnc-studio-soft);color:var(--qnc-studio-pine)}
.qnc-studio .qnc-ws-dock-btn[data-custom="1"]{color:var(--qnc-studio-pine)}
.qnc-ws-dock-sub{font-size:11.5px;font-weight:400;color:var(--qnc-studio-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.qnc-workspace-pill-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:190px;min-width:0;flex:0 1 auto;font-weight:500}
@container qnc-session-bar (max-width:680px){.qnc-studio-session-tools[data-active-session="1"]>.qnc-session-left{gap:5px}.qnc-studio-session-tools[data-active-session="1"] .qnc-util-btn{padding:0 7px;gap:4px}.qnc-session-crumb{gap:5px}.qnc-session-crumb .qnc-workspace-ctrl{flex-shrink:0}.qnc-session-crumb .qnc-workspace-pill-label,.qnc-session-crumb .qnc-ws-dock-btn>svg:last-child,.qnc-session-crumb-sep{display:none}.qnc-session-crumb .qnc-ws-dock-btn{padding:0 6px}}
@container qnc-session-bar (max-width:540px){.qnc-studio-session-tools[data-active-session="1"] .qnc-util-btn{padding:0 6px;font-size:11.5px}}
.qnc-workspace-pop{position:absolute;left:0;top:calc(100% + 6px);width:min(324px,calc(100vw - 32px));z-index:60;background:var(--qnc-studio-paper);border:1px solid var(--qnc-studio-line);border-radius:12px;box-shadow:0 12px 32px #142e2114,0 2px 6px #142e2108;display:flex;flex-direction:column;overflow:hidden;color:var(--qnc-studio-ink);font-size:12px}
.qnc-ws-search{display:flex;align-items:center;gap:7px;padding:8px 10px;border-bottom:1px solid var(--qnc-studio-line);background:var(--qnc-studio-bg)}
.qnc-ws-search input{flex:1;min-width:0;border:0;outline:0;background:transparent;color:inherit;font:inherit;font-size:12px}
.qnc-studio .qnc-ws-search button{padding:3px 9px!important;border-radius:6px!important;font-size:11.5px!important;font-weight:500;background:var(--qnc-studio-soft);color:var(--qnc-studio-pine)}
.qnc-studio .qnc-ws-search button:hover{background:var(--qnc-studio-pine);color:var(--qnc-studio-on)}
.qnc-workspace-list{display:flex;flex-direction:column;gap:1px;max-height:268px;overflow:auto;padding:5px}
.qnc-workspace-group-label{font-size:10.5px;font-weight:500;color:var(--qnc-studio-muted);padding:6px 9px 3px}
.qnc-ws-opt-row{display:flex;align-items:center;gap:4px;border-radius:8px;padding:1px 4px 1px 1px;transition:background .12s}
.qnc-ws-opt-row:hover{background:var(--qnc-studio-soft)}
.qnc-ws-opt-row[data-active="1"]{background:color-mix(in srgb,var(--qnc-studio-pine) 10%,var(--qnc-studio-soft))}
.qnc-studio .qnc-workspace-option{display:flex;align-items:center;justify-content:flex-start;text-align:left;flex:1;min-width:0;padding:6px 7px;border-radius:7px;gap:9px}
.qnc-studio .qnc-workspace-option:hover{background:transparent}
.qnc-ws-opt-icon{color:var(--qnc-studio-muted);display:inline-flex;flex-shrink:0}
.qnc-ws-opt-row[data-active="1"] .qnc-ws-opt-icon{color:var(--qnc-studio-pine)}
.qnc-ws-opt-copy{min-width:0;flex:1;display:flex;flex-direction:column;gap:1px}
.qnc-ws-opt-copy strong{font-size:12.5px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--qnc-studio-ink);display:inline-flex;align-items:center;gap:6px}
.qnc-ws-opt-copy small{font:11px/1.35 Consolas,ui-monospace,monospace;color:var(--qnc-studio-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.qnc-ws-opt-copy small[data-plain="1"]{font-family:inherit}
.qnc-ws-badge{font-size:10px;font-weight:400;padding:0 5px;border-radius:4px;background:var(--qnc-studio-bg);color:var(--qnc-studio-muted);flex-shrink:0}
.qnc-studio .qnc-ws-open-ext{opacity:0;width:24px;height:24px;padding:0!important;border-radius:6px!important;color:var(--qnc-studio-muted);flex-shrink:0;transition:opacity .12s}
.qnc-ws-opt-row:hover .qnc-ws-open-ext,.qnc-ws-opt-row:focus-within .qnc-ws-open-ext{opacity:1}
.qnc-studio .qnc-ws-open-ext:hover{background:var(--qnc-studio-paper);color:var(--qnc-studio-pine)}
.qnc-ws-opt-check{color:var(--qnc-studio-pine);flex-shrink:0;display:inline-flex;padding-right:4px}
.qnc-ws-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 9px;border-top:1px solid var(--qnc-studio-line);background:var(--qnc-studio-bg)}
.qnc-studio .qnc-ws-pick-btn{padding:5px 8px;border-radius:6px;color:var(--qnc-studio-pine);font-size:12px;font-weight:500}
.qnc-studio .qnc-ws-pick-btn:hover{background:var(--qnc-studio-soft)}
.qnc-studio-contract{color:var(--qnc-studio-pine)!important}
.qnc-studio-conversation{flex:1;width:100%;max-width:100%;min-height:0;min-width:0;display:flex;flex-direction:column;position:relative;overflow:hidden}
.qnc-studio-live{display:flex;flex-direction:column;flex:1;width:100%;max-width:100%;min-height:0;min-width:0;isolation:isolate;overflow:hidden}
.qnc-studio-welcome{flex:1;min-width:0;overflow:auto;padding:28px max(20px,calc((100% - 660px)/2)) 44px;display:flex;flex-direction:column;background:transparent}
.qnc-studio-welcome[data-centered="1"]{justify-content:center;padding-top:22px;padding-bottom:32px}
.qnc-studio-welcome-inner{width:100%;min-width:0}
.qnc-welcome-hero{text-align:center;padding:0 12px;margin-bottom:22px}
.qnc-studio-welcome h1{font:400 31px/1.4 Georgia,'Noto Serif SC','Source Han Serif SC',SimSun,serif;letter-spacing:.4px;margin:0;color:var(--qnc-studio-ink)}
.qnc-root-studio[lang="en"] .qnc-studio-welcome h1{letter-spacing:-0.015em;line-height:1.32;font-weight:600}
.qnc-whisper-row{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:0 6px;margin:0 0 8px 0}
.qnc-whisper-row .qnc-opt-trigger{margin-left:auto}
.qnc-composer-shell{background:var(--qnc-studio-paper);border:1px solid light-dark(#d4e2da,#33453b);border-radius:18px;box-shadow:light-dark(0 12px 34px rgba(17,59,45,.065),0 12px 34px rgba(0,0,0,.28)),light-dark(0 1px 3px rgba(17,59,45,.04),0 1px 3px rgba(0,0,0,.18));overflow:visible;position:relative;transition:border-color .16s,box-shadow .16s}
.qnc-composer-shell:focus-within{border-color:color-mix(in srgb,var(--qnc-studio-pine) 52%,var(--qnc-studio-line));box-shadow:light-dark(0 14px 36px rgba(25,84,64,.095),0 14px 36px rgba(0,0,0,.36)),0 0 0 3px light-dark(rgba(25,84,64,.08),rgba(110,196,158,.12))}
.qnc-composer-body{padding:6px 6px 4px;overflow:visible;position:relative}
.qnc-composer-body .qnc-studio-composer{--dsh-composer-side-clearance:0px;--dsw-alias-bg-base:transparent}
.qnc-composer-body .qnc-studio-composer [data-composer-seat]{background:transparent!important;padding:0!important}
.qnc-composer-body .qnc-studio-composer [data-composer-card="true"]{background:transparent!important;box-shadow:none!important;border-radius:0!important;padding-top:6px!important}
.qnc-studio-composer{min-width:0;position:relative;width:100%;overflow:visible}
.qnc-studio-composer :has([data-composer-card="true"]){overflow:visible!important}
.qnc-studio-composer [data-trigger-menu]{max-height:min(276px,calc(100vh - 260px))!important}
.qnc-studio-welcome .qnc-studio-composer [data-trigger-menu]{max-height:min(228px,calc(100vh - 320px))!important}
.qnc-studio-conversation [data-qnc-hidden-trigger="1"]{display:none!important}
.qnc-studio-conversation [data-composer-card="true"] button[aria-label*="发送"]:not(:disabled),.qnc-studio-conversation [data-composer-card="true"] button[aria-label*="Send"]:not(:disabled){background:var(--qnc-studio-pine)!important;box-shadow:0 3px 10px light-dark(#19544038,#00000044)}
.qnc-studio-conversation [data-composer-card="true"] button[aria-label*="发送"]:not(:disabled):hover,.qnc-studio-conversation [data-composer-card="true"] button[aria-label*="Send"]:not(:disabled):hover{background:var(--qnc-studio-pine-deep)!important}
.qnc-studio-conversation [data-composer-card="true"] button[aria-label*="发送"]:disabled,.qnc-studio-conversation [data-composer-card="true"] button[aria-label*="Send"]:disabled{background:var(--qnc-studio-pine)!important;opacity:.34!important}
.qnc-studio-conversation [data-composer-card="true"] button:is([aria-label*="访问模式"],[aria-label*="Access"],[aria-label*="Permission"]){--qnc-perm-mask:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23000' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M12 2.8 4.5 5.8v5.4c0 4.9 3.2 8.7 7.5 10 4.3-1.3 7.5-5.1 7.5-10V5.8L12 2.8Z'/%3E%3Cpath d='m9 12 2 2 4-4'/%3E%3C/svg%3E")}
.qnc-studio-conversation [data-composer-card="true"] button:is([aria-label*="访问模式"],[aria-label*="Access"],[aria-label*="Permission"]):is([aria-label*="仅可查看"],[aria-label*="Read"],[aria-label*="View"]){--qnc-perm-mask:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23000' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Crect x='4.5' y='11' width='15' height='10' rx='2.2'/%3E%3Cpath d='M8 11V7a4 4 0 0 1 8 0v4'/%3E%3C/svg%3E")}
.qnc-studio-conversation [data-composer-card="true"] button:is([aria-label*="访问模式"],[aria-label*="Access"],[aria-label*="Permission"]):is([aria-label*="完全权限"],[aria-label*="Full"]){--qnc-perm-mask:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23000' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M12 2.8 4.5 5.8v5.4c0 4.9 3.2 8.7 7.5 10 4.3-1.3 7.5-5.1 7.5-10V5.8L12 2.8Z'/%3E%3Cpath d='M12 8.5v4.2'/%3E%3Cpath d='M12 15.8h.01'/%3E%3C/svg%3E")}
.qnc-studio-conversation [data-composer-card="true"] button:is([aria-label*="访问模式"],[aria-label*="Access"],[aria-label*="Permission"])>span:first-of-type{display:inline-flex;align-items:center;justify-content:center}
.qnc-studio-conversation [data-composer-card="true"] button:is([aria-label*="访问模式"],[aria-label*="Access"],[aria-label*="Permission"])>span:first-of-type svg{display:none!important}
.qnc-studio-conversation [data-composer-card="true"] button:is([aria-label*="访问模式"],[aria-label*="Access"],[aria-label*="Permission"])>span:first-of-type::before{content:'';display:block;width:15px;height:15px;background-color:currentColor;flex-shrink:0;-webkit-mask:var(--qnc-perm-mask) center/contain no-repeat;mask:var(--qnc-perm-mask) center/contain no-repeat}
.qnc-studio-conversation [data-composer-card="true"] button:is([aria-label*="访问模式"],[aria-label*="Access"],[aria-label*="Permission"])>span:last-of-type{opacity:.68}
.qnc-starter-section{margin-top:16px}
.qnc-starter-grid{display:flex;align-items:center;justify-content:center;gap:9px;flex-wrap:wrap}
.qnc-studio .qnc-starter-card{height:32px;padding:0 13px;border:1px solid var(--qnc-studio-line);border-radius:999px;background:transparent;box-shadow:none;font-size:12.5px;font-weight:400;color:var(--qnc-studio-ink);gap:6px;white-space:nowrap;transition:border-color .14s,background .14s,color .14s}
.qnc-studio .qnc-starter-card svg{flex-shrink:0;color:var(--qnc-studio-pine)}
.qnc-studio .qnc-starter-card:hover{border-color:var(--qnc-studio-pine-line);background:var(--qnc-studio-soft);color:var(--qnc-studio-pine)}
.qnc-opt-trigger{position:relative;display:inline-flex;align-items:center;max-width:100%}
.qnc-studio button.qnc-opt-pill[aria-pressed=true]{color:var(--qnc-studio-pine);background:var(--qnc-studio-soft);border-color:var(--qnc-studio-pine-line)}
.qnc-studio-rounds{padding:15px 16px;border:1px solid var(--qnc-studio-line);border-radius:14px;background:var(--qnc-studio-paper);display:flex;flex-direction:column;gap:12px;position:absolute;left:0;top:calc(100% + 6px);width:min(360px,calc(100vw - 48px));box-sizing:border-box;max-height:min(480px,65vh);overflow:auto;z-index:60;box-shadow:0 16px 38px #142e2118,0 2px 6px #142e210a}
.qnc-studio-session-tools .qnc-studio-rounds,.qnc-whisper-row .qnc-studio-rounds{left:auto;right:0}
.qnc-studio-optimization-head{display:flex;align-items:center;justify-content:space-between;gap:12px}
.qnc-studio-optimization-head strong{font-size:13.5px;font-weight:600}
.qnc-opt-hint{font-size:11.5px;color:var(--qnc-studio-muted);line-height:1.45;margin-top:-7px}
.qnc-opt-tiers{display:grid;grid-template-columns:repeat(4,1fr);gap:5px}
.qnc-d-card .qnc-component-note{font-size:11.5px;color:var(--qnc-studio-muted);overflow-wrap:anywhere}
.qnc-studio .qnc-opt-tiers button{flex-direction:column;gap:1px;padding:7px 4px;border:1px solid var(--qnc-studio-line);border-radius:8px;background:var(--qnc-studio-bg);color:var(--qnc-studio-ink);font-size:12px}
.qnc-studio .qnc-opt-tiers button small{font-size:10px;color:var(--qnc-studio-muted);font-weight:400}
.qnc-studio .qnc-opt-tiers button[aria-pressed="true"]{border-color:var(--qnc-studio-pine);background:var(--qnc-studio-soft);color:var(--qnc-studio-pine);font-weight:600}
.qnc-studio .qnc-opt-tiers button[aria-pressed="true"] small{color:var(--qnc-studio-pine);opacity:.85}
.qnc-opt-grid{display:grid;grid-template-columns:1fr 1fr;gap:9px}
.qnc-opt-field{display:flex;flex-direction:column;gap:5px;align-items:stretch!important;justify-content:flex-start!important}
.qnc-opt-field input[type=number],.qnc-opt-field input[type=text]{width:100%!important;box-sizing:border-box;padding:6px 9px;border:1px solid var(--qnc-studio-line);border-radius:8px;color:inherit;background:var(--qnc-studio-bg);font:inherit;font-size:12px}
.qnc-opt-toggles{display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:1px 0}
.qnc-studio-rounds>details{border-top:1px solid var(--qnc-studio-line);padding-top:10px}.qnc-studio-rounds>details summary{cursor:pointer;font-size:12px;color:var(--qnc-studio-muted);font-weight:500}.qnc-studio-rounds>details[open]{display:flex;flex-direction:column;gap:10px}.qnc-studio-rounds>details[open] summary{margin-bottom:2px}
.qnc-studio-rounds label{display:flex;gap:7px;align-items:center;font-size:12px;justify-content:space-between}.qnc-studio-rounds label.qnc-studio-check{justify-content:flex-start}.qnc-studio-rounds label.qnc-studio-focus{align-items:stretch;flex-direction:column;gap:5px}
.qnc-studio-rounds input[type=checkbox],.qnc-studio-rounds input[type=radio]{accent-color:var(--qnc-studio-pine)}
.qnc-studio-rounds fieldset{border:0;padding:0;margin:0;display:flex;flex-direction:column;gap:7px;min-width:0}.qnc-studio-rounds legend{font-size:12px;font-weight:500;margin-bottom:4px}
.qnc-opt-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;padding-top:10px;border-top:1px solid var(--qnc-studio-line)}
.qnc-studio-actions{display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap}
.qnc-inline-rename{display:flex;align-items:center;gap:6px;width:100%;padding:8px 4px}
.qnc-inline-rename input{flex:1;min-width:0;border:1px solid var(--qnc-studio-pine);border-radius:7px;padding:5px 8px;background:var(--qnc-studio-paper);color:inherit;font:inherit;font-size:12px;outline:0}
.qnc-studio-avatar{display:grid;place-items:center;width:37px;height:39px;flex-shrink:0;background:var(--qnc-studio-soft);color:var(--qnc-studio-pine);border-radius:11px}
.qnc-studio-matches{margin:14px auto 0;display:flex;align-items:center;justify-content:center;gap:6px;flex-wrap:wrap;font-size:12px;color:var(--qnc-studio-muted)}
.qnc-studio-matches strong{font-weight:500;color:var(--qnc-studio-ink);max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.qnc-studio-library{width:100%;flex:1;min-height:0;overflow:auto;padding:34px 32px 48px;background:radial-gradient(64% 44% at 50% 0%,light-dark(rgba(25,84,64,.065),rgba(110,196,158,.095)),transparent 70%)}
.qnc-studio-library-inner{width:100%;max-width:880px;margin:0 auto}
.qnc-studio-page-head{display:flex;align-items:center;justify-content:space-between;gap:16px;margin-bottom:22px;flex-wrap:wrap}.qnc-studio-page-head-title{display:flex;align-items:center;gap:10px}.qnc-studio-page-head h1{font:400 24px/1.35 Georgia,'Noto Serif SC','Source Han Serif SC',SimSun,serif;letter-spacing:.3px;margin:0;color:var(--qnc-studio-ink)}.qnc-root-studio[lang="en"] .qnc-studio-page-head h1{font-weight:600;letter-spacing:-0.01em}
.qnc-count-pill{font-size:11.5px;font-weight:600;padding:2px 8px;border-radius:999px;background:var(--qnc-studio-soft);color:var(--qnc-studio-pine);border:1px solid var(--qnc-studio-pine-line);font-variant-numeric:tabular-nums}
.qnc-lib-head-actions{display:flex;align-items:center;gap:8px}
.qnc-lib-more-wrap{position:relative;display:inline-flex}
.qnc-studio .qnc-lib-more{width:32px;height:32px;padding:0;border:1px solid var(--qnc-studio-line);border-radius:9px;background:var(--qnc-studio-paper);color:var(--qnc-studio-muted)}
.qnc-studio .qnc-lib-more:hover,.qnc-studio .qnc-lib-more[aria-expanded="true"]{border-color:var(--qnc-studio-pine-line);background:var(--qnc-studio-soft);color:var(--qnc-studio-pine)}
.qnc-lib-more-pop{position:absolute;right:0;top:calc(100% + 6px);min-width:190px;z-index:35;background:var(--qnc-studio-paper);border:1px solid var(--qnc-studio-line);border-radius:11px;padding:5px;box-shadow:0 16px 38px #142e211a,0 2px 6px #142e210a;display:flex;flex-direction:column;gap:2px}
.qnc-studio .qnc-lib-more-pop button{width:100%;justify-content:flex-start;padding:7px 10px;border:0;border-radius:7px;font-size:12.5px;color:var(--qnc-studio-ink)}
.qnc-studio .qnc-lib-more-pop button:hover{background:var(--qnc-studio-soft);color:var(--qnc-studio-pine)}
.qnc-lib-more-div{height:1px;background:var(--qnc-studio-line-soft);margin:3px 6px}
.qnc-studio-library-tools{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:18px;flex-wrap:wrap}
.qnc-lib-search{position:relative;width:min(240px,100%)}
.qnc-lib-search svg{position:absolute;left:10px;top:50%;transform:translateY(-50%);color:var(--qnc-studio-muted);pointer-events:none;opacity:.72}
.qnc-lib-search input{width:100%;height:33px;padding:0 11px 0 30px;background:var(--qnc-studio-paper);border:1px solid var(--qnc-studio-line);border-radius:9px;font:inherit;font-size:12.5px;color:inherit;outline:0}
.qnc-lib-search input:focus{border-color:var(--qnc-studio-pine);box-shadow:0 0 0 2px var(--qnc-studio-soft)}
.qnc-studio-filters{display:inline-flex;padding:3px;border-radius:9px;background:light-dark(#fafcfa,#19201c);border:1px solid var(--qnc-studio-line);gap:2px}
.qnc-studio .qnc-studio-filters button{border:0;padding:4px 12px;border-radius:6px;font-size:12.5px;color:var(--qnc-studio-muted);background:transparent}
.qnc-studio .qnc-studio-filters button:hover{color:var(--qnc-studio-ink);background:transparent}
.qnc-studio .qnc-studio-filters button[aria-pressed="true"]{background:var(--qnc-studio-paper);color:var(--qnc-studio-pine);font-weight:600;box-shadow:0 1px 2px #142e2112}
.qnc-studio-agent-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:13px}
.qnc-studio-agent-card{background:var(--qnc-studio-paper);border:1px solid light-dark(#dce7e0,#2e3b34);border-radius:14px;padding:17px 20px;min-width:0;display:flex;flex-direction:column;cursor:pointer;box-shadow:light-dark(0 1px 2px rgba(17,59,45,.035),0 2px 6px rgba(0,0,0,.2));transition:border-color .15s,box-shadow .15s,transform .15s}
.qnc-studio-agent-card:hover,.qnc-studio-agent-card:focus-visible{outline:none;border-color:var(--qnc-studio-pine-line);box-shadow:light-dark(0 8px 22px rgba(17,59,45,.07),0 10px 26px rgba(0,0,0,.34));transform:translateY(-1px)}
.qnc-agent-card-top{display:flex;align-items:center;justify-content:space-between;gap:10px;min-width:0}
.qnc-agent-card-title{font-size:15px;font-weight:600;color:var(--qnc-studio-ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;min-width:0}
.qnc-studio-agent-card:hover .qnc-agent-card-title{color:var(--qnc-studio-pine)}
.qnc-studio .qnc-studio-favorite{width:26px;height:26px;padding:0;border:0;border-radius:7px;color:var(--qnc-studio-muted);opacity:.28;flex-shrink:0;transition:opacity .14s,background .14s,color .14s}
.qnc-studio-agent-card:hover .qnc-studio-favorite,.qnc-studio .qnc-studio-favorite:focus-visible{opacity:.9}
.qnc-studio .qnc-studio-favorite:hover{background:var(--qnc-studio-soft);color:var(--qnc-studio-pine);opacity:1}
.qnc-studio .qnc-studio-favorite[aria-pressed="true"]{color:light-dark(#c69232,#e2b862);opacity:1}
.qnc-agent-card-summary{margin:6px 0 0;font-size:12.5px;color:var(--qnc-studio-muted);line-height:1.5;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.qnc-agent-card-foot{margin-top:16px;display:flex;align-items:center;justify-content:space-between;gap:10px}
.qnc-agent-card-meta{font:11.5px/1.3 Consolas,ui-monospace,monospace;color:var(--qnc-studio-muted);opacity:.78;white-space:nowrap}
.qnc-studio .qnc-agent-use-btn{padding:3px 7px;border:0;border-radius:6px;font-size:12.5px;font-weight:500;color:var(--qnc-studio-pine);opacity:.72;gap:4px}
.qnc-studio-agent-card:hover .qnc-agent-use-btn{opacity:1}
.qnc-studio .qnc-agent-use-btn:hover{background:var(--qnc-studio-soft);opacity:1}
.qnc-studio-tags{display:flex;gap:6px;flex-wrap:wrap;margin-top:14px}.qnc-studio-tags span{padding:2px 8px;border-radius:6px;font-size:11px;color:var(--qnc-studio-muted);background:var(--qnc-studio-soft);overflow-wrap:anywhere}
.qnc-studio-empty{border:1px dashed var(--qnc-studio-line);border-radius:14px;padding:44px 20px;text-align:center;background:light-dark(#fafcfa,#19201c);display:flex;flex-direction:column;align-items:center;gap:10px}.qnc-studio-empty>svg{color:var(--qnc-studio-pine);opacity:.7}.qnc-studio-empty h2{font-size:16px;font-weight:500}.qnc-studio-empty p{font-size:12.5px;color:var(--qnc-studio-muted)}
.qnc-drafts-section{margin-top:26px}
.qnc-studio .qnc-drafts-toggle{padding:6px 4px;border:0;background:transparent;color:var(--qnc-studio-muted);font-size:13px;font-weight:500;gap:7px}
.qnc-studio .qnc-drafts-toggle:hover{color:var(--qnc-studio-ink);background:transparent}
.qnc-studio .qnc-drafts-toggle svg{transition:transform .16s ease}
.qnc-studio .qnc-drafts-toggle[aria-expanded="true"] svg{transform:rotate(90deg)}
.qnc-drafts-count{font-size:11px;color:var(--qnc-studio-muted);opacity:.78;font-variant-numeric:tabular-nums}
.qnc-drafts-card{margin-top:8px;background:var(--qnc-studio-paper);border:1px solid var(--qnc-studio-line);border-radius:12px;overflow:hidden}
.qnc-draft-row{display:flex;align-items:center;gap:6px;border-bottom:1px solid var(--qnc-studio-line-soft);transition:background .12s}
.qnc-draft-row:last-child{border-bottom:0}
.qnc-draft-row:hover{background:light-dark(#f5f9f6,#222b26)}
.qnc-studio .qnc-draft-main-btn{flex:1;min-width:0;border:0;border-radius:0;background:transparent;padding:11px 14px;justify-content:space-between;gap:12px;text-align:left}
.qnc-studio .qnc-draft-main-btn:hover{background:transparent}
.qnc-draft-main-left{display:flex;align-items:center;gap:10px;min-width:0;flex:1}
.qnc-draft-main-left strong{font-size:13px;font-weight:500;color:var(--qnc-studio-ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.qnc-studio .qnc-draft-main-btn:hover .qnc-draft-main-left strong{color:var(--qnc-studio-pine)}
.qnc-draft-plain-status{font-size:11.5px;color:var(--qnc-studio-muted);opacity:.82;white-space:nowrap}
.qnc-draft-chev{color:var(--qnc-studio-muted);opacity:.75;display:inline-flex;flex-shrink:0;transition:color .12s,transform .12s}
.qnc-studio .qnc-draft-main-btn:hover .qnc-draft-chev{color:var(--qnc-studio-pine);opacity:1;transform:translateX(2px)}
.qnc-studio .qnc-draft-trash{width:28px;height:28px;padding:0;margin-right:10px;border:0;border-radius:7px;color:var(--qnc-studio-muted);flex-shrink:0;opacity:0;pointer-events:none;transition:opacity .13s,background .13s,color .13s}
.qnc-draft-row:hover .qnc-draft-trash,.qnc-draft-row:focus-within .qnc-draft-trash{opacity:1;pointer-events:auto}
.qnc-studio .qnc-draft-trash:hover{background:light-dark(#fbf1ef,#2f201e);color:light-dark(#9f463a,#e49186)}
.qnc-studio-connecting{flex:1;display:flex;align-items:center;justify-content:center;gap:10px;color:var(--qnc-studio-muted);font-size:13px}
.qnc-studio-detail{position:absolute;right:0;top:0;bottom:0;z-index:24;width:min(404px,100%);background:var(--qnc-studio-paper);border-left:1px solid var(--qnc-studio-line);box-shadow:-12px 0 34px rgba(17,59,45,.09);padding:22px 24px;overflow:auto}
.qnc-detail-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin-bottom:14px}.qnc-detail-head h2{margin:0;font-size:18px;font-weight:600;line-height:1.4;color:var(--qnc-studio-ink);overflow-wrap:anywhere}.qnc-studio .qnc-detail-head button{padding:5px;flex-shrink:0;color:var(--qnc-studio-muted)}
.qnc-studio-detail p.qnc-detail-desc{font-size:13px;line-height:1.75;color:var(--qnc-studio-muted);overflow-wrap:anywhere}
.qnc-detail-dl{display:grid;grid-template-columns:76px minmax(0,1fr);gap:11px 12px;font-size:12.5px;margin:20px 0 14px;align-items:center}.qnc-detail-dl dt{color:var(--qnc-studio-muted)}.qnc-detail-dl dd{margin:0;overflow-wrap:anywhere}
.qnc-ver-pill{font:500 11px/1.3 Consolas,ui-monospace,monospace;padding:2px 7px;border-radius:5px;background:var(--qnc-studio-soft);color:var(--qnc-studio-pine)}
.qnc-status-pill{display:inline-flex;padding:2px 8px;border-radius:999px;background:var(--qnc-studio-soft);border:1px solid var(--qnc-studio-pine-line);color:var(--qnc-studio-pine);font-size:11.5px;font-weight:500}
.qnc-tech-disclosure{margin:6px 0 22px;font-size:12px;color:var(--qnc-studio-muted)}.qnc-tech-disclosure summary{cursor:pointer;user-select:none;padding:4px 0;opacity:.8}.qnc-tech-disclosure summary:hover{opacity:1;color:var(--qnc-studio-ink)}.qnc-tech-code{margin-top:6px;padding:8px 10px;border-radius:8px;background:light-dark(#fafcfa,#19201c);border:1px solid var(--qnc-studio-line);font:11px/1.5 Consolas,ui-monospace,monospace;word-break:break-all}
.qnc-inline-box{border:1px solid var(--qnc-studio-line);border-radius:10px;background:light-dark(#fafcfa,#19201c);padding:12px;margin-bottom:14px;display:flex;flex-direction:column;gap:9px}.qnc-inline-box input{width:100%;box-sizing:border-box;border:1px solid var(--qnc-studio-pine);border-radius:8px;padding:7px 10px;background:var(--qnc-studio-paper);color:inherit;font:inherit;font-size:13px;outline:0}.qnc-inline-box p{margin:0;font-size:12px;color:var(--qnc-studio-muted);line-height:1.55}
.qnc-lib-head-actions .qnc-studio-primary{height:32px;padding:0 13px;font-size:12.5px}
.qnc-detail-primary-row{display:grid;grid-template-columns:1fr 1fr;gap:9px}
.qnc-detail-primary-row .qnc-studio-primary{height:34px;padding:0 12px;font-size:12.5px}
.qnc-studio .qnc-btn-outline{height:34px;padding:0 12px;border:1px solid var(--qnc-studio-line);border-radius:8px;background:var(--qnc-studio-paper);color:var(--qnc-studio-ink);font-size:12.5px;font-weight:500}.qnc-studio .qnc-btn-outline:hover{border-color:var(--qnc-studio-pine-line);background:var(--qnc-studio-soft);color:var(--qnc-studio-pine)}
.qnc-detail-manage-row{margin-top:14px;padding-top:12px;border-top:1px solid var(--qnc-studio-line-soft);display:flex;align-items:center;justify-content:space-between;gap:8px}
.qnc-studio .qnc-detail-ghost{border:0;padding:5px 8px;border-radius:7px;font-size:12px;color:var(--qnc-studio-muted)}.qnc-studio .qnc-detail-ghost:hover{background:var(--qnc-studio-soft);color:var(--qnc-studio-pine)}
.qnc-studio .qnc-detail-danger{color:light-dark(#9f463a,#e49186)}.qnc-studio .qnc-detail-danger:hover{background:light-dark(#fbf1ef,#2f201e);color:light-dark(#9f463a,#e49186)}
.qnc-studio>.qnc-creator-side,.qnc-studio-main>.qnc-creator-side{position:absolute;right:0;top:0;bottom:0;z-index:26;width:min(380px,100%);box-shadow:-9px 0 30px #00000010}
.qnc-save-field{display:flex;flex-direction:column;gap:6px;margin-bottom:14px}
.qnc-save-field>span{font-size:12px;font-weight:500;color:var(--qnc-studio-muted)}
.qnc-save-field input,.qnc-save-field textarea{width:100%;box-sizing:border-box;border:1px solid var(--qnc-studio-line);border-radius:9px;padding:8px 10px;background:var(--qnc-studio-bg);color:var(--qnc-studio-ink);font:inherit;font-size:13px;line-height:1.55;outline:0;resize:vertical}
.qnc-save-field input:focus,.qnc-save-field textarea:focus{border-color:var(--qnc-studio-pine);background:var(--qnc-studio-paper)}
.qnc-save-chips{display:flex;flex-wrap:wrap;gap:6px}
.qnc-studio .qnc-save-chip{height:27px;padding:0 10px;border:1px solid var(--qnc-studio-line);border-radius:999px;background:var(--qnc-studio-bg);color:var(--qnc-studio-muted);font-size:12px;gap:5px}
.qnc-studio .qnc-save-chip[data-selected="1"]{border-color:var(--qnc-studio-pine-line);background:var(--qnc-studio-soft);color:var(--qnc-studio-pine);font-weight:500}
.qnc-studio .qnc-save-chip[disabled]{opacity:.55;cursor:not-allowed}
.qnc-save-success{display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:34px 16px;gap:10px}
.qnc-save-success-badge{width:40px;height:40px;border-radius:999px;display:grid;place-items:center;background:var(--qnc-studio-soft);color:var(--qnc-studio-pine);border:1px solid var(--qnc-studio-pine-line);font-size:18px;font-weight:700}
.qnc-save-success strong{font-size:15px;font-weight:600;color:var(--qnc-studio-ink)}
.qnc-save-success small{font-size:12px;color:var(--qnc-studio-muted)}
.qnc-root-studio .qnc-creator-alert{background:light-dark(#f8f0e8,#352b23);color:light-dark(#855532,#e5bf9c);border-color:light-dark(#e8d6c3,#6a503b);margin:10px 20px;padding:10px 13px;font-size:12px}
@container(max-width:660px){.qnc-root-studio .qnc-header{padding:12px 18px 0;gap:8px}.qnc-root-studio .qnc-tabs{width:100%;justify-content:space-between;gap:8px}.qnc-root-studio .qnc-tab{font-size:12px;min-height:43px}.qnc-studio-welcome{padding:25px 20px 28px}.qnc-studio-welcome h1{font-size:28px;letter-spacing:0}.qnc-studio-library{padding:24px 18px 36px}.qnc-studio-agent-grid{grid-template-columns:1fr}.qnc-studio-page-head h1{font-size:22px}.qnc-lib-search{width:100%}.qnc-studio-session-tools{padding:8px 14px 4px}.qnc-studio-session-tools[data-active-session="1"]{padding:8px 12px;gap:6px}}
@container(max-width:480px){.qnc-detail-primary-row{grid-template-columns:1fr}}
@container(max-width:380px){.qnc-studio-welcome h1{font-size:25px}.qnc-studio-page-head{gap:10px}.qnc-studio-page-head h1{font-size:21px}.qnc-studio-agent-card{padding:15px 16px}.qnc-opt-grid{grid-template-columns:1fr}}

`

    let cssInjected = false
    function injectCss() {
      if (cssInjected || typeof document === 'undefined') return
      cssInjected = true
      const el = document.createElement('style')
      el.id = 'qingnang-creator-client-css'
      el.textContent = CSS
      document.head.appendChild(el)
    }

    const TYPE_COLORS = { skill: '#7fc8a9', mcp: '#6fb3d8', 'dsh-plugin': '#d8a76f', cli: '#c48fd8' }
    const TYPE_ZH = { skill: '技能', mcp: 'MCP', 'dsh-plugin': '插件', cli: 'CLI' }
    // Source-supported relation view: provides/requires/composes_with/alternative_to/contains
    // (legacy uses stays supported). Strong edges are entry-to-entry collaborations.
    const RELATION_STYLE = {
      uses: { line: '#5fd8c0d8', under: '#5fd8c08c', width: 1.8, strong: true },
      composes_with: { line: '#7f9bb5d8', under: '#7f9bb58c', width: 1.6, strong: true, dash: [2, 4] },
      alternative_to: { line: '#b58fa0d8', under: '#b58fa08c', width: 1.4, dash: [6, 3] },
      contains: { line: '#8f9a8ad8', under: '#8f9a8a8c', width: 1.2, dash: [1, 3] },
      requires: { line: '#d7b87ae0', under: '#d7b87a4a', width: 1.3, dash: [4, 4] },
    }

    /* ---------------- shared helpers ---------------- */
    async function api(path, opts) {
      // Bound only the read-only summary. A timed-out mutation must never be
      // treated as if it had not happened or silently replayed.
      const summary = path === '/creator' && (!opts?.method || opts.method === 'GET')
      const request = summary
        ? {...opts,signal:opts?.signal?AbortSignal.any([opts.signal,AbortSignal.timeout(12000)]):AbortSignal.timeout(12000)} : opts
      const res = await fetch('/api/qingnang-creator' + path, request)
      let data
      try { data = await res.json() }
      catch (failure) {
        if (summary && res.ok) {
          // Fetch can return the headers before the deadline aborts the body.
          request.signal.throwIfAborted()
          if (failure?.name === 'SyntaxError') throw new SyntaxError(uiText('无法解析工作台状态响应'), {cause: failure})
          throw failure
        }
        data = {}
      }
      if (summary && res.ok && (!Array.isArray(data?.agents) || !Array.isArray(data?.experiments))) {
        throw new Error(uiText('创造状态格式不完整'))
      }
      if (!res.ok) {
        const error=new Error(data?.error || `HTTP ${res.status}`)
        if (path==='/creator/save' || path==='/creator/save-version') {
          if (res.status===403 && data.saveDecision==='rejected') error.saveNotice='安装未获批准。临时版本已保留。'
          if (res.status===409 && data.saveDecision==='cancelled') error.saveNotice='安装审批已取消。临时版本已保留。'
        }
        if(path==='/creator/component-configuration' && data.code==='CONFIGURATION_HOST_CLOSED')Object.assign(error,{code:data.code,configurationSaved:data.configurationSaved===true?true:null,configurationCleared:data.configurationSaved===true&&data.configurationCleared===true,preparationMayHaveStarted:data.preparationMayHaveStarted===true})
        throw error
      }
      return data
    }
    // A skipped write has no server response. JSON null can be a real response.
    const POST_SKIPPED = Symbol('post-skipped')
    const post = async (path, body, canDispatch, cardToken) => {
      const headers = { 'content-type': 'application/json' }
      // All panel writes, including the retained legacy Profile UI, use the
      // same process-scoped token. This adds no user approval prompt.
      // Submit a rendered service card with its Host generation's token.
      // A page reload can otherwise interrupt a preliminary token fetch.
      const csrfToken = cardToken || (await api('/creator')).csrfToken
      if (canDispatch && !canDispatch()) return POST_SKIPPED
      if (!csrfToken) throw new Error(uiText('连接已失效，请刷新后重试'))
      headers['x-qingnang-creator-csrf'] = csrfToken
      const result = await api(path, { method: 'POST', headers, body: JSON.stringify(body ?? {}), ...(path==='/creator/authorization'?{keepalive:true}:{}) })
      if (result?.presetError) throw new Error((uiText("Profile 已保存，但会话预设注册失败：") + (result.presetError) + ""))
      if(((path==='/creator/save-version'||path==='/creator/save')&&result?.saveConfirmation?.source==='plugin-user-confirmation')||path==='/creator/agent/rename'||path==='/creator/agent/remove') {
        if(typeof window.CustomEvent==='function')window.dispatchEvent?.(new window.CustomEvent('qingnang:agents-changed'))
      }
      return result
    }

    function fmtWhen(iso) { return iso ? String(typeof iso === 'number' ? new Date(iso).toISOString() : iso).replace('T', ' ').slice(0, 19) : '—' }
    function fmtDate(iso) { const s = fmtWhen(iso); return s === '—' ? '' : s.slice(0, 10) }
    function fmtShortDate(iso) { const d = fmtDate(iso); return d.length >= 10 ? d.slice(5, 10) : '' }
    function folderLabel(p) {
      if (typeof p !== 'string' || !p.trim()) return ''
      const clean = p.trim().replace(/[\\/]+$/, '')
      return clean.split(/[\\/]/).filter(Boolean).at(-1) || clean
    }
    function sameFolder(a, b) {
      if (typeof a !== 'string' || typeof b !== 'string' || !a.trim() || !b.trim()) return false
      return a.trim().replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase() === b.trim().replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase()
    }

    function Stars({ v }) { return v == null ? null : h('span', { className: 'qnc-muted' }, ` ★${v}`) }

    function QualityBadges({ row }) {
      const b = []
      b.push(h('span', { className: 'qnc-badge', 'data-kind': 'type', key: 't' }, uiText(TYPE_ZH[row.type] || row.type)))
      if (row.trust === 'candidate') b.push(h('span', { className: 'qnc-badge', 'data-kind': 'cand', key: 'c' }, uiText('候选')))
      if (typeof row.qs === 'number') b.push(h('span', { className: 'qnc-badge', 'data-kind': 'static', key: 's' }, (uiText("静态 ") + (row.qs) + "")))
      if (row.qj) {
        const kind = row.qj === 'hold' ? 'judge-hold' : row.qj === 'review' ? 'judge-review' : 'judge-ok'
        b.push(h('span', { className: 'qnc-badge', 'data-kind': kind, key: 'j' }, `Judge ${row.qj}`))
      }
      return h('span', { className: 'qnc-badges' }, b)
    }

    function Rating({ v }) {
      if (typeof v !== 'number') return h('span', { className: 'qnc-muted' }, '—')
      const n = Math.round(Math.max(0, Math.min(5, v)))
      return h('span', { className: 'qnc-rating', title: String(v) },
        Array.from({ length: 5 }, (_, i) => h('i', { key: i, 'data-on': i < n ? '1' : '0', 'data-low': v <= 2 ? '1' : '0' })))
    }

    /* ---------------- icon ---------------- */
    function BrandMark({ size = 26 }) {
      return h('svg', { width:size, height:size, viewBox:'0 0 128 128', 'aria-hidden':true, style:{flexShrink:0} },
        h('defs', null,
          h('linearGradient', { id:'smh-bg', x1:'16', y1:'10', x2:'112', y2:'118', gradientUnits:'userSpaceOnUse' },
            h('stop', { offset:'0%', stopColor:'#275645' }),
            h('stop', { offset:'100%', stopColor:'#113327' }))),
        h('rect',{width:128,height:128,rx:34,fill:'url(#smh-bg)'}),
        h('g',{fill:'none',stroke:'#e4f1e8',strokeWidth:6.5,strokeLinecap:'round',strokeLinejoin:'round'},
          h('path',{d:'M46 27h36c2.8 0 4.6 2.6 3.7 5.2L80 47H48l-5.7-14.8C41.4 29.6 43.2 27 46 27Z'}),
          h('path',{d:'M48 47C36 62 30 74 30 84c0 14 13 21 34 21s34-7 34-21c0-10-6-22-18-37'})),
        h('path',{d:'M49 82c4-10 15-7 16-18 1-8 7-10 14-10',fill:'none',stroke:'#8fb1a0',strokeWidth:5.5,strokeLinecap:'round'}),
        h('g',{fill:'#dfb76a'},
          h('circle',{cx:49,cy:82,r:7.5}),
          h('circle',{cx:79,cy:54,r:7.5})))
    }

    /* ---------------- detail drawer ---------------- */
    const JUDGE_DIM_ZH = {
      safety_disclosure: '安全披露', completeness: '完备性', static_executability: '静态可执行',
      maintainability: '可维护性', cost_awareness: '成本意识', medical_relevance: '医学相关性',
    }
    const DOMAIN_ZH = {
      source_artifact_integrity: '来源工件完整性', instruction_prompt_integrity: '指令提示完整性',
      tool_schema_integrity: '工具模式完整性', code_execution_host_impact: '代码执行宿主影响',
      identity_authorization_agency: '身份授权代理', secrets_token_handling: '密钥令牌处理',
      phi_data_lifecycle: 'PHI 数据生命周期', network_ssrf_exfiltration: '网络 SSRF 外泄',
      persistence_destructive_behavior: '持久化破坏行为', dependency_build_supply_chain: '依赖构建供应链',
      medical_audit_data_integrity: '医学审计数据完整性', isolation_resource_cross_platform: '隔离资源跨平台',
    }

    function DetailDrawer({ row, onClose, onOpenMap }) {
      const [quality, setQuality] = useState(null)
      const [neighbors, setNeighbors] = useState(null)
      const [nbLoading, setNbLoading] = useState(false)
      useEffect(() => {
        let alive = true
        setQuality(null); setNeighbors(null)
        api(`/quality?id=${encodeURIComponent(row.id)}`).then(q => { if (alive) setQuality(q.quality) }).catch(() => {})
        return () => { alive = false }
      }, [row.id])
      useEffect(() => {
        const onKey = (e) => { if (e.key === 'Escape') onClose() }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [onClose])
      const q = quality ?? {}
      const loadNeighbors = async () => {
        setNbLoading(true)
        try { setNeighbors(await api(`/neighbors?id=${encodeURIComponent(row.id)}`)) }
        catch (err) { setNeighbors({ error: String(err.message || err) }) }
        finally { setNbLoading(false) }
      }
      return h('div', { className: 'qnc-drawer', role: 'complementary', 'aria-label': uiText('组件详情') },
        h('div', { className: 'qnc-drawer-head' },
          h(BrandMark, { size: 20 }),
          h('h3', null, row.name),
          h('button', { className: 'qnc-btn', onClick: onOpenMap, title: uiText('在星图中查看') }, uiText('星图')),
          h('button', { className: 'qnc-btn', onClick: onClose, 'aria-label': uiText('关闭') }, '✕')),
        h('div', { className: 'qnc-drawer-body' },
          h('div', { className: 'qnc-badges', style: { marginBottom: 8 } }, h(QualityBadges, { row }), h(Stars, { v: row.stars })),
          h('div', { className: 'qnc-section' },
            h('h4', null, uiText('身份')),
            h('div', { className: 'qnc-id' }, row.id),
            h('dl', { className: 'qnc-kv' },
              h('dt', null, uiText('提供方')), h('dd', null, row.provider || '—'),
              h('dt', null, uiText('来源')), h('dd', null, `${row.repo || '—'} @ ${String(row.revision || '').slice(0, 12)}`),
              h('dt', null, uiText('安装')), h('dd', null, row.install?.specifier || '—'),
              h('dt', null, uiText('可安装性')), h('dd', null, row.install?.installability || uiText('未知')),
              row.install?.requiresAllowUnreviewed ? h('dt', null, uiText('注意')) : null,
              row.install?.requiresAllowUnreviewed ? h('dd', null, uiText('需允许未评审来源')) : null)),
          row.desc ? h('div', { className: 'qnc-section' }, h('h4', null, uiText('能力描述')), h('div', { className: 'qnc-cap' }, row.desc)) : null,
          row.caps?.length ? h('div', { className: 'qnc-section' }, h('h4', null, uiText('能力（目录标准化）')),
            row.caps.map((c, i) => h('div', { className: 'qnc-cap', key: i, style: { marginBottom: 6 } },
              h('b', null, [c.domain, c.subdomain, c.task].filter(Boolean).join(' / ') || uiText('通用')),
              c.database ? (uiText(" · 数据库 ") + (c.database) + "") : '',
              h('br'),
              (uiText("输入 ") + (c.inputs?.join(', ') || '—') + uiText(" → 输出 ") + (c.outputs?.join(', ') || '—') + "")))) : null,
          h('div', { className: 'qnc-section' }, h('h4', null, uiText('静态安全检测（12 域，最低分定档）')),
            q.static
              ? h('div', { className: 'qnc-domains' },
                h('div', { style: { fontWeight: 600, marginBottom: 4 } }, (uiText("总分 ") + (q.static.score) + "/100 · " + (q.static.scoringVersion) + uiText(" · 修订 ") + (String(q.static.scoredRevision || '').slice(0, 12)) + "")),
                Object.entries(q.static.domainScores ?? {}).map(([k, v]) => {
                  const barColor = v >= 88 ? '#2f8f7a' : v >= 60 ? '#b5853b' : '#a3452f'
                  return h('div', { className: 'qnc-domain', key: k },
                    h('span', { title: k }, uiText(DOMAIN_ZH[k] || k)),
                    h('span', { className: 'qnc-bar' }, h('span', { style: { width: `${v}%`, background: barColor } })),
                    h('span', null, String(v)))
                }))
              : h('div', { className: 'qnc-muted' }, uiText('无静态检测记录（不补零）'))),
          h('div', { className: 'qnc-section' }, h('h4', null, uiText('LLM Judge 六维评级')),
            q.judge
              ? h('div', null,
                h('div', { className: 'qnc-dims' },
                  Object.entries(q.judge.dimensions ?? {}).map(([k, v]) => {
                    return h('div', { className: 'qnc-dim', key: k },
                      h('span', null, uiText(JUDGE_DIM_ZH[k] || k)),
                      h('b', null, h(Rating, { v })),
                      h('span', { className: 'qnc-muted' }, String(v)))
                  })),
                h('div', { style: { marginTop: 6 } },
                  h('span', { className: 'qnc-state' }, (uiText("推荐 ") + (q.judge.recommendation) + "")),
                  h('span', { className: 'qnc-muted', style: { marginLeft: 8 } }, (uiText("评级范围 ") + (q.judge.ratingScope || '—') + ""))))
              : h('div', { className: 'qnc-muted' }, uiText('无 LLM Judge 评级（不补零）'))),
          h('div', { className: 'qnc-section' }, h('h4', null, uiText('历史安装观察')),
            q.installObservation
              ? h('dl', { className: 'qnc-kv' },
                h('dt', null, uiText('安装')), h('dd', null, q.installObservation.installation || '—'),
                h('dt', null, uiText('启动')), h('dd', null, q.installObservation.startup || '—'),
                h('dt', null, uiText('观察于')), h('dd', null, fmtWhen(q.installObservation.observedAt)))
              : h('div', { className: 'qnc-muted' }, uiText('无安装观察（不补零）'))),
          q.verificationEvidence?.length ? h('div', { className: 'qnc-section' }, h('h4', null, uiText('目录核验证据')),
            h('ul', { className: 'qnc-versions' }, q.verificationEvidence.map((e, i) => h('li', { key: i }, e)))) : null,
          h('div', { className: 'qnc-section' }, h('h4', null, uiText('关系与邻居')),
            h('button', { className: 'qnc-btn', onClick: loadNeighbors, disabled: nbLoading },
              nbLoading ? h('span', null, h('span', { className: 'qnc-spinner' }), uiText('真实 CLI 检索中（较慢）…')) : uiText('查询关系（CLI relations）')),
            neighbors?.error ? h('div', { className: 'qnc-muted', style: { marginTop: 6 } }, neighbors.error) : null,
            neighbors && !neighbors.error ? h('div', { className: 'qnc-cap', style: { marginTop: 8 } },
              h('div', null, (uiText("关系 ") + (neighbors.relations?.length ?? 0) + uiText(" 条 · 建议依赖 ") + (neighbors.proposedDependencies?.length ?? 0) + uiText(" 项 · 组合候选 ") + (Array.isArray(neighbors.compositionCandidates) ? neighbors.compositionCandidates.length : neighbors.compositionCandidates) + uiText(" · 运行时验证 ") + (neighbors.runtimeVerified ? uiText('是') : uiText('否')) + "")),
              (neighbors.proposedDependencies ?? []).slice(0, 5).map((d, i) => h('div', { key: i, style: { marginTop: 4 } },
                h('b', null, d.targetId), ` (${d.dependencyKind}/${d.necessity}) `, h('span', { className: 'qnc-muted' }, d.reason))),
              (neighbors.companions ?? []).length ? h('div', { style: { marginTop: 4 } }, uiText('伴生：'), neighbors.companions.slice(0, 8).map(c => typeof c === 'string' ? c : (c.name || c.id || uiText('未知组件'))).join('、')) : null) : null)))
    }

    /* ---------------- star map ---------------- */
    // Pentagon composition mirrors universe-original: genomics/rare-disease top,
    // literature/drug-discovery bottom, ecosystem far right (smaller orbit).
    const DOMAIN_SPECS = [
      { id: 'genomics', label: '基因组学', sub: 'GENOMICS', x: -242, y: -286, category: /genomics|omics|microb|sequence|variant/, terms: /genom|transcript|rna|sequenc|variant|crispr|microb|single.cell|protein.structure|bioinform/ },
      { id: 'rare-disease', label: '罕见病', sub: 'RARE DISEASE', x: 253, y: -286, category: /rare.disease|clinical/, terms: /rare.disease|orphan|phenotyp|clinical.genetic|diagnos|patient|medical.image/ },
      { id: 'literature', label: '文献证据', sub: 'LITERATURE', x: -352, y: 286, category: /literature|evidence|research.analysis/, terms: /pubmed|literature|citation|crossref|scholar|systematic.review|evidence|paper|abstract/ },
      { id: 'drug-discovery', label: '药物发现', sub: 'DRUG DISCOVERY', x: 165, y: 297, category: /drugs.targets/, terms: /drug|pharma|compound|molecule|chemical|admet|binding|target|docking|chemoinform/ },
      { id: 'ecosystem', label: '科研生态', sub: 'ECOSYSTEM', x: 451, y: 0, category: /medical.research|research.analysis.writing/, terms: /research|workflow|analysis|writing|tool|mcp|server|agent|citation/ },
    ]
    function domainFor(e) {
      const categories = (e.categories || []).join(' ').toLowerCase()
      const text = [e.name, e.desc, ...(e.tags || []), ...(e.caps || []).flatMap(c => [c.domain, c.subdomain, c.task])].filter(Boolean).join(' ').toLowerCase()
      for (const d of DOMAIN_SPECS) if (d.category.test(categories)) return d
      for (const d of DOMAIN_SPECS.slice(0, 4)) if (d.terms.test(text)) return d
      return DOMAIN_SPECS[4]
    }
    function hashUnit(s) {
      let h = 2166136261
      for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619)
      return (h >>> 0) / 4294967296
    }
    function computeLayout(entries, atlas) {
      const groups = new Map(DOMAIN_SPECS.map(d => [d.id, []]))
      const adjacency = new Map()
      for (const edge of atlas?.edges || []) {
        if (!adjacency.has(edge.from)) adjacency.set(edge.from, [])
        adjacency.get(edge.from).push(edge)
        if (edge.to !== edge.from) {
          if (!adjacency.has(edge.to)) adjacency.set(edge.to, [])
          adjacency.get(edge.to).push(edge)
        }
      }
      for (const e of entries) groups.get(domainFor(e).id).push(e)
      const nodes = [], domainCounts = {}, roots = new Set()
      for (const d of DOMAIN_SPECS) {
        const group = groups.get(d.id).sort((a,b) => {
          const connected = Number(adjacency.has(b.id)) - Number(adjacency.has(a.id))
          return connected || (b.stars || 0) - (a.stars || 0) || a.id.localeCompare(b.id)
        })
        domainCounts[d.id] = group.length
        group.forEach((e,i) => {
          // Anchor entry stars per region (root constellation nodes); every other identity remains addressable.
          if (i < 10) roots.add(e.id)
          const angle = i < 4 ? [-2.15,-0.35,1.05,2.65][i] : i * 2.399963229728653
          const radius = i < 4 ? (i === 0 ? 18 : 100) : 95 + 5 * Math.sqrt(i)
          nodes.push({ id:e.id, i, kind:'entry', type:e.type, stars:e.stars || 0, domain:d.id,
            x:d.x + Math.cos(angle)*radius, y:d.y + Math.sin(angle)*radius, r:i < 4 ? (i === 0 ? 6 : 4) : 1.5 })
        })
      }
      const centers = Object.fromEntries(DOMAIN_SPECS.map(d => [d.id, { ...d }]))
      return { nodes, roots, adjacency, maxR:560, domainCounts, centers }
    }

    // Registry semantics: `provides` binds an entry to the capability it
    // exposes (entry → capability in the snapshot). Attach edges whenever the
    // root participates on either endpoint; others stay source-oriented.
    function atlasEdgesFor(adjacency, entryId, limit) {
      return (adjacency.get(entryId) || []).filter(edge =>
        edge.from === entryId || edge.to === entryId
      ).slice(0, limit)
    }

    function StarMap({ entries, atlas, byId, selected, onSelect, query, filters, focusId, activeDomain, setActiveDomain, basket, setBasket, onCreateProfile }) {
      const canvasRef = useRef(null)
      const wrapRef = useRef(null)
      const view = useRef({ x: 0, y: 0, k: 1 })
      const layout = useMemo(() => computeLayout(entries, atlas), [entries, atlas])
      const nodes = layout.nodes
      const nodeIndex = useMemo(() => new Map(nodes.map(n => [n.id, n])), [nodes])
      const atlasNodeIndex = useMemo(() => new Map((atlas?.nodes || []).map(n=>[n.id,n])),[atlas])
      // Entry-entry (compose/requires) degree per entry, memoized once per atlas.
      const composeDeg = useMemo(() => {
        const m = new Map()
        for (const e of atlas?.edges || []) {
          if (e.from.startsWith('cap:') || e.to.startsWith('cap:')) continue
          for (const id of [e.from, e.to]) m.set(id, (m.get(id) || 0) + 1)
        }
        return m
      }, [atlas])
      const [network, setNetwork] = useState(null)
      const [networkLoading, setNetworkLoading] = useState(false)
      const networkRequest = useRef(0)
      useEffect(() => {
        networkRequest.current++
        setNetwork(null)
        setNetworkLoading(false)
        return () => { networkRequest.current++ }
      }, [selected])
      const expandNetwork = async () => {
        if (!selected) return
        const id = selected, request = ++networkRequest.current
        setNetworkLoading(true)
        try {
          const result = await api(`/neighbors?id=${encodeURIComponent(id)}`)
          if (request === networkRequest.current) setNetwork({ id, result })
        } catch (err) {
          if (request === networkRequest.current) setNetwork({ id, error: String(err.message || err) })
        } finally {
          if (request === networkRequest.current) setNetworkLoading(false)
        }
      }
      const activeNetwork = network?.id === selected ? network : null
      const matchSet = useMemo(() => {
        if (!query.trim()) return null
        const q = query.trim().toLowerCase()
        const s = new Set()
        for (const e of entries) {
          if ((e.id || '').toLowerCase().includes(q) || (e.name || '').toLowerCase().includes(q) || (e.provider || '').toLowerCase().includes(q)
            || (e.desc || '').toLowerCase().includes(q) || (e.categories || []).some(c => String(c).toLowerCase().includes(q))) s.add(e.id)
        }
        return s
      }, [query, entries])
      const passFilters = useCallback((e) => {
        if (filters.types.size && !filters.types.has(e.type)) return false
        if (filters.trust === 'formal' && e.trust !== 'formal') return false
        if (filters.trust === 'candidate' && e.trust !== 'candidate') return false
        if (filters.quality === 'static' && typeof e.qs !== 'number') return false
        if (filters.quality === 'judge' && !e.qj) return false
        if (activeDomain && domainFor(e).id !== activeDomain) return false
        if (matchSet && !matchSet.has(e.id)) return false
        return true
      }, [filters, matchSet, activeDomain])
      const passIndex = useMemo(() => {
        const s = new Set()
        for (const e of entries) if (passFilters(e)) s.add(e.id)
        return s
      }, [entries, passFilters])
      const visibleAtZoom = (n, k) => layout.roots.has(n.id) || n.id === selected || !!matchSet || k >= 1.5 && hashUnit(n.id + ':lod') < Math.min(1, (k - 1.4) * 0.5)
      const boxingRef = useRef(null) // {x0,y0,x1,y1}
      const [boxSel, setBoxSel] = useState(null)
      const [boxing, setBoxing] = useState(false)
      const dragRef = useRef(null)

      // fly-to on focusId change
      useEffect(() => {
        if (!focusId) return
        const n = nodeIndex.get(focusId)
        if (!n) return
        view.current = { x: -n.x * 2.2, y: -n.y * 2.2, k: 2.2 }
        draw()
      }, [focusId])

      const hud = useRef(null)
      const graphHits = useRef([])
      const edgeHits = useRef([])
      const [edgeSelection, setEdgeSelection] = useState(null)

      const draw = useCallback(() => {
        const cv = canvasRef.current, wrap = wrapRef.current
        if (!cv || !wrap) return
        const dpr = window.devicePixelRatio || 1
        const w = wrap.clientWidth, hgt = wrap.clientHeight
        if (cv.width !== w * dpr || cv.height !== hgt * dpr) { cv.width = w * dpr; cv.height = hgt * dpr }
        const g = cv.getContext('2d')
        g.setTransform(dpr, 0, 0, dpr, 0, 0)
        const bg = g.createLinearGradient(0, 0, 0, hgt)
        bg.addColorStop(0, '#0a1622'); bg.addColorStop(1, '#101e2c')
        g.fillStyle = bg; g.fillRect(0, 0, w, hgt)
        const halo = g.createRadialGradient(w / 2, hgt / 2, 0, w / 2, hgt / 2, Math.max(w, hgt) * 0.55)
        halo.addColorStop(0, 'rgba(95,216,192,0.055)'); halo.addColorStop(1, 'rgba(95,216,192,0)')
        g.fillStyle = halo; g.fillRect(0, 0, w, hgt)
        const v = view.current
        const cx = w / 2 + v.x, cy = hgt / 2 + v.y
        const toScreen = (n) => [cx + n.x * v.k, cy + n.y * v.k]
        const lowZoom = v.k < 1.5
        // Component-relation view: only entry↔entry edges (compose / requires)
        // are drawn; capability declarations stay in the data for the inspector.
        const isEntryEdge = (edge) => !edge.from.startsWith('cap:') && !edge.to.startsWith('cap:')
        const atlasNodes = atlasNodeIndex
        // Component view ranks entries by their entry-entry relation degree so
        // the sparse compose web (236 entries / 441 edges) is actually visible.
        const graphRoots = nodes.filter(n => passIndex.has(n.id) && (composeDeg.get(n.id) > 0 || layout.roots.has(n.id) || n.id === selected || matchSet?.has(n.id)))
          .sort((a, b) => (composeDeg.get(b.id) || 0) - (composeDeg.get(a.id) || 0) || Number(layout.roots.has(b.id)) - Number(layout.roots.has(a.id)) || Number(b.id === selected) - Number(a.id === selected))
          .slice(0, 60)
        const points = new Map()
        const edges = []
        for (const root of graphRoots) {
          const [rx,ry] = toScreen(root)
          points.set(root.id,{ ...root, x:rx, y:ry })
          // Filter to entry-entry edges BEFORE slicing: provides edges dominate
          // adjacency order and would otherwise crowd out compose edges.
          const attached = (layout.adjacency.get(root.id) || [])
            .filter(isEntryEdge)
            .slice(0, root.id === selected ? 12 : 6)
          attached.forEach((edge,i) => {
            const otherId = edge.from === root.id ? edge.to : edge.from
            const target = atlasNodes.get(otherId)
            if (!target) return
            if (target.kind === 'entry' && !passIndex.has(target.id)) return
            if (!points.has(target.id)) {
              const entryNode = target.kind === 'entry' ? nodeIndex.get(target.id) : null
              if (!entryNode) return
              points.set(target.id,{ ...target, domain:root.domain, x:toScreen(entryNode)[0], y:toScreen(entryNode)[1] })
            }
            edges.push(edge)
          })
        }
        // Live relationship expansion supplements the pinned overview snapshot.
        // Both endpoints must be known entries; unknown ids are skipped entirely.
        const rootNode = selected ? nodeIndex.get(selected) : null
        if (rootNode) for (const [i,edge] of (activeNetwork?.result?.relations || []).filter(isEntryEdge).slice(0,24).entries()) {
          const ep = [edge.from,edge.to].map(id => [id, points.get(id) || nodeIndex.get(id)])
          if (ep.some(([,n]) => !n)) continue
          for (const [id,n] of ep) if (!points.has(id)) {
            const [rx,ry] = toScreen(rootNode)
            const [x,y] = toScreen(n)
            points.set(id,{ id, kind:'entry', x,y, name:byId.get(id)?.name || n.name || id })
          }
          edges.push(edge)
        }
        // Full-network underlay: every real directory edge of every visible
        // entry is drawn at low alpha so the whole ecosystem reads as one
        // connected web; root constellations (below) stay bright on top.
        // Faint edges are hit-testable too, so any edge can be clicked.
        // Full-network underlay: only at higher zoom where labels exist, so the
        // overview doesn't read as a hairball; capped at 80 edges.
        edgeHits.current = []
        {
          const drawn = new Set(); let underlayCount = 0; const UNDERLAY_MAX = 80
          g.lineWidth = 0.7
          for (const n of nodes) {
            if (underlayCount >= UNDERLAY_MAX) break
            if (!passIndex.has(n.id) || !layout.adjacency.has(n.id)) continue
            const [sx, sy] = toScreen(n)
            if (sx < -40 || sx > w + 40 || sy < -40 || sy > hgt + 40) continue
            if (!visibleAtZoom(n, v.k) && !points.has(n.id)) continue
            for (const edge of layout.adjacency.get(n.id)) {
              if (!isEntryEdge(edge)) continue // capability declarations hidden in this view
              const key = edge.id || (edge.from + '>' + edge.to)
              if (drawn.has(key)) continue
              const otherId = edge.from === n.id ? edge.to : edge.from
              if (points.has(otherId) || points.has(n.id)) continue // root spokes render brighter below
              const other = nodeIndex.get(otherId)
              if (!other && !atlasNodes.get(otherId)) continue
              drawn.add(key)
              const ang = hashUnit(key) * Math.PI * 2
              const [ox, oy] = other ? toScreen(other) : [sx + Math.cos(ang) * 9, sy + Math.sin(ang) * 9]
              if (RELATION_STYLE[edge.type]?.strong) {
                // Collaboration-style edges link entry to entry: highlight them above the subtler dependency hum.
                g.strokeStyle = RELATION_STYLE[edge.type].under; g.lineWidth = 1.4
              } else {
                g.strokeStyle = RELATION_STYLE[edge.type]?.under ?? '#d7b87a4a'; g.lineWidth = 0.7
              }
              g.beginPath(); g.moveTo(sx, sy); g.lineTo(ox, oy); g.stroke()
              edgeHits.current.push({ edge, x1: sx, y1: sy, x2: ox, y2: oy }); underlayCount++
            }
          }
        }
        for (const edge of edges) {
          const a=points.get(edge.from), b=points.get(edge.to)
          if (!a || !b) continue
          const isSelEdge = edgeSelection && (edge.id ? edge.id === edgeSelection.id : (edge.from === edgeSelection.from && edge.to === edgeSelection.to && edge.type === edgeSelection.type))
          g.strokeStyle = isSelEdge ? '#eafff7' : RELATION_STYLE[edge.type]?.line ?? (edge.type === 'provides' ? '#8cb5c4c0' : '#d7b87ae0')
          g.lineWidth = isSelEdge ? 2.6 : RELATION_STYLE[edge.type]?.width ?? 1.3; g.setLineDash(RELATION_STYLE[edge.type]?.dash ?? (edge.type === 'requires' ? [4, 4] : []))
          // gentle arc so parallel relations stay readable
          const mdx = b.x - a.x, mdy = b.y - a.y, ml = Math.hypot(mdx, mdy) || 1
          const moff = Math.min(24, ml * 0.1) * (hashUnit(edge.id || (edge.from + edge.to)) > 0.5 ? 1 : -1)
          g.beginPath(); g.moveTo(a.x, a.y)
          g.quadraticCurveTo((a.x + b.x) / 2 - mdy / ml * moff, (a.y + b.y) / 2 + mdx / ml * moff, b.x, b.y)
          g.stroke(); g.setLineDash([])
          edgeHits.current.push({ edge, x1: a.x, y1: a.y, x2: b.x, y2: b.y })
          if (isSelEdge) {
            const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2
            const label = edge.type === 'uses' ? 'compose' : edge.type || 'relation'
            g.font = '11px ui-sans-serif, system-ui'
            const tw = g.measureText(label).width + 10
            g.fillStyle = '#0c1722e6'; g.fillRect(mx - tw / 2, my - 16, tw, 18)
            g.strokeStyle = '#e8f4d980'; g.lineWidth = 0.8; g.strokeRect(mx - tw / 2, my - 16, tw, 18); g.lineWidth = 1.3
            g.fillStyle = '#e8f4d9'; g.textAlign = 'center'; g.fillText(label, mx, my - 3); g.textAlign = 'start'
          }
        }
        graphHits.current = [...points.values()]
        g.lineWidth=0.8
        for (const d of DOMAIN_SPECS) {
          if (v.k < 0.9) continue // hide domain chrome at overview zoom to reduce clutter
          const dx=cx+d.x*v.k, dy=cy+d.y*v.k
          g.strokeStyle='#9aacb616'; g.setLineDash([2,9]); g.beginPath()
          g.ellipse(dx,dy,125*v.k,100*v.k,-0.24,0,Math.PI*2); g.stroke(); g.setLineDash([])
          g.textAlign='center'; g.fillStyle='#9eb6bfc4'; g.font='13px ui-sans-serif, system-ui'
          g.fillText(d.label,dx,dy-120*v.k-14)
          g.fillStyle='#74909c99'; g.font='9px ui-sans-serif, system-ui'
          g.fillText(d.sub,dx,dy-120*v.k)
          g.textAlign='start'
        }
        let drawn = 0
        const sel = selected ? nodeIndex.get(selected) : null
        const anchorLabels = []
        const labelChip = (x, y, text, opts = {}) => {
          g.font = opts.font || '11px ui-sans-serif, system-ui'
          let tw = 0; try { tw = g.measureText(text).width } catch { tw = text.length * 6 }
          const px = x + 6, py = y - 7
          g.fillStyle = opts.bg || 'rgba(8,18,28,0.78)'
          if (g.roundRect) { g.beginPath(); g.roundRect(px, py, tw + 10, 15, 4); g.fill() }
          else g.fillRect(px, py, tw + 10, 15)
          g.fillStyle = opts.color || '#dce9e4'
          g.fillText(text, px + 5, y + 3)
          return { x: px, y: py, w: tw + 10 }
        }
        const hubChips = []
        for (const n of nodes) {
          if (!passIndex.has(n.id) || (!visibleAtZoom(n, v.k) && !points.has(n.id))) continue
          const [sx, sy] = toScreen(n)
          const isRoot = layout.roots.has(n.id) || n.id === selected
          const hubDeg = composeDeg.get(n.id) || 0
          const isHub = hubDeg >= 5
          let rad = isRoot ? (n.i === 0 ? 5.5 : 3.6) : Math.max(0.8, n.r * v.k)
          if (isHub) rad = Math.max(rad, 4 + Math.min(3.5, hubDeg * 0.22))
          if (sx < -20 || sx > w + 20 || sy < -20 || sy > hgt + 20) continue
          drawn++
          const e = byId.get(n.id)
          const isSel = sel && sel.id === n.id
          g.fillStyle = TYPE_COLORS[n.type] || '#888'
          g.globalAlpha = isSel ? 0.98 : isHub ? 0.92 : 0.68
          g.shadowColor = TYPE_COLORS[n.type] || '#a4cddd'; g.shadowBlur = isHub || isRoot ? 12 : 0
          g.beginPath(); g.arc(sx, sy, rad, 0, Math.PI * 2); g.fill(); g.shadowBlur = 0
          if (isHub || isRoot) { g.strokeStyle = isHub ? 'rgba(95,216,192,0.4)' : '#badde54a'; g.lineWidth = 0.9; g.beginPath(); g.arc(sx, sy, rad + 4.5, 0, Math.PI * 2); g.stroke() }
          g.globalAlpha = 1
          if (isSel) {
            g.beginPath(); g.arc(sx, sy, rad + 5, 0, Math.PI * 2); g.strokeStyle = '#5fd8c0'; g.lineWidth = 1.2; g.stroke()
          }
          if ((n.i === 0 || isSel) && lowZoom) anchorLabels.push({ n, sx, sy, rad, forced: true })
          if (isHub && !lowZoom) hubChips.push({ n, sx, sy, rad, deg: hubDeg, e })
          else if (v.k > 1.6 && ((matchSet && matchSet.has(n.id) && v.k > 2.4) || isSel)) {
            g.fillStyle = '#c8d6cd'
            g.font = `${Math.min(13, 10 + v.k)}px ui-sans-serif, system-ui`
            g.fillText((e?.name ?? n.id).slice(0, 30), sx + rad + 4, sy + 3)
          }
        }
        // hub name chips with greedy vertical spacing (release polish)
        {
          const placed = []
          hubChips.sort((a, b) => b.deg - a.deg)
          for (const hc of hubChips) {
            const ly = hc.sy + hc.rad + 9
            if (placed.some(p => Math.abs(p.y - ly) < 14 && hc.sx < p.x + p.w + 6 && hc.sx + 200 > p.x)) continue
            const r = labelChip(hc.sx, ly, (hc.e?.name ?? hc.n.id).slice(0, 24), { color: '#c8dedb' })
            placed.push({ x: r.x, y: ly, w: r.w })
          }
        }
        // anchor star labels (top stars / selection) with greedy spacing
        {
          const placed = []
          g.font = '11px ui-sans-serif, system-ui'
          for (const a of anchorLabels) {
            const label = (byId.get(a.n.id)?.name ?? a.n.id).slice(0, 22)
            let tw = 0; try { tw = g.measureText(label).width } catch { tw = label.length * 6 }
            const lx = a.sx + a.rad + 4, ly = a.sy + 3
            if (!a.forced || placed.some(p => Math.abs(p.y - ly) < 12 && lx < p.x + p.w + 8 && lx + tw + 8 > p.x)) continue
            g.fillStyle = '#e3edf1'
            g.beginPath(); g.arc(a.sx, a.sy, a.rad + 3, 0, Math.PI * 2); g.strokeStyle = '#c8dedb'; g.lineWidth = 1; g.stroke()
            g.fillText(label, lx, ly)
            placed.push({ x: lx, y: ly, w: tw })
          }
        }
        // box select rect
        const bx = boxingRef.current
        if (bx && boxing) {
          g.strokeStyle = '#7fc8a9'; g.setLineDash([5, 4]); g.lineWidth = 1.2
          g.strokeRect(Math.min(bx.x0, bx.x1), Math.min(bx.y0, bx.y1), Math.abs(bx.x1 - bx.x0), Math.abs(bx.y1 - bx.y0))
          g.setLineDash([])
        }
        const visibleEdges = edgeHits.current.length
        hud.current.textContent = (uiText("可见 ") + (drawn) + uiText(" / 匹配 ") + (passIndex.size) + uiText(" 身份 · 缩放 ") + (v.k.toFixed(2)) + "×" + (boxing ? uiText(' · 框选模式') : '') + " · " + (visibleEdges) + uiText(" 条组件关系"))
        cv.dataset.edgeCount=String(visibleEdges); cv.dataset.graphNodeCount=String(points.size)
      }, [nodes, passIndex, selected, matchSet, boxing, byId, nodeIndex, activeNetwork, atlasNodeIndex, layout, edgeSelection, composeDeg])

      useEffect(() => { draw() })
      const drawRef = useRef(draw)
      drawRef.current = draw
      useEffect(() => {
        let lastWidth = 0, lastHeight = 0
        const onResize = () => {
          const wrap = wrapRef.current
          if (!wrap || !wrap.clientWidth || !wrap.clientHeight) return
          if (wrap.clientWidth === lastWidth && wrap.clientHeight === lastHeight) return
          lastWidth = wrap.clientWidth; lastHeight = wrap.clientHeight
          const fit = Math.min(lastWidth, lastHeight) / (2 * layout.maxR) * (window.innerWidth < 760 ? 0.82 : 0.92)
          view.current = { x: 0, y: 0, k: Math.max(0.06, fit) }
          drawRef.current()
        }
        const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(onResize)
        if (wrapRef.current) observer?.observe(wrapRef.current)
        window.addEventListener('resize', onResize)
        return () => { observer?.disconnect(); window.removeEventListener('resize', onResize) }
      }, [layout.maxR])

      const hitTest = (mx, my) => {
        const v = view.current
        const cv = canvasRef.current
        const cx = cv.clientWidth / 2 + v.x, cy = cv.clientHeight / 2 + v.y
        // Nodes BEFORE edges: a node centre always sits on its incident edges.
        const linkedEntries = new Set(graphHits.current.filter(p => p.kind === 'entry').map(p => p.id))
        let best = null, bestD = 14 * 14
        for (const n of nodes) {
          if (!passIndex.has(n.id) || (!visibleAtZoom(n, v.k) && !linkedEntries.has(n.id))) continue
          const sx = cx + n.x * v.k, sy = cy + n.y * v.k
          const d = (sx - mx) ** 2 + (sy - my) ** 2
          const rad = Math.max(6, n.r * Math.max(0.55, v.k)) + 3
          if (d < Math.max(bestD, rad * rad) && d < rad * rad + 40) { if (!best || d < bestD) { best = n; bestD = d } }
        }
        if (best) return { kind: 'entry', id: best.id }
        for (const s of edgeHits.current) {
          const dx = s.x2 - s.x1, dy = s.y2 - s.y1
          const len2 = dx*dx + dy*dy
          let t = len2 > 0 ? ((mx - s.x1) * dx + (my - s.y1) * dy) / len2 : 0
          t = Math.max(0, Math.min(1, t))
          const px = s.x1 + t * dx, py = s.y1 + t * dy
          if (Math.hypot(px - mx, py - my) < 6) return { kind: 'edge', edge: s.edge, x: (s.x1 + s.x2) / 2, y: (s.y1 + s.y2) / 2 }
        }
        return null
      }

      const onMouseDown = (ev) => {
        if (ev.button !== 0) return
        const rect = canvasRef.current.getBoundingClientRect()
        if (boxing) { boxingRef.current = { x0: ev.clientX - rect.left, y0: ev.clientY - rect.top, x1: ev.clientX - rect.left, y1: ev.clientY - rect.top }; return }
        const hit = hitTest(ev.clientX - rect.left, ev.clientY - rect.top)
        const node = hit?.kind === 'entry' ? nodeIndex.get(hit.id) : null
        dragRef.current = { sx: ev.clientX, sy: ev.clientY, vx: view.current.x, vy: view.current.y, moved: false, node, nx:node?.x, ny:node?.y }
      }
      const onMouseMove = (ev) => {
        const rect = canvasRef.current.getBoundingClientRect()
        if (boxing && boxingRef.current) {
          boxingRef.current.x1 = ev.clientX - rect.left
          boxingRef.current.y1 = ev.clientY - rect.top
          draw()
          return
        }
        const d = dragRef.current
        if (!d) {
          const hover = hitTest(ev.clientX - rect.left, ev.clientY - rect.top)
          if (canvasRef.current) canvasRef.current.style.cursor = hover ? 'pointer' : 'default'
          return
        }
        const dx = ev.clientX - d.sx, dy = ev.clientY - d.sy
        if (Math.abs(dx) + Math.abs(dy) > 4) d.moved = true
        if (canvasRef.current) canvasRef.current.style.cursor = d.node ? 'grabbing' : (d.moved ? 'grabbing' : 'default')
        if (d.node) {
          d.node.x = d.nx + dx / view.current.k
          d.node.y = d.ny + dy / view.current.k
        } else {
          view.current.x = d.vx + dx
          view.current.y = d.vy + dy
        }
        draw()
      }
      const onMouseUp = (ev) => {
        const rect = canvasRef.current.getBoundingClientRect()
        if (boxing && boxingRef.current) {
          const b = boxingRef.current
          b.x1 = ev.clientX - rect.left
          b.y1 = ev.clientY - rect.top
          const v = view.current
          const cv = canvasRef.current
          const cx = cv.clientWidth / 2 + v.x, cy = cv.clientHeight / 2 + v.y
          const x0 = Math.min(b.x0, b.x1), x1 = Math.max(b.x0, b.x1), y0 = Math.min(b.y0, b.y1), y1 = Math.max(b.y0, b.y1)
          const picked = []
          for (const n of nodes) {
            if (!passIndex.has(n.id)) continue
            const sx = cx + n.x * v.k, sy = cy + n.y * v.k
            if (sx >= x0 && sx <= x1 && sy >= y0 && sy <= y1) picked.push(byId.get(n.id))
          }
          picked.sort((a, b2) => (b2.stars ?? -1) - (a.stars ?? -1))
          const visible = picked.slice(0, 40)
          visible.total = picked.length
          setBoxSel(visible)
          boxingRef.current = null
          draw()
          return
        }
        const d = dragRef.current
        dragRef.current = null
        if (d && !d.moved) {
          const n = hitTest(ev.clientX - rect.left, ev.clientY - rect.top)
          if (n?.kind === 'edge') setEdgeSelection(n.edge)
          else if (n) { setEdgeSelection(null); onSelect(n.id) }
        }
      }
      const onWheel = (ev) => {
        ev.preventDefault()
        const v = view.current
        const rect = canvasRef.current.getBoundingClientRect()
        const mx = ev.clientX - rect.left - rect.width / 2
        const my = ev.clientY - rect.top - rect.height / 2
        const factor = ev.deltaY < 0 ? 1.15 : 1 / 1.15
        const k2 = Math.min(6, Math.max(0.08, v.k * factor))
        // keep cursor anchored: world point under cursor stays fixed
        const wx = (mx - v.x) / v.k, wy = (my - v.y) / v.k
        view.current = { k: k2, x: mx - wx * k2, y: my - wy * k2 }
        draw()
      }
      const overview = () => {
        const v = view.current
        const cv = canvasRef.current
        if (!cv || !cv.clientWidth || !cv.clientHeight) return
        const fit = Math.min(cv.clientWidth / (2 * layout.maxR), cv.clientHeight / (2 * layout.maxR)) * (window.innerWidth < 760 ? 0.82 : 0.92)
        view.current = { x: 0, y: 0, k: Math.max(0.06, fit) }
        draw()
      }
      const zoomBy = (factor) => {
        const v = view.current
        const cv = canvasRef.current
        if (!cv || !cv.clientWidth || !cv.clientHeight) return
        const k2 = Math.min(6, Math.max(0.08, v.k * factor))
        // zoom about the viewport centre
        view.current = { k:k2, x:v.x * k2/v.k, y:v.y * k2/v.k }
        draw()
      }
      useEffect(() => { overview() }, []) // initial fit
      useEffect(() => {
        const t = setTimeout(overview, 60) // after layout settles
        return () => clearTimeout(t)
      }, [])

      const selectedEntry = selected ? byId.get(selected) : null
      const selectedDomain = selectedEntry ? domainFor(selectedEntry) : null
      // Window-level move/up so drags that leave the canvas don't stick.
      useEffect(() => {
        const move = (ev) => { if (dragRef.current) onMouseMove(ev) }
        const up = (ev) => { if (dragRef.current) onMouseUp(ev) }
        window.addEventListener('mousemove', move)
        window.addEventListener('mouseup', up)
        return () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up) }
      })
      const topicButton = (d) => h('button', {
        key: d.id, className: 'qnc-map-topic', 'data-active': activeDomain === d.id ? '1' : '0',
        onClick: () => setActiveDomain(activeDomain === d.id ? '' : d.id),
      }, d.label, h('small', null, ("" + (layout.domainCounts[d.id]) + uiText(" 个身份"))))
      const basketRows = basket.map(id => byId.get(id)).filter(Boolean)
      return h('div', { className: 'qnc-map-workspace' },
        h('div', { className: 'qnc-map-stage', ref: wrapRef },
          h('canvas', {
            ref: canvasRef, className: 'qnc-map', 'data-boxing': boxing ? '1' : '0',
            tabIndex: 0, onMouseDown, onMouseMove, onMouseUp, onWheel,
            onKeyDown: (e) => { if (e.key === 'Escape' && boxSel) setBoxSel(null) },
          }),
          h('div', { className: 'qnc-map-topics' }, DOMAIN_SPECS.map(topicButton)),
          h('div', { className: 'qnc-map-caption' },
            h('div', { className: 'qnc-map-caption-main' }, uiText('书生·青囊 · 能力星图')),
            h('div', { className: 'qnc-map-caption-sub' }, 'QINGNANG / CAPABILITY ATLAS')),
          h('div', { className: 'qnc-map-controls' },
            h('button', { className: 'qnc-btn', 'data-active': boxing ? '1' : '0', onClick: () => setBoxing(!boxing) }, boxing ? uiText('完成框选') : uiText('框选')),
            h('button', { className: 'qnc-btn', onClick: overview }, uiText('全景')),
            h('button', { className: 'qnc-btn', onClick: () => zoomBy(1.35), 'aria-label': uiText('放大') }, '＋'),
            h('button', { className: 'qnc-btn', onClick: () => zoomBy(1 / 1.35), 'aria-label': uiText('缩小') }, '－'),
            activeDomain ? h('button', { className: 'qnc-btn', onClick: () => setActiveDomain('') }, uiText('全部主题')) : null),
          h('div', { className: 'qnc-map-hud', ref: hud }),
          h('div', { className: 'qnc-map-legend' },
            h('span', null, '━ composes_with · ┈ alternative_to · ─ requires · ┈ contains'),
            ...Object.entries(TYPE_ZH).map(([type, label]) => h('span', { key: type }, h('i', { style: { background: TYPE_COLORS[type] } }), label))),
          boxSel ? h('div', { className: 'qnc-selinfo' },
            h('div', { style: { fontWeight: 600, marginBottom: 4 } }, (uiText("框选命中 ") + (boxSel.total ?? boxSel.length) + uiText(" 个组件") + (boxSel.length < (boxSel.total ?? boxSel.length) ? uiText('（先列出星等较高的 40 项）') : '') + "")),
            boxSel.map(e => h('div', { key: e.id, style: { margin: '2px 0' } },
              h('a', { href: '#', onClick: (ev) => { ev.preventDefault(); onSelect(e.id) }, style: { color: '#1f4a3d' } }, e.name),
              h('span', { className: 'qnc-muted' }, ` · ${uiText(TYPE_ZH[e.type])}${e.stars != null ? ` · ★${e.stars}` : ''}`))),
            h('button', { className: 'qnc-btn', onClick: () => setBoxSel(null) }, uiText('关闭'))) : null),
        h('aside', { className: 'qnc-map-inspector' },
          edgeSelection ? h('section', { className: 'qnc-cap' },
            h('h3', null, (uiText("关系 · ") + (edgeSelection.type || 'unknown') + "")),
            edgeSelection.id ? h('div', { className: 'qnc-id' }, edgeSelection.id) : null,
            h('div', { style: { margin: '6px 0 2px', fontSize: '13.5px' } },
              h('b', null, byId.get(edgeSelection.from)?.name || atlasNodeIndex.get(edgeSelection.from)?.name || edgeSelection.from),
              ' → ',
              h('b', null, byId.get(edgeSelection.to)?.name || atlasNodeIndex.get(edgeSelection.to)?.name || edgeSelection.to)),
            h('div', { className: 'qnc-id' }, `${edgeSelection.from} → ${edgeSelection.to}`),
            edgeSelection.condition ? h('p', null, (uiText("条件：") + (edgeSelection.condition) + "")) : null,
            h('div', { className: 'qnc-muted' }, (uiText("运行验证：") + (edgeSelection.runtimeVerified === true ? uiText('已验证') : edgeSelection.runtimeVerified === false ? uiText('未通过或未验证') : uiText('未知')) + "")),
            h('div', { style: { marginTop: 8 } },
              byId.has(edgeSelection.from) && edgeSelection.from !== selected ? h('button', { className: 'qnc-btn', style: { marginRight: 6 }, onClick: () => { setEdgeSelection(null); onSelect(edgeSelection.from) } }, uiText('查看来源组件')) : null,
              byId.has(edgeSelection.to) && edgeSelection.to !== selected ? h('button', { className: 'qnc-btn', onClick: () => { setEdgeSelection(null); onSelect(edgeSelection.to) } }, uiText('查看目标组件')) : null),
            h('button', { className: 'qnc-btn', style: { marginTop: 8 }, onClick: () => setEdgeSelection(null) }, uiText('关闭'))) : null,
          selectedEntry ? h('div', null,
            h('div', { className: 'qnc-muted' }, `${selectedDomain?.label ?? uiText('科研生态')} · ${uiText(TYPE_ZH[selectedEntry.type] ?? selectedEntry.type)}`),
            h('h3', null, selectedEntry.name),
            h('p', null, selectedEntry.desc || uiText('目录未提供描述；请打开详情以读取完整材料。')),
            h('div', { className: 'qnc-id' }, selectedEntry.id),
            h('div', { className: 'qnc-badges', style: { marginTop: 8 } }, h(QualityBadges, { row: selectedEntry }), h(Stars, { v: selectedEntry.stars })),
            h('button', { className: 'qnc-btn', 'data-variant': 'primary', style: { marginTop: 10 }, onClick: () => setBasket(ids => ids.includes(selectedEntry.id) ? ids : [...ids, selectedEntry.id]) }, basket.includes(selectedEntry.id) ? uiText('已在组合中') : uiText('加入组合')),
            h('button', { className: 'qnc-btn', style: { marginTop: 10, marginLeft: 6 }, disabled: networkLoading, onClick: expandNetwork }, networkLoading ? uiText('正在查询关系…') : uiText('展开真实关系')),
            activeNetwork?.error ? h('p', { role: 'alert' }, activeNetwork.error) : null,
            activeNetwork?.result ? h('div', null,
              h('h4', null, (uiText("目录关系 · ") + (activeNetwork.result.relations?.length ?? 0) + "" + (activeNetwork.result.relationsTruncated ? ` / ${activeNetwork.result.relationTotal}` : '') + "")),
              h('p', { className: 'qnc-muted' }, (uiText("连线来自目录关系；能力声明或依赖均不代表运行验证。画布最多显示 24 个端点，列表显示前 ") + (Math.min(24, activeNetwork.result.relations?.length ?? 0)) + uiText(" 条。"))),
              ...(activeNetwork.result.relations ?? []).slice(0, 24).map((r, i) => {
                const nameOf = id => byId.get(id)?.name || atlasNodeIndex.get(id)?.name || id
                const kindOf = id => id.startsWith('cap:') ? uiText('能力') : byId.has(id) ? uiText(TYPE_ZH[byId.get(id).type] || id.split(':')[0]) : id.split(':')[0]
                return h('div', { key: r.id || i, className: 'qnc-cap' },
                  h('b', null, r.type === 'uses' ? 'compose' : r.type || 'relation'),
                  h('div', { style: { margin: '5px 0 2px', fontSize: '13px' } },
                    h('b', null, nameOf(r.from)), h('span', { className: 'qnc-muted' }, `（${kindOf(r.from)}）`),
                    ' → ',
                    h('b', null, nameOf(r.to)), h('span', { className: 'qnc-muted' }, `（${kindOf(r.to)}）`)),
                  h('div', { className: 'qnc-id' }, `${r.from} → ${r.to}`),
                  byId.has(r.to) && r.to !== selected ? h('button', { className: 'qnc-btn', onClick: () => onSelect(r.to) }, (uiText("查看 ") + (nameOf(r.to)) + "")) : null,
                  r.condition ? h('p', null, (uiText("条件：") + (r.condition) + "")) : null,
                  h('div', { className: 'qnc-muted' }, (uiText("运行：") + (r.runtimeVerification || uiText('未验证')) + "")))
              }),
              h('h4', null, (uiText("建议依赖 · ") + (activeNetwork.result.proposedDependencies?.length ?? 0) + "" + (activeNetwork.result.proposalsTruncated ? ` / ${activeNetwork.result.proposalTotal}` : '') + "")),
              h('p', { className: 'qnc-muted' }, uiText('目录分析提出的候选依赖；不代表已运行或适用于所有任务。')),
              ...(activeNetwork.result.proposedDependencies ?? []).map((d, i) => h('div', { key: d.id || i, className: 'qnc-cap' },
                h('b', null, d.targetId || d.toolHint || uiText('尚未确定目标')),
                d.id ? h('div', { className: 'qnc-id' }, d.id) : null,
                h('p', null, `${d.dependencyKind || uiText('未分类')} · ${d.necessity || uiText('必要性未知')}`),
                d.condition ? h('p', null, (uiText("条件：") + (d.condition) + "")) : null,
                d.reason ? h('p', null, d.reason) : null))) : null) :
          h('div', null,
            h('div', { className: 'qnc-muted' }, uiText('书生·青囊 / 能力星图')),
            h('h3', null, uiText('沿着能力，找到配套')),
            h('p', null, uiText('按医学主题浏览目录身份。点选星点查看用途与来源，加入组合形成研究任务。')),
            h('h4', null, uiText('主题入口')),
            DOMAIN_SPECS.map(d => h('button', { key: d.id, className: 'qnc-map-topicrow', onClick: () => setActiveDomain(d.id) }, h('span', null, d.label), h('span', null, layout.domainCounts[d.id])))),
          h('h4', null, (uiText("当前任务组合 · ") + (basketRows.length) + "")),
          basketRows.length ? basketRows.map(e => h('div', { className: 'qnc-basket-row', key: e.id }, h('span', null, e.name), h('button', { className: 'qnc-btn', onClick: () => setBasket(ids => ids.filter(id => id !== e.id)), 'aria-label': (uiText("移出 ") + (e.name) + "") }, uiText('移出')))) : h('p', null, uiText('点选组件后加入当前组合。')),
          h('button', { className: 'qnc-btn', 'data-variant': 'primary', disabled: !basketRows.length, onClick: () => onCreateProfile(basketRows) }, uiText('保存为 Profile 能力集')))
      )
    }

    /* ---------------- ecology tab ---------------- */
    function EcoTab({ entries, query, setQuery, filters, onOpen, featured, focusId }) {
      const rows = useMemo(() => {
        const q = query.trim().toLowerCase()
        let arr = entries.filter(e => {
          if (filters.types.size && !filters.types.has(e.type)) return false
          if (filters.trust === 'formal' && e.trust !== 'formal') return false
          if (filters.trust === 'candidate' && e.trust !== 'candidate') return false
          if (filters.quality === 'static' && typeof e.qs !== 'number') return false
          if (filters.quality === 'judge' && !e.qj) return false
          if (!q) return true
          return (e.name || '').toLowerCase().includes(q) || (e.id || '').toLowerCase().includes(q)
            || (e.provider || '').toLowerCase().includes(q) || (e.desc || '').toLowerCase().includes(q)
            || (e.categories || []).some(c => String(c).toLowerCase().includes(q))
        })
        if (!q) arr = arr.filter(e => featured.includes(e.id))
        return arr.slice(0, 200)
      }, [entries, query, filters, featured])
      return h('div', { className: 'qnc-scroll', style: { flex: 1 } },
        h('div', { className: 'qnc-muted', style: { marginBottom: 8 } }, query ? (uiText("本地筛选命中 ") + (rows.length) + "" + (rows.length >= 200 ? uiText('（显示前 200）') : '') + uiText(" · 检索走目录真实数据")) : (uiText("精选高星组件（top ") + (featured.length) + uiText("）· 空查询时展示精选"))),
        h('div', { className: 'qnc-cards' },
          rows.map(e => h('div', { className: 'qnc-card', key: e.id, onClick: () => onOpen(e.id) },
            h('div', { className: 'qnc-card-title' },
              h('span', { className: 'qnc-card-name' }, e.name),
              h(QualityBadges, { row: e }),
              h(Stars, { v: e.stars })),
            e.desc ? h('div', { className: 'qnc-cap' }, e.desc.slice(0, 160)) : null,
            e.caps?.length ? h('div', { className: 'qnc-cap' }, h('b', null, uiText('能力')), ' ',
              e.caps.slice(0, 3).map(c => [c.domain, c.subdomain, c.task].filter(Boolean).join('/')).filter(Boolean).join(' · ')) : null,
            h('div', { className: 'qnc-id' }, e.id)))))
    }

    /* ---------------- agents tab ---------------- */
    function LegacyAgentsTab({ entries, onLinkPicker, focusProfile, onStartAgent, canStartAgent }) {
      const [profiles, setProfiles] = useState(null)
      const [active, setActive] = useState(focusProfile ?? null)
      const [editing, setEditing] = useState({ name: '', persona: '', linked: [] })
      const [busy, setBusy] = useState(false)
      const [msg, setMsg] = useState(null)
      const fileRef = useRef(null)
      const refresh = useCallback(async () => {
        try {
          const d = await api('/profiles')
          setProfiles(d.profiles)
          if (!active && d.profiles.length) setActive(d.profiles[0].id)
        } catch (err) { setMsg(String(err.message || err)) }
      }, [active])
      useEffect(() => { refresh() }, [])
      useEffect(() => { if (focusProfile) setActive(focusProfile) }, [focusProfile])
      useEffect(() => {
        const p = profiles?.find(x => x.id === active)
        if (p?.detail) {
          const cur = p.detail.versions.find(v => v.v === p.detail.current)
          setEditing({ name: p.detail.name, persona: cur?.persona ?? '', linked: cur?.linked ?? [] })
        }
      }, [active, profiles])
      const slug = active?.replace(/^qingnang-creator:/, '') ?? null
      const current = profiles?.find(x => x.id === active)?.detail ?? null
      const act = async (fn, okMsg) => {
        setBusy(true); setMsg(null)
        try { await fn(); setMsg(okMsg); await refresh() }
        catch (err) { setMsg((uiText("失败：") + (err.message || err) + "")) }
        finally { setBusy(false) }
      }
      return h('div', { className: 'qnc-agents' },
        h('div', { className: 'qnc-agent-list' },
          h('button', { className: 'qnc-btn', 'data-variant': 'primary', style: { width: '100%', marginBottom: 8 }, disabled: busy, onClick: () => act(async () => {
            const p = await post('/profiles/create', { name: editing.name || (uiText("医学智能体 ") + (new Date().toLocaleDateString('zh-CN')) + ""), persona: editing.persona, linked: editing.linked })
            setActive(p.profile.id)
          }, uiText('已创建 v1')) }, uiText('＋ 新建 Profile')),
          (profiles ?? []).map(p => h('div', {
            className: 'qnc-agent-item', key: p.id, 'data-active': p.id === active ? '1' : '0',
            onClick: () => setActive(p.id),
          },
            h('div', { style: { fontWeight: 600 } }, p.name),
            h('div', { className: 'qnc-muted' }, ("" + (p.id) + " · v" + (p.current) + uiText(" / 共 ") + (p.versionCount) + uiText(" 版")))))),
        h('div', { className: 'qnc-agent-editor' },
          msg ? h('div', { className: 'qnc-muted', style: { marginBottom: 8 } }, msg) : null,
          !current ? h('div', { className: 'qnc-empty' }, uiText('选择或新建一个 Profile。Profile 以官方 agentPreset 机制注册，可在会话开始时选用。')) : h('div', null,
            h('div', { className: 'qnc-field' }, h('label', null, uiText('名称')),
              h('input', { className: 'qnc-input', value: editing.name, onChange: e => setEditing({ ...editing, name: e.target.value }) })),
            h('div', { className: 'qnc-field' }, h('label', null, uiText('角色指引（persona，将作为该 Profile 会话的系统提示前缀）')),
              h('textarea', { className: 'qnc-textarea', value: editing.persona, onChange: e => setEditing({ ...editing, persona: e.target.value }) })),
            h('div', { className: 'qnc-field' }, h('label', null, (uiText("关联能力组件（") + (editing.linked.length) + uiText(" 个，写入 persona 供检索）"))),
              h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
                editing.linked.map((l, i) => h('span', { className: 'qnc-chip', key: i },
                  `${l.name || l.id}`,
                  h('button', { style: { border: 'none', background: 'transparent', cursor: 'pointer', color: '#a3452f' }, onClick: () => setEditing({ ...editing, linked: editing.linked.filter((_, j) => j !== i) }) }, '✕'))),
                h('button', { className: 'qnc-btn', onClick: () => onLinkPicker(editing, setEditing) }, uiText('添加组件…')))),
            h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', margin: '12px 0' } },
              h('button', { className: 'qnc-btn', 'data-variant': 'primary', disabled: busy, onClick: () => act(() => post('/profiles/save', { slug, ...editing }), uiText('已保存新版本（历史版本不可变）')) }, uiText('保存新版本')),
              h('button', { className: 'qnc-btn', disabled: busy, onClick: () => act(async () => { const r = await post('/profiles/copy', { slug }); setActive(r.profile.id) }, uiText('已复制为新 Profile')) }, uiText('复制')),
              h('button', { className: 'qnc-btn', disabled: busy, onClick: async () => {
                const doc = await api(`/profiles/export?id=${encodeURIComponent(active)}`)
                const blob = new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' })
                const a = document.createElement('a')
                a.href = URL.createObjectURL(blob)
                a.download = `${slug}.qingnang-profile.json`
                a.click(); URL.revokeObjectURL(a.href)
              } }, uiText('导出')),
              h('button', { className: 'qnc-btn', disabled: busy, onClick: () => fileRef.current?.click() }, uiText('导入')),
              h('button', { className: 'qnc-btn', disabled: busy || !canStartAgent, onClick: async () => {
                try { await onStartAgent({ presetId: active, name: current.name || active }) }
                catch (err) { setMsg((uiText("开始会话失败：") + (err.message || err) + "")) }
              } }, uiText('用此 Profile 开始会话')),
              h('input', { ref: fileRef, type: 'file', accept: '.json', style: { display: 'none' }, onChange: async (ev) => {
                const f = ev.target.files?.[0]
                if (!f) return
                try {
                  const doc = JSON.parse(await f.text())
                  const r = await post('/profiles/import', { doc })
                  setActive(r.profile.id); setMsg(uiText('已导入（从不覆盖既有 Profile）'))
                  await refresh()
                } catch (err) { setMsg((uiText("导入失败：") + (err.message || err) + "")) }
                ev.target.value = ''
              } })),
            h('div', { className: 'qnc-section' }, h('h4', null, (uiText("版本历史（当前 v") + (current.current) + uiText("；版本不可变，回退只移动指针）"))),
              h('ul', { className: 'qnc-versions' }, [...current.versions].reverse().map(v => h('li', { key: v.v },
                ("v" + (v.v) + " · " + (fmtWhen(v.savedAt)) + " · " + (v.source) + " · persona " + (String(v.persona || '').length) + uiText(" 字 · 关联 ") + (v.linked.length) + uiText(" 组件 ")),
                v.v === current.current ? h('b', { style: { color: '#1f4a3d' } }, uiText('（当前）')) :
                  h('button', { className: 'qnc-btn', style: { marginLeft: 6 }, disabled: busy, onClick: () => act(() => post('/profiles/rollback', { slug, v: v.v }), (uiText("已回退指针到 v") + (v.v) + "")) }, uiText('回退')))))))))
    }

    /* ---------------- medical creator: native DSH conversation ---------------- */
    const CREATOR_PRESET_ID = 'qingnang-creator:medical-create'
    const STANDARD_PRESET_ID = 'qingnang-creator:medical-research'
    const CREATOR_SLOT = 'qingnang.creator.conversation'
    const AGENT_SLOT = 'qingnang.creator.agent-conversation'
    const CREATOR_SERVICES = ['sessions', 'uiSession', 'conversation', 'uiConversation']
    const CREATOR_STATUS = {
      draft: '草稿', staged: '待安装', ready: '已就绪', running: '执行中', evaluating: '比较中', accepted: '已接受',
      rejected: '未接受', completed: '已完成', converged: '连续未提升，已停止', 'stopped-no-improvement':'连续未提升，已停止','review-blocked':'审查未通过','review-failed':'审查失败', stopped: '已停止',
      'max-rounds': '达到轮次上限', 'no-improvement': '无持续提升', failed: '失败', 'attention-required': '需要检查',
      applied: '已生效', 'restart-required': '需要重启', overridden: '被配置覆盖',
      cancelled: '已取消', pending: '待处理', saved: '已保存', 'not-installed': '尚未安装',
    }
    const creatorStatus = value => uiText(CREATOR_STATUS[value] || value || '待确认')
    const creatorLatestVersion = experiment => {
      const versions = Array.isArray(experiment.versions) ? experiment.versions : []
      const latest = versions.at(-1)
      return experiment.latestVersionId && latest?.id !== experiment.latestVersionId ? undefined : latest
    }
    const currentCreatorVersion = experiment => experiment?.mode==='optimize'
      ? experiment.versions?.find(v=>v.id===experiment.currentVersionId &&
          (v.application==='applied' || v.application==='temporary' && v.status==='accepted'))
      : experiment?.versions?.filter(v=>v.application==='applied' ||
          experiment.mode==='build' && v.application==='temporary' && v.status==='ready').at(-1)
    const creatorDraftStatus = experiment => {
      const version = creatorLatestVersion(experiment)
      if (version?.preflight?.status === 'failed' || version?.activation?.status === 'failed' || ['failed','attention-required','review-blocked','review-failed'].includes(experiment.status)) return uiText('未保存 · 待检查')
      if (version?.application==='temporary') {
        if (version.status==='accepted' || experiment.mode==='build' && version.status==='ready') return uiText('临时版本')
        if (version.status==='rejected') return uiText('临时版本 · 未接受')
        if (version.status==='ready') return uiText('临时版本 · 待评测')
        if (version.status==='checking') return uiText('临时版本 · 检查中')
        return uiText('临时版本') + ' · ' + creatorStatus(version.status)
      }
      if (['staged','not-installed'].includes(experiment.status) || ['staged','not-installed'].includes(version?.status) || version?.application === 'not-installed') return uiText('未保存 · 待安装')
      // Historical application/ready receipts do not prove current registration.
      return !experiment.status || ['draft','ready','applied','accepted'].includes(experiment.status) ? uiText('未保存') : uiText('未保存') + ' · ' + creatorStatus(experiment.status)
    }
    const creatorStopMessage = reason => reason === 'model-quota-exhausted'
      ? uiText('模型额度不足，比较已暂停；已完成结果和当前版本已保留。')
      : reason === 'model-rate-limited' ? uiText('模型服务限流，比较已暂停；已完成结果和当前版本已保留。')
      : reason === 'measurement-incomplete' ? uiText('评测未完成，本轮未采纳。')
      : reason === 'insufficient-evidence' ? uiText('提升证据不足，保留当前版本。')
      : reason === 'candidate-review-blocked' ? uiText('候选未通过预审拦截，已保留当前版本。')
      : reason === 'candidate-review-blocked-limit' ? uiText('连续多次预审未通过，已停止优化并保留当前版本。')
      : reason === 'baseline-needs-improvement' ? uiText('基线待改进，可提交修复候选继续优化。')
      : reason === 'evaluator-calibration-failed' ? uiText('评分器校准未通过，任务尚未开始。') : null
    const creatorEvidence = value => ({
      'installed-unassessed': uiText('已安装 · 未评测'),
      'task-run-completed': uiText('已试用 · 未评测'),
      'distilled-from-session': uiText('会话沉淀 · 已安装'),
      'baseline-checks-passed': uiText('基线检查通过 · 未声明改进'),
      'paired-improvement-on-declared-tasks': uiText('同批任务对比通过'),
      'accepted-on-declared-tasks': uiText('原任务检查通过 · 旧版记录'),
    })[value] || uiText('未记录评测证据')
    const errorText = error => String(error?.message || error)

    function CreatorIcon({ name, size = 18 }) {
      if (name === 'dots') {
        return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'currentColor', stroke: 'none', 'aria-hidden': true },
          h('circle', { cx: 5, cy: 12, r: 1.5 }),
          h('circle', { cx: 12, cy: 12, r: 1.5 }),
          h('circle', { cx: 19, cy: 12, r: 1.5 }))
      }
      const icons = {
        arrow: [['line', { x1: 12, y1: 19, x2: 12, y2: 5 }], ['polyline', { points: '6 11 12 5 18 11' }]],
        arrowRight: [['line', { x1: 5, y1: 12, x2: 19, y2: 12 }], ['polyline', { points: '13 6 19 12 13 18' }]],
        arrowLeft: [['line', { x1: 19, y1: 12, x2: 5, y2: 12 }], ['polyline', { points: '11 6 5 12 11 18' }]],
        close: [['line', { x1: 6, y1: 6, x2: 18, y2: 18 }], ['line', { x1: 6, y1: 18, x2: 18, y2: 6 }]],
        book: [['path', { d: 'M2.5 6.5A2.5 2.5 0 0 1 5 4h5a3 3 0 0 1 2 2v14a2.5 2.5 0 0 0-2-1H5a2.5 2.5 0 0 0-2.5 2Z' }], ['path', { d: 'M21.5 6.5A2.5 2.5 0 0 0 19 4h-5a3 3 0 0 0-2 2v14a2.5 2.5 0 0 1 2-1h5a2.5 2.5 0 0 1 2.5 2Z' }]],
        workflow: [['rect', { x: 3.5, y: 3.5, width: 6.5, height: 6.5, rx: 1.5 }], ['rect', { x: 14, y: 14, width: 6.5, height: 6.5, rx: 1.5 }], ['path', { d: 'M6.8 10v4.2a2.8 2.8 0 0 0 2.8 2.8H14' }], ['line', { x1: 17.2, y1: 4.2, x2: 17.2, y2: 9.8 }], ['line', { x1: 14.4, y1: 7, x2: 20, y2: 7 }]],
        improve: [['line', { x1: 4, y1: 8, x2: 12.8, y2: 8 }], ['line', { x1: 17.2, y1: 8, x2: 20, y2: 8 }], ['circle', { cx: 15, cy: 8, r: 2.1 }], ['line', { x1: 4, y1: 16, x2: 6.8, y2: 16 }], ['line', { x1: 11.2, y1: 16, x2: 20, y2: 16 }], ['circle', { cx: 9, cy: 16, r: 2.1 }]],
        refresh: [['path', { d: 'M20 5v5h-5' }], ['path', { d: 'M20 10a8 8 0 0 0-14.9-3' }], ['path', { d: 'M4 19v-5h5' }], ['path', { d: 'M4 14a8 8 0 0 0 14.9 3' }]],
        settings: [['line', { x1: 4, y1: 7, x2: 8.5, y2: 7 }], ['line', { x1: 13.5, y1: 7, x2: 20, y2: 7 }], ['circle', { cx: 11, cy: 7, r: 2.2 }], ['line', { x1: 4, y1: 17, x2: 10.5, y2: 17 }], ['line', { x1: 15.5, y1: 17, x2: 20, y2: 17 }], ['circle', { cx: 13, cy: 17, r: 2.2 }]],
        history: [['path', { d: 'M3.5 12a8.5 8.5 0 1 0 2.5-6' }], ['polyline', { points: '3.5 4.5 3.5 8.5 7.5 8.5' }], ['polyline', { points: '12 7.5 12 12 15 14' }]],
        chevron: [['polyline', { points: '6.5 9.5 12 15 17.5 9.5' }]],
        chevronRight: [['polyline', { points: '9.5 6.5 15 12 9.5 17.5' }]],
        plus: [['line', { x1: 12, y1: 5, x2: 12, y2: 19 }], ['line', { x1: 5, y1: 12, x2: 19, y2: 12 }]],
        shield: [['path', { d: 'M12 2.8 4.5 5.8v5.4c0 4.9 3.2 8.7 7.5 10 4.3-1.3 7.5-5.1 7.5-10V5.8L12 2.8Z' }], ['path', { d: 'm9 12 2 2 4-4' }]],
        folder: [['path', { d: 'M3.5 7A2.2 2.2 0 0 1 5.7 4.8h3.7a2 2 0 0 1 1.6.8l1 1.3a2 2 0 0 0 1.6.8h4.7A2.2 2.2 0 0 1 20.5 9.9v7.9a2.2 2.2 0 0 1-2.2 2.2H5.7a2.2 2.2 0 0 1-2.2-2.2Z' }]],
        edit: [['path', { d: 'M12 20h8.5' }], ['path', { d: 'M16.5 3.8a2.1 2.1 0 0 1 3 3L7.2 19l-4 1 1-4Z' }]],
        trash: [['line', { x1: 4, y1: 7, x2: 20, y2: 7 }], ['path', { d: 'M9 7V4.5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1V7' }], ['path', { d: 'M6 7l1 12a2 2 0 0 0 2 1.8h6a2 2 0 0 0 2-1.8l1-12' }], ['line', { x1: 10, y1: 11, x2: 10, y2: 16 }], ['line', { x1: 14, y1: 11, x2: 14, y2: 16 }]],
        pin: [['path', { d: 'M12 17v4.5' }], ['path', { d: 'M9 4h6l-1 5.5 2.5 2.5v2H7.5v-2L10 9.5Z' }]],
        external: [['polyline', { points: '15 4 20 4 20 9' }], ['line', { x1: 10, y1: 14, x2: 20, y2: 4 }], ['path', { d: 'M18 13v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h5' }]],
        check: [['polyline', { points: '5 12.5 9.5 17 19 7.5' }]],
        sidebar: [['rect', { x: 3.5, y: 4.5, width: 17, height: 15, rx: 2.2 }], ['line', { x1: 9.5, y1: 4.5, x2: 9.5, y2: 19.5 }]],
        search: [['circle', { cx: 11, cy: 11, r: 6.5 }], ['path', { d: 'm19.5 19.5-3.8-3.8' }]],
        layers: [['polygon', { points: '12 3 21 7.5 12 12 3 7.5 12 3' }], ['polyline', { points: '3 12 12 16.5 21 12' }], ['polyline', { points: '3 16.5 12 21 21 16.5' }]],
        spark: [['path', { d: 'M11 3.2 12.6 8a2.5 2.5 0 0 0 1.6 1.6L19 11.2l-4.8 1.6a2.5 2.5 0 0 0-1.6 1.6L11 19.2l-1.6-4.8a2.5 2.5 0 0 0-1.6-1.6L3 11.2l4.8-1.6A2.5 2.5 0 0 0 9.4 8L11 3.2Z' }], ['path', { d: 'M19 3.5v3' }], ['path', { d: 'M17.5 5h3' }]],
        chart: [['path', { d: 'M4 4v16h16' }], ['line', { x1: 8.5, y1: 14, x2: 8.5, y2: 17 }], ['line', { x1: 12.5, y1: 10.5, x2: 12.5, y2: 17 }], ['line', { x1: 16.5, y1: 7.5, x2: 16.5, y2: 17 }]],
        flask: [['path', { d: 'M10 3v5.6L4.6 17.7A2 2 0 0 0 6.3 20.5h11.4a2 2 0 0 0 1.7-2.8L14 8.6V3' }], ['line', { x1: 8.5, y1: 3, x2: 15.5, y2: 3 }], ['path', { d: 'M7 14.5h10' }]],
        star: [['path', { d: 'm12 3.5 2.55 5.2 5.75.85-4.15 4.05.98 5.75L12 16.65l-5.13 2.7.98-5.75L3.7 9.55l5.75-.85L12 3.5Z' }]],
        starFilled: [['path', { d: 'm12 3.5 2.55 5.2 5.75.85-4.15 4.05.98 5.75L12 16.65l-5.13 2.7.98-5.75L3.7 9.55l5.75-.85L12 3.5Z' }]],
      }
      const shapes = icons[name] || icons.plus
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: name === 'starFilled' ? 'currentColor' : 'none', stroke: 'currentColor', strokeWidth: 1.65, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        shapes.map(([tag, attrs], index) => h(tag, { key: index, ...attrs })))
    }



    // The apply-owned adapter keeps SessionReferences alive; React receives callbacks and
    // a framework-bound capability hook. It never imports another UI plugin's components.
    function createCreatorBridge(ctx) {
      const services = new Map()
      const references = new Set()
      const sending = new Set()
      const listeners = new Set()
      let disposed = false
      let generation = 0
      let snapshot = { available: false, missing: CREATOR_SERVICES.slice(), generation }
      const publish = () => {
        const missing = CREATOR_SERVICES.filter(name => !services.has(name)).map(name => (uiText("服务 ") + (name) + ""))
        const sessions = services.get('sessions')
        if (sessions) {
          for (const name of ['create', 'retain', 'scope', 'refresh', 'refreshProjections']) {
            if (typeof sessions[name] !== 'function') missing.push(`sessions.${name}()`)
          }
          if (typeof sessions.list?.getSnapshot !== 'function') missing.push('sessions.list.getSnapshot()')
        }
        // alpha.2 exposes SlotRegistry.snapshot/entriesOfSlot/subscribe. factory() and
        // subscribeFactory() belong to SlotCore, not the public ctx.slots service.
        if (typeof ctx.slots.snapshot !== 'function') missing.push(uiText('slots.snapshot() 原生插槽检查'))
        else {
          const factory = ctx.slots.snapshot('factory:conversation.content')?.find(node => node.type === 'factory' && node.name === 'conversation.content')
          if (!factory || factory.scope !== 'session-maybe') missing.push(uiText('conversation.content 原生会话工厂（session-maybe）'))
          for (const [name, kind, scope] of [
            ['conversation.session', 'single', 'session'],
            ['conversation.composer', 'chain', 'session'],
            ['conversation.composer.bar', 'single', 'session-maybe'],
          ]) {
            if (!factory?.children?.some(child => child.name === name && child.kind === kind && child.scope === scope)) missing.push(("" + (name) + uiText(" 会话插槽声明")))
          }
        }
        if (typeof ctx.slots.entriesOfSlot !== 'function') missing.push(uiText('slots.entriesOfSlot() 原生组件检查'))
        else {
          for (const name of ['conversation.session', 'conversation.composer.bar']) {
            if (!ctx.slots.entriesOfSlot(name).length) missing.push(("" + (name) + uiText(" 原生组件")))
          }
          if (!ctx.slots.entriesOfSlot('conversation.view').some(entry => entry.options?.id === 'chat')) missing.push(uiText('conversation.view/chat 原生聊天视图'))
        }
        if (typeof ctx.slots.subscribe !== 'function') missing.push(uiText('slots.subscribe() 插槽生命周期'))
        const wsItems = ctx.uiWorkspace?.workspaces?.list?.getSnapshot?.()?.items
        const hostWorkspaces = Array.isArray(wsItems) ? wsItems.filter(w => typeof w?.path === 'string' && w.path.trim()).map(w => ({ workspaceId: String(w.workspaceId || w.path), path: w.path.trim(), title: typeof w.title === 'string' ? w.title.trim() : '' })) : []
        const sessionList = sessions?.list?.getSnapshot?.()
        snapshot = {
          available: !disposed && missing.length === 0, missing, generation,
          canPickDirectory: typeof ctx.uiWorkspace?.pickDirectory === 'function', hostWorkspaces,
          // A pending list can already contain partial rows. A ready list can be empty.
          sessionListReady: isSessionListReady(sessionList),
          sessionRows: Object.entries(sessionList?.byId || {}).map(([sessionId, row]) => ({ ...row, sessionId })),
        }
        for (const listener of listeners) listener()
      }
      const source = {
        getSnapshot: () => snapshot,
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
      }
      const release = reference => {
        if (!references.delete(reference)) return
        reference.release()
      }
      const invalidate = () => {
        generation += 1
        for (const reference of [...references]) release(reference)
        publish()
      }
      for (const name of CREATOR_SERVICES) {
        ctx.inject([name], scope => {
          const service = scope[name]
          services.set(name, service)
          const stopList = name === 'sessions' && typeof service.list?.subscribe === 'function' ? service.list.subscribe(publish) : null
          invalidate()
          return () => {
            stopList?.()
            if (services.get(name) !== service) return
            services.delete(name)
            invalidate()
          }
        })
      }
      const stopSlots = typeof ctx.slots.subscribe === 'function'
        ? ['conversation.session', 'conversation.composer', 'conversation.composer.bar', 'conversation.view'].map(name => ctx.slots.subscribe(name, publish)) : []
      const stopWorkspaces = typeof ctx.uiWorkspace?.workspaces?.list?.subscribe === 'function'
        ? ctx.uiWorkspace.workspaces.list.subscribe(publish) : null
      publish()
      const createdSessionId = result => {
        // alpha.2 Sessions.create returns Result<{sessionId, agentPreset?}>.
        if (typeof result === 'string' && result) return result
        if (result?.ok === true && typeof result.value?.sessionId === 'string' && result.value.sessionId) return result.value.sessionId
        throw new Error(result?.error?.message || uiText('Host 未能创建会话；原草稿已保留。'))
      }
      function isSessionListReady(list) {
        return list?.phase === 'ready' && list.byId != null && typeof list.byId === 'object' && !Array.isArray(list.byId)
      }
      const openPreset = async ({ sessionId, cwd, presetId, signal }) => {
          publish()
          if (!snapshot.available) throw new Error((uiText("当前 Host 缺少：") + (snapshot.missing.join('；')) + ""))
          if (typeof presetId !== 'string' || !presetId.trim()) throw new Error(uiText('未指定需要启动的 Agent preset'))
          const sessions = services.get('sessions')
          const startedGeneration = generation
          const assertCurrent = () => {
            if (disposed || signal?.aborted || generation !== startedGeneration) {
              throw new Error(uiText('会话连接已取消或 Host 服务已更换，请重新连接'))
            }
          }
          assertCurrent()
          let id = sessionId
          if (id) {
            await sessions.refresh()
            assertCurrent()
            // DSH resolves refresh() on a failed first pull too. Only a ready
            // snapshot can confirm that a remembered session is gone.
            const list = sessions.list.getSnapshot()
            if (!isSessionListReady(list)) throw new Error(uiText('会话列表暂不可用，请重新连接。'))
            const listed = list.byId[id]
            if (!listed) {
              const error = new Error(uiText('上次的智能体会话已不存在，请新建会话'))
              error.code = 'missing-session'
              throw error
            }
            if (listed.origin === 'subagent') {
              const error = new Error(uiText('这是子 Agent 的执行会话，请从主对话继续任务。'))
              error.code = 'subagent-session'
              throw error
            }
          } else {
            if (typeof cwd !== 'string' || !cwd.trim()) throw new Error(uiText('Host 未返回创造工作目录 workspaceRoot'))
            id = createdSessionId(await sessions.create({ cwd, agentPreset: presetId }))
            assertCurrent()
          }
          // Newer DSH hosts keep the event connection and conversation view
          // separately. Without this facet the composer works but chat stays empty.
          const reference = sessions.retain(id, {
            source: 'qingnangCreator', facets: { conversation: true }, signal,
          })
          references.add(reference)
          try {
            await reference.ready
            assertCurrent()
            const session = reference.binding.session
            const state = session.getSnapshot()
            if (state.removed || state.openState !== 'open') {
              throw new Error(state.openError?.message || uiText('Host 尚未成功打开会话历史，请重试连接'))
            }
            await sessions.refreshProjections(id)
            assertCurrent()
            if (typeof session.projections?.faceOf !== 'function') {
              throw new Error(uiText('Host 缺少 Session preset projection，无法核实会话身份'))
            }
            const actualPreset = session.projections.faceOf('agentPreset').getSnapshot()
            if (actualPreset !== presetId) {
              const error = new Error((uiText("会话使用的预设为 ") + (actualPreset || uiText('未知')) + uiText("，与目标 ") + (presetId) + uiText(" 不匹配；请新建会话")))
              error.code = 'wrong-preset'
              throw error
            }
            const conversation = sessions.scope(id)?.get('conversation')
            if (typeof conversation?.send !== 'function' || typeof conversation?.cancel !== 'function') {
              throw new Error(uiText('Host 缺少作用域会话的 send/cancel 接口'))
            }
            return reference
          } catch (error) {
            release(reference)
            throw error
          }
      }
      return {
        source,
        release,
        async refreshHistory() {
          const sessions=services.get('sessions'),startedGeneration=generation
          if(disposed || typeof sessions?.refresh!=='function')throw new Error(uiText('Host 会话服务尚未就绪'))
          await sessions.refresh()
          if(disposed || generation!==startedGeneration || services.get('sessions')!==sessions)throw new Error(uiText('Host 会话服务已更换，请重试'))
          publish()
          if (!snapshot.sessionListReady) throw new Error(uiText('会话列表暂不可用，请重新连接。'))
        },
        async send({ reference, presetId, text }) {
          if (disposed || !references.has(reference)) throw new Error(uiText('会话连接已失效，请重新连接'))
          if (typeof text !== 'string' || !text.trim()) throw new Error(uiText('请先描述你的任务'))
          if (sending.has(reference)) throw new Error(uiText('需求正在发送，请稍候'))
          const session = reference.binding.session
          const state = session.getSnapshot()
          if (state.removed || state.openState !== 'open') throw new Error(uiText('会话尚未就绪，请重新连接'))
          if (session.projections.faceOf('agentPreset').getSnapshot() !== presetId) throw new Error(uiText('会话预设已改变，请新建会话'))
          const conversation = services.get('sessions')?.scope(reference.sessionId)?.get('conversation')
          if (typeof conversation?.send !== 'function') throw new Error(uiText('Host 缺少作用域会话的 send 接口'))
          sending.add(reference)
          try {
            // alpha.2 ConversationService.send(text) submits through Session.prompt and
            // rejects when Host admission fails. It does not start a separate Agent loop.
            await conversation.send(text)
          } finally { sending.delete(reference) }
        },
        open(args) {
          if (![CREATOR_PRESET_ID, STANDARD_PRESET_ID].includes(args.presetId)) return Promise.reject(new Error((uiText("创造预设配置不匹配：") + (args.presetId || uiText('未配置')) + "")))
          return openPreset(args)
        },
        openPreset,
        async switchBlank({ reference, presetId, cwd, signal }) {
          if (disposed || !references.has(reference)) throw new Error(uiText('会话连接已失效。'))
          const state = reference.binding.session.getSnapshot()
          if (state.blank !== true || state.running || state.promptAttempted) throw new Error(uiText('已有消息的会话不能切换智能体，请在我的智能体中新建任务。'))
          const startedGeneration = generation
          const id = createdSessionId(await services.get('sessions').create({ sessionId: reference.sessionId, cwd, agentPreset: presetId }))
          if (signal?.aborted || disposed || generation !== startedGeneration) throw new Error(uiText('Host 连接已变化，请重新连接并核对会话。'))
          if (id !== reference.sessionId) throw new Error(uiText('Host 未复用原空白会话；原草稿与附件仍在原会话中，请重新选择。'))
          return openPreset({ sessionId: id, presetId, cwd, signal })
        },
        async pickDirectory() {
          if (disposed || typeof ctx.uiWorkspace?.pickDirectory !== 'function') return null
          const picked = await ctx.uiWorkspace.pickDirectory()
          return typeof picked === 'string' && picked.trim() ? picked.trim() : null
        },
        async syncConversation({ action, sessionId, title }) {
          if (disposed || typeof sessionId !== 'string' || !sessionId) return
          try {
            if (action === 'pin') await ctx.uiWorkspace?.pinSession?.(sessionId)
            else if (action === 'unpin') await ctx.uiWorkspace?.unpinSession?.(sessionId)
            else if (action === 'rename' && typeof title === 'string' && title.trim()) {
              const nextTitle = title.trim()
              const sessions = services.get('sessions')
              const activeRef = [...references].find(ref => ref.sessionId === sessionId)
              if (activeRef?.binding?.session?.rename) {
                await activeRef.binding.session.rename(nextTitle)
              } else if (typeof sessions?.using === 'function') {
                await sessions.using(sessionId, { source: 'qingnangManage' }, async ref => { await ref.ready; await ref.binding?.session?.rename?.(nextTitle) })
              } else if (typeof sessions?.retain === 'function') {
                const ref = sessions.retain(sessionId, { source: 'qingnangManage' })
                try { await ref.ready; await ref.binding?.session?.rename?.(nextTitle) } finally { ref.release?.() }
              }
              await sessions?.refresh?.()
              if (!disposed) publish()
            }
          } catch { /* Standalone sessions outside a Host workspace still persist in CreatorStore. */ }
        },
        dispose() {
          disposed = true
          stopWorkspaces?.()
          for (const stop of stopSlots) stop()
          invalidate()
          listeners.clear()
        },
      }
    }

    function CreatorFixedChatViews(props) {
      return props.renderSlot('conversation.session', { view: 'chat' })
    }

    function CreatorEmptyViews() { return null }

    // This is the same factory seam used by DSH ui-subagent/sidebar-chat.
    function CreatorConversation(props) {
      return PresetConversation({ ...props, expectedPresetId: CREATOR_PRESET_ID })
    }

    function PresetConversation(props) {
      const required = ['useSession', 'useConversation', 'useInput', 'useSessions', 'useProjection', 'renderFactorySlot']
      const missing = required.filter(name => typeof props[name] !== 'function')
      if (typeof props.expectedPresetId !== 'string' || !props.expectedPresetId.trim()) missing.push(uiText('expectedPresetId 目标预设'))
      if (missing.length) return h('div', { className: 'qnc-creator-alert', role: 'alert' }, (uiText("Host 会话插槽缺少：") + (missing.join('、')) + ""))
      if (props.approvalOnly) {
        if (typeof props.useSessionStatus !== 'function') return h('p', { role: 'alert' }, uiText('请回到原会话处理安装审批。'))
        return h(LibrarySaveApproval, props)
      }
      return h(CreatorConversationBody, props)
    }

    // The workbench owns workspace selection. A hidden native Hero must
    // never adopt another session or transfer the current draft.
    function embeddedConversationProps() {
      return { variant: 'embedded', phase: 'active', hero: false, onWorkspaceSelected: async () => {} }
    }

    // A library save has no chat on screen. Show only the owning session's
    // native approval for this version, never its draft or a different tool.
    function LibrarySaveApproval(props) {
      const { ownerSessionId, id, versionId } = props.approvalOnly
      const pending = props.useSessionStatus(rows => rows.get(ownerSessionId)?.pendingInteraction)
      const preset = props.useProjection('agentPreset')
      const container = useRef(null)
      useEffect(() => { container.current?.scrollIntoView({ block: 'nearest' }) }, [pending])
      const prefix = `prompt-save-${id}-${versionId}-`
      if (!pending || preset !== props.expectedPresetId || pending.sessionId !== ownerSessionId ||
          pending.kind !== 'approval' || pending.toolName !== 'plugin_manager' ||
          typeof pending.callId !== 'string' || !pending.callId.startsWith(prefix) ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(pending.callId.slice(prefix.length))) return null
      return h('div', { ref: container, className: 'qnc-studio-composer' },
        props.renderFactorySlot('conversation.content', embeddedConversationProps(), { slots: { views: CreatorEmptyViews } }))
    }

    function CreatorConversationBody(props) {
      return h(StudioNativeConversation, props)
    }

    class CreatorConversationBoundary extends React.Component {
      constructor(props) { super(props); this.state = { error: null } }
      static getDerivedStateFromError(error) { return { error: errorText(error) } }
      render() {
        if (!this.state.error) return this.props.children
        return h('div', { className: 'qnc-creator-alert', role: 'alert' },
          h('b', null, uiText('原生会话界面暂不可用')),
          h('div', null, this.state.error),
          h('button', { className: 'qnc-btn', onClick: this.props.onRetry }, uiText('重新连接')))
      }
    }

    // History belongs to a real conversation or an explicitly selected library
    // entry. Never infer identity from a label, timestamp, or the newest agent.
    function workbenchTarget(view, agent) {
      if (view === 'agent' && agent) return { ...agent, kind: 'agent' }
      // Only a resumed legacy conversation keeps the direct-research preset.
      if (view === 'standard') return { presetId: STANDARD_PRESET_ID, name: uiText('标准研究'), kind: 'standard' }
      return { presetId: CREATOR_PRESET_ID, name: uiText('工作台'), kind: 'creator' }
    }

    function studioRecordsScope(data, {library, selectedId, sessionId, presetId, kind}) {
      const all = Array.isArray(data?.experiments) ? data.experiments : [], agents = Array.isArray(data?.agents) ? data.agents : []
      let experiments = [], activeVersionId = null
      if (library) experiments = selectedId ? all.filter(item=>item.id===selectedId) : []
      else if (sessionId && (kind === 'creator' || kind === 'standard')) experiments = all.filter(item=>item.ownerSessionId===sessionId)
      else if (sessionId && kind === 'agent' && presetId) {
        const owned = all.filter(item => item.ownerSessionId === sessionId)
        if (owned.length) experiments = owned
        else {
          const matches=all.flatMap(item=>(item.versions||[]).filter(version=>version.presetId===presetId).map(version=>({item,versionId:version.id})))
          // Compatibility with older summaries: an exact saved-preset match is
          // safe; an old running version needs the new per-version presetId.
          if (!matches.length) for (const agent of agents.filter(row=>row.presetId===presetId)) {
            const item=all.find(row=>row.id===agent.id)
            if(item)matches.push({item,versionId:agent.version})
          }
          if (matches.length===1) { experiments=[matches[0].item]; activeVersionId=matches[0].versionId }
        }
      }
      experiments=experiments.slice().sort((a,b)=>String(b.updatedAt).localeCompare(String(a.updatedAt)))
      const ids = new Set(experiments.map(item=>item.id))
      const selected = experiments.find(item=>item.id===selectedId) ?? experiments[0]
      if (!library && kind === 'agent' && sessionId && selected?.ownerSessionId === sessionId) {
        activeVersionId = currentCreatorVersion(selected)?.id ?? (selected.versions?.length ? null : selected.currentVersionId ?? null)
      }
      return {data:{experiments,agents:agents.filter(item=>ids.has(item.id))},selectedId:selected?.id ?? null,activeVersionId}
    }

    function latestVersionTask(data, sessionId, experiment, version) {
      if (!sessionId || !version || experiment?.ownerSessionId !== sessionId) return null
      return (data?.taskRuns || []).filter(run => run.ownerSessionId === sessionId &&
        run.experimentId === experiment.id && run.versionId === version.id)
        .sort((a,b) => String(b.startedAt).localeCompare(String(a.startedAt)))[0] ?? null
    }

    function taskReviewLabel(review) {
      if (!Number.isInteger(review?.round) || review.round<0) return null
      const result=review.round ? uiText('答复已复核，修订 {n} 次').replace('{n}',review.round) : uiText('答复已复核，未修订')
      return [result,review.hasIssues && uiText('交付项待核对'),review.toolFailures && uiText('有工具报错')].filter(Boolean).join(' · ')
    }

    // Keep the comparison local to this experiment and its declared parent.
    // A prepared component is not necessarily bound, and binding is not usage.
    function versionComponents(version) {
      const spec=version?.bundle?.spec
      const entries=version?.componentReview?.entries
      if (!Array.isArray(entries) && !spec) return null
      const rows=new Map()
      const add=(id,status,kind,reason,config,group='entry')=>{
        if (typeof id!=='string' || !id) return
        const key=group+':'+id
        const prev=rows.get(key)
        const kinds=prev?.kinds ?? [], configs=prev?.configs ?? []
        if (kind) { kinds.push(kind); configs.push(config ?? null) }
        rows.set(key,{id,key,status,reason:reason || prev?.reason,kinds,configs})
      }
      for (const entry of spec?.entries || []) add(entry.id ?? entry.entryId,'source-only',null,entry.note)
      for (const entry of entries || []) add(entry.entryId,entry.status,null,entry.reason)
      for (const [key,kind] of [['skills','Skill'],['mcps','MCP'],['clis','CLI'],['bindings',uiText('工具')]])
        for (const binding of spec?.[key] || []) add(binding.entryId,'bound-in-spec',kind,binding.purpose,binding)
      for (const tool of spec?.tools || []) add(tool,'bound-in-spec','DSH',null,spec.toolConfigs?.[tool],'tool')
      for (const plugin of spec?.customPlugins || []) add(plugin.name,'bound-in-spec',plugin.phase,null,[plugin.config,spec.dependencies?.[plugin.name]],plugin.phase)
      for (const service of spec?.externalServices || []) add(service.label,'bound-in-spec',uiText('外部服务'),null,service.tools,'service')
      return rows
    }

    function sameConfiguration(a,b) {
      if (a===b) return true
      if (!a || !b || typeof a!=='object' || typeof b!=='object' || Array.isArray(a)!==Array.isArray(b)) return false
      const keys=Object.keys(a)
      return keys.length===Object.keys(b).length && keys.every(k=>Object.hasOwn(b,k) && sameConfiguration(a[k],b[k]))
    }

    function VersionComponents({version,parent}) {
      const items=versionComponents(version), base=versionComponents(parent)
      if (!items) return h('small',null,uiText('未记录组件配置'))
      const state=entry=>[...entry.kinds,({'bound-in-spec':pendingInstallation(version)?uiText('已配置'):uiText('已装配'),'prepared-but-unbound':uiText('待接入'),'source-only':uiText('仅作来源')})[entry.status] || uiText('未记录')].join(' · ')
      const changes=[]
      if (base) {
        for (const {id,key} of items.values()) {
          const entry=items.get(key), previous=base.get(key)
          if (!previous) changes.push('+ '+id+' · '+state(entry))
          else if (state(previous)!==state(entry)) changes.push(id+' · '+state(previous)+' → '+state(entry))
          else if (!sameConfiguration(previous.configs,entry.configs)) changes.push(id+' · '+uiText('配置已变更'))
        }
        for (const [key,entry] of base) if (!items.has(key)) changes.push('− '+entry.id)
      }
      if (!items.size && !changes.length) return h('small',null,uiText('未配置组件'))
      return h('details',null,
        h('summary',null,uiText('组件清单'),' · ',items.size,base ? (changes.length ? ' · '+uiText('变更 {n} 项').replace('{n}',changes.length) : ' · '+uiText('与父版相同')) : null),
        changes.length ? h(React.Fragment,null,
          h('div',{className:'qnc-d-sec-title'},uiText('对比父版'),' ',parent.id),
          changes.map((line,i)=>h('p',{key:i},line))) : null,
        items.size ? h('div',{className:'qnc-d-sec-title'},uiText('本版配置')) : null,
        [...items.values()].map(entry=>h('div',{key:entry.key,className:'qnc-d-flat-row'},
          h('div',{className:'qnc-d-flat-left'},h('strong',null,entry.id),h('small',null,state(entry)),
            entry.reason ? h('span',{className:'qnc-component-note'},entry.reason) : null))))
    }

    function libraryVersionState(detail, version, agents) {
      const presetId = version.presetId || version.bundle?.presetId
      const availability = Array.isArray(detail.versionAvailability)
        ? detail.versionAvailability.find(row => row.versionId === version.id && row.presetId === presetId) : null
      const saved = agents.some(agent => agent.id === detail.id && agent.version === version.id && agent.presetId === presetId)
      const digest = version.bundle?.digest
      const digestMatches = typeof digest === 'string' && !!digest && availability?.bundleDigest === digest
      const canSave = Boolean(presetId && availability?.status === 'available' && availability.canSave === true && digestMatches && !saved)
      return { presetId, availability, saved, digestMatches, canSave }
    }

    function workbenchSaveTarget(experiment, version, task, agents) {
      if (!experiment || !version?.presetId || !version.bundleDigest || task?.status!=='completed' ||
          task.experimentId!==experiment.id || task.versionId!==version.id ||
          task.ownerSessionId!==experiment.ownerSessionId || version.preflight?.status!=='passed' ||
          (experiment.mode==='optimize' ? version.status!=='accepted' : version.status!=='ready') ||
          !['applied','temporary'].includes(version.application) ||
          agents.some(a=>a.id===experiment.id && a.version===version.id)) return null
      return {id:experiment.id,ownerSessionId:experiment.ownerSessionId,versionId:version.id,presetId:version.presetId,
        digest:version.bundleDigest,requiresInstall:version.application==='temporary'}
    }

    function recordVersionId(experiment) {
      return experiment?.mode === 'build'
        ? experiment.latestVersionId ?? experiment.versions?.at(-1)?.id
        : experiment?.currentVersionId
    }

    function pendingInstallation(version) {
      return version?.status === 'staged' || version?.application === 'not-installed'
    }

    function startupNotice(version) {
      if (!version) return null
      if (pendingInstallation(version)) return {label:uiText('待安装')}
      if (!['applied','temporary'].includes(version.application)) return null
      if (version.status === 'checking') return {label:uiText('启动检查中')}
      const check = version.preflight
      const canRecheck = !version.quarantine && !['running','evaluating'].includes(version.status)
      if (!check) return {label:uiText('启动待检查'), canRecheck}
      if (check.status === 'failed') return {
        label:uiText('启动检查未通过'), canRecheck,
        reason:check.error || check.runtimeError?.message || check.missing?.join('、'),
      }
      if (check.status === 'deferred') return {label:uiText('启动检查已暂缓')}
      if (version.compatibility?.issues?.includes('startup-recheck-needed')) return {label:uiText('启动需复检'), canRecheck}
      return null
    }

    function SaveAgentButton({requiresInstall, saving, disabled, onSave, ...props}) {
      const dialog=useRef(null)
      const blocked=!!saving || !!disabled
      return h(React.Fragment,null,
        h('button',{...props,type:'button',disabled:blocked,'aria-haspopup':requiresInstall?'dialog':undefined,
          onClick:()=>requiresInstall ? dialog.current.showModal() : onSave()},
          uiText(saving?'正在保存…':'保存智能体')),
        requiresInstall ? h('dialog',{ref:dialog,className:'qnc-save-dialog','aria-label':uiText('保存智能体'),
          onKeyDown:event=>event.stopPropagation()},
          uiText('保存时会将智能体安装到本机 DSH。'),
          h('div',{className:'qnc-studio-actions'},
            h('button',{type:'button',onClick:()=>dialog.current.close()},uiText('取消')),
            h('button',{type:'button',className:'qnc-studio-primary',disabled:blocked,
              onClick:()=>{dialog.current.close();onSave()}},uiText('保存智能体')))) : null)
    }

    function CreatorRecords({ data, reviewForVersion, selectedId, onSelect, detail, detailError, activeVersionId, onRetryDetail, onStartAgent, canStartAgent, onClose, onBack, onResumeOwner, canResumeOwner, onSaveVersion, savingVersionId, versionSaveNotice, saveApproval, onRefreshVersions, libraryActionBusy, drawerTab = 'versions', onChangeTab, showComponentsTab = false, componentRows = [], componentJobsError = false, componentBusy = null, onComponentAction, onBindComponent, onConfigured, sessionId = null, currentVersion = null, latestTask = null, onRecheck, needsConfigCount = 0, activeComponentCount = 0, currentSaveRequest = null, onDecideSave, saving = null }) {
      const experiments = Array.isArray(data?.experiments) ? data.experiments : []
      const agents = Array.isArray(data?.agents) ? data.agents : []
      const versions = Array.isArray(detail?.versions) ? detail.versions : []
      const attempts = Array.isArray(detail?.attempts) ? detail.attempts : []
      const [launchError, setLaunchError] = useState(null)
      const showVersionsTab = !showComponentsTab || experiments.some(e=>e.versions?.length || e.currentVersionId || e.latestVersionId)
      const tab = showComponentsTab && (!showVersionsTab || drawerTab==='components') ? 'components' : 'versions'
      const contract = detail?.contract
      const evaluation = contract?.evaluation
      const recorded = value => value === undefined ? uiText('未记录') : String(value)
      const percentage = value => typeof value === 'number' ? String(Number((value * 100).toPrecision(12))) : uiText('未记录')
      const fmtScore = value => typeof value === 'number' && Number.isFinite(value) ? `${Math.round(value * 100)}%` : null
      // Read only these public frozen fields; never render tasks or evaluator rules.
      const runSettings = detail?.mode !== 'build' && contract ? [
        ['最多尝试轮数', contract.maxRounds === null ? uiText('不限') : recorded(contract.maxRounds)],
        ['无提升停止（轮）', recorded(contract.patience)],
        ['单任务时限（分）', contract.timeoutMs === null ? uiText('不限') : contract.timeoutMs === undefined ? uiText('未记录') : String(Math.round(contract.timeoutMs / 60000))],
        ['每例重复', recorded(evaluation?.repetitions)],
        ['最低验收分（%）', evaluation?.qualityFloor === null ? uiText('无门槛') : percentage(evaluation?.qualityFloor)],
        ['最小提升（%）', percentage(evaluation?.minGain)],
        ['修改范围', contract.allowedChanges === undefined ? uiText('自动') : Array.isArray(contract.allowedChanges) ? contract.allowedChanges.map(value => uiText(({prompts:'提示词','domain-resources':'领域资源','runtime-controls':'运行控制'})[value] || value)).join(' / ') || uiText('未记录') : uiText('未记录')],
      ] : null
      const completedPairs=attempts.filter(a=>a.status==='completed' && a.decision && a.decision.outcome!=='inconclusive')
      const followUp=(attempts.at(-1)??detail?.baseline)?.followUp?.action
      const gaps=detail?.contractSource?.coverageReview?.gaps
      const selectedVersionId = activeVersionId || recordVersionId(detail) || null
      // A draft has a configuration, but is not the active installation.
      const displayVersion = versions.find(v=>v.id===selectedVersionId) ?? versions.at(-1) ?? currentVersion
      const pendingInstall = pendingInstallation(displayVersion)
      const headVersionId = pendingInstall ? null : selectedVersionId
      const attemptForVersion = (versionId, fallbackIndex) => attempts.find(a => (a?.candidateVersionId || a?.candidateId || a?.versionId) === versionId) || null
      const attemptScoreText = attempt => {
        if (!attempt) return null
        const base = attempt.parentSummary?.quality ?? attempt.baseline?.score ?? attempt.baselineScore ?? attempt.comparison?.baseline?.score ?? attempt.decision?.baselineScore
        const cand = attempt.candidateSummary?.quality ?? attempt.candidate?.score ?? attempt.candidateScore ?? attempt.comparison?.candidate?.score ?? attempt.decision?.candidateScore
        if (typeof base === 'number' && typeof cand === 'number') return `${fmtScore(base)} → ${fmtScore(cand)}`
        if (typeof cand === 'number') return fmtScore(cand)
        return null
      }
      const attemptDurationText = attempt => {
        const ms = attempt?.candidateSummary?.elapsedMs ?? attempt?.candidate?.durationMs ?? attempt?.candidateDurationMs ?? attempt?.comparison?.candidate?.durationMs
        return typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? `${Math.round(ms / 1000)}s` : null
      }
      const resourceDetails = (title, resources, roleKey) => {
        if (!resources?.runs) return null
        const metric = n => Number.isFinite(n) ? n.toLocaleString() : uiText('未报告')
        const items = [
          [uiText('输入 Token'),metric(resources.inputTokens)],
          [uiText('输出 Token'),metric(resources.outputTokens)],
          [uiText('缓存读取'),metric(resources.cacheReadTokens)],
          [uiText('缓存写入'),metric(resources.cacheWriteTokens)],
          [uiText('总 Token'),metric(resources.totalTokens)],
          [uiText('累计耗时'),Number.isFinite(resources.elapsedMs) ? (resources.elapsedMs/1000).toFixed(2)+' s' : uiText('未报告')],
          [uiText('报告费用'),Number.isFinite(resources.cost) && resources.currency ? resources.cost.toLocaleString('en-US',{useGrouping:false,maximumSignificantDigits:12})+' '+resources.currency : uiText('未报告')],
        ]
        const incomplete = resources.complete===false
        const roles = !roleKey && resources.byRole
        const partial = roleKey && detail.usage?.observations?.complete===false
        const suffix = incomplete ? uiText('用量记录不完整') : partial ? uiText('局部汇总') : ''
        return h('details', roleKey ? {key:roleKey} : null, h('summary',null,suffix ? title+' · '+suffix : title),
          h('div',{className:'qnc-d-kv'},items.flatMap(([key,val])=>[h('span',{key},key),h('span',{key:key+'-value'},val)])),
          roles ? Object.entries({
            target:uiText('任务执行'),critic:uiText('候选审查'),reviewer:uiText('独立评审'),
            design:uiText('评测设计'),calibration:uiText('评测校准'),diagnosis:uiText('轨迹诊断'),
          }).map(([role,label])=>resourceDetails(label,roles[role],role)) : null)
      }
      const attemptEvidenceText = attempt => {
        const ev = attempt?.evidence ?? attempt?.toolEvidence ?? attempt?.decision?.toolEvidence
        if (!ev || typeof ev !== 'object') return null
        if (typeof ev.passed === 'number' && typeof ev.total === 'number' && ev.total > 0) return `${uiText('证据')} ${ev.passed}/${ev.total}`
        if (ev.status === 'passed') return uiText('证据通过')
        if (ev.status === 'failed' || ev.status === 'blocked') return uiText('证据未通过')
        return null
      }
      const experimentSelector = experiments.length > 1 ? h('div', { className: 'qnc-d-exp-pills', role: 'group', 'aria-label': uiText('创造与改进记录') },
        experiments.map(exp => {
          const selected = selectedId === exp.id
          const ver = (selected && activeVersionId) || recordVersionId(exp)
          const name = exp.name || exp.id
          const sameName = experiments.filter(item => (item.name || item.id) === name)
          const labels = sameName.length === experiments.length ? [] : [name]
          if (sameName.length > 1) {
            const mode = exp.mode === 'build' ? uiText('创建') : uiText('优化')
            const peers = sameName.filter(item => item.mode === exp.mode).map(item => item.id).sort()
            labels.push(peers.length > 1 ? mode + ' ' + (peers.indexOf(exp.id) + 1) : mode)
          }
          if (ver) labels.push(ver)
          return h('button', { key: exp.id, type: 'button', title: name, 'aria-pressed': selected,
            'data-active': selected ? '1' : undefined, onClick: () => onSelect(exp.id) }, labels.join(' · '))
        })) : null
      const renderVersionsTab = () => h(React.Fragment, null,
        saveApproval,
        !experiments.length ? h('p', { className: 'qnc-studio-panel-empty' }, uiText('在对话中描述任务后，版本与优化记录会显示在这里。')) : null,
        detailError ? h('div', { className: 'qnc-creator-alert', role: 'alert', style: { margin: 0 } }, detailError, onRetryDetail ? h('button', { type: 'button', onClick: onRetryDetail }, uiText('重试')) : null) : null,
        selectedId && !detail && !detailError ? h('p', { className: 'qnc-studio-panel-empty' }, uiText('读取版本与尝试历史…')) : null,
        detail ? h(React.Fragment, null,
          h('div', { className: 'qnc-d-summary' },
            h('span', null,
              headVersionId ? h(React.Fragment, null, uiText('当前'), ' ', h('b', null, headVersionId))
                : displayVersion ? [displayVersion.id, creatorStatus(displayVersion.status)].filter(Boolean).join(' · ') : uiText('尚无版本'),
              detail.mode !== 'build'
                ? ` · ${uiText('优化')} ${completedPairs.length} / ${contract?.maxRounds === null ? uiText('不限') : (contract?.maxRounds ?? '—')} ${uiText('轮')}`
                : ` · ${uiText('创建')}`),
            runSettings ? h('details', null,
              h('summary', null, `${uiText('参数')} ▸`),
              h('div', { className: 'qnc-d-kv' }, runSettings.flatMap(([lbl, val]) => [h('span', { key: `${lbl}:k` }, uiText(lbl)), h('span', { key: `${lbl}:v` }, val)]))) : null),
          resourceDetails(uiText('实验累计用量（含评审）'), detail.usage?.observations),
          detail.baseline?.decision?.accepted && detail.baseline.candidateSummary?.quality >= 1-1e-12
            ? h('small',null,uiText('基线在本次验证集得满分')) : null,
          gaps>0 ? h('small',null,uiText('未覆盖的要求')+' · '+gaps) : null,
          completedPairs.length ? h('small',null,uiText('已对照评测')+' '+completedPairs.length+' '+uiText('轮')+' · '+
            uiText('采纳')+' '+completedPairs.filter(a=>a.decision.accepted).length+' '+uiText('轮')) : null,
          followUp ? h('small',null,uiText(({
            'no-proposal':'本轮未发现有依据的进一步改进',
            'compare-candidate':'已发现改进方向，待对照验证',
            'diagnosis-unavailable':'诊断未完成，保留已测结果'
          })[followUp] || '')) : null,
          creatorStopMessage(detail.stopReason) ? h('small', { role: 'status' }, creatorStopMessage(detail.stopReason)) : null,
          onResumeOwner ? h('div', { className: 'qnc-studio-actions', style: { justifyContent: 'flex-start' } },
            h('button', { type: 'button', className: 'qnc-btn', disabled: !canResumeOwner || !detail.ownerSessionId, onClick: onResumeOwner }, uiText('继续对话'))) : null,
          versionSaveNotice ? h('p', { className: 'qnc-creator-alert', style: { margin: 0 }, role: versionSaveNotice.error ? 'alert' : 'status' }, messageText(versionSaveNotice.message), versionSaveNotice.refresh ? h('button', { type: 'button', onClick: onRefreshVersions }, uiText('刷新列表')) : null) : null,
          versions.length ? versions.slice().reverse().map((version, idx) => {
            const { presetId, availability, saved, digestMatches, canSave } = libraryVersionState(detail, version, agents)
            const isCurrent = version.id === headVersionId
            const attempt = attemptForVersion(version.id, idx)
            const measurement = attempt ?? (detail.baseline?.candidateId===version.id ? detail.baseline : null)
            const observed = measurement?.observations?.candidate
            const scoreTxt = attemptScoreText(measurement)
            const durTxt = attemptDurationText(measurement)
            const evTxt = attemptEvidenceText(attempt)
            const canLibrarySave = Boolean(onSaveVersion && canSave)
            const reviewLabel = taskReviewLabel(reviewForVersion?.(version))
            const statusText = isCurrent
              ? (activeVersionId ? uiText('本会话使用') : uiText('当前'))
              : creatorStatus(version.status || attempt?.status || attempt?.decision?.status || (version.accepted ? 'accepted' : null))
            const statusTone = isCurrent ? 'ok' : (['rejected', 'failed', 'review-blocked', 'blocked'].includes(version.status || attempt?.status) ? 'warn' : undefined)
            const summaryLine = version.proposal?.changeSummary || attempt?.proposal?.changeSummary || attempt?.changeSummary || null
            const availReason = availability?.reason ? uiText(({
              'not-installed': '此版本尚未安装。',
              PRESET_NOT_REGISTERED: '预设当前未加载，请继续原对话核对安装。',
              GENERATED_SOURCE_CONTRACT_FAILED: '旧版工具声明需要修复，请继续原对话。',
              'startup-check-failed': '启动检查未通过，请继续原对话修复。',
              quarantined: '安装失败后已停用，请继续原对话修复。',
              'disable-unconfirmed': '启动检查失败，尚未确认停用。请在插件管理器核对。',
              'output-only': '此版本仅修复任务产物，不能保存为智能体。',
              'version-not-accepted': '此候选未被接受，可保存其他可用版本。',
              overridden: '预设配置被覆盖，请继续原对话核对。',
              'restart-required': '安装后尚需重启生效。',
            })[availability.reason] || '版本检查未通过，请继续原对话核对。') : null
            return h('div', { key: version.id || idx, className: 'qnc-d-card', 'data-active': isCurrent ? '1' : undefined },
              h('div', { className: 'qnc-d-card-top' },
                h('strong', null, version.id || `${uiText('版本')} ${versions.length - idx}`,
                  h('span', { className: 'qnc-d-badge', 'data-tone': statusTone }, statusText),
                  saved ? h('span', { className: 'qnc-d-badge', 'data-tone': 'ok' }, uiText('已保存')) : null),
                canLibrarySave ? h(SaveAgentButton, {
                  key:JSON.stringify([detail.id,version.id,version.bundle.digest]), className:'qnc-studio-primary',
                  style:{padding:'3px 10px',fontSize:'11.5px'},disabled:libraryActionBusy || !!savingVersionId,
                  saving:savingVersionId===version.id,requiresInstall:availability.requiresInstall,onSave:()=>onSaveVersion(version.id)}) : null),
              h('div', { className: 'qnc-d-metrics' },
                attempt ? h('span', null, uiText('第 {n} 轮').replace('{n}', attempt.round ?? attempt.index ?? '')) : (version.parentId ? h('span', null, `${uiText('父代：')}${version.parentId}`) : h('span', null, uiText('初始版'))),
                scoreTxt ? h('b', null, scoreTxt) : null,
                durTxt ? h('span', null, durTxt) : null,
                evTxt ? h('span', null, evTxt) : null),
              observed?.jsonCells ? h('div',{className:'qnc-d-metrics'},
                h('span',null,uiText('JSON 业务分')+' '+(fmtScore(observed.businessQuality) ?? uiText('未报告'))),
                h('span',null,uiText('格式合规率')+' '+(fmtScore(observed.formatCompliance) ?? uiText('未报告')))) : null,
              resourceDetails(uiText('本版本直接执行用量'), observed?.resources),
              summaryLine ? h('p', null, summaryLine) : null,
              reviewLabel ? h('small', null, reviewLabel) : null,
              h(VersionComponents,{version,parent:version.parentId ? versions.find(v=>v.id===version.parentId) : null}),
              attempt?.modelStage?.changed ? h('small', null, `${uiText('模型阶段')} ${attempt.modelStage.index} · ${attempt.modelStage.provider}/${attempt.modelStage.model}`) : null,
              onSaveVersion && availReason ? h('small', null, availReason) : null,
              onSaveVersion && availability?.canSave === true && !version.bundle?.digest ? h('small', null, uiText('保存信息不完整，请刷新重试。')) : null,
              onSaveVersion && availability?.canSave === true && version.bundle?.digest && !digestMatches ? h('small', null, uiText('版本信息已变化，请刷新后保存。')) : null,
              attempt ? h('details', null,
                h('summary', null, uiText('详情')),
                h('pre', null, JSON.stringify(attempt, null, 2))) : null)
          }) : h('p', { className: 'qnc-studio-panel-empty' }, uiText('尚未保存版本')),
          detail.decision ? h('details', { className: 'qnc-d-card' },
            h('summary', null, uiText('当前决策')),
            h('pre', null, JSON.stringify(detail.decision, null, 2))) : null) : null)

      const boundEntries = Array.from(versionComponents(displayVersion)?.values() ?? [])
      const capEntries = latestTask?.capabilities || []
      const artifactEntries = latestTask?.artifacts || []
      const notice = startupNotice(currentVersion ?? displayVersion)
      const renderComponentsTab = () => h(React.Fragment, null,
        notice ? h('div', { className: 'qnc-d-card' },
          h('div', { className: 'qnc-d-card-top' },
            h('strong', null, notice.label),
            notice.canRecheck && onRecheck ? h('button', { type: 'button', className: 'qnc-btn', onClick: onRecheck }, uiText('复检启动配置')) : null),
          notice.reason ? h('small', null, notice.reason) : null) : null,
        boundEntries.length ? h(React.Fragment, null,
          h('div', { className: 'qnc-d-sec-title' }, displayVersion.id, ' · ', uiText('本版配置')),
          h('div', null, boundEntries.map(c => h('div', { key: c.key, className: 'qnc-d-flat-row' },
            h('div', { className: 'qnc-d-flat-left' },
              h('strong', {title:c.id}, c.id.split('/').at(-1)),
              c.reason ? h('small', null, c.reason) : null),
            h('span', { className: 'qnc-d-badge', 'data-tone': c.status === 'bound-in-spec' && !pendingInstall ? 'ok' : c.status === 'prepared-but-unbound' ? 'warn' : undefined },
              ({'bound-in-spec': pendingInstall ? uiText('已配置') : uiText('已装配'), 'prepared-but-unbound': uiText('待接入'), 'source-only': uiText('来源')})[c.status] || c.status))))) : null,
        capEntries.length ? h(React.Fragment, null,
          h('div', { className: 'qnc-d-sec-title' }, uiText('本次能力记录')),
          h('div', null, capEntries.map((b, i) => h('div', { key: i, className: 'qnc-d-flat-row' },
            h('div', { className: 'qnc-d-flat-left' },
              h('strong', null, b.skillName || b.entryId),
              b.status==='mcp-connection-failed' ? h('small',null,uiText(({
                MCP_RUNTIME_MISSING:'本地运行环境或依赖缺失',MCP_ACCESS_DENIED:'访问被拒绝',MCP_NETWORK_ERROR:'无法连接服务',
                MCP_CONNECTION_TIMEOUT:'连接超时',MCP_SELECTION_MISSING:'服务未提供选定工具',MCP_SOURCE_CHANGED:'组件来源已变化',
                MCP_PROCESS_EXITED:'组件进程提前退出',MCP_TRANSPORT_CLOSED:'工具发现时连接已关闭'
              })[b.connectionCode] || '连接或工具发现未完成')) : null),
            h('span', { className: 'qnc-d-badge', 'data-tone': ['mcp-calls-completed', 'calls-completed', 'skill-loaded'].includes(b.status) ? 'ok' : ['cleanup-incomplete','mcp-connection-failed','mcp-tools-missing','mcp-tool-failure', 'cli-call-failed', 'tool-failure', 'missing-tools'].includes(b.status) ? 'warn' : undefined },
              ({'source-only': uiText('来源'), 'skill-loaded': uiText('已加载'), 'mcp-not-connected':uiText('已装配 · 未连接'),'cleanup-incomplete':uiText('连接关闭未确认'),'mcp-connection-failed':uiText('连接失败'),'mcp-tools-missing':uiText('缺少工具'),'mcp-tools-available':uiText('已连接 · 未调用'), 'mcp-calls-completed': uiText('已调用'), 'cli-outcome-unverified': uiText('待核实'), 'cli-call-failed': uiText('失败'), 'mcp-tool-failure': uiText('失败'), 'calls-completed': uiText('已调用'), 'available-untried': uiText('可用'), 'missing-tools': uiText('缺少工具'), 'tool-failure': uiText('失败')})[b.status] || b.status))))) : null,
        componentJobsError ? h('p', { className: 'qnc-studio-panel-empty' }, uiText('记录尚未核对，暂不能判断组件准备状态。')) : null,
        componentRows.length ? h(React.Fragment, null,
          h('div', { className: 'qnc-d-sec-title' }, uiText('组件准备')),
          h(StudioComponentJobs, { rows: componentRows, busyId: componentBusy, onAction: onComponentAction, onBind: onBindComponent, sessionId, onConfigured })) : null,
        artifactEntries.length ? h(React.Fragment, null,
          h('div', { className: 'qnc-d-sec-title' }, uiText('交付检查')),
          h('div', null, artifactEntries.map(a => h('div', { key: a.path, className: 'qnc-d-flat-row' },
            h('div', { className: 'qnc-d-flat-left' }, h('strong', { title: a.path }, a.path.split(/[\\/]/).at(-1))),
            h('span', { className: 'qnc-d-badge', 'data-tone': a.status === 'checker-passed' ? 'ok' : ['checker-failed', 'input-modified', 'checker-error'].includes(a.status) ? 'warn' : undefined },
              ({'checker-passed': uiText('通过'), 'checker-failed': uiText('未通过'), 'required-checkers-missing': uiText('未完成'), 'no-check-for-final-bytes': uiText('待复检'), 'not-checked': uiText('未检查'), 'checker-outcome-unverified': uiText('未核实'), 'checker-error': uiText('异常'), 'unavailable': uiText('不可核对'), 'input-modified': uiText('输入被修改'), 'not-inspected': uiText('未检查')})[a.status] || a.status))))) : null,
        !notice && !boundEntries.length && !capEntries.length && !componentRows.length && !componentJobsError && !artifactEntries.length
          ? h('p', { className: 'qnc-studio-panel-empty' }, uiText('当前对话暂无组件准备记录')) : null)

      return h('aside', { className: 'qnc-studio-side-panel', 'aria-label': showVersionsTab ? (showComponentsTab ? uiText('版本与组件') : uiText('版本记录')) : uiText('组件状态') },
        h('header', { className: 'qnc-studio-panel-head' },
          h('div', { className: 'qnc-studio-panel-head-top' },
            h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 } },
              onBack ? h('button', { type: 'button', 'aria-label': uiText('返回详情'), title: uiText('返回详情'), onClick: onBack }, h(CreatorIcon, { name: 'arrowLeft', size: 15 })) : null,
              h('strong', null, showVersionsTab ? (showComponentsTab ? uiText('版本与组件') : uiText('版本记录')) : uiText('组件状态'))),
            h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 2, flexShrink: 0 } },
              onRefreshVersions ? h('button', { type: 'button', disabled: libraryActionBusy, 'aria-label': uiText('刷新可用性'), title: uiText('刷新可用性'), onClick: onRefreshVersions }, h(CreatorIcon, { name: 'refresh', size: 14 })) : null,
              h('button', { type: 'button', 'aria-label': uiText('收起版本记录'), onClick: onClose }, h(CreatorIcon, { name: 'close', size: 15 })))),
          showVersionsTab && showComponentsTab ? h('div', { className: 'qnc-drawer-tabs', role: 'tablist' },
            h('button', { type: 'button', role: 'tab', 'aria-selected': tab === 'versions', onClick: () => onChangeTab?.('versions') }, uiText('版本')),
            h('button', { type: 'button', role: 'tab', 'aria-selected': tab === 'components', onClick: () => onChangeTab?.('components') },
              uiText('组件'),
              (needsConfigCount > 0 || activeComponentCount > 0) ? h('span', { className: 'qnc-notify-dot', 'data-tone': needsConfigCount > 0 ? 'warn' : undefined, 'aria-hidden': true }) : null)) : null),
        h('div', { className: 'qnc-studio-panel-body', key:tab }, experimentSelector, tab === 'components' ? renderComponentsTab()
          : renderVersionsTab()))
    }

    // Native session input owns text, reference chips, uploads, permissions and submission.
    // This surface only composes public slots and inserts explicit, visible user preferences.
    const STUDIO_STARTERS = [
      ['book', '文献调研', '检索指南文献，核对来源', '帮我梳理相关医学文献与指南证据，整理带来源的核心结论。'],
      ['flask', '药物与靶点', '查询机制、变异与试验', '帮我分析该药物靶点的作用机制、关键变异与临床试验进展。'],
      ['workflow', '序列与临床变异', '序列溯源、基因定位与解读', '帮我鉴定这段蛋白或基因序列的官方基因符号，并核对临床变异与致病性证据。'],
    ]
    const toolLabel = name => ({ 'tool-web': uiText('网页检索'), 'tool-fs': uiText('文件读写'), 'tool-fs-search': uiText('文件搜索'), 'tool-skill': uiText('技能调用'), 'tool-pwsh': 'Shell', 'tool-bash': 'Shell', 'tool-todo': uiText('任务规划') }[String(name).replace('@deepseek-ai/dsh-', '')] || String(name).replace('@deepseek-ai/dsh-', ''))
    function mergeSavedAgentReceipt(agents, receipt) {
      const previous = agents.find(item => item.id === receipt.id)
      if (previous && previous.saveConfirmation?.requestId !== receipt.saveConfirmation?.requestId) {
        const previousAt = Date.parse(previous.saveConfirmation?.at || previous.publishedAt || '')
        const receiptAt = Date.parse(receipt.saveConfirmation?.at || receipt.publishedAt || '')
        // Saved version numbers may move backwards by an explicit user choice.
        // Order confirmed writes by server time, keeping a newer observed save
        // if an older HTTP reply arrives after a successful summary poll.
        if (Number.isFinite(previousAt) && (!Number.isFinite(receiptAt) || previousAt >= receiptAt)) return agents
      }
      return [receipt, ...agents.filter(item => item.id !== receipt.id)]
    }
    function savedAgentScore(item, query) {
      const text = `${item.name || ''} ${item.description || ''} ${(item.tools || []).map(toolLabel).join(' ')}`.toLocaleLowerCase()
      const q = query.trim().toLocaleLowerCase()
      if (!q) return 1
      if (text.includes(q)) return 100
      const terms = [...new Set(q.match(/[a-z0-9][a-z0-9._-]+|[\p{Script=Han}]{2}/gu) || [])]
      return terms.reduce((sum, term) => sum + (text.includes(term) ? term.length : 0), 0)
    }
    const AGENT_SUGGEST_STOP = new Set([
      '帮我', '请问', '这个', '一个', '这些', '哪些', '医学', '智能', '研究', '调研', '问题', '任务',
      '分析', '整理', '梳理', '总结', '核心', '结论', '最新', '相关', '来源', '带给', '带来', '目标',
      '要求', '创建', '复用', '确认', '交付', '使用', '查询', '进展', '关键', '机制', '课题', '工具',
      '自动', '优化', '数据', '资料', '材料', '结果', '方案', '方法', '工作', '先和', '我确', '可复',
      '用的', '的最', '新的', '体的', '医学智能体', 'smart', 'agent', 'medical', 'help', 'with', 'this',
    ])
    function suggestAgentScore(item, query) {
      const q = query.trim().toLocaleLowerCase()
      if (q.length < 2) return 0
      const name = String(item.name || '').toLocaleLowerCase()
      const desc = String(item.description || '').toLocaleLowerCase()
      if (name && ((q.length >= 3 && name.includes(q)) || (name.length >= 4 && q.includes(name)))) return 100
      const terms = [...new Set(q.match(/[a-z0-9][a-z0-9._-]{2,}|[\p{Script=Han}]{2}/gu) || [])]
        .filter(term => !AGENT_SUGGEST_STOP.has(term))
      if (!terms.length) return 0
      let nameHits = 0, descHits = 0, matchedCount = 0
      for (const term of terms) {
        if (name.includes(term)) { nameHits += term.length; matchedCount++ }
        else if (desc.includes(term)) { descHits += term.length; matchedCount++ }
      }
      if (matchedCount < 2) return 0
      if (nameHits >= 2) return nameHits * 3 + descHits
      return descHits >= 6 ? descHits : 0
    }
    function appendNativeInput(input, actions, text) {
      if (input.phase !== 'plain') throw new Error(uiText('请等待输入框完成当前操作后再添加内容。'))
      if (typeof actions?.captureInsertion !== 'function' || typeof actions.insertText !== 'function') throw new Error(uiText('Host 缺少原生草稿插入接口。'))
      const span = actions.captureInsertion()
      // Host spans use detect coordinates; clipboard text length differs for reference/quote chips.
      // Collapse at the native selection end so insertion never replaces selected content.
      if (!actions.insertText(`${input.draft.length ? '\n\n' : ''}${text}`, { ...span, start: span.end })) throw new Error(uiText('草稿刚刚变化，请重新添加。原内容与附件已保留。'))
    }
    function StudioWorkspaceControl({ defaultRoot, activeRoot, isCustom, sessionCwd, sessionNonBlank, recentWorkspaces, conversations, canPickDirectory, busy, error, onClearError, onPickDirectory, onSelectWorkspace, onRevealWorkspace, onNewTaskInWorkspace, variant = 'dock' }) {
      const [open, setOpen] = useState(false)
      const [searchQuery, setSearchQuery] = useState('')
      const rootRef = useRef(null)
      useEffect(() => {
        if (!open) return
        const onDown = event => { if (rootRef.current && !rootRef.current.contains(event.target)) setOpen(false) }
        document.addEventListener('mousedown', onDown)
        return () => document.removeEventListener('mousedown', onDown)
      }, [open])
      const usedFolders = useMemo(() => {
        const list = []
        const seen = new Set()
        const pushPath = p => {
          if (!p || (defaultRoot && sameFolder(p, defaultRoot))) return
          const norm = p.trim().replace(/[\\/]+$/, '').toLowerCase()
          if (!norm || seen.has(norm)) return
          seen.add(norm)
          list.push(p)
        }
        if (activeRoot) pushPath(activeRoot)
        for (const p of recentWorkspaces || []) pushPath(p)
        for (const row of conversations || []) if (row?.cwd) pushPath(row.cwd)
        return list
      }, [defaultRoot, activeRoot, recentWorkspaces, conversations])
      const q = searchQuery.trim()
      const ql = q.toLowerCase()
      const looksLikePath = /^[a-zA-Z]:[\\/]|^\/|^~/.test(q)
      const matchesQuery = (title, fullPath) => !ql || `${title} ${fullPath}`.toLowerCase().includes(ql)
      const showDefault = Boolean(defaultRoot) && matchesQuery(uiText('默认工作区'), defaultRoot)
      const shownUsed = usedFolders.filter(p => matchesQuery(folderLabel(p), p))
      const label = isCustom && activeRoot ? folderLabel(activeRoot) : uiText('默认工作区')
      const sessionDiffers = Boolean(sessionNonBlank && sessionCwd && activeRoot && !sameFolder(sessionCwd, activeRoot))
      const renderOption = (key, title, fullPath, isDef = false) => {
        const isActive = sameFolder(fullPath, activeRoot)
        return h('div', { key, className: 'qnc-ws-opt-row', 'data-active': isActive ? '1' : undefined },
          h('button', {
            type: 'button',
            className: 'qnc-workspace-option',
            disabled: busy,
            title: fullPath,
            onClick: async () => { const ok = await onSelectWorkspace?.(isDef ? null : fullPath); if (ok) { setSearchQuery(''); setOpen(false) } },
          },
            h('span', { className: 'qnc-ws-opt-icon', 'aria-hidden': true }, h(CreatorIcon, { name: 'folder', size: 14 })),
            h('span', { className: 'qnc-ws-opt-copy' },
              h('strong', null, title),
              !isDef ? h('small', { title: fullPath }, fullPath) : null)),
          h('button', {
            type: 'button',
            className: 'qnc-ws-open-ext',
            disabled: busy || !fullPath,
            title: uiText('打开文件夹'),
            'aria-label': `${uiText('打开文件夹')} ${title}`,
            onClick: event => { event.stopPropagation(); onRevealWorkspace?.(fullPath) },
          }, h(CreatorIcon, { name: 'external', size: 12 })),
          isActive ? h('span', { className: 'qnc-ws-opt-check', 'aria-hidden': true }, h(CreatorIcon, { name: 'check', size: 14 })) : null)
      }
      return h('div', { ref: rootRef, className: 'qnc-workspace-ctrl' },
        h('button', {
          type: 'button',
          className: 'qnc-ws-dock-btn',
          'data-custom': isCustom ? '1' : undefined,
          'aria-expanded': open,
          'aria-label': uiText('工作区目录'),
          title: activeRoot ? `${uiText('工作区目录')}：${activeRoot}` : uiText('工作区目录'),
          onClick: () => { setOpen(v => { if (!v) setSearchQuery(''); return !v }); onClearError?.() },
        },
          h(CreatorIcon, { name: 'folder', size: 14 }),
          h('span', { className: 'qnc-workspace-pill-label' }, label),
          h(CreatorIcon, { name: 'chevron', size: 11 })),
        open ? h('div', {
          className: 'qnc-workspace-pop',
          role: 'dialog',
          'aria-label': uiText('工作区目录'),
          onKeyDown: event => { if (event.key === 'Escape') { event.stopPropagation(); setOpen(false) } },
        },
          h('form', {
            className: 'qnc-ws-search',
            onSubmit: async event => {
              event.preventDefault()
              if (!q || busy) return
              if (looksLikePath) {
                const ok = await onSelectWorkspace?.(q)
                if (ok) { setSearchQuery(''); setOpen(false) }
                return
              }
              const firstTarget = showDefault ? null : shownUsed[0]
              if (firstTarget !== undefined) {
                const ok = await onSelectWorkspace?.(firstTarget)
                if (ok) { setSearchQuery(''); setOpen(false) }
              }
            },
          },
            h(CreatorIcon, { name: 'search', size: 14 }),
            h('input', {
              type: 'text',
              value: searchQuery,
              disabled: busy,
              autoFocus: true,
              placeholder: uiText('搜索或粘贴目录路径…'),
              'aria-label': uiText('输入文件夹路径'),
              onChange: event => { setSearchQuery(event.target.value); if (error) onClearError?.() },
            })),
          error ? h('div', { className: 'qnc-creator-alert', role: 'alert', style: { margin: '8px 10px 0', padding: '7px 10px' } }, error) : null,
          h('div', { className: 'qnc-workspace-list' },
            showDefault ? renderOption('default', uiText('默认工作区'), defaultRoot, true) : null,
            shownUsed.length ? h(React.Fragment, null,
              h('span', { className: 'qnc-workspace-group-label' }, uiText('最近使用')),
              shownUsed.map(p => renderOption(p, folderLabel(p), p))) : null,
            looksLikePath ? h('div', { className: 'qnc-ws-opt-row' },
              h('button', {
                type: 'button', className: 'qnc-workspace-option', disabled: busy,
                onClick: async () => { const ok = await onSelectWorkspace?.(q); if (ok) { setSearchQuery(''); setOpen(false) } },
              },
                h('span', { className: 'qnc-ws-opt-icon', style: { color: 'var(--qnc-studio-pine)' } }, h(CreatorIcon, { name: 'plus', size: 14 })),
                h('span', { className: 'qnc-ws-opt-copy' },
                  h('strong', null, uiText('切换到此路径')),
                  h('small', { title: q }, q)))) : null,
            !showDefault && !shownUsed.length && !looksLikePath
              ? h('p', { className: 'qnc-studio-panel-empty', style: { padding: '16px 8px' } }, uiText('未找到匹配工作区，可直接粘贴路径回车')) : null),
          h('div', { className: 'qnc-ws-foot' },
            canPickDirectory ? h('button', {
              type: 'button',
              className: 'qnc-ws-pick-btn',
              disabled: busy,
              onClick: async () => {
                const picked = await onPickDirectory?.()
                if (picked) {
                  const ok = await onSelectWorkspace?.(picked)
                  if (ok) { setSearchQuery(''); setOpen(false) }
                }
              },
            }, h(CreatorIcon, { name: 'plus', size: 13 }), busy ? uiText('正在切换…') : uiText('选择本地文件夹…')) : h('span'),
            sessionDiffers ? h('button', {
              type: 'button',
              className: 'qnc-studio-link',
              disabled: busy,
              title: uiText('当前对话仍在旧目录'),
              onClick: () => { setOpen(false); onNewTaskInWorkspace?.(activeRoot) },
            }, uiText('新建任务'))
              : (isCustom ? h('button', {
                type: 'button',
                className: 'qnc-studio-link',
                disabled: busy,
                onClick: async () => { const ok = await onSelectWorkspace?.(null); if (ok) setOpen(false) },
              }, uiText('恢复默认')) : null))) : null)
    }
    function StudioWorkspaceRail({ open, onClose, onRetryHistory, historyError, pendingAuthorizations, defaultRoot, activeRoot, recentWorkspaces, conversations, currentSessionId, canPickDirectory, busy, convBusy, onNewTask, onSelectWorkspace, onNewTaskInWorkspace, onRevealWorkspace, onPickDirectory, onResume, onManage }) {
      const [searchOpen, setSearchOpen] = useState(false)
      const [query, setQuery] = useState('')
      const [collapsedGroups, setCollapsedGroups] = useState({})
      const [expandedLists, setExpandedLists] = useState({})
      const [editingId, setEditingId] = useState(null)
      const [editValue, setEditValue] = useState('')
      const [addingPath, setAddingPath] = useState(false)
      const [pathInput, setPathInput] = useState('')
      const groups = useMemo(() => {
        if (!conversations) return []
        const list = []
        const seen = new Set()
        const pushGroup = (key, title, fullPath, isDef = false) => {
          if (!fullPath) return
          const norm = fullPath.trim().replace(/[\\/]+$/, '').toLowerCase()
          if (!norm || seen.has(norm)) return
          seen.add(norm)
          list.push({ key, title, path: fullPath, isDef })
        }
        if (defaultRoot) pushGroup('default', uiText('默认工作区'), defaultRoot, true)
        if (activeRoot) pushGroup(activeRoot, folderLabel(activeRoot), activeRoot)
        for (const p of recentWorkspaces || []) if (p) pushGroup(p, folderLabel(p), p)
        for (const row of conversations) if (row?.cwd) pushGroup(row.cwd, folderLabel(row.cwd), row.cwd)
        return list
      }, [defaultRoot, activeRoot, recentWorkspaces, conversations])
      const waiting = new Set((pendingAuthorizations || []).filter(item => item.status === 'pending').map(item => item.ownerSessionId))
      const ql = query.trim().toLowerCase()
      const toggleGroup = (key, fullPath, isDef, currentlyExpanded) => {
        if (sameFolder(fullPath, activeRoot)) {
          setCollapsedGroups(prev => ({ ...prev, [key]: currentlyExpanded }))
          return
        }
        setCollapsedGroups(prev => ({ ...prev, [key]: false }))
        onSelectWorkspace?.(isDef ? null : fullPath)
      }
      return h('aside', { className: 'qnc-rail', 'data-open': open ? '1' : '0', 'aria-label': uiText('工作区与对话') },
        h('div', { className: 'qnc-rail-top' },
          h('button', {
            type: 'button', className: 'qnc-rail-icon',
            title: uiText('收起侧栏'), 'aria-label': uiText('收起侧栏'),
            onClick: () => onClose?.(),
          }, h(CreatorIcon, { name: 'sidebar', size: 15 })),
          h('button', { type: 'button', className: 'qnc-rail-new', disabled: busy, onClick: () => onNewTask?.() }, h(CreatorIcon, { name: 'plus', size: 14 }), uiText('新任务')),
          h('button', {
            type: 'button', className: 'qnc-rail-icon', 'aria-pressed': searchOpen,
            title: uiText('搜索对话'), 'aria-label': uiText('搜索对话'),
            onClick: () => setSearchOpen(v => { if (v) setQuery(''); return !v }),
          }, h(CreatorIcon, { name: 'search', size: 14 }))),
        searchOpen ? h('div', { className: 'qnc-rail-search' },
          h('input', {
            type: 'search', value: query, autoFocus: true,
            placeholder: uiText('搜索目录或对话…'), 'aria-label': uiText('搜索对话记录'),
            onChange: event => setQuery(event.target.value),
          })) : null,
        h('div', { className: 'qnc-rail-scroll', 'aria-busy': !conversations && !onRetryHistory }, !conversations
          ? onRetryHistory
            ? h('div', null,
                historyError ? h('div', { className: 'qnc-rail-empty', role: 'status' }, historyError) : null,
                h('button', { type: 'button', className: 'qnc-rail-more', onClick: onRetryHistory }, uiText('重新加载对话')))
            : h('div', { className: 'qnc-rail-empty', role: 'status' }, uiText('加载中…'))
          : groups.map(group => {
          const threads = conversations.filter(row => {
            const belongs = row.cwd ? sameFolder(row.cwd, group.path) : group.isDef
            if (!belongs) return false
            if (!ql) return true
            return `${row.title || ''} ${row.name || ''} ${group.title} ${group.path}`.toLowerCase().includes(ql)
          })
          if (ql && !threads.length && !`${group.title} ${group.path}`.toLowerCase().includes(ql)) return null
          const isActiveWs = sameFolder(group.path, activeRoot)
          const hasExplicitCollapse = Object.prototype.hasOwnProperty.call(collapsedGroups, group.key)
          const isExpanded = ql ? true : (hasExplicitCollapse ? !collapsedGroups[group.key] : (group.isDef || isActiveWs))
          const limit = 6
          const showAll = !!ql || !!expandedLists[group.key] || threads.length <= limit
          const visibleThreads = showAll ? threads : threads.slice(0, limit)
          return h('div', { key: group.key },
            h('div', { className: 'qnc-rail-ws-head', 'data-active': isActiveWs ? '1' : undefined },
              h('button', {
                type: 'button', className: 'qnc-rail-ws-toggle', disabled: busy, title: group.path,
                onClick: () => toggleGroup(group.key, group.path, group.isDef, isExpanded),
              },
                h(CreatorIcon, { name: isExpanded ? 'chevron' : 'chevronRight', size: 11 }),
                h(CreatorIcon, { name: 'folder', size: 13 }),
                h('span', { className: 'qnc-rail-ws-name' }, group.title)),
              h('div', { className: 'qnc-rail-ws-acts' },
                h('button', {
                  type: 'button', className: 'qnc-rail-mini', disabled: busy,
                  title: uiText('在此目录新建任务'), 'aria-label': `${uiText('在此目录新建任务')} ${group.title}`,
                  onClick: () => onNewTaskInWorkspace?.(group.path, group.isDef),
                }, h(CreatorIcon, { name: 'plus', size: 12 })),
                h('button', {
                  type: 'button', className: 'qnc-rail-mini', disabled: busy,
                  title: uiText('打开文件夹'), 'aria-label': `${uiText('打开文件夹')} ${group.title}`,
                  onClick: () => onRevealWorkspace?.(group.path),
                }, h(CreatorIcon, { name: 'external', size: 11 })))),
            isExpanded ? h('div', { className: 'qnc-rail-threads' },
              visibleThreads.length ? h(React.Fragment, null,
                visibleThreads.map(row => {
                  const rowTitle = row.title || row.name || uiText('医学任务')
                  if (editingId === row.sessionId) {
                    return h('form', {
                      key: row.sessionId, className: 'qnc-inline-rename', style: { padding: '3px 4px' },
                      onSubmit: async event => {
                        event.preventDefault()
                        if (!editValue.trim() || convBusy) return
                        const ok = await onManage?.('rename', { sessionId: row.sessionId, title: editValue.trim() })
                        if (ok) setEditingId(null)
                      },
                    },
                      h('input', {
                        type: 'text', value: editValue, maxLength: 200, autoFocus: true, 'aria-label': uiText('对话标题'),
                        onChange: event => setEditValue(event.target.value),
                        onKeyDown: event => { if (event.key === 'Escape') { event.stopPropagation(); setEditingId(null) } },
                      }))
                  }
                  return h('div', { key: row.sessionId, className: 'qnc-rail-thread', 'data-active': currentSessionId === row.sessionId ? '1' : undefined },
                    h('button', {
                      type: 'button', className: 'qnc-rail-thread-btn', title: rowTitle,
                      onClick: () => onResume?.(row),
                    },
                      waiting.has(row.sessionId)
                        ? h('span', { className: 'qnc-rail-wait', title: uiText('确认任务服务') }, uiText('待确认'))
                        : row.running ? h('span', { className: 'qnc-live-dot', title: uiText('执行中') }) : null,
                      h('span', { className: 'qnc-rail-thread-title' }, row.pinned ? '★ ' : '', rowTitle)),
                    onManage ? h('div', { className: 'qnc-rail-thread-acts' },
                      h('button', {
                        type: 'button', className: 'qnc-rail-mini', 'aria-pressed': !!row.pinned, disabled: !!convBusy,
                        title: row.pinned ? uiText('取消置顶') : uiText('置顶'),
                        onClick: () => onManage(row.pinned ? 'unpin' : 'pin', { sessionId: row.sessionId }),
                      }, row.pinned ? '★' : '☆'),
                      h('button', {
                        type: 'button', className: 'qnc-rail-mini', disabled: !!convBusy, title: uiText('重命名'),
                        onClick: () => { setEditingId(row.sessionId); setEditValue(rowTitle) },
                      }, h(CreatorIcon, { name: 'edit', size: 11 })),
                      h('button', {
                        type: 'button', className: 'qnc-rail-mini', disabled: !!convBusy || !!row.running,
                        title: row.running ? uiText('执行中的任务暂不可移除') : uiText('从列表移除'),
                        onClick: () => onManage('hide', { sessionId: row.sessionId }),
                      }, h(CreatorIcon, { name: 'trash', size: 11 }))) : null)
                }),
                !ql && threads.length > limit ? h('button', {
                  type: 'button', className: 'qnc-rail-more',
                  onClick: () => setExpandedLists(prev => ({ ...prev, [group.key]: !prev[group.key] })),
                }, expandedLists[group.key] ? uiText('收起') : uiText('显示全部 ({n})').replace('{n}', threads.length)) : null)
              : h('div', { className: 'qnc-rail-empty' }, uiText('暂无对话'))) : null)
        })),
        h('div', { className: 'qnc-rail-foot' },
          addingPath ? h('form', {
            className: 'qnc-rail-foot-form',
            onSubmit: async event => {
              event.preventDefault()
              if (!pathInput.trim() || busy) return
              const ok = await onSelectWorkspace?.(pathInput.trim())
              if (ok) { setPathInput(''); setAddingPath(false) }
            },
          },
            h('input', {
              type: 'text', value: pathInput, autoFocus: true, placeholder: uiText('输入或粘贴文件夹路径…'),
              onChange: event => setPathInput(event.target.value),
              onKeyDown: event => { if (event.key === 'Escape') { event.stopPropagation(); setAddingPath(false) } },
            }),
            h('button', { type: 'submit', className: 'qnc-studio-primary', style: { padding: '4px 9px', fontSize: '11.5px' }, disabled: busy || !pathInput.trim() }, uiText('切换'))) : null,
          h('button', {
            type: 'button', className: 'qnc-rail-add', disabled: busy,
            onClick: async () => {
              if (canPickDirectory) {
                const picked = await onPickDirectory?.()
                if (picked) await onSelectWorkspace?.(picked)
              } else {
                setAddingPath(v => !v)
              }
            },
          }, h(CreatorIcon, { name: 'plus', size: 13 }), uiText('添加本地工作区…'))))
    }
    function studioConversations(saved, cached, nativeRows, agents, { hiddenIds = [], pinnedIds = [], titles = {} } = {}) {
      const rows = new Map()
      const hiddenSet = new Set(hiddenIds)
      const pinnedSet = new Set(pinnedIds)
      const childIds = new Set([...cached, ...saved, ...(nativeRows || [])].filter(item=>item?.origin==='subagent').map(item=>item.sessionId))
      for (const item of [...cached, ...saved]) {
        if (!item?.sessionId || !item?.presetId || childIds.has(item.sessionId) || hiddenSet.has(item.sessionId)) continue
        rows.set(item.sessionId, { ...rows.get(item.sessionId), ...item })
      }
      for (const row of nativeRows || []) {
        if (childIds.has(row.sessionId) || hiddenSet.has(row.sessionId)) { rows.delete(row.sessionId); continue }
        const existing = rows.get(row.sessionId)
        // alpha.2 SessionService.projectList exposes projectionValues, not presetId.
        const presetId = row.projectionValues?.agentPreset || existing?.presetId
        const agent = agents.find(item => item.presetId === presetId)
        if (!existing && presetId !== CREATOR_PRESET_ID && presetId !== STANDARD_PRESET_ID && !agent) continue
        if (row.blank === true) { rows.delete(row.sessionId); continue }
        if (typeof presetId !== 'string') continue
        const customTitle = titles?.[row.sessionId]
        const rowKind = presetId === STANDARD_PRESET_ID ? 'standard' : presetId === CREATOR_PRESET_ID ? 'creator' : 'agent'
        rows.set(row.sessionId, { ...existing, sessionId: row.sessionId, presetId, title: customTitle || row.title || row.displayTitle || existing?.title,
          name: agent?.name || existing?.name || (rowKind === 'standard' ? uiText('标准研究') : uiText('医学创造')), kind: rowKind,
          cwd: existing?.cwd || row.cwd || row.workspaceRoot || null,
          pinned: pinnedSet.has(row.sessionId) || !!existing?.pinned, pinnedAt: existing?.pinnedAt || null,
          updatedAt: row.updatedAt || existing?.updatedAt, running: row.running })
      }
      for (const [id, item] of rows.entries()) {
        const customTitle = titles?.[id]
        const pinned = pinnedSet.has(id) || !!item.pinned
        if (customTitle || pinned !== !!item.pinned) rows.set(id, { ...item, ...(customTitle ? { title: customTitle } : {}), pinned })
      }
      const time = value => typeof value === 'number' ? value : Date.parse(value) || 0
      return [...rows.values()].sort((a, b) => {
        if (!!b.pinned !== !!a.pinned) return b.pinned ? 1 : -1
        if (a.pinned && b.pinned && a.pinnedAt && b.pinnedAt && a.pinnedAt !== b.pinnedAt) return String(b.pinnedAt).localeCompare(String(a.pinnedAt))
        return time(b.updatedAt) - time(a.updatedAt)
      })
    }
    const trialStatusLabels={completed:'已完成',failed:'试用失败',cancelled:'已取消','attention-required':'需要检查','outcome-unknown':'结果待核对',running:'执行中'}
    const ALLOWED_TRIGGER_START = /^(?:(?:文件|file)\s*file|(?:目标|goal)\s*goal|(?:压缩|compact)\s*compact|(?:权限|permissions?)\s*permission|(?:下载日志|export(?:\s+logs?)?)\s*export|agent-teams|file(?:\s|$)|goal(?:\s|$)|compact(?:\s|$)|permission(?:\s|$)|export(?:\s|$))/i
    const KNOWN_CMD_TRIGGER_START = /^(?:(?:反馈|feedback)\s*feedback|(?:模型|model)\s*model|(?:计划|plan)\s*plan|(?:压缩|compact)\s*compact|(?:权限|permissions?)\s*permission|(?:下载日志|export(?:\s+logs?)?)\s*export|agent-teams|find-plugin|redo)/i
    const CMD_SECTION_HEADERS = new Set(['添加', '指令', 'Add', 'Commands'])
    function filterQingnangTriggerMenus(container) {
      if (!container?.querySelectorAll) return
      const menus = container.querySelectorAll('[data-trigger-menu]')
      for (const menu of menus) {
        const listbox = menu.querySelector('[role="listbox"]') || menu
        const options = [...listbox.querySelectorAll('[role="option"]')]
        if (!options.length) continue
        const children = [...listbox.children]
        const hasCmdHeader = children.some(el => el.getAttribute('role') !== 'option' && CMD_SECTION_HEADERS.has((el.textContent || '').trim()))
        const hasCmdOption = options.some(el => KNOWN_CMD_TRIGGER_START.test((el.textContent || '').trim()))
        if (!hasCmdHeader && !hasCmdOption) {
          menu.removeAttribute('data-qnc-hidden-trigger')
          for (const el of children) el.removeAttribute('data-qnc-hidden-trigger')
          for (const el of options) el.removeAttribute('data-qnc-hidden-trigger')
          continue
        }
        let visibleCount = 0
        for (const el of options) {
          const txt = (el.textContent || '').trim()
          const keep = ALLOWED_TRIGGER_START.test(txt)
          if (keep) { el.removeAttribute('data-qnc-hidden-trigger'); visibleCount++ }
          else el.setAttribute('data-qnc-hidden-trigger', '1')
        }
        for (let i = 0; i < children.length; i++) {
          const el = children[i]
          if (el.getAttribute('role') === 'option') continue
          const txt = (el.textContent || '').trim()
          if (!CMD_SECTION_HEADERS.has(txt)) continue
          let hasVisibleInSection = false
          for (let j = i + 1; j < children.length; j++) {
            const next = children[j]
            if (next.getAttribute('role') !== 'option' && CMD_SECTION_HEADERS.has((next.textContent || '').trim())) break
            const opts = next.getAttribute('role') === 'option' ? [next] : [...next.querySelectorAll('[role="option"]')]
            if (opts.some(opt => opt.getAttribute('data-qnc-hidden-trigger') !== '1')) { hasVisibleInSection = true; break }
          }
          if (hasVisibleInSection) el.removeAttribute('data-qnc-hidden-trigger')
          else el.setAttribute('data-qnc-hidden-trigger', '1')
        }
        if (visibleCount === 0) menu.setAttribute('data-qnc-hidden-trigger', '1')
        else menu.removeAttribute('data-qnc-hidden-trigger')
      }
    }

    // Only the accepted correction for this turn belongs in review details.
    function ReviewNote({sessionId,turn,revision,csrfToken}) {
      const [note,setNote]=useState(null)
      useEffect(()=>{
        let current=true
        post('/creator/answer-history',{sessionId,turn},()=>current,csrfToken).then(result=>{
          if (!current || result.turn!==turn || result.incomplete || result.bestRevision!==revision) return
          const accepted=result.versions?.[revision], draft=result.versions?.[0]
          if (!accepted?.kept || !draft || accepted.round!==revision) return
          const files=result.versions.filter(v=>v.kept && v.round>0).flatMap(v=>v.changedFiles)
          setNote({checked:accepted.checked,correction:accepted.correction,files:[...new Set(files)],
            original:accepted.text!==draft.text ? draft.text : null})
        }).catch(()=>{ /* A missing receipt must not produce a guessed change. */ })
        return ()=>{current=false}
      },[sessionId,turn,revision,csrfToken])
      if (!note) return null
      return h('div',{style:{overflowWrap:'anywhere'}},
        note.checked ? h('div',null,h('b',null,uiText('模型自查')),'　',note.checked) : null,
        note.correction ? h('div',null,h('b',null,uiText('修订说明')),'　',note.correction) : null,
        note.files.length ? h('div',null,uiText('变更文件'),'　',note.files.join('、')) : null,
        note.original ? h('details',null,h('summary',null,uiText('查看初稿')),
          h('div',{style:{whiteSpace:'pre-wrap',maxHeight:'30vh',overflow:'auto',userSelect:'text'}},note.original)) : null)
    }

    function StudioOptimizationControl({ sessionId, refinement, sessionOptimizationPreferences, onSaveOptimizationPreferences, csrfToken, locked = false, variant = 'util', onError }) {
      const [settings, setSettings] = useState(false)
      const [reviewOpen, setReviewOpen] = useState(false)
      useEffect(()=>{ if (!settings) setReviewOpen(false) },[settings])
      const [savingOpt, setSavingOpt] = useState(false)
      const [message, setMessage] = useState(null)
      const activeOpt = sessionOptimizationPreferences || null
      const [optimizationDefaults] = useState(() => {
        const base = { limit: '1', unlimitedRounds: false, earlyStop: true, patience: '1', qualityFloor: '', minGain: '1', changeMode: 'auto', allowedChanges: [], timeout: '10', unlimitedTime: true, repetitions: '2', focus: '' }
        try {
          const value = JSON.parse(localStorage.getItem('qingnang.creator.optimization.v3') || '{}')
          if (!value || typeof value !== 'object') return base
          const bounded = (key, min, max, integer = false) => Number.isFinite(value[key]) && value[key] >= min && value[key] <= max && (!integer || Number.isInteger(value[key])) ? String(value[key]) : base[key]
          return { ...base, limit: bounded('limit', 1, 20, true), unlimitedRounds: value.unlimitedRounds === true, timeout: bounded('timeout', 1, 60, true), unlimitedTime: value.unlimitedTime !== false }
        } catch { return base }
      })
      const prefsToForm = prefs => {
        if (!prefs || typeof prefs !== 'object') return { ...optimizationDefaults, allowedChanges: [...optimizationDefaults.allowedChanges], tier: 'off' }
        const unlimitedR = prefs.maxRounds === null
        const lim = unlimitedR ? optimizationDefaults.limit : String(prefs.maxRounds ?? 1)
        const tier = unlimitedR ? 'unlimited' : (lim === '1' || lim === '2' || lim === '3') ? lim : 'custom'
        const pat = String(prefs.patience ?? 1)
        const early = unlimitedR || Number(pat) < Number(lim)
        const unlimitedT = prefs.timeoutMs === null || prefs.timeoutMs === undefined
        const mins = unlimitedT ? optimizationDefaults.timeout : String(Math.max(1, Math.min(60, Math.round((prefs.timeoutMs ?? 600000) / 60000))))
        const scoped = Array.isArray(prefs.allowedChanges) && prefs.allowedChanges.length > 0
        return {
          tier,
          limit: lim,
          unlimitedRounds: unlimitedR,
          earlyStop: early,
          patience: pat,
          qualityFloor: prefs.qualityFloor == null ? '' : String(Math.round(prefs.qualityFloor * 1000) / 10),
          minGain: String(Math.round((prefs.minGain ?? 0.01) * 1000) / 10),
          changeMode: scoped ? 'specific' : 'auto',
          allowedChanges: scoped ? [...prefs.allowedChanges] : [],
          timeout: mins,
          unlimitedTime: unlimitedT,
          repetitions: String(Math.max(2, Math.min(5, Number(prefs.repetitions ?? 2)))),
          focus: typeof prefs.focus === 'string' ? prefs.focus : '',
        }
      }
      const initialOpt = prefsToForm(activeOpt)
      const [optTier, setOptTier] = useState(initialOpt.tier)
      const [limit, setLimit] = useState(initialOpt.limit)
      const [unlimitedRounds, setUnlimitedRounds] = useState(initialOpt.unlimitedRounds)
      const [earlyStop, setEarlyStop] = useState(initialOpt.earlyStop)
      const [patience, setPatience] = useState(initialOpt.patience)
      const [qualityFloor, setQualityFloor] = useState(initialOpt.qualityFloor)
      const [minGain, setMinGain] = useState(initialOpt.minGain)
      const [changeMode, setChangeMode] = useState(initialOpt.changeMode)
      const [allowedChanges, setAllowedChanges] = useState(initialOpt.allowedChanges)
      const [timeout, setTimeoutMinutes] = useState(initialOpt.timeout)
      const [unlimitedTime, setUnlimitedTime] = useState(initialOpt.unlimitedTime)
      const [repetitions, setRepetitions] = useState(initialOpt.repetitions)
      const [focus, setFocus] = useState(initialOpt.focus)
      const changeOptions = [['prompts', '提示词'], ['domain-resources', '领域资源'], ['runtime-controls', '运行控制']]
      const committedOptimization = useRef(initialOpt)
      const optimizationButton = useRef(null)
      const optWrapRef = useRef(null)
      const optPanelRef = useRef(null)
      const syncForm = value => {
        setOptTier(value.tier || 'off'); setLimit(String(value.limit)); setUnlimitedRounds(value.unlimitedRounds === true); setEarlyStop(value.earlyStop); setPatience(String(value.patience)); setQualityFloor(value.qualityFloor == null ? '' : String(value.qualityFloor)); setMinGain(String(value.minGain)); setChangeMode(value.changeMode); setAllowedChanges([...value.allowedChanges]); setTimeoutMinutes(String(value.timeout)); setUnlimitedTime(value.unlimitedTime !== false); setRepetitions(String(Math.max(2, Number(value.repetitions ?? 2)))); setFocus(value.focus || '')
      }
      useEffect(() => {
        const nextForm = prefsToForm(activeOpt)
        committedOptimization.current = nextForm
        if (!settings) syncForm(nextForm)
      }, [sessionId, activeOpt?.updatedAt])
      useEffect(() => {
        if (!settings) return
        const onDown = event => {
          if (optPanelRef.current?.contains(event.target) || optWrapRef.current?.contains(event.target)) return
          syncForm(committedOptimization.current)
          setSettings(false); setMessage(null)
        }
        document.addEventListener('mousedown', onDown)
        return () => document.removeEventListener('mousedown', onDown)
      }, [settings])
      const closeSettings = () => {
        syncForm(committedOptimization.current)
        setSettings(false); setMessage(null); optimizationButton.current?.focus?.()
      }
      const chooseTier = nextTier => {
        setOptTier(nextTier)
        setMessage(null)
        if (nextTier === '1') { setLimit('1'); setUnlimitedRounds(false) }
        else if (nextTier === '2') { setLimit('2'); setUnlimitedRounds(false) }
        else if (nextTier === '3') { setLimit('3'); setUnlimitedRounds(false) }
        else if (nextTier === 'unlimited') { setUnlimitedRounds(true) }
      }
      const quickEnableOptimization = async () => {
        if (savingOpt || locked || !sessionId || typeof onSaveOptimizationPreferences !== 'function') return
        const payload = {
          maxRounds: 1,
          patience: 1,
          timeoutMs: null,
          repetitions: 2,
          qualityFloor: null,
          minGain: 0.01,
          acceptancePolicy: 'quality-first',
        }
        setSavingOpt(true)
        try {
          await onSaveOptimizationPreferences(sessionId, payload)
          const nextForm = prefsToForm(payload)
          committedOptimization.current = nextForm
          syncForm(nextForm)
          setMessage(null); onError?.(null); setSettings(false)
        } catch (error) {
          const msg = errorText(error)
          setMessage(msg); onError?.(msg)
        }
        finally { setSavingOpt(false) }
      }
      const clearOptimization = async () => {
        if (savingOpt || !sessionId || typeof onSaveOptimizationPreferences !== 'function') return
        setSavingOpt(true)
        try {
          await onSaveOptimizationPreferences(sessionId, null)
          const reset = prefsToForm(null)
          committedOptimization.current = reset
          syncForm(reset)
          setMessage(null); onError?.(null); setSettings(false); optimizationButton.current?.focus?.()
        } catch (error) {
          const msg = errorText(error)
          setMessage(msg); if (!settings) onError?.(msg)
        }
        finally { setSavingOpt(false) }
      }
      const applyOptimization = async () => {
        if (savingOpt) return
        if (optTier === 'off') {
          if (activeOpt) return clearOptimization()
          closeSettings()
          return
        }
        const n = Number(limit), floor = String(qualityFloor).trim() ? Number(qualityFloor) : null, gain = Number(minGain), minutes = Number(timeout), stopAfter = Number(patience)
        const validRounds = !!String(limit).trim() && Number.isInteger(n) && n >= 1 && n <= 20
        const validTime = !!String(timeout).trim() && Number.isInteger(minutes) && minutes >= 1 && minutes <= 60
        if (!unlimitedRounds && !validRounds) { setMessage(uiMessage('请输入 1–20 之间的整数。')); return }
        if ((floor !== null && (!Number.isFinite(floor) || floor < 0 || floor > 100)) || !String(minGain).trim() || !Number.isFinite(gain) || gain < 0 || gain > 100) { setMessage(uiMessage('质量分和提升幅度须在 0–100 之间。')); return }
        if (!unlimitedTime && !validTime) { setMessage(uiMessage('单任务超时须为 1–60 分钟的整数。')); return }
        const validPatience = !!String(patience).trim() && Number.isInteger(stopAfter) && stopAfter >= 1 && stopAfter <= 20
        if ((unlimitedRounds || earlyStop) && !validPatience) { setMessage(uiMessage('连续无提升轮数须为 1–20 的整数。')); return }
        if (!String(repetitions).trim() || !Number.isInteger(Number(repetitions)) || Number(repetitions) < 2 || Number(repetitions) > 5) { setMessage(uiMessage('每例重复须为 2–5 次。')); return }
        const selectedChanges = changeOptions.filter(([value]) => allowedChanges.includes(value))
        if (changeMode === 'specific' && !selectedChanges.length) { setMessage(uiMessage('请至少选择一项允许修改的内容。')); return }
        const payload = {
          maxRounds: unlimitedRounds ? null : n,
          patience: unlimitedRounds || earlyStop ? stopAfter : n,
          timeoutMs: unlimitedTime ? null : minutes * 60000,
          repetitions: Number(repetitions),
          qualityFloor: floor === null ? null : floor / 100,
          minGain: gain / 100,
          acceptancePolicy: 'quality-first',
          ...(changeMode === 'specific' ? { allowedChanges: selectedChanges.map(([value]) => value) } : {}),
          ...(focus.trim() ? { focus: focus.trim().slice(0, 800) } : {}),
        }
        setSavingOpt(true)
        try {
          if (!sessionId || typeof onSaveOptimizationPreferences !== 'function') throw new Error(uiText('会话尚未就绪，请重新连接'))
          await onSaveOptimizationPreferences(sessionId, payload)
          committedOptimization.current = prefsToForm(payload)
          setMessage(null); onError?.(null); setSettings(false); optimizationButton.current?.focus?.()
        } catch (error) { setMessage(errorText(error)) }
        finally { setSavingOpt(false) }
      }
      const verification = refinement?.verification
      const checkLabel = state => state==='passed' ? uiText('核验通过') : state==='incomplete' ? uiText('未通过') : uiText('未验证')
      const reviewLabel = refinement?.status==='restore-pending' ? uiText('成果待恢复') :
        refinement?.status==='timeout' ? (refinement.bestRevision===null ? uiText('成果核验超时 · 尚无已检查版本') : uiText('成果核验超时 · 已保留版本')) :
        ['review-interrupted','review-unavailable'].includes(refinement?.status) ? uiText('独立评审未完成') :
        ['round-limit','patience'].includes(refinement?.status) || Object.values(verification ?? {}).includes('incomplete') ||
          refinement?.passed < refinement?.total ? uiText('核验未通过') :
        verification?.independentReview==='passed' ? uiText('独立评审通过') :
        refinement?.round > 0 ? (refinement.bestRevision > 0 ? uiText('已复核并修订') : uiText('已复核，保留初稿')) :
        uiText('尚未完成复核')
      const optTiers = [
        ['1', uiText('1 轮'), uiText('默认')],
        ['2', uiText('2 轮'), uiText('进阶')],
        ['3', uiText('3 轮'), uiText('深度')],
        ['unlimited', uiText('不限'), uiText('直到收敛')],
      ]
      const settingsPanel = settings ? h('section', { ref: optPanelRef, className: 'qnc-studio-rounds', role: 'dialog', 'aria-label': uiText('自动优化'), onKeyDown: event => { if (event.key === 'Escape') { event.stopPropagation(); closeSettings() } } },
        h('div', { className: 'qnc-studio-optimization-head' }, h('strong', null, uiText('自动优化')), h('button', { type: 'button', 'aria-label': uiText('关闭优化设置'), onClick: closeSettings }, h(CreatorIcon, { name: 'close', size: 15 }))),
        h('small', { className: 'qnc-opt-hint' }, uiText('开启后，可能增加用时和模型用量。')),
        refinement ? h('details', { className: 'qnc-studio-optimization-advanced', open: refinement.status==='restore-pending' || undefined,
          onToggle:event=>setReviewOpen(event.currentTarget.open) },
          h('summary', null, reviewLabel),
          reviewOpen && refinement.bestRevision>0 && !['active','restore-pending'].includes(refinement.status) && sessionId && csrfToken
            ? h(ReviewNote,{key:JSON.stringify([sessionId,refinement.turn,refinement.bestRevision]),sessionId,
              turn:refinement.turn,revision:refinement.bestRevision,csrfToken}) : null,
          refinement.previousTurn ? h('small', null, uiText('可在对话中请求恢复上次文件，或保留当前文件并放弃恢复。')) : null,
          verification ? [
            ['structure',uiText('交付结构')],['calculation',uiText('数值复算')],
            ['sources',uiText('引用编号与回执匹配')],['independentReview',uiText('独立模型评审（非确定性）')],
          ].map(([key,label]) => h('div', { key }, label, ' · ', checkLabel(verification[key]))) : null) : null,
        h('div', { className: 'qnc-opt-tiers', role: 'group', 'aria-label': uiText('最多尝试轮数') },
          optTiers.map(([key, label, sub]) => h('button', {
            key, type: 'button', 'aria-pressed': optTier === key, disabled: locked || savingOpt,
            onClick: () => chooseTier(key),
          }, h('span', null, label), h('small', null, sub)))),
        optTier !== 'off' ? h(React.Fragment, null,
          h('label', { className: 'qnc-opt-field' },
            h('span', null, uiText('优化重点（可选）')),
            h('input', { type: 'text', value: focus, maxLength: 800, placeholder: uiText('例：减少无效检索，保留完整引文'), 'aria-label': uiText('优化重点'), onChange: event => setFocus(event.target.value.slice(0, 800)) })),
          h('details', { className: 'qnc-studio-optimization-advanced' }, h('summary', null, uiText('高级参数')),
            h('div', { className: 'qnc-opt-grid' },
              h('label', { className: 'qnc-opt-field' }, uiText('最多尝试轮数'), h('input', {
                type: 'number', min: 1, max: 20, step: 1, value: unlimitedRounds ? '' : limit, placeholder: uiText('不限'), disabled: unlimitedRounds,
                onChange: event => { const v = event.target.value; setLimit(v); setUnlimitedRounds(false); setOptTier(v === '1' || v === '2' || v === '3' ? v : 'custom') },
                'aria-label': uiText('自定义轮次'),
              })),
              h('label', { className: 'qnc-opt-field' }, uiText('无提升停止（轮）'), h('input', { type: 'number', min: 1, max: 20, step: 1, value: patience, disabled: !unlimitedRounds && !earlyStop, onChange: event => setPatience(event.target.value), 'aria-label': uiText('连续无提升轮数') }))),
            h('div', { className: 'qnc-opt-grid' },
              h('label', { className: 'qnc-opt-field' }, uiText('每例重复'), h('input', { type: 'number', min: 2, max: 5, step: 1, value: repetitions, onChange: event => setRepetitions(event.target.value), 'aria-label': uiText('每例重复次数') })),
              h('label', { className: 'qnc-opt-field' }, uiText('单任务时限（分）'), h('input', { type: 'number', min: 1, max: 60, step: 1, value: unlimitedTime ? '' : timeout, placeholder: uiText('不限'), disabled: unlimitedTime, onChange: event => setTimeoutMinutes(event.target.value), 'aria-label': uiText('单任务超时') }))),
            h('div', { className: 'qnc-opt-grid' },
              h('label', { className: 'qnc-opt-field' }, uiText('最小提升（%）'), h('input', { type: 'number', min: 0, max: 100, step: 0.5, value: minGain, onChange: event => setMinGain(event.target.value), 'aria-label': uiText('最低提升幅度') })),
              h('label', { className: 'qnc-opt-field' }, uiText('最低验收分（可选，%）'), h('input', { type: 'number', min: 0, max: 100, step: 1, value: qualityFloor, placeholder: uiText('不设'), onChange: event => setQualityFloor(event.target.value), 'aria-label': uiText('最低验收分') }))),
            h('div', { className: 'qnc-opt-toggles' },
              h('label', { className: 'qnc-studio-check' }, h('input', { type: 'checkbox', checked: unlimitedTime, onChange: event => { const next = event.target.checked; setUnlimitedTime(next); if (!next && !String(timeout).trim()) setTimeoutMinutes('10') } }), uiText('不设时限')),
              h('label', { className: 'qnc-studio-check' }, h('input', { type: 'checkbox', checked: unlimitedRounds || earlyStop, disabled: unlimitedRounds, onChange: event => { if (!unlimitedRounds) setEarlyStop(event.target.checked) } }), uiText('提前停止'))),
            h('fieldset', null, h('legend', null, uiText('修改范围')),
              h('div', { className: 'qnc-opt-toggles' },
                h('label', { className: 'qnc-studio-check' }, h('input', { type: 'radio', name: `qingnang-change-mode:${sessionId || 'pending'}`, value: 'auto', checked: changeMode === 'auto', onChange: () => setChangeMode('auto') }), uiText('自动')),
                h('label', { className: 'qnc-studio-check' }, h('input', { type: 'radio', name: `qingnang-change-mode:${sessionId || 'pending'}`, value: 'specific', checked: changeMode === 'specific', onChange: () => setChangeMode('specific') }), uiText('指定'))),
              changeMode === 'specific' ? h('div', { className: 'qnc-opt-toggles' }, changeOptions.map(([value, label]) => h('label', { key: value, className: 'qnc-studio-check' }, h('input', { type: 'checkbox', checked: allowedChanges.includes(value), onChange: event => setAllowedChanges(current => event.target.checked ? [...new Set([...current, value])] : current.filter(item => item !== value)) }), uiText(label)))) : null))) : null,
        message ? h('div', { className: 'qnc-creator-alert', role: 'alert', style: { margin: 0, padding: '8px 10px' } }, messageText(message)) : null,
        h('div', { className: 'qnc-opt-foot' },
          activeOpt ? h('button', { type: 'button', className: 'qnc-studio-link', disabled: locked || savingOpt, onClick: clearOptimization }, uiText('关闭优化')) : h('span'),
          h('div', { className: 'qnc-studio-actions' },
            h('button', { type: 'button', disabled: savingOpt, onClick: closeSettings }, uiText('取消')),
            h('button', { type: 'button', className: 'qnc-studio-primary', disabled: locked || savingOpt, onClick: applyOptimization }, savingOpt ? uiText('正在保存…') : uiText('应用'))))) : null
      return h('div', { ref: optWrapRef, className: 'qnc-opt-trigger' },
        h('button', {
          ref: optimizationButton,
          type: 'button',
          className: (variant === 'dock' ? 'qnc-ws-dock-btn' : 'qnc-util-btn') + (activeOpt ? ' qnc-opt-pill' : ''),
          disabled: locked || savingOpt || !sessionId,
          title: activeOpt ? uiText('优化设置') : uiText('点击一键开启 1 轮自动优化'),
          'aria-pressed': Boolean(activeOpt),
          'aria-expanded': settings,
          onClick: activeOpt ? () => settings ? closeSettings() : setSettings(true) : quickEnableOptimization,
        }, h(CreatorIcon, { name: 'improve', size: 14 }), uiText('自动优化'),
          activeOpt ? h(CreatorIcon, { name: 'chevron', size: 11 }) : null),
        settingsPanel)
    }

    function StudioNativeConversation(props) {
      const session = props.useSession(value => value)
      const conversation = props.useConversation(value => value)
      const input = props.useInput(value => value)
      const preset = props.useProjection('agentPreset')
      const [message, setMessage] = useState(null)
      const appliedSeed = useRef(null)
      const lastStarterRef = useRef(null)
      const active = conversation.activeTargets.size > 0 || (!session.blank && !session.awaitingFirstTurn) || session.running
      const locked = props.switching || input.phase !== 'plain'
      const workspace = props.landing !== 'agent'
      const isCreatorLanding = props.landing === 'creator'
      const title = isCreatorLanding ? uiText('创建医学智能体') : workspace ? uiText('今天，想研究什么？') : (uiText("与「") + (props.targetName) + uiText("」开始任务"))
      useEffect(() => {
        props.onSessionState?.({ sessionId: props.sessionId, blank: !!session.blank && !session.promptAttempted && !session.running, running: !!session.running, phase: input.phase, hasDraft: !!input.draft || input.attachmentIds.length > 0, draftText: input.draft || '', hasAttachments: input.attachmentIds.length > 0 })
      }, [props.sessionId, session.blank, session.promptAttempted, session.running, input.phase, input.draft, input.attachmentIds, props.onSessionState])
      useEffect(() => {
        const seed = props.seed
        if (!seed || (seed.sessionId && seed.sessionId !== props.sessionId) || seed.id === appliedSeed.current || preset !== props.expectedPresetId || session.openState !== 'open') return
        try { appendNativeInput(input, props.inputActions, seed.text); appliedSeed.current = seed.id; props.onSeedConsumed?.(seed.id); setMessage(null) }
        catch (error) { setMessage(errorText(error)) }
      }, [props.seed, preset, session.openState, input.phase, input.draftRev])
      if (preset !== props.expectedPresetId) return h('div', { className: 'qnc-creator-alert', role: 'alert' }, uiText('会话预设与目标不匹配，请重新连接。'))
      if (session.removed || session.openState === 'error') return h('div', { className: 'qnc-creator-alert', role: 'alert' }, session.openError?.message || uiText('会话不可用，请重新连接。'))
      const insert = text => {
        try {
          if (input.phase !== 'plain') throw new Error(uiText('请等待输入框完成当前操作后再添加内容。'))
          if (typeof props.inputActions?.captureInsertion !== 'function' || typeof props.inputActions?.insertText !== 'function') throw new Error(uiText('Host 缺少原生草稿插入接口。'))
          const isSameAsLastStarter = lastStarterRef.current && input.draft.trim() === lastStarterRef.current.trim()
          if (isSameAsLastStarter && text.trim() === lastStarterRef.current.trim()) { setMessage(null); return }
          if (isSameAsLastStarter) {
            const span = props.inputActions.captureInsertion()
            const end = Math.max(span.end, input.draft.length)
            if (!props.inputActions.insertText(text, { ...span, start: 0, end })) throw new Error(uiText('草稿刚刚变化，请重新添加。原内容与附件已保留。'))
          } else {
            appendNativeInput(input, props.inputActions, text)
          }
          lastStarterRef.current = text
          setMessage(null)
        } catch (error) { setMessage(errorText(error)) }
      }
      if (active) return h('div', { className: 'qnc-studio-live' },
        message ? h('div', { className: 'qnc-creator-alert', role: 'alert' }, messageText(message)) : null,
        props.renderFactorySlot('conversation.content', embeddedConversationProps(), { slots: { views: CreatorFixedChatViews } }))
      const isUneditedStarter = Boolean(lastStarterRef.current && input.draft.trim() === lastStarterRef.current.trim())
      const matches = workspace && !isUneditedStarter && input.draft.trim().length >= 2
        ? props.agents.map(item => ({ item, score: suggestAgentScore(item, input.draft) })).filter(x => x.score > 0).sort((a, b) => b.score - a.score).slice(0, 1).map(x => x.item) : []
      // The native factory owns the composer slots and their approval chain.
      // A caller may select its local views, but must not redeclare its children.
      const composer = props.renderFactorySlot('conversation.content', embeddedConversationProps(), { slots: { views: CreatorEmptyViews } })
      return h('div', { className: 'qnc-studio-welcome', 'data-landing': workspace ? 'workbench' : 'agent', 'data-centered': workspace ? '1' : undefined },
        h('div', { className: 'qnc-studio-welcome-inner' },
          h('div', { className: 'qnc-welcome-hero' },
            h('h1', null, title)),
          !message ? null : h('div', { className: 'qnc-creator-alert', role: 'alert' }, messageText(message)),
          (props.workspaceControl || props.optimizationControl) ? h('div', { className: 'qnc-whisper-row' }, props.workspaceControl, props.optimizationControl) : null,
          h('div', { className: 'qnc-composer-shell' },
            h('div', { className: 'qnc-composer-body' },
              h('div', { className: 'qnc-studio-composer', 'aria-busy': props.switching, inert: props.switching ? true : undefined }, composer))),
          (workspace && !isCreatorLanding) ? h('div', { className: 'qnc-starter-section' },
            h('div', { className: 'qnc-starter-grid' }, STUDIO_STARTERS.map(([icon, label, _sub, text]) => h('button', {
              key: label, type: 'button', className: 'qnc-starter-card', disabled: locked,
              onClick: () => insert(uiText(text)),
            },
              h(CreatorIcon, { name: icon, size: 14 }), uiText(label))))) : null,
          matches.length ? h('div', { className: 'qnc-studio-matches', role: 'status', 'aria-label': uiText('匹配的已保存智能体') },
            h('span', null, uiText('已有匹配智能体：')),
            h('strong', { title: matches[0].name }, matches[0].name),
            h('button', { type: 'button', className: 'qnc-studio-link', disabled: locked, onClick: () => props.onSelectAgent(matches[0], props.sessionId) }, uiText('使用'), h(CreatorIcon, { name: 'arrowRight', size: 12 }))) : null))
    }

    let configurationRequestSequence=0
    function StudioApiConfiguration({job,onUpdated,inline=false,sessionId=job.ownerSessionId,onLater}) {
      const [open,setOpen]=useState(inline), [form,setForm]=useState(null), [values,setValues]=useState({})
      const [pending,setPending]=useState(false), [error,setError]=useState(null), [clearConfirm,setClearConfirm]=useState(false), [saved,setSaved]=useState(false)
      const lifetime=useRef({alive:true,sequence:0,flight:null,scope:null})
      const scope=JSON.stringify([sessionId,job.operationId,job.configurationRequest?.runId??null]);lifetime.current.scope=scope
      const current=request=>lifetime.current.alive && lifetime.current.flight===request && lifetime.current.scope===request.scope
      const show=async()=>{
        if(lifetime.current.flight?.scope===scope)return
        const request={scope,number:++lifetime.current.sequence};lifetime.current.flight=request
        setOpen(true);setPending(true);setError(null);setValues({});setForm(null);setClearConfirm(false);setSaved(false)
        try {
          const result=await api(`/creator/component-configuration?id=${encodeURIComponent(job.operationId)}${sessionId?'&sessionId='+encodeURIComponent(sessionId):''}`)
          if(!current(request))return
          if(result.id && result.id!==job.operationId || result.ownerSessionId && result.ownerSessionId!==sessionId || job.configurationRequest && result.sourceOwnerSessionId && result.sourceOwnerSessionId!==job.configurationRequest.sourceOwnerSessionId)throw new Error('Configuration scope changed')
          setForm(result)
        } catch {if(current(request))setError(uiText('无法读取配置项，请稍后重试。'))}
        finally {if(current(request)){lifetime.current.flight=null;setPending(false)}}
      }
      const close=()=>{lifetime.current.flight=null;setValues({});setForm(null);setError(null);setClearConfirm(false);setOpen(false);onLater?.()}
      useEffect(()=>{
        lifetime.current.alive=true;lifetime.current.flight=null;setValues({});setForm(null);setError(null);setSaved(false);setOpen(inline)
        if(inline)show()
        return ()=>{lifetime.current.alive=false;lifetime.current.flight=null}
      },[scope,inline])
      const save=async(clear=false)=>{
        if(!form||lifetime.current.flight)return
        const request={scope,number:++lifetime.current.sequence};lifetime.current.flight=request
        setPending(true);setError(null)
        const requestId=`configuration-${Date.now()}-${++configurationRequestSequence}`
        const payload={id:job.operationId,digest:form.digest,values:clear?{}:values,clear,resume:!clear&&job.status==='requires-configuration',...(sessionId?{sessionId}:{}),requestId}
        setValues({})
        try {
          const result=await post('/creator/component-configuration',payload)
          if(!current(request))return
          const continuation=result.continuation
          if((inline || job.configurationRequest) && (!continuation || continuation.requestId!==requestId || continuation.jobId!==job.operationId || continuation.ownerSessionId!==sessionId || job.configurationRequest && (continuation.runId!==job.configurationRequest.runId || continuation.experimentId!==job.configurationRequest.experimentId || continuation.versionId!==job.configurationRequest.versionId)))throw new Error('Configuration receipt does not match this task')
          setForm(result.configuration);setClearConfirm(false);setSaved(!clear)
          if(!clear){setForm(null);setOpen(inline)}
          try {await onUpdated?.(result)} catch {if(current(request)){setOpen(true);setError(clear?uiText('配置已清除，准备状态暂未刷新；请检查组件准备记录。'):uiText('配置已保存，准备状态暂未刷新；请检查组件准备记录。'))}}
        } catch (error) {if(current(request))setError(error?.code==='CONFIGURATION_HOST_CLOSED'?(error.configurationCleared?uiText('组件/API 配置已清除，任务未继续。请重新打开配置卡核对。'):error.configurationSaved===true?error.preparationMayHaveStarted?uiText('组件/API 配置已保存；组件准备可能已开始，请核对准备记录，勿重复操作。'):uiText('组件/API 配置已保存，任务未继续。请重新打开配置卡核对。'):uiText('配置结果需核对，请勿重复提交。请重新打开组件/API 配置卡。')):clear?uiText('清除未完成，请重新打开配置卡核对。密钥不会回显。'):uiText('配置未完成，请重新填写或打开配置卡。密钥不会回显。'))}
        finally {if(current(request)){lifetime.current.flight=null;setPending(false)}}
      }
      const fields=form?.fields?.filter(field=>!inline || !field.configured) || []
      const ready=form?.writable && !form.requiresReset && form.fields.every(field=>!field.required || field.configured || values[field.name]?.trim())
      return h('div',{className:'qnc-api-configuration'+(inline?' qnc-api-inline':''),'aria-label':inline?uiText('组件待配置'):undefined},
        !inline?h('button',{onClick:show,disabled:pending,'aria-expanded':open},uiText('组件设置')):null,
        open?h('form',{className:'qnc-api-form',autoComplete:'off',onSubmit:event=>{event.preventDefault();save()}},
          h('strong',null,saved?job.configurationRequest?uiText('配置已保存 · 可继续任务'):uiText('配置已保存 · 正在继续准备'):inline?uiText('组件待配置'):uiText('配置组件')),h('small',null,job.entryId),
          error?h('p',{role:'alert'},error):null,
          pending&&!form?h('small',{role:'status'},uiText('正在读取配置项…')):null,
          form?.requiresReset?h('small',{role:'alert'},uiText('现有配置记录格式不兼容，请明确清除后重新填写。')):null,
          fields.map(field=>h('label',{key:field.name},h('span',null,field.name,field.required?' *':uiText('（可选）')),
            h('input',{type:'password',value:values[field.name]??'',disabled:pending||!form.writable||form.requiresReset,autoComplete:'new-password',spellCheck:false,
              placeholder:field.configured?uiText('已配置 · 留空保留'):uiText(field.name==='DICOM_MCP_CONFIG_PATH'?'填写本地 YAML 文件的绝对路径':'填写此服务的配置值'),'aria-label':field.name,
              onChange:event=>setValues(value=>({...value,[field.name]:event.target.value}))}))),
          !saved?h('small',null,form&&!form.writable?uiText('当前运行时未提供可写的凭据存储。'):uiText('保存在 DSH 本地凭据中，不发送到对话。填写密钥不代表批准付费调用。')):null,
          h('div',{className:'qnc-studio-actions'},
            h('button',{type:'button',disabled:pending,onClick:close},inline?uiText('稍后配置'):uiText('取消')),
            !form&&!pending&&!saved?h('button',{type:'button',onClick:show},uiText('重新读取')):null,
            form?.requiresReset || !inline&&form?.fields.some(field=>field.configured)?h('button',{type:'button',disabled:pending,onClick:()=>clearConfirm?save(true):setClearConfirm(true)},clearConfirm?uiText('确认清除'):form.requiresReset?uiText('清除旧配置'):uiText('清除配置')):null,
            !saved?h('button',{type:'submit',className:'qnc-studio-primary',disabled:pending||!ready},pending?uiText('处理中…'):inline?uiText('配置并继续'):job.status==='requires-configuration'?uiText('保存并继续准备'):uiText('保存配置')):null)):null)
    }

    function StudioTaskAuthorization({request,sessionId,csrfToken,onDecided}) {
      const [calls,setCalls]=useState(String(request.maxCalls||20)), [minutes,setMinutes]=useState(String((request.durationMs||600000)/60000))
      const [pending,setPending]=useState(false), [error,setError]=useState(null)
      const lifetime=useRef({alive:true,flight:null,scope:null})
      const scope=JSON.stringify([sessionId,request.requestId]);lifetime.current.scope=scope;lifetime.current.blocked=!!request.requiresReconciliation
      useEffect(()=>{lifetime.current.alive=true;lifetime.current.flight=null;setCalls(String(request.maxCalls||20));setMinutes(String((request.durationMs||600000)/60000));setPending(false);setError(null);return()=>{lifetime.current.alive=false;lifetime.current.flight=null}},[scope])
      const decide=async decision=>{
        if(lifetime.current.flight || request.ownerSessionId!==sessionId)return
        if(decision==='approve' && lifetime.current.blocked){setError(uiText('需核对上一操作结果，再继续。'));return}
        const maxCalls=Number(calls),durationMs=Number(minutes)*60000
        if(decision==='approve' && !request.persistentStartup && (!Number.isSafeInteger(maxCalls)||maxCalls<1||maxCalls>1000||!Number.isSafeInteger(durationMs)||durationMs<1000||durationMs>3600000)){setError(uiText('请设置 1–1000 次调用，以及 1 秒至 60 分钟的有效期。'));return}
        const token={scope};lifetime.current.flight=token;setPending(true);setError(null)
        const current=()=>lifetime.current.alive&&lifetime.current.flight===token&&lifetime.current.scope===scope
        try {
          const result=await post('/creator/authorization',{sessionId,requestId:request.requestId,decision,...(decision==='approve'&&!request.persistentStartup?{maxCalls,durationMs}:{})},undefined,csrfToken)
          if(!current())return
          if(decision==='approve' && lifetime.current.blocked){setError(uiText('需核对上一操作结果，再继续。'));return}
          const continuation=result.continuation
          if(!continuation || continuation.requestId!==request.requestId || continuation.ownerSessionId!==sessionId || continuation.experimentId!==request.experimentId || continuation.versionId!==request.versionId || continuation.status!==(decision==='approve'?'authorized':'rejected') || continuation.action!==request.action || decision==='approve'&&!['run_task','evaluate','install','native_task'].includes(continuation.action))throw new Error('Authorization receipt changed')
          await onDecided?.(result)
        } catch {if(current())setError(uiText('确认未完成，请重试。未确认前不会继续收费服务。'))}
        finally {if(current()){lifetime.current.flight=null;setPending(false)}}
      }
      return h('section',{className:'qnc-task-authorization','aria-label':uiText('确认任务服务')},
        h('strong',null,request.persistentStartup?uiText('启用会随 Host 启动的服务'):uiText('此任务需要外部服务')),h('span',{title:(request.services||[]).map(service=>service.label).join('、')},(request.services||[]).map(service=>service.label).join('、')),
        h('small',null,request.unknownCost?uiText('费用未知 · 未设置金额上限'):uiText('按服务计费 · 未设置金额上限')),
        (request.services||[]).some(service=>service.id.startsWith('declared-service:'))?h('small',{role:'note'},uiText('旧版未绑定具体收费工具，本次确认覆盖工具派发；建议补充绑定。')):null,
        (request.services||[]).some(service=>service.id.startsWith('custom-service:')||service.id.startsWith('declared-service:'))?h('small',null,uiText('次数按工具派发计，工具内部请求不逐笔计数。')):null,
        request.persistentStartup?h('small',{role:'note'},uiText('直接声明的 MCP 会随预设/Host 启动；后续连接不受本次确认的次数或期限约束。建议改用按需组件绑定。')):h('div',{className:'qnc-authorization-limits'},
          h('label',null,uiText('最多调用'),h('input',{type:'number',min:1,max:1000,step:1,value:calls,disabled:pending,'aria-label':uiText('最多外部服务调用次数'),onChange:event=>setCalls(event.target.value)}),uiText('次')),
          h('label',null,uiText('有效期'),h('input',{type:'number',min:1/60,max:60,step:'any',value:minutes,disabled:pending,'aria-label':uiText('服务授权有效分钟数'),onChange:event=>setMinutes(event.target.value)}),uiText('分钟'))),
        !request.persistentStartup?h('small',null,uiText('仅限本任务所列服务，模型调用费用另计。')):null,request.requiresReconciliation?h('p',{role:'status'},uiText('需核对上一操作结果，再继续。')):null,error?h('p',{role:'alert'},error):null,
        h('div',{className:'qnc-studio-actions'},h('button',{disabled:pending,onClick:()=>decide('reject')},request.persistentStartup?uiText('暂不安装'):uiText('暂不使用')),h('button',{className:'qnc-studio-primary',disabled:pending||!!request.requiresReconciliation,onClick:()=>decide('approve')},pending?uiText('处理中…'):request.requiresReconciliation?uiText('核对后继续'):request.persistentStartup?uiText('允许持久启用'):uiText('允许并继续'))))
    }

    function StudioComponentJobs({rows, busyId, onAction, onBind, sessionId, onConfigured}) {
      const labels = {queued:uiText('排队中'),preflight:uiText('检查安装计划'),resolving:uiText('解析组件来源'),downloading:uiText('下载组件文件'),installing:uiText('安装依赖'),verifying:uiText('核验安装结果'),binding:uiText('核对组件绑定'),finished:uiText('准备结束'),recovered:uiText('已恢复'),interrupted:uiText('准备中断'),cancelling:uiText('正在取消'),'cancelled-checking':uiText('已请求取消')}
      return h('section', {className:'qnc-component-jobs', 'aria-label':uiText('组件准备')}, rows.map(job => {
        const binding = job.status==='completed' && (job.result?.mcpBinding || job.result?.cliBinding || job.result?.skillBinding)
        const cliLauncher = job.status==='completed' && job.result?.cliSnapshot?.launcherPath
        const canManage=!!sessionId&&job.ownerSessionId===sessionId&&(!job.sourceOwnerSessionId||job.sourceOwnerSessionId===sessionId)
        const preflightFailed=job.status==='failed'&&job.result?.stage==='preflight'&&job.result.operationPerformed===false
        const diagnostic=job.result?.bindingError?.message||job.error
        const mcpTools=job.status==='select-mcp-tool'?job.result?.adapter?.mcpEntryAlternatives:[]
        return h('article', {key:job.operationId,className:'qnc-component-job'},
          h('div',null,h('strong',null,job.entryId?.split('/').at(-1) || uiText('组件')),h('span',{role:'status'},binding?uiText('已准备 · 待接入'):cliLauncher?uiText('命令已安装'):({'requires-configuration':uiText('需配置'),'select-mcp-tool':uiText('请选择 MCP 工具'),'requires-native-adapter':uiText('不支持当前接入'),'binding-failed':uiText('绑定待处理'),failed:preflightFailed?uiText('预检失败 · 未安装'):uiText('准备失败'),'outcome-unknown':uiText('状态待核对')})[job.status] || labels[job.phase] || job.status),
            h('small',null,(uiText("已用 ") + (Math.round((job.elapsedMs || 0)/1000)) + uiText(" 秒")))),
          h('div',{className:'qnc-studio-actions'},
            binding && canManage ? h('button',{onClick:()=>onBind(job)},uiText('接入当前智能体')) : null,
            (job.result?.adapter?.configurable || job.result?.mcpSnapshot?.credentials) && job.ownerSessionId===sessionId ? h(StudioApiConfiguration,{key:job.operationId,job,sessionId,onUpdated:onConfigured?result=>onConfigured(job,result):()=>onAction(job,'status')}) : null,
            canManage && job.status === 'running' ? h('button',{disabled:busyId===job.operationId,onClick:()=>onAction(job,'cancel')},uiText('取消')) : null,
            canManage && ['outcome-unknown','binding-failed','failed'].includes(job.status) ? h('button',{disabled:busyId===job.operationId,onClick:()=>onAction(job,'recover')},uiText('检查并恢复')) : null,
            job.retryAllowed && canManage ? h('button',{disabled:busyId===job.operationId,onClick:()=>onAction(job,'retry')},uiText('继续准备')) : null,
            h('details',null,h('summary',null,uiText('详情')),cliLauncher ? h('pre',null,cliLauncher) : null,h('pre',null,mcpTools?.length?mcpTools.join('\n'):diagnostic || job.log || JSON.stringify(job.result?.required || job.result?.data?.requiredArgs || uiText('暂无日志'))),
              diagnostic&&job.log ? h('details',null,h('summary',null,uiText('运行日志')),h('pre',null,job.log)) : null,
              job.recovery ? h('small',null,job.recovery==='accepted-snapshot-changed'?uiText('原准备文件已变化，未重新接受'):job.recovery==='incomplete'?uiText('安装尚未完成，可继续准备'):job.recovery==='receipt-verified'?uiText('已核对原生回执'):uiText('仍有运行进程或状态尚待确认')) : null)))
      }))
    }

    function StudioSaveAgentDrawer({ sessionId, csrfToken, onClose, onSaved }) {
      const [phase, setPhase] = useState('loading')
      const [errorMsg, setErrorMsg] = useState(null)
      const [name, setName] = useState('')
      const [description, setDescription] = useState('')
      const [instructions, setInstructions] = useState('')
      const [tools, setTools] = useState([])
      const [components, setComponents] = useState([])
      const [jobId, setJobId] = useState(null)
      const [savedAgent, setSavedAgent] = useState(null)
      const [retrySeq, setRetrySeq] = useState(0)
      const alive = useRef(true)
      const activeSaveController = useRef(null)
      useEffect(() => {
        alive.current = true
        return () => { alive.current = false; activeSaveController.current?.abort() }
      }, [])
      useEffect(() => {
        if (!sessionId) return
        const controller = new AbortController()
        setPhase('loading'); setErrorMsg(null); setSavedAgent(null)
        post('/creator/distill-preview', { sessionId }, () => !controller.signal.aborted, csrfToken)
          .then(res => {
            if (!alive.current || controller.signal.aborted) return
            setName(res?.name || '')
            setDescription(res?.description || '')
            setInstructions(res?.instructions || '')
            setTools(Array.isArray(res?.tools) ? res.tools : [])
            setComponents(Array.isArray(res?.components) ? res.components : [])
            setPhase('preview')
          })
          .catch(failure => {
            if (!alive.current || controller.signal.aborted) return
            setErrorMsg(errorText(failure))
            setPhase('error')
          })
        return () => controller.abort()
      }, [sessionId, retrySeq])
      const toggleTool = id => setTools(list => list.map(t => t.id === id ? { ...t, selected: !t.selected } : t))
      const toggleComponent = entryId => setComponents(list => list.map(c => (c.entryId === entryId && !c.needsConfig) ? { ...c, selected: !c.selected } : c))
      const handleSave = async () => {
        if (phase === 'saving' || !sessionId || !name.trim() || !instructions.trim()) return
        const nextJobId = `distill-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
        const controller = new AbortController()
        activeSaveController.current = controller
        setJobId(nextJobId); setErrorMsg(null); setPhase('saving')
        try {
          const res = await post('/creator/distill-save', {
            sessionId,
            jobId: nextJobId,
            name: name.trim(),
            description: description.trim(),
            instructions: instructions.trim(),
            selectedTools: tools.filter(t => t.selected).map(t => t.id),
            selectedComponents: components.filter(c => c.selected && !c.needsConfig).map(c => ({ entryId: c.entryId, operationId: c.operationId })),
          }, () => !controller.signal.aborted, csrfToken)
          if (!alive.current || controller.signal.aborted) return
          if (!res?.ok || !res.agent) throw new Error(uiText('保存未返回确认结果，请重试。'))
          setSavedAgent(res.agent)
          setPhase('saved')
          onSaved?.(res.agent)
        } catch (failure) {
          if (!alive.current || controller.signal.aborted) return
          setErrorMsg(errorText(failure))
          setPhase('preview')
        } finally {
          if (activeSaveController.current === controller) activeSaveController.current = null
        }
      }
      const handleCancelSave = async () => {
        const curJobId = jobId
        activeSaveController.current?.abort()
        if (curJobId) {
          await post('/creator/distill-save/cancel', { jobId: curJobId }, undefined, csrfToken).catch(() => {})
        }
        if (alive.current) { setJobId(null); setPhase('preview') }
      }
      return h('div', { className: 'qnc-studio-detail', role: 'dialog', 'aria-label': uiText('保存智能体') },
        h('div', { className: 'qnc-detail-head' },
          h('h2', null, uiText('保存智能体')),
          h('button', { type: 'button', 'aria-label': uiText('关闭保存抽屉'), onClick: onClose }, h(CreatorIcon, { name: 'close', size: 16 }))),
        phase === 'loading' ? h('div', { className: 'qnc-studio-connecting', role: 'status', style: { padding: '42px 0' } }, h('span', { className: 'qnc-spinner' }), uiText('正在提炼当前会话做法与工具…')) : null,
        phase === 'error' ? h('div', { className: 'qnc-creator-alert', role: 'alert', style: { margin: 0 } }, errorMsg || uiText('提炼失败'), ' ', h('button', { type: 'button', onClick: () => setRetrySeq(x => x + 1) }, uiText('重试'))) : null,
        phase === 'saved' ? h('div', { className: 'qnc-save-success', role: 'status' },
          h('div', { className: 'qnc-save-success-badge', 'aria-hidden': true }, h(CreatorIcon, { name: 'spark', size: 18 })),
          h('strong', null, uiText('✓ 已保存到「我的智能体」')),
          h('small', null, `${savedAgent?.name || name} · ${savedAgent?.version || 'v1'}`),
          h('div', { className: 'qnc-studio-actions', style: { marginTop: 10 } },
            h('button', { type: 'button', className: 'qnc-studio-primary', onClick: onClose }, uiText('完成')))) : null,
        (phase === 'preview' || phase === 'saving') ? h(React.Fragment, null,
          errorMsg ? h('div', { className: 'qnc-creator-alert', role: 'alert', style: { margin: '0 0 12px' } }, errorMsg) : null,
          h('label', { className: 'qnc-save-field' },
            h('span', null, uiText('智能体名称')),
            h('input', { type: 'text', value: name, maxLength: 160, disabled: phase === 'saving', onChange: e => setName(e.target.value) })),
          h('label', { className: 'qnc-save-field' },
            h('span', null, uiText('核心做法')),
            h('textarea', { rows: 6, value: instructions, maxLength: 24000, disabled: phase === 'saving', placeholder: uiText('提炼后的通用做法与输出规范…'), onChange: e => setInstructions(e.target.value) })),
          (tools.length || components.length) ? h('div', { className: 'qnc-save-field' },
            h('span', null, uiText('工具与组件')),
            h('div', { className: 'qnc-save-chips' },
              tools.map(t => h('button', {
                key: t.id, type: 'button', className: 'qnc-save-chip',
                'data-selected': t.selected ? '1' : undefined,
                disabled: phase === 'saving',
                onClick: () => toggleTool(t.id),
              }, t.selected ? '✓ ' : '+ ', uiText(t.label))),
              components.map(c => h('button', {
                key: c.entryId, type: 'button', className: 'qnc-save-chip',
                'data-selected': c.selected && !c.needsConfig ? '1' : undefined,
                disabled: phase === 'saving' || c.needsConfig,
                title: c.entryId,
                onClick: () => toggleComponent(c.entryId),
              }, c.needsConfig ? `${c.name} (${uiText('需配置')})` : `${c.selected ? '✓ ' : '+ '}${c.name}`)))) : null,
          h('div', { className: 'qnc-studio-actions', style: { marginTop: 18 } },
            phase === 'saving'
              ? h(React.Fragment, null,
                h('button', { type: 'button', className: 'qnc-btn-outline', onClick: handleCancelSave }, uiText('取消保存')),
                h('button', { type: 'button', className: 'qnc-studio-primary', disabled: true }, uiText('正在保存到「我的智能体」…')))
              : h(React.Fragment, null,
                h('button', { type: 'button', className: 'qnc-btn-outline', onClick: onClose }, uiText('取消')),
                h(SaveAgentButton, { key:sessionId, className:'qnc-studio-primary', disabled:!name.trim() || !instructions.trim(), requiresInstall:true, onSave:handleSave })))) : null)
    }

    function AgentsTab(props) {
      const { route, onRoute, SessionProvider, renderSlot, creatorOpen, agentOpen, creatorRelease, creatorSwitch } = props
      const native = props.useCreatorNative(value => value)
      const [data, setData] = useState(null), [apiError, setApiError] = useState(null), [error, setError] = useState(null)
      const [reload, setReload] = useState(0), [busy, setBusy] = useState(false), [saveDrawerOpen, setSaveDrawerOpen] = useState(false), [connections, setConnections] = useState({})
      const [selectedId, setSelectedId] = useState(null), [detail, setDetail] = useState(null), [detailError, setDetailError] = useState(null)
      const [detailReload,setDetailReload]=useState(0)
      const [records, setRecords] = useState(false), [agentDetail, setAgentDetail] = useState(null), [detailBeforeRecords, setDetailBeforeRecords] = useState(null), [query, setQuery] = useState(''), [filter, setFilter] = useState('all'), [libMenuOpen, setLibMenuOpen] = useState(false), [draftsOpen, setDraftsOpen] = useState(false)
      const [renamingAgent, setRenamingAgent] = useState(false), [renameValue, setRenameValue] = useState(''), [removingAgent, setRemovingAgent] = useState(false), [agentActionBusy, setAgentActionBusy] = useState(null), [agentActionError, setAgentActionError] = useState(null), [hidingDraftId, setHidingDraftId] = useState(null)
      const agentDetailTitle=useRef(null),agentDetailOpener=useRef(null),libMenuWrapRef=useRef(null)
      useEffect(()=>{if(agentDetail)agentDetailTitle.current?.focus?.()},[agentDetail])
      useEffect(()=>{setRenamingAgent(false);setRenameValue(agentDetail?.name||'');setRemovingAgent(false);setAgentActionError(null)},[agentDetail?.id])
      useEffect(()=>{
        if(!libMenuOpen)return
        const onDown=event=>{if(libMenuWrapRef.current&&!libMenuWrapRef.current.contains(event.target))setLibMenuOpen(false)}
        document.addEventListener('mousedown',onDown)
        return()=>document.removeEventListener('mousedown',onDown)
      },[libMenuOpen])
      const closeAgentDetail=()=>{if(!agentDetail)return;setAgentDetail(null);setRenamingAgent(false);setRemovingAgent(false);setAgentActionError(null);if(agentDetailOpener.current?.isConnected)agentDetailOpener.current.focus()}
      const [favorites, setFavorites] = useState([]), [history, setHistory] = useState([]), [seed, setSeed] = useState(null)
      const [sessionStates, setSessionStates] = useState({})
      const [saving, setSaving] = useState(null)
      const [startupJob, setStartupJob] = useState(null)
      const [saveNotice,setSaveNotice] = useState(null)
      const saveFlight=useRef(null),resolvedSaves=useRef(new Set()),summaryRequest=useRef(0),saveView=useRef(null)
      const [librarySaving,setLibrarySaving]=useState(null),[librarySaveNotice,setLibrarySaveNotice]=useState(null)
      const librarySaveFlight=useRef(null),libraryRecordRef=useRef(null)
      const [libraryApproval,setLibraryApproval]=useState(null)
      const [drawerTab,setDrawerTab] = useState('versions')
      const [railOpen,setRailOpen] = useState(() => {
        try {
          const saved = localStorage.getItem('qingnang.studio.rail.v1')
          if (saved === '0') return false
          if (saved === '1') return true
        } catch {}
        return typeof window === 'undefined' ? true : window.innerWidth >= 900
      })
      const toggleRail = next => {
        setRailOpen(prev => {
          const val = typeof next === 'boolean' ? next : !prev
          try { localStorage.setItem('qingnang.studio.rail.v1', val ? '1' : '0') } catch {}
          return val
        })
      }
      const [componentBusy,setComponentBusy] = useState(null), [jobChecks,setJobChecks] = useState({})
      const [configurationDismissed,setConfigurationDismissed] = useState({}), [configurationContinuations,setConfigurationContinuations] = useState({}), [authorizationDecisions,setAuthorizationDecisions] = useState({})
      const continuationFlight=useRef(new Set()), connectedRef=useRef(null), authorizationBlocks=useRef(new Set()), continuationManualOnly=useRef(new Set())
      const [loadedPrefix, setLoadedPrefix] = useState(null)
      const [historyError, setHistoryError] = useState(null)
      const recordsScopeRef=useRef(null),componentFlight=useRef(null)
      const alive = useRef(false), retained = useRef(new Map()), retiredReferences = useRef(new Set()), pending = useRef(null), attempted = useRef(new Set()), explicitRestore = useRef(null), sequence = useRef(0), handledRequest = useRef(null)
      const sessionStatesRef = useRef({}), recordsButton = useRef(null), convHostRef = useRef(null)
      const routeRef = useRef(route)
      routeRef.current = route
      const preferences = useRef({ history: [], favorites: [], active: null })
      const agents = data?.agents || []
      const sessionKey = route.sessionKey || (route.view === 'agent' ? `agent:${route.agent?.presetId}` : 'workbench')
      const target = workbenchTarget(route.view, route.agent)
      const connection = connections[sessionKey]
      const connected = native.available && connection?.generation === native.generation ? connection : null
      connectedRef.current=connected
      const visible = ['home', 'agents'].includes(route.tab)
      const library = route.view === 'library', legacy = route.view === 'legacy'
      const currentSessionId=connected?.target.presetId===target.presetId ? connected.reference.sessionId : null
      useEffect(() => {
        const el = convHostRef.current
        if (!el || typeof MutationObserver !== 'function') return
        const run = () => filterQingnangTriggerMenus(el)
        run()
        const obs = new MutationObserver(run)
        obs.observe(el, { childList: true, subtree: true })
        return () => obs.disconnect()
      }, [currentSessionId, library, legacy])
      const recordsContextKey=JSON.stringify([data?.workspaceRoot??null,native.generation,library?'library':currentSessionId,library?'library':target.kind,library?null:target.presetId])
      const saveProfileKey=JSON.stringify([data?.workspaceRoot??null,native.generation])
      const recordScope=studioRecordsScope(data,{library,selectedId,sessionId:currentSessionId,presetId:target.presetId,kind:target.kind})
      const recordSelectionId=recordScope.selectedId,recordSummary=recordScope.data.experiments.find(item=>item.id===recordSelectionId)
      const sameRecordsContext=recordsScopeRef.current?.key===recordsContextKey,recordPanelVisible=records&&sameRecordsContext
      recordsScopeRef.current={key:recordsContextKey,profileKey:saveProfileKey,selectedId:recordSelectionId,records:recordPanelVisible,sessionId:currentSessionId,agents}
      const recordDetail=detail?.scopeKey===recordsContextKey && detail.id===recordSelectionId && detail.value.ownerSessionId===recordSummary?.ownerSessionId ? detail.value : null
      libraryRecordRef.current=library || (target.kind==='creator' && currentSessionId && recordDetail?.ownerSessionId===currentSessionId) ? recordDetail : null
      const recordDetailError=detailError?.scopeKey===recordsContextKey && detailError.id===recordSelectionId ? detailError.message : null
      useEffect(()=>{setSelectedId(null);setDetail(null);setDetailError(null);setRecords(false);setDetailBeforeRecords(null);setSaveDrawerOpen(false);setLibMenuOpen(false);setDrawerTab('versions');setSaveNotice(null);setLibrarySaveNotice(null);componentFlight.current=null;setComponentBusy(null)},[recordsContextKey])
      useEffect(() => {setDrawerTab('versions');setSaveDrawerOpen(false)}, [sessionKey,route.view])
      const storagePrefix = data?.workspaceRoot ? `qingnang.studio.v1:${JSON.stringify([window.location.origin, data.workspaceRoot])}` : null
      const commonMissing = [...native.missing]
      if (typeof SessionProvider !== 'function') commonMissing.push('SessionProvider')
      if (typeof renderSlot !== 'function') commonMissing.push('renderSlot')
      if (data && !data.workspaceRoot) commonMissing.push('workspaceRoot')
      const creatorMissing = data && (data.creatorPresetId !== CREATOR_PRESET_ID || !data.capabilities?.available) ? (data.capabilities?.missing?.length ? data.capabilities.missing : [uiText('医学创造运行能力')]) : []
      const missing = [...commonMissing, ...(target.kind === 'creator' ? creatorMissing : [])]
      const canOpen = !!data && native.available && !missing.length
      const closeRecords = () => { setRecords(false); setDetailBeforeRecords(null); recordsButton.current?.focus() }
      const openDrawer = (tab = 'versions') => { setSaveDrawerOpen(false); setDrawerTab(tab); setRecords(true) }
      const toggleDrawer = () => { setSaveDrawerOpen(false); setRecords(prev => !prev) }
      useEffect(() => { alive.current = true; return () => { alive.current = false; pending.current?.abort(); for (const item of retained.current.values()) creatorRelease(item.reference); retained.current.clear(); for (const reference of retiredReferences.current) creatorRelease(reference); retiredReferences.current.clear() } }, [creatorRelease])
      useEffect(() => {
        // The previous native Provider may render until this state commits.
        const connectedReferences = new Set(Object.values(connections).map(item => item.reference))
        if (libraryApproval) connectedReferences.add(libraryApproval.reference)
        for (const reference of retiredReferences.current) if (!connectedReferences.has(reference)) {
          retiredReferences.current.delete(reference); creatorRelease(reference)
        }
      }, [connections, libraryApproval, creatorRelease])
      useEffect(() => {
        const controller = new AbortController(); let reading = false
        let hasSnapshot = Boolean(data), retryingTimeout = false
        const refresh = async () => { if (reading || controller.signal.aborted) return; reading = true;const request=++summaryRequest.current
          try { const result = await api('/creator', { signal: controller.signal, headers:{'x-qingnang-poll':'1'} }); if (controller.signal.aborted) return
            if(request!==summaryRequest.current)return
            hasSnapshot = true
            retryingTimeout = false
            setData(result); setApiError(null)
          } catch (failure) {
            if (controller.signal.aborted || request!==summaryRequest.current) return
            // Keep the last good snapshot for one automatic retry. Initial load,
            // persistent timeouts and every other failure remain visible.
            if (failure?.name==='TimeoutError' && hasSnapshot && !retryingTimeout) {
              retryingTimeout = true
              return
            }
            setApiError(failure?.name==='TimeoutError' ? uiText('状态更新超时，任务可能仍在运行，正在重试') : errorText(failure))
          } finally { reading = false }
        }
        // Poll once per visible workbench. Do not start a new read while the
        // previous one is still running; refresh immediately on foregrounding.
        let timer
        const schedule = async () => {
          clearTimeout(timer)
          if (document.hidden || reading || controller.signal.aborted) return
          await refresh()
          if (!controller.signal.aborted && !document.hidden) {
            const active = Object.values(sessionStatesRef.current || {}).some(s=>s?.running)
            timer = setTimeout(schedule, active ? 3000 : 10000)
          }
        }
        schedule()
        document.addEventListener('visibilitychange', schedule)
        return () => { controller.abort(); clearTimeout(timer); document.removeEventListener('visibilitychange', schedule) }
      }, [reload])
      useEffect(() => {
        if (!storagePrefix) return
        try {
          const hiddenSet=new Set(data?.hiddenSessionIds||[])
          const saved=JSON.parse(localStorage.getItem(storagePrefix)||'null')
          const nextHistory=Array.isArray(saved?.history)?saved.history.filter(x=>typeof x?.sessionId==='string'&&typeof x?.presetId==='string'&&!hiddenSet.has(x.sessionId)).slice(0,20):[]
          const nextFavorites=Array.isArray(saved?.favorites)?saved.favorites.filter(x=>typeof x==='string'):[]
          const candidate=saved?.active, child=native.sessionRows?.some(row=>row.sessionId===candidate?.sessionId&&row.origin==='subagent')
          const active=candidate&&typeof candidate.key==='string'&&candidate.key&&typeof candidate.sessionId==='string'&&candidate.sessionId&&!hiddenSet.has(candidate.sessionId)&&typeof candidate.presetId==='string'&&!child&&(candidate.kind==='standard'&&candidate.presetId===STANDARD_PRESET_ID&&data.standardPresetId===STANDARD_PRESET_ID||candidate.kind==='creator'&&candidate.presetId===CREATOR_PRESET_ID||candidate.kind==='agent'&&agents.some(agent=>agent.presetId===candidate.presetId))?candidate:null
          if (active?.kind === 'standard') active.key = 'history:' + active.sessionId
          preferences.current={history:nextHistory,favorites:nextFavorites,active}
          setHistory(nextHistory);setFavorites(nextFavorites)
          if(active&&routeRef.current.tab==='home'&&routeRef.current.view==='workbench'&&!routeRef.current.sessionKey){
            const agent=active.kind==='agent'?{presetId:active.presetId,name:active.name,kind:'agent'}:undefined
            onRoute({tab:'home',view:agent?'agent':active.kind==='standard'?'standard':'workbench',agent,sessionKey:active.key})
          }
        } catch { preferences.current={history:[],favorites:[],active:null};setHistory([]);setFavorites([]) }
        setLoadedPrefix(storagePrefix)
      }, [storagePrefix])
      preferences.current = { ...preferences.current, history, favorites }
      const savePreferences = (nextHistory, nextFavorites = preferences.current.favorites, active = preferences.current.active) => {
        preferences.current = { history: nextHistory, favorites: nextFavorites, active }
        setHistory(nextHistory); setFavorites(nextFavorites)
        if (storagePrefix) try { localStorage.setItem(storagePrefix, JSON.stringify({ history: nextHistory.slice(0,20), favorites: nextFavorites, active })) } catch { /* Native sessions still persist at the Host. */ }
      }
      useEffect(()=>{
        if(!visible||library||legacy||!connected||loadedPrefix!==storagePrefix||connected.target.presetId!==target.presetId)return
        const active={key:sessionKey,sessionId:connected.reference.sessionId,presetId:connected.target.presetId,name:connected.target.name,kind:connected.target.kind,view:route.view}
        if(JSON.stringify(active)!==JSON.stringify(preferences.current.active))savePreferences(preferences.current.history,preferences.current.favorites,active)
      },[visible,library,legacy,connected,sessionKey,route.view,storagePrefix,loadedPrefix])
      const remember = async (record,{signal}={}) => {
        const originRoute=routeRef.current,profile=saveProfileKey
        const sameProfile=()=>alive.current&&recordsScopeRef.current?.profileKey===profile
        savePreferences([record, ...preferences.current.history.filter(x => x.sessionId !== record.sessionId)])
        try {
          await post('/creator/conversations', record)
          if (sameProfile()) setData(current => ({ ...current, conversations: [record, ...(current?.conversations || []).filter(x => x.sessionId !== record.sessionId)] }))
        } catch (failure) { if (sameProfile()&&!signal?.aborted&&routeRef.current===originRoute) setError((uiText("对话仍由 DSH 保存，但插件索引未保存：") + (errorText(failure)) + "")) }
      }
      useEffect(() => {
        if (!recordSelectionId || !recordSummary || !recordPanelVisible) return
        const controller = new AbortController();let active=true;setDetailError(null)
        const scopeKey=recordsContextKey,id=recordSelectionId,owner=recordSummary.ownerSessionId
        const current=()=>active&&!controller.signal.aborted&&recordsScopeRef.current?.records&&recordsScopeRef.current.key===scopeKey&&recordsScopeRef.current.selectedId===id
        api(`/creator/experiment?id=${encodeURIComponent(id)}`, { signal: controller.signal }).then(result => {
          if(!current())return
          const value=result.experiment||result
          if(value.id!==id||value.ownerSessionId!==owner||!Array.isArray(value.versions))throw new Error(uiText('版本记录与当前选择不匹配，请重试。'))
          setDetail({scopeKey,id,value})
        }).catch(failure=>{if(current())setDetailError({scopeKey,id,message:errorText(failure)})})
        return () => {active=false;controller.abort()}
      }, [recordsContextKey, recordSelectionId, recordSummary?.updatedAt, recordSummary?.ownerSessionId, recordPanelVisible, detailReload])
      useEffect(() => {
        if (![...retained.current.values()].some(item => item.generation !== native.generation)) return
        pending.current?.abort(); pending.current = null
        for (const item of retained.current.values()) creatorRelease(item.reference)
        retained.current.clear(); attempted.current.clear(); setConnections({}); setBusy(false); setError(uiText('Host 会话服务已更换，请重新连接。'))
      }, [native.generation, creatorRelease])
      const defaultWorkspace = data?.defaultWorkspaceRoot || data?.workspaceRoot || null
      const activeWorkspace = data?.activeWorkspaceRoot || data?.workspaceRoot || null
      const isCustomWorkspace = Boolean(data?.isCustomWorkspace || (activeWorkspace && defaultWorkspace && !sameFolder(activeWorkspace, defaultWorkspace)))
      const [workspaceBusy, setWorkspaceBusy] = useState(false)
      const [workspaceError, setWorkspaceError] = useState(null)
      const [convBusy, setConvBusy] = useState(null)
      const open = async ({ key = sessionKey, next = target, sessionId, fresh = false, cwdOverride } = {}) => {
        if (!data || commonMissing.length || (next.kind !== 'agent' && creatorMissing.length)) return
        const explicitResume = Boolean(!fresh && sessionId)
        if (fresh) { explicitRestore.current = null; sessionId = undefined }
        else if (sessionId) explicitRestore.current = { key, presetId: next.presetId, storagePrefix, sessionId }
        else {
          const restore = explicitRestore.current
          if (restore?.key === key && restore.presetId === next.presetId && restore.storagePrefix === storagePrefix) sessionId = restore.sessionId
        }
        if (!fresh && !sessionId && retained.current.has(key)) return retained.current.get(key).reference
        attempted.current.add(`${native.generation}:${storagePrefix}:${key}`)
        const controller = new AbortController(); pending.current?.abort(); pending.current = controller; setBusy(true); setError(null)
        try {
          const hiddenSet = new Set(data.hiddenSessionIds || [])
          const active = preferences.current.active
          const remembered = !fresh && (active?.key===key&&active.presetId===next.presetId&&!hiddenSet.has(active.sessionId) ? active : key!=='workbench' ? studioConversations(data.conversations||[],preferences.current.history,native.sessionRows,agents,{hiddenIds:data.hiddenSessionIds,pinnedIds:data.pinnedSessionIds,titles:data.conversationTitles}).find(x=>x.key===key&&x.presetId===next.presetId) : null)
          const opener = next.kind==='agent'?agentOpen:creatorOpen
          const sessionCwd = (typeof cwdOverride === 'string' && cwdOverride) || activeWorkspace || data.workspaceRoot
          const targetId = sessionId || remembered?.sessionId
          let openedFresh = !targetId
          let reference
          try { reference=await opener({sessionId:targetId,cwd:sessionCwd,presetId:next.presetId,signal:controller.signal}) }
          catch(failure){
            if(sessionId||!remembered||failure?.code!=='missing-session'||controller.signal.aborted)throw failure
            openedFresh = true
            reference=await opener({cwd:sessionCwd,presetId:next.presetId,signal:controller.signal})
          }
          if (!alive.current || controller.signal.aborted) { creatorRelease(reference); return }
          const resolvedCwd = openedFresh ? sessionCwd : ((data.conversations || []).find(c => c.sessionId === reference.sessionId)?.cwd || remembered?.cwd || reference.binding?.session?.getSnapshot?.()?.cwd || null)
          const previous = retained.current.get(key), item = { reference, target: next, cwd: resolvedCwd, generation: native.generation, number: ++sequence.current }
          retained.current.set(key, item); if (previous) retiredReferences.current.add(previous.reference)
          setConnections(value => ({ ...value, [key]: item }))
          await remember({ key, sessionId: reference.sessionId, presetId: next.presetId, name: next.name, kind: next.kind, ...(resolvedCwd ? { cwd: resolvedCwd } : {}), ...(explicitResume ? { unhide: true } : {}), updatedAt: new Date().toISOString() },{signal:controller.signal})
          return reference
        } catch (failure) { if (alive.current && !controller.signal.aborted) setError(errorText(failure)) }
        finally { if (pending.current === controller) { pending.current = null; if (alive.current) setBusy(false) } }
      }
      const handledHomeReset = useRef(0)
      useEffect(() => {
        if (props.homeResetSeq && handledHomeReset.current !== props.homeResetSeq) return
        if (!visible || library || legacy || !canOpen || busy || connected || loadedPrefix !== storagePrefix) return
        const token = `${native.generation}:${storagePrefix}:${sessionKey}`
        if (attempted.current.has(token)) return
        attempted.current.add(token); open()
      }, [visible, library, legacy, canOpen, busy, connected, sessionKey, storagePrefix, loadedPrefix, native.generation, props.homeResetSeq])
      const onSessionState = useCallback(value => {
        const old = sessionStatesRef.current[value.sessionId]
        if (old && Object.keys(value).every(key => value[key] === old[key])) return
        sessionStatesRef.current = { ...sessionStatesRef.current, [value.sessionId]: value }; setSessionStates(sessionStatesRef.current)
      }, [])
      const consumeSeed = useCallback(id => setSeed(current => current?.id === id ? null : current), [])
      const latchCreatorForSession = async sessionId => {
        if (!sessionId || !data?.csrfToken) return
        try { await post('/creator/workbench/enable-creator', { sessionId }, undefined, data.csrfToken) } catch {}
      }
      const enterCreatorMode = async (seedText = '', { forceNew = false, cwdOverride } = {}) => {
        if (busy) return
        const next = workbenchTarget('workbench')
        const normalizedSeed = typeof seedText === 'string' && seedText.trim() ? seedText : uiText('帮我创建一个可复用的医学智能体：')
        const canReuseBlank = !forceNew && !library && !legacy && connected?.target.kind === next.kind && sessionStatesRef.current[connected.reference.sessionId]?.blank
        setAgentDetail(null); setSaveDrawerOpen(false); setError(null)
        if (canReuseBlank && connected?.reference?.sessionId) {
          setSeed({ id: `create:${++sequence.current}`, key: sessionKey, sessionId: connected.reference.sessionId, text: normalizedSeed })
          return
        }
        const key = 'workbench'
        setSeed({ id: `create:${++sequence.current}`, key, text: normalizedSeed })
        onRoute({ tab: 'home', view: 'workbench' })
        await open({ key, next, fresh: true, cwdOverride })
      }
      const showCreator = (text = '') => enterCreatorMode(text)
      const openSaveDrawer = () => {
        if (busy || !currentSessionId) return
        setRecords(false); setAgentDetail(null); setSaveDrawerOpen(true)
      }
      const startAgent = async (item, reuseId) => {
        if (!item.presetId || busy) return
        const next = { presetId: item.presetId, name: item.name || item.presetId, kind: 'agent' }
        const key = `agent:${item.presetId}`
        if (reuseId && connected?.reference.sessionId === reuseId && sessionStatesRef.current[reuseId]?.blank) {
          const startingRoute = routeRef.current
          const sessionCwd = activeWorkspace || data.workspaceRoot
          const controller = new AbortController(); pending.current?.abort(); pending.current = controller; setBusy(true); setError(null)
          try {
            const reference = await creatorSwitch({ reference: connected.reference, presetId: next.presetId, cwd: sessionCwd, signal: controller.signal })
            if (!alive.current || controller.signal.aborted) { creatorRelease(reference); return }
            const oldTarget = retained.current.get(key)
            retained.current.delete(sessionKey); retained.current.set(key, { reference, target: next, cwd: sessionCwd, generation: native.generation, number: ++sequence.current })
            retiredReferences.current.add(connected.reference); if (oldTarget) retiredReferences.current.add(oldTarget.reference)
            setConnections(value => { const copy = { ...value }; delete copy[sessionKey]; copy[key] = retained.current.get(key); return copy })
            await remember({ key, sessionId: reference.sessionId, presetId: next.presetId, name: next.name, kind: 'agent', ...(sessionCwd ? { cwd: sessionCwd } : {}), updatedAt: new Date().toISOString() },{signal:controller.signal})
            if (!alive.current || controller.signal.aborted || pending.current!==controller || routeRef.current!==startingRoute) return
            setAgentDetail(null); onRoute({ tab: 'home', view: 'agent', agent: next, sessionKey: key })
          } catch (failure) { if (alive.current && !controller.signal.aborted) setError(errorText(failure)) }
          finally { if (pending.current === controller) { pending.current = null; if (alive.current) setBusy(false) } }
          return
        }
        setAgentDetail(null); onRoute({ tab: 'home', view: 'agent', agent: next, sessionKey: key }); await open({ key, next, fresh: true })
      }
      const resume = row => {
        setError(null)
        const kind = row.kind || (row.presetId === STANDARD_PRESET_ID ? 'standard' : row.presetId === CREATOR_PRESET_ID ? 'creator' : 'agent')
        const next = { presetId: row.presetId, name: row.name, kind }
        const key = `history:${row.sessionId}`
        onRoute({ tab: 'home', view: kind === 'standard' ? 'standard' : kind === 'agent' ? 'agent' : 'workbench', agent: kind === 'agent' ? next : undefined, sessionKey: key })
        open({ key, next, sessionId: row.sessionId })
      }
      const resumeRecordOwner=()=>{
        if (!library || busy || !recordOwner || !recordDetail?.ownerSessionId || libraryRecordRef.current!==recordDetail || recordsScopeRef.current?.key!==recordsContextKey || recordsScopeRef.current?.selectedId!==recordDetail.id || !recordsScopeRef.current?.records) return
        setRecords(false)
        resume(recordOwner)
      }
      useEffect(() => {
        if (!props.composeRequest || handledRequest.current === props.composeRequest.id) return
        handledRequest.current = props.composeRequest.id
        enterCreatorMode(props.composeRequest.text, { forceNew: true })
      }, [props.composeRequest])
      const conversations = studioConversations(data?.conversations || [], history, native.sessionRows, agents, { hiddenIds: data?.hiddenSessionIds, pinnedIds: data?.pinnedSessionIds, titles: data?.conversationTitles })
      const recordOwner = library && recordDetail?.ownerSessionId ? conversations.find(row => row.sessionId === recordDetail.ownerSessionId) : null
      const pendingSaves = (data?.pendingSaves || []).filter(item => item.status === 'pending' && !resolvedSaves.current.has(item.id) && !library && item.ownerSessionId === connected?.reference.sessionId)
      const decideSave = async (requestId, decision) => {
        const request=pendingSaves.find(item=>item.id===requestId)
        if (saveFlight.current || saving || !request || !['confirm','dismiss'].includes(decision) || recordsScopeRef.current?.key!==recordsContextKey || connectedRef.current?.reference.sessionId!==request.ownerSessionId || request.experimentId!==actual?.id || request.versionId!==currentVersion?.id) return
        const token={id:requestId,scope:recordsContextKey,profile:saveProfileKey,...saveView.current}
        const sameProfile=()=>alive.current&&recordsScopeRef.current?.profileKey===token.profile
        const sameVersion=()=>sameProfile()&&recordsScopeRef.current?.key===token.scope&&saveView.current?.versionKey===token.versionKey
        const current=()=>sameVersion()&&saveView.current?.requestKey===token.requestKey
        saveFlight.current=token;setSaving(requestId);setError(null);setSaveNotice(null)
        try {
          const receipt=await post('/creator/save', { requestId, decision })
          const confirmed=decision==='confirm' ? receipt?.saveConfirmation?.requestId===requestId&&receipt.id===request.experimentId&&receipt.version===request.versionId : receipt?.id===requestId&&receipt.status==='dismissed'&&receipt.experimentId===request.experimentId&&receipt.versionId===request.versionId
          if(!confirmed){
            // An HTTP success alone cannot consume a save decision. Reconcile once,
            // without replaying the POST or guessing whether the write happened.
            if(!sameProfile())return
            const summaryTicket=++summaryRequest.current
            if(current())setSaveNotice({scope:token.scope,versionKey:token.versionKey,text:'保存结果尚未确认，请刷新列表核对。'})
            try {
              const result=await api('/creator')
              if(!Array.isArray(result?.agents)||!Array.isArray(result?.experiments))throw new Error('Invalid creator metadata')
              if(sameProfile()&&summaryTicket===summaryRequest.current){
                setData(result);setApiError(null)
                const resolved=decision==='confirm' ? result.agents.some(item=>item.saveConfirmation?.requestId===requestId&&item.id===request.experimentId&&item.version===request.versionId) : result.pendingSaves?.some(item=>item.id===requestId&&item.status==='dismissed')
                if(resolved){resolvedSaves.current.add(requestId);setSaveNotice(value=>value?.scope===token.scope&&value.versionKey===token.versionKey?null:value)}
              }
            } catch { /* The notice keeps the outcome unknown; only retry metadata. */ }
            return
          }
          // A server-confirmed decision remains valid when its chat is no longer visible.
          resolvedSaves.current.add(requestId)
          if(sameProfile())summaryRequest.current++
          if(sameProfile())setData(value=>({...value,pendingSaves:(value?.pendingSaves||[]).filter(item=>item.id!==requestId),agents:decision==='confirm'&&receipt?.saveConfirmation?.requestId===requestId&&receipt.id===request.experimentId&&receipt.version===request.versionId ? mergeSavedAgentReceipt(value?.agents||[],receipt) : value?.agents||[]}))
          if(!sameProfile())return
          const summaryTicket=++summaryRequest.current
          try {const result=await api('/creator');if(sameProfile()&&summaryTicket===summaryRequest.current){setData(result);setApiError(null)}}
          catch {if(sameVersion()&&summaryTicket===summaryRequest.current)setSaveNotice({scope:token.scope,versionKey:token.versionKey,text:decision==='confirm'?'保存已完成，列表暂未刷新。':'已暂不保存，列表暂未刷新。'})}
        } catch (failure) {
          if (!current()) return
          if (failure.saveNotice) {
            setSaveNotice({scope:token.scope,versionKey:token.versionKey,text:failure.saveNotice,refresh:false})
            setReload(value=>value+1)
          } else setError({...uiMessage('保存未完成：'),detail:errorText(failure),saveVersionKey:token.versionKey})
        }
        finally {if(saveFlight.current===token){saveFlight.current=null;if(alive.current)setSaving(value=>value===requestId?null:value)}}
      }
      const refreshSaveList=async()=>{
        const notice=saveNotice,profile=saveProfileKey,request=++summaryRequest.current
        try {const result=await api('/creator');if(alive.current&&recordsScopeRef.current?.profileKey===profile&&request===summaryRequest.current){setData(result);setApiError(null);setSaveNotice(value=>value===notice?null:value)}}
        catch { /* Keep the confirmed decision; this button retries only the metadata read. */ }
      }
      const saveLibraryVersion=async versionId=>{
        if (libraryRecordRef.current!==recordDetail || !recordDetail || librarySaveFlight.current || saveFlight.current || busy) return
        const version=recordDetail?.versions?.find(item=>item.id===versionId)
        if (!version) return
        const {presetId,availability,canSave}=libraryVersionState(recordDetail,version,agents)
        if (!canSave) return
        const token={scope:recordsContextKey,profile:saveProfileKey,id:recordDetail.id,versionId,presetId,
          digest:version.bundle.digest,ownerSessionId:recordDetail.ownerSessionId,requiresInstall:availability.requiresInstall===true}
        return saveSelectedVersion(token)
      }
      const saveSelectedVersion=async token=>{
        if (librarySaveFlight.current || saveFlight.current || busy) return
        const {versionId}=token
        const sameProfile=()=>alive.current && recordsScopeRef.current?.profileKey===token.profile
        // A refresh can replace the detail object. Match the selected bundle by value,
        // even after a successful save has changed its eligibility.
        const currentVersion=()=>{
          const scope=recordsScopeRef.current,detail=libraryRecordRef.current
          if (token.quick) {
            // Once posted, approval or a drawer can hide the button. Keep
            // the receipt attached to the exact version in this session.
            const active=scope?.experiment
            return sameProfile() && scope.key===token.scope && active?.id===token.id &&
              active.ownerSessionId===token.ownerSessionId && active.versions?.find(v=>
                v.id===token.versionId && v.presetId===token.presetId && v.bundleDigest===token.digest)
          }
          return sameProfile() && scope.key===token.scope && scope.records && scope.selectedId===token.id &&
            detail?.id===token.id && detail.ownerSessionId===token.ownerSessionId &&
            detail.versions?.find(v=>v.id===token.versionId && (v.presetId || v.bundle?.presetId)===token.presetId && v.bundle?.digest===token.digest)
        }
        const canDispatch=()=>{
          const latest=currentVersion()
          if (!latest) return false
          if (token.quick) {
            const offered=recordsScopeRef.current.quickSave
            return !!offered && ['id','versionId','ownerSessionId','digest','presetId','requiresInstall'].every(k=>offered[k]===token[k])
          }
          const state=libraryVersionState(libraryRecordRef.current,latest,recordsScopeRef.current.agents)
          return state.canSave && (state.availability.requiresInstall===true)===token.requiresInstall
        }
        if (!canDispatch()) return
        const matches=receipt=>receipt?.id===token.id && receipt.version===token.versionId && receipt.presetId===token.presetId && typeof receipt.saveConfirmation?.requestId==='string' && !!receipt.saveConfirmation.requestId && receipt.saveConfirmation.source==='plugin-user-confirmation'
        let approvalReference
        librarySaveFlight.current=token;setLibrarySaving(versionId);setLibrarySaveNotice(null)
        try {
          if (token.requiresInstall && library) {
            if (!canOpen || !recordOwner) throw new Error(uiText('无法连接原会话以审批安装。请刷新列表后重试。'))
            const reference=await agentOpen({sessionId:token.ownerSessionId,presetId:recordOwner.presetId})
            if (!canDispatch()) { creatorRelease(reference); return }
            approvalReference=reference
            setLibraryApproval({token,reference,presetId:recordOwner.presetId})
          }
          const receipt=await post('/creator/save-version',{experimentId:token.id,versionId:token.versionId,expectedBundleDigest:token.digest},canDispatch)
          if (receipt===POST_SKIPPED || !sameProfile()) return
          const confirmed=matches(receipt)
          if(confirmed){summaryRequest.current++;setData(value=>({...value,agents:mergeSavedAgentReceipt(value?.agents||[],receipt)}))}
          else if(!currentVersion())return
          if(currentVersion())setLibrarySaveNotice({scope:token.scope,id:token.id,message:uiMessage(confirmed?'已保存到我的智能体。':'保存结果尚未确认，请刷新列表核对。'),refresh:!confirmed})
          const ticket=++summaryRequest.current
          try {
            const result=await api('/creator')
            if(!Array.isArray(result?.agents)||!Array.isArray(result?.experiments))throw new Error('Invalid creator metadata')
            if(sameProfile()&&ticket===summaryRequest.current){
              setData(result);setApiError(null)
              if(currentVersion()){
                if(confirmed || result.agents.some(matches))setLibrarySaveNotice({scope:token.scope,id:token.id,message:uiMessage('已保存到我的智能体。')})
                setDetailReload(value=>value+1)
              }
            }
          } catch {if(currentVersion()&&ticket===summaryRequest.current)setLibrarySaveNotice({scope:token.scope,id:token.id,message:uiMessage(confirmed?'保存已完成，列表暂未刷新。':'保存结果尚未确认，请刷新列表核对。'),refresh:true})}
        } catch (failure) {
          if (!currentVersion()) return
          if (failure.saveNotice) {
            setLibrarySaveNotice({scope:token.scope,id:token.id,message:uiMessage(failure.saveNotice)})
            setDetailReload(value=>value+1)
          } else setLibrarySaveNotice({scope:token.scope,id:token.id,message:{...uiMessage('保存未完成：'),detail:errorText(failure)},error:true,refresh:true})
        }
        finally {
          if (approvalReference) {
            if (alive.current) {
              retiredReferences.current.add(approvalReference)
              setLibraryApproval(null)
            } else creatorRelease(approvalReference)
          }
          if(librarySaveFlight.current===token){librarySaveFlight.current=null;if(alive.current)setLibrarySaving(null)}
        }
      }
      const refreshLibraryVersions=async()=>{
        if(!recordPanelVisible || !recordDetail || libraryRecordRef.current!==recordDetail)return
        const snapshot=recordDetail,scope=recordsContextKey,profile=saveProfileKey,ticket=++summaryRequest.current
        const current=()=>alive.current && recordsScopeRef.current?.profileKey===profile && recordsScopeRef.current?.key===scope && recordsScopeRef.current?.selectedId===snapshot.id && recordsScopeRef.current?.records
        try{const result=await api('/creator');if(current()&&ticket===summaryRequest.current){setData(result);setApiError(null);setDetail(null);setDetailReload(value=>value+1);setLibrarySaveNotice(null)}}
        catch{ /* Retry metadata only; never replay the save. */ }
      }
      const shown = agents.filter(item => filter !== 'favorites' || favorites.includes(item.id)).map(item => ({ item, score: savedAgentScore(item, query) })).filter(x => x.score > 0).sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score
        const favDiff = (favorites.includes(b.item.id) ? 1 : 0) - (favorites.includes(a.item.id) ? 1 : 0)
        if (favDiff !== 0) return favDiff
        return (Date.parse(b.item.publishedAt || '') || 0) - (Date.parse(a.item.publishedAt || '') || 0)
      }).map(x => x.item)
      const draftExperiments = data?.experiments?.filter(item => {
        if (item.libraryHidden) return false
        const latest = creatorLatestVersion(item)
        // Saving an earlier version must not hide a later unsaved update.
        return !latest?.id || !latest.presetId || !agents.some(agent => agent.id === item.id && agent.version === latest.id && agent.presetId === latest.presetId)
      }) || []
      const refreshAgentSummary = async () => {
        const ticket = ++summaryRequest.current
        const result = await api('/creator')
        if (alive.current && ticket === summaryRequest.current && Array.isArray(result?.agents) && Array.isArray(result?.experiments)) { setData(result); setApiError(null) }
        return result
      }
      const renameSavedAgent = async () => {
        const targetAgent = agentDetail, trimmed = renameValue.trim()
        if (!targetAgent || !trimmed || agentActionBusy) return
        setAgentActionBusy('rename'); setAgentActionError(null)
        try {
          const updated = await post('/creator/agent/rename', { experimentId: targetAgent.id, name: trimmed })
          const result = await refreshAgentSummary()
          if (alive.current) {
            const nextDetail = result?.agents?.find(item => item.id === targetAgent.id) || { ...targetAgent, ...(updated || {}), name: trimmed }
            setAgentDetail(nextDetail); setRenamingAgent(false)
          }
        } catch (failure) { if (alive.current) setAgentActionError(errorText(failure)) }
        finally { if (alive.current) setAgentActionBusy(null) }
      }
      const removeSavedAgent = async () => {
        const targetAgent = agentDetail
        if (!targetAgent || agentActionBusy) return
        setAgentActionBusy('remove'); setAgentActionError(null)
        try {
          await post('/creator/agent/remove', { experimentId: targetAgent.id })
          await refreshAgentSummary()
          if (alive.current) closeAgentDetail()
        } catch (failure) { if (alive.current) setAgentActionError(errorText(failure)) }
        finally { if (alive.current) setAgentActionBusy(null) }
      }
      const hideDraftExperiment = async item => {
        if (!item?.id || hidingDraftId) return
        setHidingDraftId(item.id)
        try {
          await post('/creator/draft/hide', { experimentId: item.id })
          await refreshAgentSummary()
        } catch (failure) { if (alive.current) setError(errorText(failure)) }
        finally { if (alive.current) setHidingDraftId(null) }
      }
      const actual = connected && data?.experiments?.filter(item => item.ownerSessionId === connected.reference.sessionId).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))[0]
      const startup = actual?.startup
      const startupText = {
        installing: uiText('正在安装智能体'),
        checking: uiText('已安装，正在检查启动状态'),
        interrupted: uiText('已安装，启动检查未完成'),
        unknown: uiText('安装结果待核对，请先检查记录，避免重复安装'),
      }[startup?.phase]
      const resumeStartup = async () => {
        if (!startup?.operationId || startupJob?.running || connectedRef.current?.reference.sessionId !== actual.ownerSessionId) return
        const {operationId,versionId} = startup
        setStartupJob({operationId,running:true})
        try {
          const result = await post('/creator/resume-startup', {sessionId:actual.ownerSessionId,experimentId:actual.id,versionId,operationId}, undefined, data.csrfToken)
          if (alive.current) setStartupJob({operationId,failed:result.status==='failed'})
        } catch {
          if (alive.current) setStartupJob({operationId,failed:true})
        } finally {
          if (alive.current) setReload(n=>n+1)
        }
      }
      const currentVersion = currentCreatorVersion(actual)
      const latestTask = latestVersionTask(data, currentSessionId, actual, currentVersion)
      const drawerVersionId = recordScope.activeVersionId || recordVersionId(recordSummary)
      const drawerVersion = currentSessionId && recordSummary?.ownerSessionId === currentSessionId
        ? recordSummary.versions?.find(v => v.id === drawerVersionId) ?? recordSummary.versions?.at(-1)
        : null
      const componentRows = (data?.componentJobs || []).filter(job=>!!currentSessionId && job?.ownerSessionId===currentSessionId).map(job=>({...job,...jobChecks[job.operationId]}))
      const activeComponentCount=componentRows.filter(job=>job.status==='running').length
      const configurationPromptKey=job=>JSON.stringify([job.ownerSessionId,job.operationId,job.configurationRequest?.runId??null])
      const requestedConfigurations=(data?.pendingConfigurations||[]).filter(item=>!!currentSessionId && item.status==='requires-configuration' && item.ownerSessionId===currentSessionId).map(item=>({operationId:item.jobId,entryId:item.entryId,ownerSessionId:item.ownerSessionId,sourceOwnerSessionId:item.sourceOwnerSessionId,status:'requires-configuration',configurationRequest:item,result:{adapter:{configurable:true}}}))
      const componentDisplayRows=[...requestedConfigurations,...componentRows.filter(job=>!requestedConfigurations.some(item=>item.operationId===job.operationId))]
      const configurationCandidates=[...requestedConfigurations,...componentRows.filter(job=>job.ownerSessionId===connected?.reference.sessionId && job.status==='requires-configuration' && job.result?.adapter?.configurable && !requestedConfigurations.some(item=>item.operationId===job.operationId))]
      const configurationComponentCount=configurationCandidates.length
      const configurationPrompts=configurationCandidates.filter(job=>!configurationDismissed[configurationPromptKey(job)]).slice(0,1)
      const currentSaveRequest=(['creator','standard','agent'].includes(target.kind)) && currentVersion ? pendingSaves.find(item=>item.experimentId===actual?.id && item.versionId===currentVersion.id) : null
      saveView.current={versionKey:JSON.stringify([actual?.id??null,currentVersion?.id??null,currentVersion?.bundle?.digest??null]),requestKey:currentSaveRequest?JSON.stringify([currentSaveRequest.id,currentSaveRequest.bundleDigest??null,currentSaveRequest.contractDigest??null,currentSaveRequest.headVersionId??null]):null}
      const seedMessage = text => setSeed({id:`action:${++sequence.current}`,key:sessionKey,sessionId:connected?.reference.sessionId,text})
      const configured = async (job,result) => {
        const receipt=result.continuation
        if(result.job)setData(value=>({...value,componentJobs:(value?.componentJobs||[]).map(row=>row.operationId===result.job.operationId?result.job:row)}))
        if(result.configuration?.ready && receipt?.status==='ready')setConfigurationDismissed(value=>({...value,[configurationPromptKey(job)]:true}))
        if((receipt?.status==='preparation-resumed' || receipt?.status==='ready' && job.configurationRequest?.runId && result.configuration?.ready===true) && receipt.jobId===job.operationId && receipt.ownerSessionId===job.ownerSessionId && receipt.requestId)setConfigurationContinuations(value=>({...value,[receipt.requestId]:{...receipt,entryId:job.entryId,configurationReady:receipt.status==='ready',status:'waiting'}}))
        setReload(value=>value+1)
      }
      authorizationBlocks.current=new Set((data?.pendingAuthorizations||[]).filter(item=>item.requiresReconciliation).map(item=>item.requestId))
      for(const requestId of authorizationBlocks.current)continuationManualOnly.current.add(requestId)
      const pendingAuthorizations=(data?.pendingAuthorizations||[]).filter(item=>item.status==='pending'&&item.ownerSessionId===connected?.reference.sessionId&&!authorizationDecisions[item.requestId]).slice(0,1)
      const authorized = async result => {
        const receipt=result.continuation
        setAuthorizationDecisions(value=>({...value,[receipt.requestId]:receipt.status}))
        if(receipt.status==='authorized' && receipt.delivery!=='live')setConfigurationContinuations(value=>({...value,[receipt.requestId]:{...receipt,kind:'authorization',status:'waiting'}}))
        setReload(value=>value+1)
      }
      const currentContinuations=Object.values(configurationContinuations).filter(item=>item.ownerSessionId===connected?.reference.sessionId && !['sent','sending'].includes(item.status)).map(item=>{
        const job=componentRows.find(row=>row.operationId===item.jobId && row.ownerSessionId===item.ownerSessionId)
        return {...item,blocked:authorizationBlocks.current.has(item.requestId),ready:item.kind==='authorization' || item.configurationReady===true || job?.status==='completed' && !!(job.result?.mcpBinding||job.result?.cliBinding||job.result?.skillBinding)}
      })
      const continueConfiguration=async item=>{
        const connection=connectedRef.current, state=sessionStatesRef.current[item.ownerSessionId]
        if(!item.ready || authorizationBlocks.current.has(item.requestId) || !connection || connection.reference.sessionId!==item.ownerSessionId || continuationFlight.current.has(item.requestId) || typeof props.creatorSend!=='function')return
        const nativeState=connection.reference.binding?.session?.getSnapshot?.()
        if(state?.running || nativeState?.running || state?.phase && state.phase!=='plain')return
        continuationFlight.current.add(item.requestId)
        setConfigurationContinuations(value=>({...value,[item.requestId]:{...value[item.requestId],status:'sending'}}))
        try {
          const text=item.kind==='authorization'
            ? item.action==='native_task'
              ? (uiText("当前服务范围已获批准（授权 ") + (item.requestId) + uiText("）。请仅继续刚才未派发的工具调用，保留已完成结果，不重放未知副作用；不要重新构建或保存智能体。"))
              : (uiText("我已通过当前任务服务确认卡批准所列范围。请调用 medical_creator ") + (JSON.stringify({action:item.action,experimentId:item.experimentId,versionId:item.versionId,authorizationRequestId:item.requestId})) + uiText("，用授权引用恢复原冻结任务，不要重新提交任务内容、扩展服务范围、重跑已完成任务或替我保存智能体。"))
            : (uiText("组件 ") + (item.entryId) + uiText(" 的准备任务 ") + (item.jobId) + uiText(" 已完成配置与准备。请核对这一 job 的真实回执，接续本对话中尚未完成的原需求") + (item.runId?uiText('（任务运行 ')+item.runId+uiText('）'):'') + uiText("；不要重跑已完成的任务，不要替我保存智能体。配置本身不是付费调用授权，也不代表业务连接已验证。"))
          await props.creatorSend({reference:connection.reference,presetId:connection.target.presetId,text})
          if(alive.current)setConfigurationContinuations(value=>({...value,[item.requestId]:{...value[item.requestId],status:'sent'}}))
        } catch {if(alive.current)setConfigurationContinuations(value=>({...value,[item.requestId]:{...value[item.requestId],status:'retry',error:uiText('未能继续原任务，请重试。')}}))}
        finally {continuationFlight.current.delete(item.requestId)}
      }
      useEffect(()=>{
        const state=connected && sessionStatesRef.current[connected.reference.sessionId]
        if(!visible || library || legacy || busy || !state || state.running || state.hasDraft || state.phase!=='plain')return
        const item=currentContinuations.find(row=>row.ready && !row.blocked && !continuationManualOnly.current.has(row.requestId) && row.status==='waiting')
        if(item)continueConfiguration(item)
      },[data?.componentJobs,data?.pendingAuthorizations,configurationContinuations,sessionStates,connected,visible,library,legacy,busy])
      const componentAction = async (job,action) => {
        if(!currentSessionId||job.ownerSessionId!==currentSessionId||job.sourceOwnerSessionId&&job.sourceOwnerSessionId!==currentSessionId||recordsScopeRef.current?.key!==recordsContextKey||connectedRef.current?.reference.sessionId!==currentSessionId||componentFlight.current)return
        const token={scope:recordsContextKey,id:job.operationId};componentFlight.current=token
        const current=()=>alive.current&&componentFlight.current===token&&recordsScopeRef.current?.key===token.scope
        setComponentBusy(job.operationId);setError(null)
        try {const result=await post('/creator/components',{id:job.operationId,action});if(current()){setJobChecks(value=>({...value,[job.operationId]:{retryAllowed:result.retryAllowed ?? false,recovery:result.recovery}}));setReload(x=>x+1)}}
        catch(failure){if(current())setError(errorText(failure))}finally{if(componentFlight.current===token){componentFlight.current=null;setComponentBusy(value=>value===job.operationId?null:value)}}
      }
      const bindComponent = async job => {
        if(!currentSessionId||job.ownerSessionId!==currentSessionId||job.sourceOwnerSessionId&&job.sourceOwnerSessionId!==currentSessionId||recordsScopeRef.current?.key!==recordsContextKey||connectedRef.current?.reference.sessionId!==currentSessionId)return
        const binding=job.result?.mcpBinding?{mcps:[job.result.mcpBinding]}:job.result?.cliBinding?{clis:[job.result.cliBinding]}:{skills:[job.result.skillBinding]}
        const text=(uiText("将这个已准备的组件接入当前医学智能体，保留完整配置并生成新版本、安装和启动预检。组件绑定为 ") + (JSON.stringify(binding)) + uiText("，Entry 为 ") + (job.entryId) + "。")
        if (connected?.target.kind === 'standard') { await latchCreatorForSession(currentSessionId); seedMessage(text) }
        else if(connected?.target.kind==='creator') seedMessage(text);else showCreator(text)
      }
      const retry = () => { setReload(x => x + 1); open({ sessionId: connected?.reference.sessionId }) }
      const retryHistory = async () => {
        if (!connected) return retry()
        let message = null
        try { await props.creatorRefreshHistory() }
        catch (failure) { message = errorText(failure) }
        if (alive.current && connectedRef.current === connected) setHistoryError(message ? {sessionId:currentSessionId, message} : null)
      }
      useEffect(() => {
        if (!props.homeResetSeq || handledHomeReset.current === props.homeResetSeq) return
        handledHomeReset.current = props.homeResetSeq
        setRecords(false); setDrawerTab('versions'); setAgentDetail(null); setError(null)
        const currentBlank = connected?.target?.kind === 'creator' && sessionKey === 'workbench' && sessionStatesRef.current[connected.reference.sessionId]?.blank
        if (!currentBlank) open({ key: 'workbench', next: workbenchTarget('workbench'), fresh: true })
      }, [props.homeResetSeq])
      const freshTask = async (cwdOverride, { toWorkbench = false } = {}) => {
        const nextCwd = typeof cwdOverride === 'string' && cwdOverride ? cwdOverride : undefined
        if (!toWorkbench && route.view === 'agent' && route.agent) {
          await open({ key: sessionKey, next: target, fresh: true, cwdOverride: nextCwd })
          return
        }
        if (route.view !== 'workbench' || route.sessionKey) onRoute({ tab: 'home', view: 'workbench' })
        await open({ key: 'workbench', next: workbenchTarget('workbench'), fresh: true, cwdOverride: nextCwd })
      }
      const saveOptimizationPreferences = async (sessionId, preferences) => {
        if (!data || !sessionId) throw new Error(uiText('会话尚未就绪，请重新连接'))
        const res = await post('/creator/optimization-preferences', { sessionId, preferences: preferences ?? null }, undefined, data.csrfToken)
        if (!alive.current || !res?.ok) return false
        summaryRequest.current++
        setData(current => current ? { ...current, optimizationPreferences: res.optimizationPreferences || current.optimizationPreferences || {} } : current)
        return true
      }
      const selectWorkspace = async (nextPath, { skipAutoFresh = false } = {}) => {
        if (workspaceBusy || !data) return false
        setWorkspaceBusy(true); setWorkspaceError(null)
        try {
          const res = await post('/creator/workspace', { path: nextPath ?? null }, undefined, data.csrfToken)
          if (!alive.current || !res?.activeWorkspaceRoot) return false
          summaryRequest.current++
          setData(current => current ? {
            ...current,
            defaultWorkspaceRoot: res.defaultWorkspaceRoot || current.defaultWorkspaceRoot || current.workspaceRoot,
            activeWorkspaceRoot: res.activeWorkspaceRoot,
            isCustomWorkspace: !!res.isCustomWorkspace,
            recentWorkspaces: Array.isArray(res.recentWorkspaces) ? res.recentWorkspaces : current.recentWorkspaces || [],
          } : current)
          if (!skipAutoFresh) {
            const activeConn = connectedRef.current
            const activeSessionId = activeConn?.reference?.sessionId
            const st = activeSessionId ? sessionStatesRef.current[activeSessionId] : null
            const snap = activeConn?.reference?.binding?.session?.getSnapshot?.()
            const isUnsent = Boolean(activeConn && (st ? (st.blank && !st.running && !st.hasAttachments) : (snap?.blank === true && !snap?.running && !snap?.promptAttempted)))
            const carryPrefs = isUnsent && activeSessionId ? data.optimizationPreferences?.[activeSessionId] : null
            const carryDraft = isUnsent && typeof st?.draftText === 'string' && st.draftText.trim() ? st.draftText.trim() : ''
            if (isUnsent && !busy && !library && !legacy) {
              await open({ key: sessionKey, next: target, fresh: true, cwdOverride: res.activeWorkspaceRoot })
              if (alive.current) {
                const nextSessionId = connectedRef.current?.reference?.sessionId
                if (nextSessionId && nextSessionId !== activeSessionId) {
                  if (carryDraft) setSeed({ id: `ws-carry:${++sequence.current}`, key: sessionKey, sessionId: nextSessionId, text: carryDraft })
                  if (carryPrefs) {
                    const { updatedAt, ...cleanPrefs } = carryPrefs
                    try {
                      const optRes = await post('/creator/optimization-preferences', { sessionId: nextSessionId, preferences: cleanPrefs }, undefined, data.csrfToken)
                      if (alive.current && optRes?.ok) {
                        summaryRequest.current++
                        setData(current => current ? { ...current, optimizationPreferences: optRes.optimizationPreferences || current.optimizationPreferences || {} } : current)
                      }
                    } catch {}
                  }
                }
              }
            }
          }
          return true
        } catch (failure) {
          if (alive.current) setWorkspaceError(errorText(failure))
          return false
        } finally {
          if (alive.current) setWorkspaceBusy(false)
        }
      }
      const newTaskInWorkspace = async (targetPath, isDef = false) => {
        const ok = await selectWorkspace(isDef ? null : targetPath, { skipAutoFresh: true })
        if (ok && alive.current) await freshTask(isDef ? defaultWorkspace : targetPath)
      }
      const revealWorkspace = async targetPath => {
        if (!data) return
        try { await post('/creator/workspace/reveal', targetPath ? { path: targetPath } : {}, undefined, data.csrfToken) }
        catch (failure) { if (alive.current) setWorkspaceError(errorText(failure)) }
      }
      const manageConversation = async (action, payload = {}) => {
        if (!data || convBusy) return false
        setConvBusy(payload.sessionId || action)
        try {
          const res = await post('/creator/conversations/manage', { action, ...payload }, undefined, data.csrfToken)
          if (!alive.current || !res?.ok) return false
          summaryRequest.current++
          setData(current => current ? {
            ...current,
            conversations: Array.isArray(res.conversations) ? res.conversations : current.conversations || [],
            hiddenSessionIds: Array.isArray(res.hiddenSessionIds) ? res.hiddenSessionIds : current.hiddenSessionIds || [],
            pinnedSessionIds: Array.isArray(res.pinnedSessionIds) ? res.pinnedSessionIds : current.pinnedSessionIds || [],
            conversationTitles: res.conversationTitles || current.conversationTitles || {},
          } : current)
          if (action === 'hide') {
            const removedIds = new Set(Array.isArray(payload.sessionIds) ? payload.sessionIds : (payload.sessionId ? [payload.sessionId] : []))
            const filteredHistory = preferences.current.history.filter(x => !removedIds.has(x.sessionId))
            const nextActive = preferences.current.active && removedIds.has(preferences.current.active.sessionId) ? null : preferences.current.active
            savePreferences(filteredHistory, preferences.current.favorites, nextActive)
            if (explicitRestore.current && removedIds.has(explicitRestore.current.sessionId)) explicitRestore.current = null
            for (const [k, conn] of retained.current.entries()) {
              if (removedIds.has(conn.reference.sessionId) && k !== sessionKey) {
                retiredReferences.current.add(conn.reference)
                retained.current.delete(k)
                setConnections(prev => { const copy = { ...prev }; delete copy[k]; return copy })
              }
            }
            if (currentSessionId && removedIds.has(currentSessionId) && !library && !legacy) {
              await freshTask()
            }
          } else if (action === 'rename' && payload.sessionId && typeof payload.title === 'string') {
            const nextTitle = payload.title.trim()
            savePreferences(preferences.current.history.map(x => x.sessionId === payload.sessionId ? { ...x, title: nextTitle } : x), preferences.current.favorites, preferences.current.active)
          }
          props.creatorSyncConversation?.({ action, ...payload })
          return true
        } catch (failure) {
          if (alive.current) setError(errorText(failure))
          return false
        } finally {
          if (alive.current) setConvBusy(null)
        }
      }
      const connectedSessionCwd = connected?.cwd || (currentSessionId && conversations.find(c => c.sessionId === currentSessionId)?.cwd) || connected?.reference?.binding?.session?.getSnapshot?.()?.cwd || null
      const sessionStarted = Boolean(currentSessionId && sessionStates[currentSessionId] && (!sessionStates[currentSessionId].blank || sessionStates[currentSessionId].running))
      const connectedNonBlank = Boolean(sessionStarted || (currentSessionId && sessionStates[currentSessionId]?.hasDraft))
      const currentConversation = currentSessionId ? conversations.find(c => c.sessionId === currentSessionId) : null
      const activeSessionTitle = currentConversation?.title || (route.view === 'agent' ? target.name : actual?.name) || uiText('当前对话')
      const workspaceControlProps = {
        defaultRoot: defaultWorkspace,
        activeRoot: activeWorkspace,
        isCustom: isCustomWorkspace,
        sessionCwd: connectedSessionCwd,
        sessionNonBlank: Boolean(sessionStarted || (currentSessionId && sessionStates[currentSessionId]?.hasAttachments)),
        recentWorkspaces: data?.recentWorkspaces,
        conversations,
        canPickDirectory: native.canPickDirectory,
        busy: workspaceBusy || busy,
        error: workspaceError,
        onClearError: () => setWorkspaceError(null),
        onPickDirectory: props.creatorPickDirectory,
        onSelectWorkspace: selectWorkspace,
        onRevealWorkspace: revealWorkspace,
        onNewTaskInWorkspace: freshTask,
      }
      const drawerNotifyWarn = Boolean(configurationComponentCount || currentVersion?.preflight?.status === 'failed')
      const drawerNotify = Boolean(drawerNotifyWarn || activeComponentCount)
      const recordsDrawerProps = {
        data: recordScope.data,
        reviewForVersion: version => latestVersionTask(data, library ? recordSummary?.ownerSessionId : currentSessionId, recordSummary, version)?.review,
        selectedId: recordSelectionId,
        onSelect: id => { if (recordScope.data.experiments.some(item => item.id === id)) { if (id === recordSelectionId) { if (recordDetailError) setDetailReload(value => value + 1); return } setDetail(null); setDetailError(null); setSelectedId(id) } },
        detail: recordDetail,
        detailError: recordDetailError,
        activeVersionId: recordScope.activeVersionId,
        onRetryDetail: () => setDetailReload(value => value + 1),
        onStartAgent: startAgent,
        canStartAgent: !commonMissing.length && !busy,
        ...(library || target.kind === 'creator' ? {
          onSaveVersion: saveLibraryVersion,
          savingVersionId: librarySaveFlight.current?.scope === recordsContextKey && librarySaveFlight.current.id === recordSelectionId ? librarySaving : null,
          versionSaveNotice: librarySaveNotice?.scope === recordsContextKey && librarySaveNotice.id === recordSelectionId ? librarySaveNotice : null,
          onRefreshVersions: refreshLibraryVersions,
          libraryActionBusy: busy || !!librarySaving || !!saving || (!library && !!sessionStates[currentSessionId]?.running),
        } : {}),
        onClose: closeRecords,
      }
      const hasExperiment = Boolean(actual)
      const showRecordsBtn = sessionStarted || hasExperiment || recordScope.data.experiments.length>0 || componentDisplayRows.length>0 || drawerNotify
      const review = currentSessionId ? data?.taskRefinements?.[currentSessionId] : null
      const currentVersionFailed = Boolean(currentVersion && (currentVersion.preflight?.status === 'failed' || currentVersion.activation?.status === 'failed'))
      const quickSave = !library && !recordPanelVisible && !currentSaveRequest && !busy &&
        currentSessionId && actual?.ownerSessionId===currentSessionId && target.kind==='creator' && !sessionStates[currentSessionId]?.running
        ? workbenchSaveTarget(actual,currentVersion,latestTask,agents) : null
      recordsScopeRef.current.experiment=actual
      recordsScopeRef.current.quickSave=quickSave
      const showDecisionBanner = Boolean(currentVersion && (currentSaveRequest || currentVersionFailed))
      return h('div', { className: 'qnc-studio', 'data-inspector-open': (recordPanelVisible || saveDrawerOpen) ? 'true' : undefined, onKeyDown: event => { if (event.key === 'Escape') { if (libMenuOpen) setLibMenuOpen(false); else if (saveDrawerOpen) setSaveDrawerOpen(false); else if (agentDetail) closeAgentDetail(); else if (recordPanelVisible) closeRecords() } } },
        apiError ? h('div', { className: 'qnc-creator-alert', role: 'alert' }, (uiText("读取状态失败：") + (apiError) + ""), h('button', { onClick: () => setReload(x => x + 1) }, uiText('重试'))) : null,
        data?.componentJobsError ? h('div', { className: 'qnc-creator-alert', role: 'alert' }, uiText('组件准备记录暂不可用，原记录已保留。'), h('button', { onClick: () => setReload(x => x + 1) }, uiText('重试'))) : null,
        data?.authorizationError ? h('div',{className:'qnc-creator-alert',role:'alert'},uiText('外部服务授权暂不可用，其他本地能力仍可使用。'),h('button',{onClick:()=>setReload(value=>value+1)},uiText('重试'))):null,
        saveNotice?.scope===recordsContextKey&&saveNotice.versionKey===saveView.current.versionKey ? h('div',{className:'qnc-creator-alert',role:'status'},uiText(saveNotice.text),saveNotice.refresh!==false && h('button',{onClick:refreshSaveList},uiText('刷新列表'))) : null,
        error&&(!error.saveVersionKey||error.saveVersionKey===saveView.current.versionKey) ? h('div', { className: 'qnc-creator-alert', role: 'alert' }, messageText(error), h('button', { onClick: retry, disabled: busy }, uiText('重新连接')), h('button', { onClick: () => open({ fresh: true }), disabled: busy }, uiText('新建会话'))) : null,
        library ? h('div', { className: 'qnc-studio-library' },
          h('div', { className: 'qnc-studio-library-inner' },
            h('div', { className: 'qnc-studio-page-head' },
              h('div', { className: 'qnc-studio-page-head-title' },
                h('h1', null, uiText('我的智能体')),
                h('span', { className: 'qnc-count-pill' }, data ? agents.length : '…')),
              h('div', { className: 'qnc-lib-head-actions' },
                h('button', { type: 'button', className: 'qnc-studio-primary', disabled: busy, onClick: () => enterCreatorMode('') },
                  h(CreatorIcon, { name: 'plus', size: 13 }),
                  uiText('新建智能体')),
                h('div', { ref: libMenuWrapRef, className: 'qnc-lib-more-wrap' },
                  h('button', {
                    type: 'button',
                    className: 'qnc-lib-more',
                    'aria-expanded': libMenuOpen,
                    'aria-haspopup': 'menu',
                    title: uiText('更多操作'),
                    'aria-label': uiText('更多操作'),
                    onClick: () => setLibMenuOpen(v => !v),
                  }, h(CreatorIcon, { name: 'dots', size: 15 })),
                  libMenuOpen ? h('div', { className: 'qnc-lib-more-pop', role: 'menu', 'aria-label': uiText('更多操作') },
                    h('button', { type: 'button', role: 'menuitem', onClick: () => { setLibMenuOpen(false); setReload(x => x + 1) } },
                      h(CreatorIcon, { name: 'refresh', size: 13 }),
                      uiText('刷新列表')),
                    h('div', { className: 'qnc-lib-more-div' }),
                    h('button', { type: 'button', role: 'menuitem', onClick: () => { setLibMenuOpen(false); onRoute({ tab: 'agents', view: 'legacy' }) } },
                      h(CreatorIcon, { name: 'layers', size: 13 }),
                      uiText('旧版 Profile 兼容视图'))) : null))),
            !data && !apiError ? h('p', { role: 'status', style: { marginBottom: 14, color: 'var(--qnc-studio-muted)', fontSize: 13 } }, uiText('正在读取智能体…')) : null,
            h('div', { className: 'qnc-studio-library-tools' },
              h('div', { className: 'qnc-studio-filters', role: 'group', 'aria-label': uiText('我的智能体') },
                h('button', { type: 'button', 'aria-pressed': filter === 'all', onClick: () => setFilter('all') }, uiText('全部')),
                h('button', { type: 'button', 'aria-pressed': filter === 'favorites', onClick: () => setFilter('favorites') }, uiText('收藏'))),
              h('div', { className: 'qnc-lib-search' },
                h(CreatorIcon, { name: 'search', size: 14 }),
                h('input', { type: 'search', value: query, onChange: event => setQuery(event.target.value), placeholder: uiText('搜索…'), 'aria-label': uiText('搜索智能体') }))),
            shown.length ? h('div', { className: 'qnc-studio-agent-grid' }, shown.map(item => {
              const isFav = favorites.includes(item.id)
              const dateShort = item.publishedAt ? fmtShortDate(item.publishedAt) : ''
              const metaText = [item.version, dateShort].filter(Boolean).join(' · ')
              const summaryText = item.description || uiText('已保存的医学智能体')
              const openDetail = event => {
                agentDetailOpener.current = event.currentTarget
                setAgentDetail(item)
              }
              return h('article', {
                key: item.id,
                className: 'qnc-studio-agent-card',
                tabIndex: 0,
                role: 'button',
                'aria-label': `${item.name} ${uiText('详情')}`,
                onClick: openDetail,
                onKeyDown: event => {
                  if (event.target !== event.currentTarget) return
                  if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openDetail(event) }
                },
              },
                h('div', { className: 'qnc-agent-card-top' },
                  h('span', { className: 'qnc-agent-card-title', title: item.name }, item.name),
                  h('button', {
                    type: 'button',
                    className: 'qnc-studio-favorite',
                    'aria-label': `${isFav ? uiText('取消收藏智能体') : uiText('收藏智能体')} ${item.name}`,
                    'aria-pressed': isFav,
                    onClick: event => {
                      event.stopPropagation()
                      savePreferences(history, isFav ? favorites.filter(id => id !== item.id) : [...favorites, item.id])
                    },
                  }, h(CreatorIcon, { name: isFav ? 'starFilled' : 'star', size: 14 }))),
                h('p', { className: 'qnc-agent-card-summary', title: summaryText }, summaryText),
                h('div', { className: 'qnc-agent-card-foot' },
                  h('span', { className: 'qnc-agent-card-meta' }, metaText),
                  h('button', {
                    type: 'button',
                    className: 'qnc-agent-use-btn',
                    disabled: commonMissing.length > 0 || busy,
                    onClick: event => { event.stopPropagation(); startAgent(item) },
                  }, uiText('使用'), h(CreatorIcon, { name: 'arrowRight', size: 12 }))))
            })) : null,
            data && !shown.length ? h('section', { className: 'qnc-studio-empty' },
              h(CreatorIcon, { name: filter === 'favorites' && !query ? 'star' : 'book', size: 26 }),
              h('h2', null, query ? uiText('没有匹配的智能体') : filter === 'favorites' ? uiText('还没有收藏的智能体') : uiText('从第一个智能体开始')),
              h('p', null, (query || filter === 'favorites') ? uiText('试试更换关键词或清空筛选条件') : uiText('点右上方「新建智能体」或在工作台直接描述课题')),
              (query || filter === 'favorites')
                ? h('button', { type: 'button', className: 'qnc-btn-outline', onClick: () => { setQuery(''); setFilter('all') } }, uiText('清空筛选'))
                : h('button', { type: 'button', className: 'qnc-studio-primary', onClick: () => onRoute({ tab: 'home', view: 'workbench' }) }, uiText('前往工作台'))) : null,
            !query && filter === 'all' && draftExperiments.length ? h('section', { className: 'qnc-drafts-section' },
              h('button', {
                type: 'button',
                className: 'qnc-drafts-toggle',
                'aria-expanded': draftsOpen,
                onClick: () => setDraftsOpen(v => !v),
              },
                h(CreatorIcon, { name: 'chevronRight', size: 13 }),
                uiText('未保存的创造记录'),
                h('span', { className: 'qnc-drafts-count' }, draftExperiments.length)),
              draftsOpen ? h('div', { className: 'qnc-drafts-card' }, draftExperiments.map(item => h('div', { key: item.id, className: 'qnc-draft-row' },
                h('button', {
                  type: 'button',
                  className: 'qnc-draft-main-btn',
                  onClick: () => { setDetailBeforeRecords(null); setSelectedId(item.id); setRecords(true) },
                },
                  h('span', { className: 'qnc-draft-main-left' },
                    h('strong', null, item.name),
                    h('span', { className: 'qnc-draft-plain-status' }, creatorDraftStatus(item))),
                  h('span', { className: 'qnc-draft-chev', 'aria-hidden': true }, h(CreatorIcon, { name: 'chevronRight', size: 13 }))),
                h('button', {
                  type: 'button',
                  className: 'qnc-draft-trash',
                  disabled: hidingDraftId === item.id,
                  title: uiText('删除未保存记录'),
                  'aria-label': `${uiText('删除未保存记录')} ${item.name}`,
                  onClick: () => hideDraftExperiment(item),
                }, h(CreatorIcon, { name: 'trash', size: 13 }))))) : null) : null)) : null,
        legacy ? h(LegacyAgentsTab, { entries: props.entries, focusProfile: props.focusProfile, onLinkPicker: props.onLinkPicker, onStartAgent: startAgent, canStartAgent: !commonMissing.length }) : null,
        !library && !legacy ? h('div', { className: 'qnc-studio-shell' },
          h(StudioWorkspaceRail, {
            open: railOpen,
            onClose: () => toggleRail(false),
            historyError: historyError?.sessionId === currentSessionId ? historyError.message : null,
            onRetryHistory: !native.sessionListReady && !busy && (connected || error) ? retryHistory : null,
            defaultRoot: defaultWorkspace,
            pendingAuthorizations: data?.pendingAuthorizations,
            activeRoot: activeWorkspace,
            recentWorkspaces: data?.recentWorkspaces,
            conversations: native.sessionListReady && storagePrefix && loadedPrefix === storagePrefix ? conversations : null,
            currentSessionId,
            canPickDirectory: native.canPickDirectory,
            busy: workspaceBusy || busy,
            convBusy,
            onNewTask: () => freshTask(),
            onSelectWorkspace: selectWorkspace,
            onNewTaskInWorkspace: newTaskInWorkspace,
            onRevealWorkspace: revealWorkspace,
            onPickDirectory: props.creatorPickDirectory,
            onResume: resume,
            onManage: manageConversation,
          }),
          railOpen ? h('div', { className: 'qnc-rail-scrim', 'aria-hidden': true, onClick: () => toggleRail(false) }) : null,
          h('div', { className: 'qnc-studio-main', 'data-welcome': !sessionStarted ? '1' : undefined },
            h('div', { className: 'qnc-studio-session-tools', 'data-active-session': sessionStarted || route.view === 'agent' ? '1' : undefined },
              h('div', { className: 'qnc-session-left' },
                !railOpen ? h('button', {
                  type: 'button',
                  className: 'qnc-rail-icon',
                  'aria-pressed': false,
                  title: uiText('展开侧栏'),
                  'aria-label': uiText('展开侧栏'),
                  onClick: () => toggleRail(true),
                }, h(CreatorIcon, { name: 'sidebar', size: 15 })) : null,
                sessionStarted && data ? h('div', { className: 'qnc-session-crumb' },
                  h(StudioWorkspaceControl, { ...workspaceControlProps, variant: 'crumb' }),
                  h('span', { className: 'qnc-session-crumb-sep', 'aria-hidden': true }, '/'),
                  h('span', { className: 'qnc-session-crumb-title', title: activeSessionTitle }, activeSessionTitle))
                  : route.view === 'agent' ? h('span', { className: 'qnc-session-crumb-title' }, target.name) : null),
              h('div', null,
                ['standard', 'creator', 'agent'].includes(target.kind) && sessionStarted ? h(StudioOptimizationControl, {
                  sessionId: currentSessionId,
                  refinement: review,
                  csrfToken: data?.csrfToken,
                  sessionOptimizationPreferences: currentSessionId ? (data?.optimizationPreferences?.[currentSessionId] ?? null) : null,
                  onSaveOptimizationPreferences: saveOptimizationPreferences,
                  locked: busy || !currentSessionId || Boolean(sessionStates[currentSessionId]?.phase && sessionStates[currentSessionId].phase !== 'plain'),
                  variant: 'util',
                  onError: msg => setError(msg || null),
                }) : null,
                quickSave ? h(SaveAgentButton, {key:JSON.stringify([recordsContextKey,quickSave.id,quickSave.versionId,quickSave.digest]),
                  className:'qnc-util-btn',saving:librarySaving,disabled:!!saving,requiresInstall:quickSave.requiresInstall,
                  onSave:()=>saveSelectedVersion({...quickSave,scope:recordsContextKey,profile:saveProfileKey,quick:true})}) : null,
                showRecordsBtn ? h('button', {
                  ref: recordsButton,
                  type: 'button',
                  className: 'qnc-util-btn',
                  'aria-expanded': recordPanelVisible,
                  onClick: toggleDrawer,
                },
                  h(CreatorIcon, { name: 'layers', size: 14 }),
                  uiText('版本与组件'),
                  drawerNotify ? h('span', { className: 'qnc-notify-dot', 'data-tone': drawerNotifyWarn ? 'warn' : undefined, 'aria-hidden': true }) : null) : null,
                sessionStarted && target.kind === 'standard' ? h('button', {
                  type: 'button',
                  className: 'qnc-util-btn',
                  disabled: busy || !canOpen || !currentSessionId,
                  'aria-expanded': saveDrawerOpen,
                  onClick: openSaveDrawer,
                }, h(CreatorIcon, { name: 'spark', size: 14 }), uiText('保存智能体')) : null,
                !railOpen && (sessionStarted || route.view === 'agent') ? h('button', { type: 'button', className: 'qnc-util-btn', disabled: busy || !canOpen, onClick: () => freshTask() }, h(CreatorIcon, { name: 'plus', size: 14 }), uiText('新任务')) : null,
                route.view === 'agent' ? h('button', { type: 'button', className: 'qnc-util-btn', disabled: busy || !canOpen, onClick: () => freshTask(undefined, { toWorkbench: true }) }, uiText('返回工作台')) : null)),
            startupText ? h('section', { className:'qnc-current-agent', role:'status' },
              h('div', { className:'qnc-current-agent-copy' },
                h('strong', null, actual.name, ' · ', startup.versionId),
                h('small', null, startupJob?.failed && startupJob.operationId===startup.operationId ? uiText('启动检查未完成，请核对原会话和检查记录') : startupText)),
              h('div', { className:'qnc-current-agent-actions' },
                startup.phase==='interrupted' && startup.operationId ? h('button', {type:'button',className:'qnc-btn-outline',disabled:busy || !!startupJob?.running,onClick:resumeStartup}, uiText('继续启动检查')) : null,
                h('button',{type:'button',className:'qnc-btn-outline',onClick:()=>openDrawer('components')},uiText('查看检查')))) :
            !recordPanelVisible && librarySaveNotice?.scope===recordsContextKey && librarySaveNotice.id===actual?.id
              ? h('div',{role:'status',className:'qnc-current-agent'},messageText(librarySaveNotice.message),
                h('button',{type:'button',onClick:()=>setLibrarySaveNotice(null)},uiText('关闭'))) : null,
            showDecisionBanner ? h('section', { className: 'qnc-current-agent', 'aria-label': uiText('当前智能体') },
              h('span', { className: 'qnc-studio-avatar', 'aria-hidden': true }, h(CreatorIcon, { name: 'workflow', size: 16 })),
              h('div', { className: 'qnc-current-agent-copy' },
                h('strong', { title: actual.name }, actual.name),
                h('small', null, currentVersion.id, ' · ', currentVersionFailed ? uiText('启动待检查') : uiText('待保存'))),
              h('div', { className: 'qnc-current-agent-actions' },
                currentSaveRequest ? h(React.Fragment, null,
                  h('button', { type: 'button', disabled: busy || !!saving, onClick: () => decideSave(currentSaveRequest.id, 'dismiss') }, uiText('暂不保存')),
                  h(SaveAgentButton, {key:currentSaveRequest.id,className:'qnc-studio-primary',requiresInstall:currentVersion.application==='temporary',
                    disabled:busy || !!saving || currentVersionFailed,saving:saving===currentSaveRequest.id,onSave:()=>decideSave(currentSaveRequest.id,'confirm')}))
                  : h('button', { type: 'button', className: 'qnc-btn-outline', onClick: () => openDrawer('components') }, uiText('查看检查')))) : null,
            data?.presetWaits?.some(row=>row.sessionId===currentSessionId)
              ? h('div', { className:'qnc-configuration-ready', role:'status' }, uiText('正在等待共享配置，完成后自动继续。')) : null,
            pendingAuthorizations.map(request => h(StudioTaskAuthorization, { key: JSON.stringify([request.ownerSessionId, request.requestId]), request, sessionId: connected.reference.sessionId, csrfToken: data.csrfToken, onDecided: authorized })),
            !(recordPanelVisible && drawerTab === 'components') ? configurationPrompts.map(job => h(StudioApiConfiguration, { key: configurationPromptKey(job), job, sessionId: connected.reference.sessionId, inline: true, onLater: () => setConfigurationDismissed(value => ({ ...value, [configurationPromptKey(job)]: true })), onUpdated: result => configured(job, result) })) : null,
            currentContinuations.filter(item => item.ready).map(item => h('div', { key: item.requestId, className: 'qnc-configuration-ready', role: 'status' }, h('span', null, item.blocked ? uiText('需核对上一操作结果') : item.error || (item.kind === 'authorization' ? uiText('服务已获授权') : uiText('组件已就绪'))), h('button', { disabled: item.blocked || busy || sessionStates[item.ownerSessionId]?.running || sessionStates[item.ownerSessionId]?.phase && sessionStates[item.ownerSessionId]?.phase !== 'plain', onClick: () => continueConfiguration(item) }, uiText('继续当前任务')))),
            missing.length ? h('div', { className: 'qnc-creator-alert', role: 'alert' }, uiText('对话尚未就绪：'), [...new Set(missing)].join('、'), h('button', { onClick: retry, disabled: busy }, uiText('重新连接'))) : null,
            !connected ? h('div', { className: 'qnc-studio-connecting', role: 'status' }, busy || !data ? h('span', { className: 'qnc-spinner' }) : null, busy || !data ? uiText('正在准备原生输入框…') : uiText('连接后即可开始对话')) :
              h('div', { ref: convHostRef, className: 'qnc-studio-conversation', 'aria-busy': busy, inert: busy ? '' : undefined },
                h(CreatorConversationBoundary, { key: `${connected.reference.sessionId}:${connected.number}`, onRetry: retry },
                  h(SessionProvider, { session: connected.reference }, renderSlot(target.kind === 'creator' ? CREATOR_SLOT : AGENT_SLOT, {
                    expectedPresetId: target.presetId, targetName: target.name, landing: route.view, agents, favorites,
                    defaultWorkspace, activeWorkspace, isCustomWorkspace, railOpen,
                    onExpandRail: () => toggleRail(true),
                    onOpenLibrary: () => onRoute({ tab: 'agents', view: 'library' }),
                    workspaceControl: data && !sessionStarted ? h(StudioWorkspaceControl, { ...workspaceControlProps, variant: 'dock' }) : null,
                    optimizationControl: ['standard', 'creator', 'agent'].includes(target.kind) && !sessionStarted ? h(StudioOptimizationControl, {
                      sessionId: currentSessionId,
                      refinement: currentSessionId ? data?.taskRefinements?.[currentSessionId] : null,
                      sessionOptimizationPreferences: currentSessionId ? (data?.optimizationPreferences?.[currentSessionId] ?? null) : null,
                      onSaveOptimizationPreferences: saveOptimizationPreferences,
                      locked: busy || !currentSessionId || Boolean(sessionStates[currentSessionId]?.phase && sessionStates[currentSessionId].phase !== 'plain'),
                      variant: 'dock',
                      onError: msg => setError(msg || null),
                    }) : null,
                    onManageConversation: manageConversation, convBusy,
                    seed: seed?.key === sessionKey ? seed : null, onSeedConsumed: consumeSeed, onSessionState, onCreate: showCreator, onEnterCreator: () => enterCreatorMode(''), onSelectAgent: startAgent, onResume: resume, switching: busy,
                  })))),
            recordPanelVisible ? h(CreatorRecords, {
              ...recordsDrawerProps,
              drawerTab,
              onChangeTab: setDrawerTab,
              showComponentsTab: true,
              componentRows: componentDisplayRows,
              componentJobsError: !!data?.componentJobsError,
              componentBusy,
              onComponentAction: componentAction,
              onBindComponent: bindComponent,
              onConfigured: configured,
              sessionId: currentSessionId,
              currentVersion: drawerVersion,
              latestTask: latestVersionTask(data, currentSessionId, recordSummary, drawerVersion),
              onRecheck: drawerVersion ? () => seedMessage((uiText("请对 ") + (recordSummary.id) + " " + (drawerVersion.id) + uiText(" 执行 preflight，核对当前启动配置。不要运行病例评测、修改智能体源码或替我保存。"))) : undefined,
              needsConfigCount: configurationComponentCount,
              activeComponentCount,
            }) : null,
            saveDrawerOpen && currentSessionId ? h(StudioSaveAgentDrawer, {
              sessionId: currentSessionId,
              csrfToken: data?.csrfToken,
              onClose: () => setSaveDrawerOpen(false),
              onSaved: agent => {
                setData(value => value ? { ...value, agents: mergeSavedAgentReceipt(value.agents || [], agent) } : value)
                setReload(x => x + 1)
                if (typeof window.CustomEvent === 'function') window.dispatchEvent?.(new window.CustomEvent('qingnang:agents-changed'))
              },
            }) : null)) : null,
        library && recordPanelVisible ? h(CreatorRecords, {
          ...recordsDrawerProps,
          onBack: detailBeforeRecords ? () => {
            const prev = detailBeforeRecords
            setRecords(false)
            setDetailBeforeRecords(null)
            setAgentDetail(agents.find(item => item.id === prev.id) || prev)
          } : undefined,
          showComponentsTab: false,
          onResumeOwner: resumeRecordOwner,
          canResumeOwner: canOpen && !!recordOwner && !busy && (!librarySaving || libraryApproval?.token.id === recordSelectionId),
          saveApproval: libraryApproval && libraryApproval.token.scope===recordsContextKey &&
            libraryApproval.token.profile===saveProfileKey && libraryApproval.token.id===recordSelectionId &&
            libraryApproval.token.ownerSessionId===recordSummary?.ownerSessionId
            ? h(SessionProvider, { session: libraryApproval.reference }, renderSlot(AGENT_SLOT, {
                expectedPresetId: libraryApproval.presetId, approvalOnly: libraryApproval.token,
              })) : null,
        }) : null,
        agentDetail ? h('div', { className: 'qnc-studio-detail', role: 'dialog', 'aria-label': uiText('智能体详情') },
          h('div', { className: 'qnc-detail-head' },
            h('h2', { ref: agentDetailTitle, tabIndex: -1 }, agentDetail.name),
            h('button', { type: 'button', 'aria-label': uiText('关闭智能体详情'), onClick: closeAgentDetail }, h(CreatorIcon, { name: 'close', size: 16 }))),
          agentActionError ? h('div', { className: 'qnc-creator-alert', role: 'alert', style: { margin: '0 0 12px' } }, agentActionError) : null,
          renamingAgent ? h('div', { className: 'qnc-inline-box' },
            h('input', { type: 'text', value: renameValue, maxLength: 200, 'aria-label': uiText('智能体名称'), onChange: event => setRenameValue(event.target.value), onKeyDown: event => { if (event.key === 'Enter') renameSavedAgent() } }),
            h('div', { className: 'qnc-studio-actions' },
              h('button', { type: 'button', className: 'qnc-detail-ghost', disabled: !!agentActionBusy, onClick: () => { setRenamingAgent(false); setRenameValue(agentDetail.name); setAgentActionError(null) } }, uiText('取消')),
              h('button', { type: 'button', className: 'qnc-studio-primary', style: { height: 30, padding: '0 12px', fontSize: 12 }, disabled: !!agentActionBusy || !renameValue.trim(), onClick: renameSavedAgent }, agentActionBusy === 'rename' ? uiText('保存中…') : uiText('保存名称')))) : null,
          removingAgent ? h('div', { className: 'qnc-inline-box' },
            h('p', null, uiText('仅从「我的智能体」列表移除，保留底层版本与审计记录。')),
            h('div', { className: 'qnc-studio-actions' },
              h('button', { type: 'button', className: 'qnc-detail-ghost', disabled: !!agentActionBusy, onClick: () => { setRemovingAgent(false); setAgentActionError(null) } }, uiText('取消')),
              h('button', { type: 'button', className: 'qnc-studio-primary', style: { height: 30, padding: '0 12px', fontSize: 12 }, disabled: !!agentActionBusy, onClick: removeSavedAgent }, agentActionBusy === 'remove' ? uiText('移除中…') : uiText('确认移除')))) : null,
          h('p', { className: 'qnc-detail-desc' }, agentDetail.description || uiText('已保存的医学智能体')),
          (agentDetail.tools || []).length ? h('div', { className: 'qnc-studio-tags' }, (agentDetail.tools || []).map(name => h('span', { key: name }, toolLabel(name)))) : null,
          h('dl', { className: 'qnc-detail-dl' },
            h('dt', null, uiText('版本')),
            h('dd', null, h('span', { className: 'qnc-ver-pill' }, agentDetail.version)),
            h('dt', null, uiText('验证状态')),
            h('dd', null, h('span', { className: 'qnc-status-pill' }, creatorEvidence(agentDetail.evidence))),
            agentDetail.publishedAt ? h(React.Fragment, null,
              h('dt', null, uiText('更新时间')),
              h('dd', null, fmtDate(agentDetail.publishedAt))) : null),
          agentDetail.presetId ? h('details', { className: 'qnc-tech-disclosure' },
            h('summary', null, uiText('技术信息')),
            h('div', { className: 'qnc-tech-code' }, 'Preset ID: ', agentDetail.presetId)) : null,
          h('div', { className: 'qnc-detail-primary-row' },
            h('button', { type: 'button', className: 'qnc-btn-outline', disabled: !!agentActionBusy, onClick: () => { setDetailBeforeRecords(agentDetail); setSelectedId(agentDetail.id); setAgentDetail(null); setRecords(true) } }, uiText('版本记录')),
            h('button', { type: 'button', className: 'qnc-studio-primary', disabled: busy || !!agentActionBusy || !!commonMissing.length, onClick: () => startAgent(agentDetail) }, uiText('使用智能体'))),
          h('div', { className: 'qnc-detail-manage-row' },
            h('button', { type: 'button', className: 'qnc-detail-ghost', disabled: !!agentActionBusy, onClick: () => { setRemovingAgent(false); setRenamingAgent(value => !value); setRenameValue(agentDetail.name); setAgentActionError(null) } }, uiText('重命名')),
            h('button', { type: 'button', className: 'qnc-detail-ghost qnc-detail-danger', disabled: !!agentActionBusy, onClick: () => { setRenamingAgent(false); setRemovingAgent(value => !value); setAgentActionError(null) } }, uiText('从列表移除')))) : null)
    }


    /* ---------------- isolated task runtime ---------------- */
    function TaskTab({ focusId, focusRequest }) {
      const frame = useRef(null)
      const [status, setStatus] = useState('loading')
      const [message, setMessage] = useState(uiText('加载中…'))
      const [attempt, setAttempt] = useState(0)
      useEffect(() => {
        const receive = event => {
          if (event.origin !== window.location.origin || event.source !== frame.current?.contentWindow || event.data?.type !== 'qingnang-task-ui') return
          if (!['ready', 'error'].includes(event.data.status)) return
          setStatus(event.data.status)
          if (event.data.message) setMessage(String(event.data.message))
        }
        window.addEventListener('message', receive)
        return () => window.removeEventListener('message', receive)
      }, [])
      const retry = () => { setStatus('loading'); setMessage(uiText('加载中…')); setAttempt(v => v + 1) }
      return h('section', { className: 'qnc-task', 'aria-label': uiText('能力星图'), 'data-status': status },
        h('iframe', { 'data-qingnang-frame':'atlas',
          key: attempt, ref: frame, className: 'qnc-task-frame', title: uiText('书生·青囊能力星图'), src: '/api/qingnang-creator/task-ui' + (focusId ? '#focus=' + encodeURIComponent(focusId) + (focusRequest ? '&request=' + focusRequest : '') : ''),
          onLoad: () => {
            try {
              const doc = frame.current?.contentDocument
              const loaded = doc?.body?.dataset.taskStatus
              if (loaded === 'ready') setStatus('ready')
              else if (loaded === 'loading' || loaded === 'error') setStatus('loaded')
              else { setStatus('error'); setMessage(uiText('任务界面不可用')) }
            } catch { setStatus('error'); setMessage(uiText('任务界面无法读取')) }
          },
          onError: () => { setStatus('error'); setMessage(uiText('任务界面加载失败')) },
        }),
        status === 'loading' || status === 'error' ? h('div', { className: 'qnc-task-status', role: status === 'error' ? 'alert' : 'status' },
          status === 'loading' ? h('span', { className: 'qnc-spinner' }) : null,
          message,
          status === 'error' ? h('button', { className: 'qnc-btn', onClick: retry }, uiText('重试')) : null) : null)
    }

    // Uses the same React-hosted, same-origin isolated asset route as TaskTab.
    function MarketTab({ onOpenMap }) {
      const frame=useRef(null)
      useEffect(()=>{
        const receive=async event=>{
          if(event.origin!==window.location.origin||event.source!==frame.current?.contentWindow)return
          const d=event.data
          if(!d||typeof d!=='object'||Array.isArray(d)||d.type!=='qingnang-market-ui')return
          if(d.action==='map'&&Object.keys(d).sort().join(',')==='action,id,type'&&typeof d.id==='string'&&d.id.length<1024){
            try {const r=await fetch('/api/qingnang-creator/market/entry?id='+encodeURIComponent(d.id));if(r.ok){const row=await r.json();if(row.nativeEntryId)onOpenMap(row.nativeEntryId)}}catch{}
          }
        }
        window.addEventListener('message',receive);return()=>window.removeEventListener('message',receive)
      },[onOpenMap])
      return h('iframe',{'data-qingnang-frame':'market',ref:frame,className:'qnc-task-frame',title:uiText('书生·青囊组件生态'),src:'/api/qingnang-creator/market-ui',style:{width:'100%',height:'100%',border:0}})
    }

    /* ---------------- main panel ---------------- */
    function QingNangPanel(props) {
      injectCss()
      const [locale, setLocale] = useUiLocale()
      const [route, setRoute] = useState({ tab: 'home', view: 'workbench' })
      const homeRoute=useRef({tab:'home',view:'workbench'})
      if(route.tab==='home')homeRoute.current=route
      const [data, setData] = useState(null), [focusId, setFocusId] = useState(null), [picker, setPicker] = useState(null)
      const [composeRequest, setComposeRequest] = useState(null)
      const [marketVisited, setMarketVisited] = useState(false)
      const [taskVisited, setTaskVisited] = useState(false)
      const [focusRequest, setFocusRequest] = useState(0)
      const [homeResetSeq, setHomeResetSeq] = useState(0)
      const [pluginVersion, setPluginVersion] = useState(null)
      const [versionOpen, setVersionOpen] = useState(false)
      const [updateChecking, setUpdateChecking] = useState(false)
      const [updateResult, setUpdateResult] = useState(null)
      const requestId = useRef(0)
      useEffect(() => {
        const controller = new AbortController()
        api('/creator/version', { signal: controller.signal }).then(v => { if (!controller.signal.aborted && v?.version) setPluginVersion(v) }).catch(() => {})
        return () => controller.abort()
      }, [])
      const checkUpdate = async () => {
        if (updateChecking) return
        setUpdateChecking(true)
        setUpdateResult(null)
        try { setUpdateResult(await api('/creator/check-update')) }
        catch { setUpdateResult({ current: pluginVersion?.version || '', error: 'unavailable', releaseUrl: pluginVersion?.releasesUrl || 'https://github.com/uni-medical/Sage-Med-Harness/releases' }) }
        finally { setUpdateChecking(false) }
      }
      useEffect(() => {
        if (route.view !== 'legacy' || data) return
        const controller = new AbortController()
        api('/catalog', { signal: controller.signal }).then(value => { if (!controller.signal.aborted) setData(value) }).catch(() => {})
        return () => controller.abort()
      }, [route.view, data])
      const preloadTab = tab => { if (tab === 'eco') setMarketVisited(true); if (tab === 'task') setTaskVisited(true) }
      const goHome = () => {
        const home = { tab: 'home', view: 'workbench' }
        homeRoute.current = home
        setRoute(home)
        setHomeResetSeq(n => n + 1)
      }
      const navigate = tab => {
        preloadTab(tab)
        if (tab === 'home') {
          if (route.tab === 'home') goHome()
          else setRoute(homeRoute.current)
          return
        }
        setRoute(previous => ['eco', 'task'].includes(tab) ? { ...previous, tab } : { tab, view: 'library' })
      }
      useEffect(() => {
        const timer = setTimeout(() => { setMarketVisited(true); setTaskVisited(true) }, 1800)
        return () => clearTimeout(timer)
      }, [])
      const compose = async rows => {
        const entries = rows.map(row => {
          const formal = row.install?.formalInventory
            ? `\n  ${uiText(row.nativeEntryId ? '已找到对应版本的正式制品。可用 create install 安装到指定的 Profile。' : '导入对应版本的正式制品后，可用 create install 安装到指定的 Profile。')}`
            : ''
          return `- ${row.name} (${row.nativeEntryId || row.id})${row.mechanism ? ` [${row.mechanism}]` : ''}${row.sourceUrl ? `\n  ${uiText('来源条目：')}${row.sourceUrl}` : ''}${formal}`
        })
        const text = uiText("请围绕以下目录组件创造一个可执行的医学智能体。先核对输入输出、来源和可执行接口，再建立任务与试跑；目录关联本身不代表组件已经安装或验证。\n") + entries.join('\n')
        setComposeRequest({ id: ++requestId.current, text }); setRoute({ tab: 'home', view: 'creator', sessionKey: 'creator' })
      }
      return h('div', { className: 'qnc-root qnc-root-creator qnc-root-studio', lang:locale==='en'?'en':'zh-CN' },
        h('header', { className: 'qnc-header' },
          h('button', { className: 'qnc-brand', onClick: goHome, 'aria-label': uiText('书生·青囊工作台') }, h(BrandMark, null), uiText('书生·青囊')),
          h('nav', { className: 'qnc-tabs', 'aria-label': uiText('主导航') }, [['home', uiText('工作台')], ['agents', uiText('我的智能体')], ['eco', uiText('组件生态')], ['task', uiText('能力星图')]].map(([key, label]) =>
            h('button', { key, className: 'qnc-tab', 'data-active': route.tab === key ? '1' : '0', 'aria-current': route.tab === key ? 'page' : undefined, onMouseEnter: () => preloadTab(key), onFocus: () => preloadTab(key), onClick: () => navigate(key) }, label))),
          h('div', { className: 'qnc-header-right' },
            pluginVersion?.version ? h('button', { type: 'button', className: 'qnc-version-btn', 'aria-expanded': versionOpen, onClick: () => setVersionOpen(v => !v), title: uiText('版本与更新') }, `v${pluginVersion.version}`) : null,
            versionOpen && pluginVersion ? h('div', { className: 'qnc-version-pop', role: 'dialog', 'aria-label': uiText('版本与更新') },
              h('div', { className: 'qnc-version-pop-head' },
                h('strong', null, `Sage Med-Harness v${pluginVersion.version}`),
                h('button', { type: 'button', 'aria-label': uiText('关闭'), onClick: () => setVersionOpen(false) }, '✕')),
              updateResult ? (updateResult.error
                ? h('p', null, uiText('检查失败'))
                : updateResult.updateAvailable
                  ? h('p', null, `${uiText('发现新版本')} v${updateResult.latest}`)
                  : h('p', null, uiText('已是最新版本'))) : null,
              h('div', { className: 'qnc-version-pop-actions' },
                h('button', { type: 'button', disabled: updateChecking, onClick: checkUpdate }, updateChecking ? uiText('检查中…') : uiText('检查更新')),
                h('a', { href: updateResult?.releaseUrl || pluginVersion.releasesUrl, target: '_blank', rel: 'noreferrer' }, uiText('发布页')))) : null,
            h('div', { className:'qnc-locale', role:'group', 'aria-label':uiText('语言') },
              h('button', {type:'button','aria-pressed':locale==='en',onClick:()=>setLocale('en')}, 'EN'),
              h('button', {type:'button','aria-pressed':locale==='zh',onClick:()=>setLocale('zh')}, '中文')))),
        h('div', { className: 'qnc-body' },
          // Keep the native session provider mounted while browsing the ecosystem/atlas.
          h('div', { className: 'qnc-studio-host', hidden: !['home', 'agents'].includes(route.tab) }, h(AgentsTab, {
            route, onRoute: setRoute, composeRequest, homeResetSeq, entries: data?.entries || [],
            onLinkPicker: (editing, setEditing) => setPicker({ editing, setEditing }),
            SessionProvider: props.SessionProvider, renderSlot: props.renderSlot,
            useCreatorNative: props.useCreatorNative, creatorOpen: props.creatorOpen, agentOpen: props.agentOpen,
            creatorRelease: props.creatorRelease, creatorSwitch: props.creatorSwitch, creatorSend: props.creatorSend, creatorRefreshHistory:props.creatorRefreshHistory,
            creatorPickDirectory: props.creatorPickDirectory, creatorSyncConversation: props.creatorSyncConversation,
          })),
          taskVisited ? h('div', { className: 'qnc-studio-host', hidden: route.tab !== 'task', inert: route.tab !== 'task' ? '' : undefined }, h(TaskTab, { focusId, focusRequest })) : null,
          marketVisited ? h('div', { className: 'qnc-studio-host', hidden: route.tab !== 'eco' }, h(MarketTab, { onOpenMap: id => { setFocusId(id); setFocusRequest(value => value + 1); navigate('task') } })) : null,
          picker ? h('div', { className: 'qnc-drawer' }, h('div', { className: 'qnc-drawer-head' }, h('h3', null, uiText('添加关联组件')), h('button', { className: 'qnc-btn', onClick: () => setPicker(null) }, uiText('关闭'))),
            h('div', { className: 'qnc-drawer-body' }, h(LinkPicker, { entries: data?.entries || [], onPick: row => { picker.setEditing({ ...picker.editing, linked: [...picker.editing.linked, { id: row.id, name: row.name }] }); setPicker(null) } }))) : null))
    }


    function LinkPicker({ entries, onPick }) {
      const [q, setQ] = useState('')
      const rows = useMemo(() => {
        const s = q.trim().toLowerCase()
        if (!s) return entries.filter(e => typeof e.stars === 'number').sort((a, b) => b.stars - a.stars).slice(0, 15)
        return entries.filter(e => (e.name || '').toLowerCase().includes(s) || (e.desc || '').toLowerCase().includes(s)).slice(0, 20)
      }, [q, entries])
      return h('div', null,
        h('input', { className: 'qnc-input', style: { width: '100%', marginBottom: 8 }, placeholder: uiText('搜索组件（名称/描述）'), value: q, onChange: e => setQ(e.target.value), autoFocus: true }),
        rows.map(e => h('div', { key: e.id, className: 'qnc-agent-item', onClick: () => onPick(e) },
          h('div', { style: { fontWeight: 600 } }, e.name, h(Stars, { v: e.stars })),
          h('div', { className: 'qnc-muted' }, e.id))))
    }

    /* ---------------- sidebar icon ---------------- */
    function PanelIconButton(props) {
      injectCss()
      useUiLocale()
      const ctx = props?.ctx ?? null
      const onClick = () => {
        try { ctx?.layout?.selectPanel?.('qingnang-creator') } catch { /* noop */ }
      }
      return h('button', {
        className: 'qnc-iconbtn', onClick, title: 'Sage Med-Harness', 'aria-label': 'Sage Med-Harness',
      }, h(BrandMark, { size: 22 }))
    }

    return {
      inject: ['slots', 'locale', 'layout', 'uiWorkspace'],
      apply(ctx) {
        try { ctx.locale?.register?.('qingnang-creator', { zh: {}, en: {} }) } catch { /* optional */ }
        const regs = []
        const creatorBridge = createCreatorBridge(ctx)
        regs.push(mountNativePicker(ctx))
        regs.push(ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
          { name: 'sidebar.panellist', id: 'qingnang-creator', order: 60, label: 'Sage Med-Harness' },
          (p) => h(PanelIconButton, { ...p, ctx }))))
        regs.push(ctx.slots.inject('main', () => ctx.slots.register(
          {
            name: 'main', key: 'qingnang-creator',
            children: { [CREATOR_SLOT]: { kind: 'single', scope: 'session' }, [AGENT_SLOT]: { kind: 'single', scope: 'session' } },
            inject: () => ({
              hooks: { creatorNative: creatorBridge.source },
              creatorOpen: creatorBridge.open, agentOpen: creatorBridge.openPreset, creatorRelease: creatorBridge.release, creatorSend: creatorBridge.send, creatorSwitch: creatorBridge.switchBlank, creatorRefreshHistory:creatorBridge.refreshHistory,
              creatorPickDirectory: creatorBridge.pickDirectory, creatorSyncConversation: creatorBridge.syncConversation,
            }),
          },
          (p) => h(QingNangPanel, { ...p, ctx }))))
        regs.push(ctx.slots.inject(CREATOR_SLOT, () => ctx.slots.register(
          { name: CREATOR_SLOT }, CreatorConversation)))
        regs.push(ctx.slots.inject(AGENT_SLOT, () => ctx.slots.register(
          { name: AGENT_SLOT }, PresetConversation)))
        return () => {
          creatorBridge.dispose()
          for (const r of regs) { try { r?.() } catch { /* noop */ } }
        }
      },
    }
  },
})
