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

/* Approved task-first studio. Native conversation controls retain the Host's own styles. */
.qnc-root-studio{--qnc-studio-bg:light-dark(#fafbf8,#171c19);--qnc-studio-paper:light-dark(#fff,#202722);--qnc-studio-ink:light-dark(#21382e,#e8eee9);--qnc-studio-muted:light-dark(#738076,#a2afa5);--qnc-studio-line:light-dark(#e1e7df,#36433a);--qnc-studio-soft:light-dark(#f0f4ed,#2a362d);--qnc-studio-pine:light-dark(#2d604a,#b4d3bd);--qnc-studio-on:light-dark(#fff,#193122);background:var(--qnc-studio-bg);color:var(--qnc-studio-ink);font-family:'Segoe UI','Microsoft YaHei UI','Microsoft YaHei',sans-serif;container-type:inline-size}
.qnc-root-studio .qnc-header{padding:0 28px;gap:30px;min-height:68px;background:var(--qnc-studio-paper);border-bottom:1px solid var(--qnc-studio-line);flex-shrink:0}
.qnc-root-studio .qnc-brand{border:0;padding:0;background:transparent;color:inherit;font-size:17px;font-weight:500;letter-spacing:2px;cursor:pointer}
.qnc-root-studio[lang="en"] .qnc-brand{letter-spacing:-0.01em;font-weight:600;font-family:'Segoe UI',-apple-system,BlinkMacSystemFont,sans-serif}
.qnc-root-studio .qnc-tabs{gap:19px;align-self:stretch;overflow:visible;align-items:stretch}
.qnc-root-studio .qnc-tab{position:relative;border:0;border-radius:0;min-height:50px;padding:0 3px;color:var(--qnc-studio-muted);font-size:13px;background:transparent;white-space:nowrap}
.qnc-root-studio .qnc-tab[data-active="1"]{font-weight:500;color:var(--qnc-studio-pine);background:transparent}
.qnc-root-studio .qnc-tab[data-active="1"]:after{content:'';position:absolute;bottom:-1px;left:3px;right:3px;height:2px;background:var(--qnc-studio-pine)}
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
.qnc-studio .qnc-studio-link{color:var(--qnc-studio-pine);font-size:12px;padding:4px 6px}
.qnc-studio :where(h1):not(:where(.qnc-studio-composer *, .qnc-studio-live *)),.qnc-studio :where(h2):not(:where(.qnc-studio-composer *, .qnc-studio-live *)),.qnc-studio :where(h3):not(:where(.qnc-studio-composer *, .qnc-studio-live *)),.qnc-studio :where(p):not(:where(.qnc-studio-composer *, .qnc-studio-live *)){margin:0}
.qnc-studio :where(h2):not(:where(.qnc-studio-composer *, .qnc-studio-live *)){font-size:18px;font-weight:500}.qnc-studio :where(h3):not(:where(.qnc-studio-composer *, .qnc-studio-live *)){font-size:14px;font-weight:500}
.qnc-studio :where(small):not(:where(.qnc-studio-composer *, .qnc-studio-live *)){font-size:12px;color:var(--qnc-studio-muted)}
.qnc-studio-session-tools{display:flex;align-items:center;gap:12px;justify-content:space-between;padding:13px 24px 0;min-height:42px;flex-shrink:0;font-size:12px;color:var(--qnc-studio-muted);flex-wrap:wrap}
.qnc-component-jobs{overflow:auto;min-height:0;flex:1}.qnc-component-job{padding:18px 20px;border-bottom:1px solid var(--qnc-studio-line)}.qnc-component-job:last-child{border:0}.qnc-component-job>div:first-child{display:flex;gap:6px 10px;align-items:center;flex-wrap:wrap;font-size:12px}.qnc-component-job strong{flex-basis:100%;overflow-wrap:anywhere;font-weight:600;font-size:13px}.qnc-component-job small{color:var(--qnc-studio-muted)}.qnc-component-job pre{max-height:220px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;font-size:11px}.qnc-component-job summary{cursor:pointer;font-size:12px;color:var(--qnc-studio-muted);margin-top:10px}.qnc-component-job .qnc-studio-actions{justify-content:flex-start;flex-wrap:wrap;margin-top:8px;gap:5px}.qnc-component-job .qnc-studio-actions>details{flex-basis:100%}
.qnc-current-agent{display:flex;align-items:center;gap:11px;margin:9px 24px 0;padding:10px 12px;border:1px solid var(--qnc-studio-line);border-radius:12px;background:var(--qnc-studio-paper);flex-shrink:0;min-width:0}.qnc-current-agent .qnc-studio-avatar{width:32px;height:32px;border-radius:9px}.qnc-current-agent-copy{min-width:0;flex:1;display:flex;flex-direction:column;gap:3px}.qnc-current-agent-copy strong{font-size:13px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.qnc-current-agent-copy small{font-size:11px;line-height:1.4}.qnc-current-agent-actions{display:flex;gap:2px;flex-shrink:0}.qnc-current-agent-actions button{font-size:12px!important;padding:5px 8px!important;white-space:nowrap}
.qnc-studio-save-list{display:flex;flex-direction:column;gap:8px;flex-shrink:0;max-height:180px;overflow:auto;padding:10px 24px 0}.qnc-studio-save{display:flex;align-items:center;gap:12px;padding:12px 14px;background:var(--qnc-studio-soft);border:1px solid var(--qnc-studio-line);border-radius:12px;min-width:0}.qnc-studio-save-icon{display:flex;align-items:center;justify-content:center;flex-shrink:0;color:var(--qnc-studio-pine);width:32px;height:32px;background:var(--qnc-studio-paper);border-radius:9px}.qnc-studio-save-copy{min-width:0;flex:1}.qnc-studio-save-copy>strong{font-size:13px;font-weight:600}.qnc-studio-save-copy>div{display:flex;align-items:center;gap:9px;margin-top:3px;min-width:0;font-size:12px}.qnc-studio-save-copy>div>span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.qnc-studio-save-copy small{white-space:nowrap;font-size:11px!important}.qnc-studio-save-actions{display:flex;align-items:center;gap:6px;flex-shrink:0}.qnc-studio-save-actions button{font-size:12px!important}.qnc-studio-save-actions .qnc-studio-primary{padding:7px 16px}
.qnc-studio-side-panel{position:absolute;top:0;bottom:0;right:0;width:min(380px,calc(100% - 20px));z-index:25;display:flex;flex-direction:column;min-height:0;background:var(--qnc-studio-paper);border-left:1px solid var(--qnc-studio-line);box-shadow:-16px 0 45px #142e2110}.qnc-studio-panel-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:20px;border-bottom:1px solid var(--qnc-studio-line);flex-shrink:0}.qnc-studio-panel-head>div{display:flex;flex-direction:column;gap:6px;min-width:0}.qnc-studio-panel-head strong{font-size:15px;font-weight:600}.qnc-studio-panel-head small{overflow-wrap:anywhere}.qnc-studio-panel-head button{padding:4px!important;flex-shrink:0}.qnc-studio-panel-body{overflow:auto;min-height:0;flex:1;padding:0 20px 20px}.qnc-studio-panel-body section{padding:20px 0;border-bottom:1px solid var(--qnc-studio-line);font-size:12px;line-height:1.7}.qnc-studio-panel-body h3{margin-bottom:10px!important}.qnc-studio-panel-body p{margin:6px 0!important;overflow-wrap:anywhere}.qnc-studio-panel-body code{display:block;font:11px/1.7 Consolas,monospace;color:var(--qnc-studio-muted);overflow-wrap:anywhere}.qnc-studio-inspector-item{display:flex;flex-direction:column;gap:3px;margin-top:14px}.qnc-studio-inspector-item strong{font-size:12px;font-weight:500;overflow-wrap:anywhere}.qnc-studio-panel-empty{padding:24px 20px;font-size:13px;color:var(--qnc-studio-muted)}.qnc-studio-count{display:inline-flex;align-items:center;justify-content:center;min-width:17px;height:17px;box-sizing:border-box;padding:0 4px;border-radius:5px;background:var(--qnc-studio-soft);color:var(--qnc-studio-pine);font-size:10px;font-weight:600}
@container(min-width:1000px){.qnc-studio[data-inspector-open=true]{padding-right:380px}}
@container(max-width:660px){.qnc-current-agent{margin:8px 14px 0;gap:8px;flex-wrap:wrap}.qnc-current-agent-copy{min-width:180px}.qnc-current-agent-actions{margin-left:auto}.qnc-studio-save-list{padding:8px 14px 0}.qnc-studio-save{gap:9px;flex-wrap:wrap;padding:11px}.qnc-studio-save-copy{min-width:160px}.qnc-studio-save-copy>div{flex-wrap:wrap;gap:3px 8px}.qnc-studio-save-copy>div>span{flex-basis:100%;max-width:100%}.qnc-studio-save-actions{margin-left:auto}.qnc-studio-side-panel{width:min(360px,calc(100% - 12px))}}
.qnc-studio-session-tools>div{display:flex;gap:4px;margin-left:auto;flex-wrap:wrap}.qnc-studio-session-tools>.qnc-session-left{margin-left:0;align-items:center;gap:8px;min-width:0}.qnc-studio-session-tools button{font-size:12px;padding:5px 8px}
.qnc-workspace-ctrl{position:relative;display:inline-flex;align-items:center;min-width:0}
.qnc-studio .qnc-workspace-pill{height:30px;border:1px solid var(--qnc-studio-line);background:var(--qnc-studio-paper);color:var(--qnc-studio-ink);border-radius:999px;padding:0 10px 0 9px;font-size:12px;max-width:250px;gap:6px;transition:border-color .15s,background .15s,box-shadow .15s}
.qnc-studio .qnc-workspace-pill:hover{border-color:color-mix(in srgb,var(--qnc-studio-pine) 48%,var(--qnc-studio-line));box-shadow:0 1px 3px #142e2110}
.qnc-studio .qnc-workspace-pill[data-custom="1"]{border-color:color-mix(in srgb,var(--qnc-studio-pine) 36%,var(--qnc-studio-line));background:var(--qnc-studio-soft);color:var(--qnc-studio-pine)}
.qnc-workspace-dot{width:6px;height:6px;border-radius:999px;background:var(--qnc-studio-pine);flex-shrink:0}
.qnc-workspace-pill-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:170px;font-weight:500}
.qnc-workspace-pop{position:absolute;left:0;top:calc(100% + 8px);width:min(404px,calc(100vw - 32px));z-index:32;background:var(--qnc-studio-paper);border:1px solid var(--qnc-studio-line);border-radius:14px;box-shadow:0 18px 42px #142e211a,0 2px 6px #142e210a;display:flex;flex-direction:column;overflow:hidden;color:var(--qnc-studio-ink);font-size:12px}
.qnc-ws-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:11px 14px;border-bottom:1px solid var(--qnc-studio-line)}
.qnc-ws-head strong{font-size:13px;font-weight:600;letter-spacing:-0.01em}
.qnc-ws-head-actions{display:flex;align-items:center;gap:2px}
.qnc-studio .qnc-ws-head-actions button{padding:4px 7px!important;font-size:11px!important;color:var(--qnc-studio-muted);border-radius:6px!important;gap:4px!important}
.qnc-studio .qnc-ws-head-actions button:hover{color:var(--qnc-studio-ink);background:var(--qnc-studio-soft)}
.qnc-ws-body{padding:12px 14px 14px;display:flex;flex-direction:column;gap:11px}
.qnc-ws-hero{display:flex;align-items:flex-start;gap:10px;padding:10px 11px;border-radius:10px;background:var(--qnc-studio-soft);border:1px solid color-mix(in srgb,var(--qnc-studio-pine) 14%,var(--qnc-studio-line))}
.qnc-ws-hero-icon{width:34px;height:34px;border-radius:9px;background:var(--qnc-studio-paper);border:1px solid var(--qnc-studio-line);color:var(--qnc-studio-pine);display:grid;place-items:center;flex-shrink:0}
.qnc-ws-hero-meta{min-width:0;flex:1;display:flex;flex-direction:column;gap:3px}
.qnc-ws-hero-title{display:flex;align-items:center;gap:6px;min-width:0}
.qnc-ws-hero-title b{font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.qnc-ws-badge{font-size:10px;font-weight:500;padding:1px 6px;border-radius:999px;background:var(--qnc-studio-paper);border:1px solid var(--qnc-studio-line);color:var(--qnc-studio-muted);flex-shrink:0}
.qnc-ws-badge[data-custom="1"]{color:var(--qnc-studio-pine);border-color:color-mix(in srgb,var(--qnc-studio-pine) 30%,var(--qnc-studio-line))}
.qnc-ws-hero-path{font:11px/1.45 Consolas,ui-monospace,monospace;color:var(--qnc-studio-muted);overflow-wrap:anywhere}
.qnc-ws-diff-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 10px;border-radius:9px;background:color-mix(in srgb,var(--qnc-studio-pine) 7%,var(--qnc-studio-paper));border:1px dashed color-mix(in srgb,var(--qnc-studio-pine) 35%,var(--qnc-studio-line));font-size:11px;color:var(--qnc-studio-ink)}
.qnc-studio .qnc-ws-diff-bar .qnc-studio-primary{padding:4px 10px!important;font-size:11px!important;border-radius:7px!important}
.qnc-ws-actions{display:flex;flex-direction:column;gap:8px}
.qnc-studio .qnc-ws-pick-btn{width:100%;justify-content:center;padding:8px 12px;border-radius:9px;background:var(--qnc-studio-soft);border:1px solid color-mix(in srgb,var(--qnc-studio-pine) 28%,var(--qnc-studio-line));color:var(--qnc-studio-pine);font-size:12px;font-weight:500;transition:background .15s,border-color .15s}
.qnc-studio .qnc-ws-pick-btn:hover{background:color-mix(in srgb,var(--qnc-studio-pine) 11%,var(--qnc-studio-paper));border-color:var(--qnc-studio-pine)}
.qnc-ws-manual{display:flex;align-items:center;gap:4px;padding:3px 3px 3px 10px;border:1px solid var(--qnc-studio-line);border-radius:9px;background:var(--qnc-studio-bg);transition:border-color .15s,box-shadow .15s}
.qnc-ws-manual:focus-within{border-color:var(--qnc-studio-pine);box-shadow:0 0 0 2px color-mix(in srgb,var(--qnc-studio-pine) 16%,transparent)}
.qnc-ws-manual input{flex:1;min-width:0;border:0;outline:0;background:transparent;color:inherit;font:inherit;font-size:12px;padding:4px 0}
.qnc-studio .qnc-ws-manual button{padding:4px 10px!important;border-radius:6px!important;font-size:11px!important;font-weight:500;background:var(--qnc-studio-paper);border:1px solid var(--qnc-studio-line);color:var(--qnc-studio-ink)}
.qnc-studio .qnc-ws-manual button:not(:disabled):hover{border-color:var(--qnc-studio-pine);color:var(--qnc-studio-pine);background:var(--qnc-studio-soft)}
.qnc-ws-section{display:flex;flex-direction:column;gap:5px;padding-top:9px;border-top:1px solid var(--qnc-studio-line)}
.qnc-workspace-group-label{font-size:11px;font-weight:500;color:var(--qnc-studio-muted);padding:0 2px}
.qnc-workspace-list{display:flex;flex-direction:column;gap:2px;max-height:170px;overflow:auto}
.qnc-studio .qnc-workspace-option{display:flex;align-items:center;justify-content:flex-start;text-align:left;width:100%;padding:6px 8px;border-radius:8px;gap:9px;transition:background .12s,border-color .12s}
.qnc-studio .qnc-workspace-option[data-active="1"]{background:var(--qnc-studio-soft);border-color:color-mix(in srgb,var(--qnc-studio-pine) 24%,var(--qnc-studio-line))}
.qnc-ws-opt-icon{width:26px;height:26px;border-radius:7px;background:var(--qnc-studio-bg);border:1px solid var(--qnc-studio-line);color:var(--qnc-studio-muted);display:grid;place-items:center;flex-shrink:0}
.qnc-workspace-option[data-active="1"] .qnc-ws-opt-icon{background:var(--qnc-studio-paper);color:var(--qnc-studio-pine);border-color:color-mix(in srgb,var(--qnc-studio-pine) 28%,var(--qnc-studio-line))}
.qnc-ws-opt-copy{min-width:0;flex:1;display:flex;flex-direction:column;gap:1px}
.qnc-ws-opt-copy strong{font-size:12px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--qnc-studio-ink)}
.qnc-ws-opt-copy small{font:10.5px/1.35 Consolas,ui-monospace,monospace;color:var(--qnc-studio-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.qnc-ws-opt-check{color:var(--qnc-studio-pine);flex-shrink:0;display:inline-flex}
.qnc-studio-contract{color:var(--qnc-studio-pine)!important}
.qnc-studio-conversation{flex:1;width:100%;max-width:100%;min-height:0;min-width:0;display:flex;flex-direction:column;position:relative;overflow:hidden}
.qnc-studio-live{display:flex;flex-direction:column;flex:1;width:100%;max-width:100%;min-height:0;min-width:0;isolation:isolate;overflow:hidden}
.qnc-studio-welcome{flex:1;min-width:0;overflow:auto;padding:42px max(24px,calc((100% - 770px)/2)) 36px}
.qnc-studio-kicker{font-size:12px;color:var(--qnc-studio-muted);margin-bottom:16px}
.qnc-studio-welcome>h1{font:400 32px/1.6 Georgia,'Noto Serif SC',SimSun,serif;letter-spacing:.5px;margin-bottom:27px;color:var(--qnc-studio-ink)}
.qnc-root-studio[lang="en"] .qnc-studio-welcome>h1{letter-spacing:-0.015em;line-height:1.35}
.qnc-studio-welcome[data-landing="creator"]>h1{line-height:1.4;letter-spacing:.25px;margin-bottom:24px}
.qnc-studio-welcome[data-landing="creator"] .qnc-studio-under{margin-top:18px;gap:12px}
.qnc-studio-composer{min-width:0;position:relative;width:100%;isolation:isolate}
.qnc-studio-under{display:flex;align-items:center;justify-content:space-between;gap:9px;flex-wrap:wrap;margin-top:16px}
.qnc-studio-starters{display:flex;gap:3px;flex-wrap:wrap}.qnc-studio-starters button{font-size:12px;color:var(--qnc-studio-muted);padding:5px 8px}
.qnc-opt-trigger{display:inline-flex;align-items:center;max-width:100%}
.qnc-opt-pill{display:inline-flex;align-items:center;border:1px solid color-mix(in srgb,var(--qnc-studio-pine) 34%,var(--qnc-studio-line));background:var(--qnc-studio-soft);color:var(--qnc-studio-pine);border-radius:999px;overflow:hidden;max-width:100%;transition:border-color .15s,box-shadow .15s}
.qnc-opt-pill:hover{border-color:var(--qnc-studio-pine);box-shadow:0 1px 3px #142e2112}
.qnc-studio .qnc-opt-pill-main{padding:4px 8px 4px 10px;border:0;border-radius:0;font-size:12px;font-weight:500;color:var(--qnc-studio-pine);gap:5px;min-width:0}
.qnc-studio .qnc-opt-pill-main span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:270px}
.qnc-studio .qnc-opt-pill-clear{padding:4px 8px 4px 5px;border:0;border-left:1px solid color-mix(in srgb,var(--qnc-studio-pine) 20%,transparent);border-radius:0;color:var(--qnc-studio-pine);opacity:.72}
.qnc-studio .qnc-opt-pill-clear:hover{opacity:1;background:color-mix(in srgb,var(--qnc-studio-pine) 12%,transparent)}
.qnc-studio-rounds{padding:16px 18px;border:1px solid var(--qnc-studio-line);border-radius:14px;background:var(--qnc-studio-paper);display:flex;flex-direction:column;gap:12px;position:absolute;right:16px;top:42px;width:min(404px,calc(100% - 32px));box-sizing:border-box;max-height:calc(100% - 58px);overflow:auto;z-index:20;box-shadow:0 18px 42px #142e211a,0 2px 6px #142e210a}
.qnc-studio-live-tools{display:flex;justify-content:flex-end;flex-shrink:0;padding:4px 16px 4px}
.qnc-studio-optimization-head{display:flex;align-items:center;justify-content:space-between;gap:12px}
.qnc-studio-optimization-head strong{font-size:13px;font-weight:600}
.qnc-opt-hint{font-size:11px;color:var(--qnc-studio-muted);line-height:1.45;margin-top:-6px}
.qnc-opt-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.qnc-opt-field{display:flex;flex-direction:column;gap:5px;align-items:stretch!important;justify-content:flex-start!important}
.qnc-opt-field input[type=number]{width:100%!important;box-sizing:border-box;padding:6px 9px}
.qnc-opt-toggles{display:flex;align-items:center;gap:14px;flex-wrap:wrap;padding:1px 0}
.qnc-studio-rounds>details{border-top:1px solid var(--qnc-studio-line);padding-top:11px}.qnc-studio-rounds>details summary{cursor:pointer;font-size:12px;color:var(--qnc-studio-muted);font-weight:500}.qnc-studio-rounds>details[open]{display:flex;flex-direction:column;gap:11px}.qnc-studio-rounds>details[open] summary{margin-bottom:4px}
.qnc-studio-rounds label{justify-content:space-between}.qnc-studio-rounds label.qnc-studio-check{justify-content:flex-start}.qnc-studio-rounds label.qnc-studio-focus{align-items:stretch;flex-direction:column;gap:5px}
.qnc-studio-rounds select,.qnc-studio-rounds textarea{font:inherit;font-size:12px;color:inherit;border:1px solid var(--qnc-studio-line);border-radius:8px;padding:7px 9px;background:var(--qnc-studio-bg)}.qnc-studio-rounds select{max-width:58%}.qnc-studio-rounds textarea{resize:vertical;min-height:52px;width:100%;box-sizing:border-box}.qnc-studio-rounds small{line-height:1.5}
.qnc-studio-round-presets{display:flex;gap:7px}.qnc-studio-round-presets button{border-color:var(--qnc-studio-line);min-width:64px}.qnc-studio-round-presets button[aria-pressed=true]{background:var(--qnc-studio-soft);color:var(--qnc-studio-pine);border-color:var(--qnc-studio-pine)}
.qnc-studio-rounds label{display:flex;gap:8px;align-items:center;font-size:12px}.qnc-studio-rounds input[type=number]{width:90px;padding:6px 9px;border:1px solid var(--qnc-studio-line);border-radius:8px;color:inherit;background:var(--qnc-studio-bg)}
.qnc-studio-rounds input[type=checkbox],.qnc-studio-rounds input[type=radio]{accent-color:var(--qnc-studio-pine)}
.qnc-studio-rounds fieldset{border:0;padding:0;margin:0;display:flex;flex-direction:column;gap:8px;min-width:0}.qnc-studio-rounds legend{font-size:12px;font-weight:500;margin-bottom:6px}
.qnc-opt-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;padding-top:10px;border-top:1px solid var(--qnc-studio-line)}
.qnc-studio-actions{display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap}
.qnc-studio-recent{margin-top:39px}.qnc-studio-recent h3{margin-bottom:12px}
.qnc-studio-recent-head{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:10px}.qnc-studio-recent-head h3{margin-bottom:0}
.qnc-studio-recent-item{display:flex;align-items:center;gap:8px;border-top:1px solid var(--qnc-studio-line);position:relative}
.qnc-studio .qnc-studio-recent-row{display:grid;grid-template-columns:34px minmax(0,1fr) auto 13px;gap:12px;width:100%;text-align:left;padding:15px 0;border-radius:0;border-top:1px solid var(--qnc-studio-line)}
.qnc-studio .qnc-studio-recent-item .qnc-studio-recent-row{flex:1;min-width:0;border-top:0;padding:13px 0}
.qnc-studio-recent-row b{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:13px;font-weight:400;overflow-wrap:anywhere}.qnc-studio-recent-row small{font-size:11px;display:block;margin-top:4px}
.qnc-row-actions{display:flex;align-items:center;gap:2px;flex-shrink:0;opacity:.6;transition:opacity .15s}
.qnc-studio-recent-item:hover .qnc-row-actions,.qnc-studio-recent-item:focus-within .qnc-row-actions,.qnc-studio-recent-item[data-pinned="1"] .qnc-row-actions{opacity:1}
.qnc-studio .qnc-row-icon{padding:5px 6px!important;color:var(--qnc-studio-muted);border-radius:6px!important;font-size:12px!important}
.qnc-studio .qnc-row-icon:hover{color:var(--qnc-studio-ink);background:var(--qnc-studio-soft)}
.qnc-studio .qnc-row-icon[aria-pressed="true"]{color:var(--qnc-studio-pine)}
.qnc-inline-rename{display:flex;align-items:center;gap:6px;width:100%;padding:10px 0}
.qnc-inline-rename input{flex:1;min-width:0;border:1px solid var(--qnc-studio-line);border-radius:7px;padding:6px 9px;background:var(--qnc-studio-paper);color:inherit;font:inherit;font-size:12px}
.qnc-folder-chip{display:inline-flex;align-items:center;gap:3px;padding:1px 6px;border-radius:4px;background:var(--qnc-studio-soft);color:var(--qnc-studio-pine);font-size:10px;max-width:150px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;vertical-align:middle}
.qnc-pin-chip{display:inline-flex;align-items:center;padding:1px 5px;border-radius:4px;background:var(--qnc-studio-soft);color:var(--qnc-studio-pine);font-size:10px;font-weight:500}
.qnc-history-toolbar{display:flex;align-items:center;justify-content:space-between;gap:6px;margin:10px 0 8px;flex-wrap:wrap}
.qnc-history-filters{display:flex;gap:3px;flex-wrap:wrap}
.qnc-studio .qnc-history-filters button{font-size:11px;padding:3px 8px;border-radius:6px;color:var(--qc-muted)}
.qnc-studio .qnc-history-filters button[aria-pressed="true"]{background:var(--qc-soft);color:var(--qc-accent);font-weight:500}
.qnc-studio .qnc-history-clear-btn{font-size:11px;padding:3px 8px;color:var(--qc-muted)}
.qnc-studio .qnc-history-clear-btn:hover{color:var(--qc-text)}
.qnc-history-confirm{border:1px solid var(--qc-line);background:var(--qc-soft);border-radius:9px;padding:10px 11px;margin:8px 0;font-size:12px;display:flex;flex-direction:column;gap:6px}
.qnc-creator-record-card{border:1px solid var(--qc-line);background:var(--qc-paper);border-radius:9px;margin:8px 0;overflow:hidden;transition:border-color .15s}
.qnc-creator-record-card[data-active="1"]{border-color:var(--qc-accent);background:var(--qc-soft)}
.qnc-creator-record-card[data-pinned="1"]{border-color:color-mix(in srgb,var(--qc-accent) 42%,var(--qc-line))}
.qnc-creator-record-card>button.qnc-creator-record{border:0!important;margin:0!important;border-radius:0!important;background:transparent!important;padding:11px 12px 6px!important;width:100%}
.qnc-record-meta{display:flex;align-items:center;gap:6px;flex-wrap:wrap;color:var(--qc-muted);font-size:11px}
.qnc-record-actions{display:flex;align-items:center;justify-content:flex-end;gap:2px;padding:0 8px 7px}
.qnc-studio .qnc-record-actions button{font-size:11px!important;padding:2px 7px!important;border-radius:5px!important;color:var(--qc-muted);gap:4px!important}
.qnc-studio .qnc-record-actions button:hover{color:var(--qc-text);background:var(--qc-soft)}
.qnc-studio .qnc-record-actions button[aria-pressed="true"]{color:var(--qc-accent);font-weight:500}
.qnc-record-rename{padding:10px 12px;display:flex;flex-direction:column;gap:8px}
.qnc-record-rename input{width:100%;box-sizing:border-box;border:1px solid var(--qc-line);border-radius:7px;padding:7px 9px;background:var(--qc-bg);color:inherit;font:inherit;font-size:12px}
.qnc-studio-avatar{display:grid;place-items:center;width:37px;height:39px;flex-shrink:0;background:var(--qnc-studio-soft);color:var(--qnc-studio-pine);border-radius:11px}
.qnc-studio-recent-row .qnc-studio-avatar{width:32px;height:36px}
.qnc-studio-matches{margin-top:24px;border:1px solid var(--qnc-studio-line);background:var(--qnc-studio-paper);border-radius:13px;padding:15px 18px}
.qnc-studio-matches h3{font-size:12px;color:var(--qnc-studio-muted);margin-bottom:6px}.qnc-studio-matches>div{display:flex;align-items:center;justify-content:space-between;padding:10px 0;gap:12px}.qnc-studio-matches b{font-size:13px;font-weight:500;display:block}.qnc-studio-matches small{display:block;font-size:11px;margin-top:4px}
.qnc-studio-library{width:100%;max-width:928px;margin:0 auto;padding:37px 32px 26px;overflow:auto;flex:1;min-height:0}
.qnc-studio-page-head{display:flex;align-items:center;justify-content:space-between;gap:16px;margin-bottom:27px;flex-wrap:wrap}.qnc-studio-page-head h1{font-size:28px;line-height:1.6;font-weight:500;display:flex;align-items:center;gap:11px}.qnc-studio-page-head h1 small{font-size:13px;font-weight:400}
.qnc-studio-library-tools{display:flex;align-items:center;justify-content:space-between;gap:16px;margin-bottom:22px;flex-wrap:wrap}
.qnc-studio-library-tools input{min-width:230px;max-width:380px;flex:1;background:var(--qnc-studio-paper);border:1px solid var(--qnc-studio-line);border-radius:9px;padding:9px 12px;font:inherit;font-size:12px;color:inherit}
.qnc-studio-filters{display:flex;gap:4px}.qnc-studio-filters button{font-size:12px;color:var(--qnc-studio-muted)}.qnc-studio-filters button[aria-pressed=true]{background:var(--qnc-studio-soft);color:var(--qnc-studio-pine)}
.qnc-studio-agent-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}
.qnc-studio-agent-card{background:var(--qnc-studio-paper);border:1px solid var(--qnc-studio-line);border-radius:17px;padding:20px 22px;min-width:0;display:flex;flex-direction:column}
.qnc-studio-card-top{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:17px}.qnc-studio .qnc-studio-favorite{font-size:19px;color:var(--qnc-studio-muted);padding:2px 6px}.qnc-studio .qnc-studio-favorite[aria-pressed=true]{color:light-dark(#947548,#dac18d)}
.qnc-studio .qnc-studio-agent-title{font-size:16px;font-weight:500;align-self:flex-start;text-align:left;padding:0;justify-content:flex-start;border-radius:3px}
.qnc-studio-agent-card p{font-size:12px;color:var(--qnc-studio-muted);margin-top:8px;line-height:1.8;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.qnc-studio-tags{display:flex;gap:6px;flex-wrap:wrap;margin-top:15px}.qnc-studio-tags span{padding:2px 7px;border-radius:5px;font-size:11px;color:var(--qnc-studio-muted);background:var(--qnc-studio-soft);overflow-wrap:anywhere}
.qnc-studio-card-bottom{display:flex;justify-content:space-between;align-items:center;gap:10px;border-top:1px solid var(--qnc-studio-line);padding-top:13px;margin-top:20px}.qnc-studio-card-bottom small{font-size:11px}
.qnc-studio-empty{border:1px dashed var(--qnc-studio-line);border-radius:17px;padding:54px 20px;text-align:center}.qnc-studio-empty>svg{color:var(--qnc-studio-muted);margin-bottom:18px}.qnc-studio-empty h2{margin-bottom:21px;font-size:19px}
.qnc-studio-library-footer{display:flex;gap:9px;justify-content:space-between;margin-top:27px}.qnc-studio-library-footer button{font-size:12px;color:var(--qnc-studio-muted);padding:4px 0}
.qnc-studio-drafts{margin-top:30px}.qnc-studio-drafts>summary{cursor:pointer;font-size:13px;font-weight:500;margin-bottom:11px}.qnc-studio-draft-row{display:flex;align-items:center;gap:8px;border-top:1px solid var(--qnc-studio-line)}.qnc-studio-draft-row>button:first-child{flex:1;display:flex;justify-content:flex-start;border-radius:0;padding:13px 0;text-align:left}.qnc-studio-draft-row>button:first-child>span{flex:1}
.qnc-studio-connecting{flex:1;display:flex;align-items:center;justify-content:center;gap:10px;color:var(--qnc-studio-muted);font-size:13px}
.qnc-studio-detail{position:absolute;right:0;top:0;bottom:0;z-index:24;width:min(430px,100%);background:var(--qnc-studio-paper);border-left:1px solid var(--qnc-studio-line);box-shadow:-10px 0 32px #0000000a;padding:25px;overflow:auto}
.qnc-studio-detail p{font-size:13px;line-height:1.9;color:var(--qnc-studio-muted);overflow-wrap:anywhere}.qnc-studio-detail dl{display:grid;grid-template-columns:52px minmax(0,1fr);gap:13px;font-size:12px;margin:25px 0}.qnc-studio-detail dt{color:var(--qnc-studio-muted)}.qnc-studio-detail dd{margin:0;overflow-wrap:anywhere}
.qnc-studio-detail-rename{display:flex;flex-direction:column;gap:8px;margin-bottom:16px}.qnc-studio-detail-rename input{width:100%;box-sizing:border-box;border:1px solid var(--qnc-studio-line);border-radius:8px;padding:8px 10px;background:transparent;color:inherit;font:inherit}.qnc-studio-detail-confirm{border:1px solid var(--qnc-studio-line);border-radius:10px;padding:12px;margin-bottom:16px}.qnc-studio-detail-confirm p{margin:0 0 10px;font-size:12px}
.qnc-studio>.qnc-creator-side{position:absolute;right:0;top:0;bottom:0;z-index:26;width:min(380px,100%);box-shadow:-9px 0 30px #00000010}
.qnc-root-studio .qnc-creator-alert{background:light-dark(#f8f0e8,#352b23);color:light-dark(#855532,#e5bf9c);border-color:light-dark(#e8d6c3,#6a503b);margin:10px 20px;padding:10px 13px;font-size:12px}
@container(max-width:660px){.qnc-root-studio .qnc-header{padding:12px 18px 0;gap:8px}.qnc-root-studio .qnc-tabs{width:100%;justify-content:space-between;gap:8px}.qnc-root-studio .qnc-tab{font-size:12px;min-height:43px}.qnc-studio-welcome{padding:25px 20px 28px}.qnc-studio-welcome>h1{font-size:28px;letter-spacing:0}.qnc-studio-library{padding:27px 20px}.qnc-studio-agent-grid{grid-template-columns:1fr}.qnc-studio-page-head h1{font-size:25px}.qnc-studio-page-head .qnc-studio-primary{font-size:12px;padding:8px 10px}.qnc-studio-library-tools input{min-width:0;flex-basis:100%;max-width:none}.qnc-studio-filters{order:2}.qnc-studio-session-tools{padding:9px 14px 0}.qnc-studio-starters button{padding:5px;font-size:12px;gap:5px}.qnc-studio-under>.qnc-studio-link,.qnc-studio-under>.qnc-opt-trigger{margin-left:auto}}
@container(max-width:380px){.qnc-studio-welcome>h1{font-size:25px}.qnc-studio-starters{width:100%;justify-content:space-between;gap:0}.qnc-studio-starters button{padding:4px 2px;font-size:11px}.qnc-studio-page-head{gap:10px}.qnc-studio-page-head h1{font-size:23px}.qnc-studio-agent-card{padding:18px}.qnc-opt-grid{grid-template-columns:1fr}}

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
      const request=path==='/creator'&&(!opts?.method||opts.method==='GET')
        ? {...opts,signal:opts?.signal?AbortSignal.any([opts.signal,AbortSignal.timeout(12000)]):AbortSignal.timeout(12000)} : opts
      const res = await fetch('/api/qingnang-creator' + path, request)
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        const error=new Error(data.error || `HTTP ${res.status}`)
        if(path==='/creator/component-configuration' && data.code==='CONFIGURATION_HOST_CLOSED')Object.assign(error,{code:data.code,configurationSaved:data.configurationSaved===true?true:null,configurationCleared:data.configurationSaved===true&&data.configurationCleared===true,preparationMayHaveStarted:data.preparationMayHaveStarted===true})
        throw error
      }
      return data
    }
    const post = async (path, body, canDispatch, cardToken) => {
      const headers = { 'content-type': 'application/json' }
      // All panel writes, including the retained legacy Profile UI, use the
      // same process-scoped token. This adds no user approval prompt.
      // Submit a rendered service card with its Host generation's token.
      // A page reload can otherwise interrupt a preliminary token fetch.
      const csrfToken = cardToken || (await api('/creator')).csrfToken
      if (canDispatch && !canDispatch()) return null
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
    const creatorDraftStatus = experiment => {
      const version = creatorLatestVersion(experiment)
      if (version?.preflight?.status === 'failed' || version?.activation?.status === 'failed' || ['failed','attention-required','review-blocked','review-failed'].includes(experiment.status)) return uiText('未保存 · 待检查')
      if (['staged','not-installed'].includes(experiment.status) || ['staged','not-installed'].includes(version?.status) || version?.application === 'not-installed') return uiText('未保存 · 待安装')
      // Historical application/ready receipts do not prove current registration.
      return !experiment.status || ['draft','ready','applied','accepted'].includes(experiment.status) ? uiText('未保存') : uiText('未保存') + ' · ' + creatorStatus(experiment.status)
    }
    const creatorStopMessage = reason => reason === 'model-quota-exhausted'
      ? uiText('模型额度不足，比较已暂停；已完成结果和当前版本已保留。')
      : reason === 'model-rate-limited' ? uiText('模型服务限流，比较已暂停；已完成结果和当前版本已保留。')
      : reason === 'insufficient-evidence' ? uiText('提升证据不足，保留当前版本。')
      : reason === 'candidate-review-blocked' ? uiText('候选未通过预审拦截，已保留当前版本。')
      : reason === 'candidate-review-blocked-limit' ? uiText('连续多次预审未通过，已停止优化并保留当前版本。')
      : reason === 'baseline-needs-improvement' ? uiText('基线待改进，可提交修复候选继续优化。')
      : reason === 'evaluator-calibration-failed' ? uiText('评分器校准未通过，任务尚未开始。') : null
    const creatorEvidence = value => ({
      'installed-unassessed': uiText('已安装 · 未评测'),
      'task-run-completed': uiText('已试用 · 未评测'),
      'baseline-checks-passed': uiText('基线检查通过 · 未声明改进'),
      'paired-improvement-on-declared-tasks': uiText('同批任务对比通过'),
      'accepted-on-declared-tasks': uiText('原任务检查通过 · 旧版记录'),
    })[value] || uiText('未记录评测证据')
    const errorText = error => String(error?.message || error)

    function CreatorIcon({ name, size = 18 }) {
      const paths = {
        arrow: 'M12 19V5m-6 6 6-6 6 6', close: 'm6 6 12 12M6 18 18 6',
        book: 'M12 6c-3-2-6-2-9-1v14c3-1 6-1 9 1m0-14c3-2 6-2 9-1v14c-3-1-6-1-9 1V6',
        workflow: 'M4 4h6v6H4zM14 14h6v6h-6zM7 10v7h7m3-13v6m-3-3h6',
        improve: 'M4 10a8 8 0 0 1 14-4l2 2m0-5v5h-5M20 14A8 8 0 0 1 6 18l-2-2m0 5v-5h5',
        settings: 'M4 7h4m4 0h8M4 17h8m4 0h4M8 4v6m4 4v6',
        history: 'M3 11a9 9 0 1 1 2 7M3 5v6h6m3-4v5l3 2',
        chevron: 'm8 10 4 4 4-4', plus: 'M12 5v14M5 12h14',
        shield: 'M12 3 4 6v6c0 5 8 9 8 9s8-4 8-9V6l-8-3m-4 9 3 3 5-6',
        folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z',
        edit: 'M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z',
        trash: 'M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3',
        pin: 'M12 17v5M9 3h6l-1 6 3 3v2H7v-2l3-3-1-6z',
        external: 'M14 4h6v6M10 14 20 4M18 13v6a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h6',
        check: 'm5 12 5 5L20 7',
      }
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, h('path', { d: paths[name] || paths.plus }))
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
        snapshot = { available: !disposed && missing.length === 0, missing, generation, canPickDirectory: typeof ctx.uiWorkspace?.pickDirectory === 'function', hostWorkspaces, sessionRows: Object.entries(sessions?.list?.getSnapshot?.()?.byId || {}).map(([sessionId, row]) => ({ ...row, sessionId })) }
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
            const listed = sessions.list.getSnapshot().byId[id]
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
          const reference = sessions.retain(id, { source: 'qingnangCreator', signal })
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
          if (args.presetId !== CREATOR_PRESET_ID) return Promise.reject(new Error((uiText("创造预设配置不匹配：") + (args.presetId || uiText('未配置')) + "")))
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
      return h(CreatorConversationBody, props)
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
    function studioRecordsScope(data, {library, selectedId, sessionId, presetId, kind}) {
      const all = Array.isArray(data?.experiments) ? data.experiments : [], agents = Array.isArray(data?.agents) ? data.agents : []
      let experiments = [], activeVersionId = null
      if (library) experiments = selectedId ? all.filter(item=>item.id===selectedId) : []
      else if (sessionId && kind === 'creator') experiments = all.filter(item=>item.ownerSessionId===sessionId)
      else if (sessionId && kind === 'agent' && presetId) {
        const matches=all.flatMap(item=>(item.versions||[]).filter(version=>version.presetId===presetId).map(version=>({item,versionId:version.id})))
        // Compatibility with older summaries: an exact saved-preset match is
        // safe; an old running version needs the new per-version presetId.
        if (!matches.length) for (const agent of agents.filter(row=>row.presetId===presetId)) {
          const item=all.find(row=>row.id===agent.id)
          if(item)matches.push({item,versionId:agent.version})
        }
        if (matches.length===1) { experiments=[matches[0].item]; activeVersionId=matches[0].versionId }
      }
      experiments=experiments.slice().sort((a,b)=>String(b.updatedAt).localeCompare(String(a.updatedAt)))
      const ids=new Set(experiments.map(item=>item.id)), selection=ids.has(selectedId)?selectedId:experiments[0]?.id??null
      return {data:{experiments,agents:agents.filter(item=>ids.has(item.id))},selectedId:selection,activeVersionId}
    }

    function CreatorRecords({ data, selectedId, onSelect, detail, detailError, activeVersionId, onRetryDetail, onStartAgent, canStartAgent, onClose, onResumeOwner, canResumeOwner, onSaveVersion, savingVersionId, versionSaveNotice, onRefreshVersions, libraryActionBusy }) {
      const experiments = Array.isArray(data?.experiments) ? data.experiments : []
      const agents = Array.isArray(data?.agents) ? data.agents : []
      const versions = Array.isArray(detail?.versions) ? detail.versions : []
      const attempts = Array.isArray(detail?.attempts) ? detail.attempts : []
      const [launchError, setLaunchError] = useState(null)
      const contract = detail?.contract
      const evaluation = contract?.evaluation
      const recorded = value => value === undefined ? uiText('未记录') : String(value)
      const percentage = value => typeof value === 'number' ? String(Number((value * 100).toPrecision(12))) : uiText('未记录')
      // Read only these public frozen fields; never render tasks or evaluator rules.
      const runSettings = detail?.mode !== 'build' && contract ? [
        ['最多尝试轮数', contract.maxRounds === null ? uiText('不限') : recorded(contract.maxRounds)],
        ['连续无提升轮数', recorded(contract.patience)],
        ['单任务时限（分钟）', contract.timeoutMs === null ? uiText('不限') : contract.timeoutMs === undefined ? uiText('未记录') : String(contract.timeoutMs / 60000)],
        ['每例重复次数', recorded(evaluation?.repetitions)],
        ['最低验收分（%）', evaluation?.qualityFloor === null ? uiText('无门槛') : percentage(evaluation?.qualityFloor)],
        ['质量提升判定（百分点）', percentage(evaluation?.minGain)],
        ['允许修改', contract.allowedChanges === undefined ? uiText('自动') : Array.isArray(contract.allowedChanges) ? contract.allowedChanges.map(value => uiText(({prompts:'提示词','domain-resources':'领域资源','runtime-controls':'运行控制'})[value] || value)).join(' / ') || uiText('未记录') : uiText('未记录')],
      ] : null
      return h('aside', { className: 'qnc-creator-side', 'aria-label': uiText('实验与医学智能体') },
        h('div', { className: 'qnc-creator-side-head' }, h('span', null, uiText('版本记录')),
          h('button', { className: 'qnc-creator-icon-button', 'aria-label': uiText('收起版本记录'), onClick: onClose }, h(CreatorIcon, { name: 'close' }))),
        h('section', null, h('h4', null, uiText('创造与改进记录')),
          experiments.length ? experiments.map(experiment => {
            const recordVersion = activeVersionId || (experiment.mode === 'build' ? experiment.latestVersionId : experiment.currentVersionId)
            return h('button', {
              key: experiment.id, className: 'qnc-creator-record', 'data-active': selectedId === experiment.id ? '1' : '0',
              onClick: () => onSelect(experiment.id),
            },
            h('span', { className: 'qnc-creator-record-title' }, `${experiment.name || experiment.id}${recordVersion ? ` · ${recordVersion}` : ''}`,
              h('span', { className: 'qnc-creator-tag' }, creatorStatus(experiment.status))),
            experiment.mode === 'build' ? h('div', { className: 'qnc-muted' }, uiText('创建')) : h('div', { className: 'qnc-muted' }, (uiText("优化尝试 ") + (Array.isArray(experiment.attempts) ? experiment.attempts.length : (experiment.attempts ?? 0)) + " / " + (experiment.maxRounds === null ? uiText('不限') : experiment.maxRounds ?? 3) + uiText(" 轮"))),
            h('div', { className: 'qnc-muted' }, `${activeVersionId ? uiText('本会话使用版本') : experiment.mode === 'build' ? uiText('当前版本') : uiText('当前接受版本')}${uiText('：')}${recordVersion || uiText('尚无')}`),
            h('div', { className: 'qnc-muted' }, fmtWhen(experiment.updatedAt)))
          })
            : h('div', { className: 'qnc-muted' }, uiText('在对话中描述任务，调度者建立实验后会显示在这里。')),
          detailError ? h('div', { className: 'qnc-creator-alert', role: 'alert' }, detailError, onRetryDetail ? h('button',{onClick:onRetryDetail},uiText('重试')) : null) : null,
          selectedId && !detail && !detailError ? h('p', { className: 'qnc-muted' }, uiText('读取版本与尝试历史…')) : null,
          detail ? h('div', { className: 'qnc-creator-record' },
            h('b', null, `${detail.name || detail.id || selectedId}${(activeVersionId || (detail.mode === 'build' ? versions[versions.length - 1]?.id : detail.currentVersionId)) ? ` · ${activeVersionId || (detail.mode === 'build' ? versions[versions.length - 1]?.id : detail.currentVersionId)}` : ''}`),
            onResumeOwner ? h('button', { className:'qnc-btn', disabled:libraryActionBusy || !canResumeOwner || !detail.ownerSessionId, onClick:onResumeOwner }, uiText('继续对话')) : null,
            onRefreshVersions ? h('button', { className:'qnc-btn', disabled:libraryActionBusy, onClick:onRefreshVersions }, uiText('刷新可用性')) : null,
            versionSaveNotice ? h('p', { role:versionSaveNotice.error?'alert':'status' }, messageText(versionSaveNotice.message), versionSaveNotice.refresh ? h('button', { onClick:onRefreshVersions }, uiText('刷新列表')) : null) : null,
            creatorStopMessage(detail.stopReason) ? h('p', { className: 'qnc-muted', role: 'status' }, creatorStopMessage(detail.stopReason)) : null,
            h('div', { className: 'qnc-muted' }, `${activeVersionId ? uiText('本会话使用版本') : detail.mode === 'build' ? uiText('当前版本') : uiText('当前接受版本')}${uiText('：')}${activeVersionId || (detail.mode === 'build' ? versions[versions.length - 1]?.id : detail.currentVersionId) || uiText('尚无')}`),
            runSettings ? h('details', { className: 'qnc-creator-run-settings' }, h('summary', null, uiText('本次设置')),
              h('ul', { className: 'qnc-creator-history' }, runSettings.map(([label,value]) => h('li', { key:label }, uiText(label), uiText('：'), value)))) : null,
            h('h4', { style: { marginTop: 12 } }, uiText('版本历史')),
            versions.length ? h('ul', { className: 'qnc-creator-history' }, versions.map((version, index) => {
              const presetId=version.presetId || version.bundle?.presetId
              const availability=Array.isArray(detail.versionAvailability)?detail.versionAvailability.find(row=>row.versionId===version.id && row.presetId===presetId):null
              const saved=agents.some(agent=>agent.id===detail.id && agent.version===version.id && agent.presetId===presetId)
              const digestMatches=typeof version.bundle?.digest==='string' && !!version.bundle.digest && availability?.bundleDigest===version.bundle.digest
              const canSave=availability?.status==='available' && availability.canSave===true && digestMatches && !saved
              return h('li', { key: version.id || index },
              h('b', null, version.id || (uiText("版本 ") + (index + 1) + "")),
              version.id === (activeVersionId || (detail.mode === 'build' ? versions[versions.length - 1]?.id : detail.currentVersionId)) ? (activeVersionId ? uiText(' · 本会话使用') : detail.mode === 'build' ? uiText(' · 当前版本') : uiText(' · 当前接受版本')) : '',
              h('div', null, creatorStatus(version.status || (version.accepted ? 'accepted' : null))),
              version.parentId ? h('div', null, (uiText("父代：") + (version.parentId) + "")) : null,
              onSaveVersion ? h('div', { className:'qnc-creator-version-availability' },
                h('div', { role:'status' }, uiText(({available:'当前已注册','not-installed':'当前未安装',unavailable:'当前不可用','check-failed':'可用性检查失败'})[availability?.status] || '可用性待核对'), saved ? ' · '+uiText('已保存') : ''),
                availability?.reason ? h('small', null, uiText(({
                  'not-installed':'此版本尚未安装。',
                  PRESET_NOT_REGISTERED:'预设当前未加载，请继续原对话核对安装。',
                  GENERATED_SOURCE_CONTRACT_FAILED:'旧版工具声明需要修复，请继续原对话。',
                  'startup-check-failed':'启动检查未通过，请继续原对话修复。',
                  quarantined:'安装失败后已停用，请继续原对话修复。',
                  'output-only':'此版本仅修复任务产物，不能保存为智能体。',
                  'version-not-accepted':'此候选未被接受，可保存其他可用版本。',
                  overridden:'预设配置被覆盖，请继续原对话核对。',
                  'restart-required':'安装后尚需重启生效。',
                })[availability.reason] || '版本检查未通过，请继续原对话核对。')) : null,
                availability && availability.canSave!==true && !saved ? h('small', null, uiText('此版本不可保存')) : null,
                availability?.canSave===true && !version.bundle?.digest ? h('small', null, uiText('保存信息不完整，请刷新重试。')) : null,
                availability?.canSave===true && version.bundle?.digest && !digestMatches ? h('small', null, uiText('版本信息已变化，请刷新后保存。')) : null,
                canSave ? h('button', { className:'qnc-btn', disabled:libraryActionBusy || !!savingVersionId, onClick:()=>onSaveVersion(version.id) }, savingVersionId===version.id?uiText('正在保存…'):uiText('保存到我的智能体')) : null) : null)
            }))
              : h('p', { className: 'qnc-muted' }, uiText('尚未保存版本')),
            detail.mode !== 'build' ? h('h4', null, uiText('同批比较与决策')) : null,
            detail.mode === 'build' ? null : attempts.length ? h('ul', { className: 'qnc-creator-history' }, attempts.map((attempt, index) => h('li', { key: attempt.id || index },
              h('b', null, (uiText("第 ") + (attempt.round ?? index + 1) + uiText(" 轮 · ") + (creatorStatus(attempt.status || attempt.decision?.status)) + "")),
              h('div', null, (uiText("候选：") + (attempt.candidateId || attempt.candidateVersionId || attempt.versionId || uiText('未记录')) + "")),
              attempt.modelStage?h('small',null,uiText('模型阶段'),' ',attempt.modelStage.index,' · ',attempt.modelStage.provider,'/',attempt.modelStage.model,attempt.modelStage.changed?' · '+uiText('模型已切换，本阶段重新配对比较'):''):null,
              h('details', null, h('summary', null, uiText('查看比较证据与决策')),
                h('pre', { className: 'qnc-creator-json' }, JSON.stringify(attempt, null, 2))))))
              : h('p', { className: 'qnc-muted' }, uiText('尚无候选比较记录')),
            detail.decision ? h('details', null, h('summary', null, uiText('当前决策')),
              h('pre', { className: 'qnc-creator-json' }, JSON.stringify(detail.decision, null, 2))) : null) : null),
        h('section', null, h('h4', null, uiText('已保存的医学智能体')),
          launchError ? h('div', { className: 'qnc-creator-alert', role: 'alert' }, launchError) : null,
          agents.length ? agents.map(agent => {
            const application = typeof agent.application === 'string' ? agent.application : agent.application?.status
            return h('div', { key: agent.id, className: 'qnc-creator-record' },
              h('div', { className: 'qnc-creator-record-title' }, agent.name || agent.id,
                h('span', { className: 'qnc-creator-tag' }, creatorStatus(application))),
              h('div', { className: 'qnc-muted' }, (uiText("版本：") + (agent.version ?? uiText('未记录')) + "")),
              h('div', { className: 'qnc-muted' }, agent.presetId || uiText('尚未登记 preset')),
              h('button', { className: 'qnc-btn', style: { marginTop: 8 },
                disabled: !agent.presetId || application !== 'applied' || !canStartAgent,
                onClick: async () => {
                  setLaunchError(null)
                  try { await onStartAgent(agent) }
                  catch (error) { setLaunchError((uiText("启动智能体失败：") + (errorText(error)) + "")) }
                },
              }, uiText('用此智能体开始任务')))
          }) : h('div', { className: 'qnc-muted' }, uiText('生成并保存的可执行 preset / bundle 会显示在这里。'))),
        typeof data?.memoryCount==='number' ? h('section', null, h('h4', null, uiText('调度者经验')),
          h('div', { className: 'qnc-muted' }, (uiText("已积累 ") + (data.memoryCount) + uiText(" 条经验；核心流程保持稳定。")))) : null)
    }

    // Native session input owns text, reference chips, uploads, permissions and submission.
    // This surface only composes public slots and inserts explicit, visible user preferences.
    const STUDIO_STARTERS = [
      ['book', '文献证据提取', '请提取指定临床试验或我上传文献中的样本量、主要终点事件数、对照结果与研究局限，输出带 PMID/DOI 的核对表。'],
      ['workflow', '临床数据统计', '请读取当前工作区的数据文件，使用脚本精确计算各组事件率与合并率（不要口算），并生成带数据来源说明的核对报告。'],
      ['shield', '循证方案梳理', '请围绕指定疾病或用药，检索并梳理临床指南核心要点、纳排标准与风险提示，先和我确认研究范围与交付形式。'],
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
    function appendNativeInput(input, actions, text) {
      if (input.phase !== 'plain') throw new Error(uiText('请等待输入框完成当前操作后再添加内容。'))
      if (typeof actions?.captureInsertion !== 'function' || typeof actions.insertText !== 'function') throw new Error(uiText('Host 缺少原生草稿插入接口。'))
      const span = actions.captureInsertion()
      // Host spans use detect coordinates; clipboard text length differs for reference/quote chips.
      // Collapse at the native selection end so insertion never replaces selected content.
      if (!actions.insertText(`${input.draft.length ? '\n\n' : ''}${text}\n`, { ...span, start: span.end })) throw new Error(uiText('草稿刚刚变化，请重新添加。原内容与附件已保留。'))
    }
    function StudioWorkspaceControl({ defaultRoot, activeRoot, isCustom, sessionCwd, sessionNonBlank, hostWorkspaces, recentWorkspaces, canPickDirectory, busy, error, onClearError, onPickDirectory, onSelectWorkspace, onRevealWorkspace, onNewTaskInWorkspace }) {
      const [open, setOpen] = useState(false)
      const [manualPath, setManualPath] = useState('')
      const rootRef = useRef(null)
      useEffect(() => {
        if (!open) return
        const onDown = event => { if (rootRef.current && !rootRef.current.contains(event.target)) setOpen(false) }
        document.addEventListener('mousedown', onDown)
        return () => document.removeEventListener('mousedown', onDown)
      }, [open])
      const hostList = (hostWorkspaces || []).filter(w => w?.path && !sameFolder(w.path, defaultRoot))
      const recentList = (recentWorkspaces || []).filter(p => p && !sameFolder(p, defaultRoot) && !hostList.some(w => sameFolder(w.path, p)))
      const label = isCustom && activeRoot ? folderLabel(activeRoot) : uiText('默认工作区')
      const sessionDiffers = Boolean(sessionNonBlank && sessionCwd && activeRoot && !sameFolder(sessionCwd, activeRoot))
      const renderOption = (key, title, fullPath) => {
        const isActive = sameFolder(fullPath, activeRoot)
        return h('button', {
          key,
          type: 'button',
          className: 'qnc-workspace-option',
          'data-active': isActive ? '1' : undefined,
          disabled: busy,
          onClick: async () => { const ok = await onSelectWorkspace?.(fullPath); if (ok) setOpen(false) },
        },
          h('span', { className: 'qnc-ws-opt-icon', 'aria-hidden': true }, h(CreatorIcon, { name: 'folder', size: 13 })),
          h('span', { className: 'qnc-ws-opt-copy' },
            h('strong', null, title),
            h('small', { title: fullPath }, fullPath)),
          isActive ? h('span', { className: 'qnc-ws-opt-check', 'aria-hidden': true }, h(CreatorIcon, { name: 'check', size: 14 })) : null)
      }
      return h('div', { ref: rootRef, className: 'qnc-workspace-ctrl' },
        h('button', {
          type: 'button',
          className: 'qnc-workspace-pill',
          'data-custom': isCustom ? '1' : undefined,
          'aria-expanded': open,
          'aria-label': uiText('工作区目录'),
          title: activeRoot ? `${uiText('工作区目录')}：${activeRoot}` : uiText('工作区目录'),
          onClick: () => { setOpen(v => !v); onClearError?.() },
        },
          isCustom ? h('span', { className: 'qnc-workspace-dot', 'aria-hidden': true }) : null,
          h(CreatorIcon, { name: 'folder', size: 14 }),
          h('span', { className: 'qnc-workspace-pill-label' }, label),
          h(CreatorIcon, { name: 'chevron', size: 12 })),
        open ? h('div', {
          className: 'qnc-workspace-pop',
          role: 'dialog',
          'aria-label': uiText('工作区目录'),
          onKeyDown: event => { if (event.key === 'Escape') { event.stopPropagation(); setOpen(false) } },
        },
          h('div', { className: 'qnc-ws-head' },
            h('strong', null, uiText('工作区')),
            h('div', { className: 'qnc-ws-head-actions' },
              h('button', { type: 'button', disabled: !activeRoot || busy, title: uiText('打开文件夹'), onClick: () => onRevealWorkspace?.(activeRoot) }, h(CreatorIcon, { name: 'external', size: 13 }), uiText('打开')),
              isCustom ? h('button', { type: 'button', disabled: busy, title: uiText('恢复默认工作区'), onClick: async () => { const ok = await onSelectWorkspace?.(null); if (ok) setOpen(false) } }, uiText('恢复默认')) : null,
              h('button', { type: 'button', 'aria-label': uiText('关闭'), onClick: () => setOpen(false) }, h(CreatorIcon, { name: 'close', size: 14 })))),
          h('div', { className: 'qnc-ws-body' },
            h('div', { className: 'qnc-ws-hero' },
              h('span', { className: 'qnc-ws-hero-icon', 'aria-hidden': true }, h(CreatorIcon, { name: 'folder', size: 16 })),
              h('div', { className: 'qnc-ws-hero-meta' },
                h('div', { className: 'qnc-ws-hero-title' },
                  h('b', { title: label }, label),
                  h('span', { className: 'qnc-ws-badge', 'data-custom': isCustom ? '1' : undefined }, isCustom ? uiText('自定义') : uiText('默认'))),
                h('code', { className: 'qnc-ws-hero-path', title: activeRoot || '' }, activeRoot || '—'))),
            sessionDiffers ? h('div', { className: 'qnc-ws-diff-bar' },
              h('span', null, uiText('当前对话仍在旧目录')),
              h('button', {
                type: 'button',
                className: 'qnc-studio-primary',
                disabled: busy,
                onClick: () => { setOpen(false); onNewTaskInWorkspace?.(activeRoot) },
              }, uiText('新建任务'))) : null,
            error ? h('div', { className: 'qnc-creator-alert', role: 'alert', style: { margin: 0, padding: '8px 10px' } }, error) : null,
            h('div', { className: 'qnc-ws-actions' },
              canPickDirectory ? h('button', {
                type: 'button',
                className: 'qnc-ws-pick-btn',
                disabled: busy,
                onClick: async () => {
                  const picked = await onPickDirectory?.()
                  if (picked) {
                    const ok = await onSelectWorkspace?.(picked)
                    if (ok) setOpen(false)
                  }
                },
              }, h(CreatorIcon, { name: 'folder', size: 14 }), busy ? uiText('正在切换…') : uiText('选择本地文件夹…')) : null,
              h('form', {
                className: 'qnc-ws-manual',
                onSubmit: async event => {
                  event.preventDefault()
                  if (!manualPath.trim() || busy) return
                  const ok = await onSelectWorkspace?.(manualPath.trim())
                  if (ok) { setManualPath(''); setOpen(false) }
                },
              },
                h('input', {
                  type: 'text',
                  value: manualPath,
                  disabled: busy,
                  placeholder: uiText('输入或粘贴文件夹路径…'),
                  'aria-label': uiText('输入文件夹路径'),
                  onChange: event => { setManualPath(event.target.value); if (error) onClearError?.() },
                }),
                h('button', { type: 'submit', disabled: busy || !manualPath.trim() }, uiText('切换')))),
            hostList.length ? h('div', { className: 'qnc-ws-section' },
              h('span', { className: 'qnc-workspace-group-label' }, uiText('DSH 工作区')),
              h('div', { className: 'qnc-workspace-list' }, hostList.map(w => renderOption(w.workspaceId || w.path, w.title || folderLabel(w.path), w.path)))) : null,
            recentList.length ? h('div', { className: 'qnc-ws-section' },
              h('span', { className: 'qnc-workspace-group-label' }, uiText('最近使用')),
              h('div', { className: 'qnc-workspace-list' }, recentList.map(p => renderOption(p, folderLabel(p), p)))) : null)) : null)
    }
    function StudioRecent({ recent, onResume, onManage, busyId, onOpenHistory, defaultWorkspace }) {
      const [editingId, setEditingId] = useState(null)
      const [editValue, setEditValue] = useState('')
      if (!recent.length) return null
      return h('section', { className: 'qnc-studio-recent' },
        h('div', { className: 'qnc-studio-recent-head' },
          h('h3', null, uiText('最近的任务')),
          onOpenHistory ? h('button', { type: 'button', className: 'qnc-studio-link', onClick: onOpenHistory }, uiText('管理全部')) : null),
        recent.map(row => {
          const rowTitle = row.title || row.name || uiText('医学任务')
          const isCustomCwd = Boolean(row.cwd && defaultWorkspace && !sameFolder(row.cwd, defaultWorkspace))
          if (editingId === row.sessionId) {
            return h('div', { key: row.sessionId, className: 'qnc-studio-recent-item' },
              h('form', {
                className: 'qnc-inline-rename',
                onSubmit: async event => {
                  event.preventDefault()
                  if (!editValue.trim() || busyId) return
                  const ok = await onManage?.('rename', { sessionId: row.sessionId, title: editValue.trim() })
                  if (ok) setEditingId(null)
                },
              },
                h('input', {
                  type: 'text',
                  value: editValue,
                  maxLength: 200,
                  autoFocus: true,
                  'aria-label': uiText('对话标题'),
                  onChange: event => setEditValue(event.target.value),
                  onKeyDown: event => { if (event.key === 'Escape') { event.stopPropagation(); setEditingId(null) } },
                }),
                h('button', { type: 'button', disabled: !!busyId, onClick: () => setEditingId(null) }, uiText('取消')),
                h('button', { type: 'submit', className: 'qnc-studio-primary', disabled: !!busyId || !editValue.trim() }, uiText('保存'))))
          }
          return h('div', { key: row.sessionId, className: 'qnc-studio-recent-item', 'data-pinned': row.pinned ? '1' : undefined },
            h('button', { type: 'button', className: 'qnc-studio-recent-row', onClick: () => onResume(row) },
              h('span', { className: 'qnc-studio-avatar' }, h(CreatorIcon, { name: 'history' })),
              h('span', null,
                h('b', null, row.pinned ? h('span', { className: 'qnc-pin-chip' }, uiText('置顶')) : null, rowTitle),
                h('small', null,
                  row.kind === 'creator' && (!row.name || row.name === '医学创造' || row.name === 'Medical Creator') ? uiText('医学创造') : (row.name || uiText('医学创造')),
                  isCustomCwd ? h(React.Fragment, null, ' · ', h('span', { className: 'qnc-folder-chip', title: row.cwd }, folderLabel(row.cwd))) : null,
                  row.updatedAt ? ` · ${fmtWhen(row.updatedAt)}` : '')),
              h('small', null, row.running ? uiText('执行中') : uiText('继续')),
              h(CreatorIcon, { name: 'chevron', size: 13 })),
            onManage ? h('div', { className: 'qnc-row-actions' },
              h('button', {
                type: 'button',
                className: 'qnc-row-icon',
                'aria-pressed': !!row.pinned,
                'aria-label': `${row.pinned ? uiText('取消置顶') : uiText('置顶')} ${rowTitle}`,
                title: row.pinned ? uiText('取消置顶') : uiText('置顶'),
                disabled: !!busyId,
                onClick: () => onManage(row.pinned ? 'unpin' : 'pin', { sessionId: row.sessionId }),
              }, row.pinned ? '★' : '☆'),
              h('button', {
                type: 'button',
                className: 'qnc-row-icon',
                'aria-label': `${uiText('重命名')} ${rowTitle}`,
                title: uiText('重命名'),
                disabled: !!busyId,
                onClick: () => { setEditingId(row.sessionId); setEditValue(rowTitle) },
              }, h(CreatorIcon, { name: 'edit', size: 13 })),
              h('button', {
                type: 'button',
                className: 'qnc-row-icon',
                'aria-label': `${uiText('从列表移除')} ${rowTitle}`,
                title: row.running ? uiText('执行中的任务暂不可移除') : uiText('从列表移除'),
                disabled: !!busyId || !!row.running,
                onClick: () => onManage('hide', { sessionId: row.sessionId }),
              }, h(CreatorIcon, { name: 'trash', size: 13 }))) : null)
        }))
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
        if (!existing && presetId !== CREATOR_PRESET_ID && !agent) continue
        if (row.blank === true) { rows.delete(row.sessionId); continue }
        if (typeof presetId !== 'string') continue
        const customTitle = titles?.[row.sessionId]
        rows.set(row.sessionId, { ...existing, sessionId: row.sessionId, presetId, title: customTitle || row.title || row.displayTitle || existing?.title,
          name: agent?.name || existing?.name || uiText('医学创造'), kind: presetId === CREATOR_PRESET_ID ? 'creator' : 'agent',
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
    function StudioConversationHistory({ rows, currentSessionId, defaultWorkspace, onResume, onManage, busyId, onClose, loading=false, error=null, onRetry }) {
      const [query, setQuery] = useState('')
      const [kindFilter, setKindFilter] = useState('all')
      const [editingId, setEditingId] = useState(null)
      const [editValue, setEditValue] = useState('')
      const [confirmClear, setConfirmClear] = useState(false)
      useEffect(() => { setConfirmClear(false) }, [query, kindFilter])
      const q = query.toLowerCase().trim()
      const shown = rows.filter(row => {
        if (kindFilter === 'creator' && row.kind !== 'creator') return false
        if (kindFilter === 'agent' && row.kind !== 'agent') return false
        if (!q) return true
        return `${row.title || ''} ${row.name || ''} ${row.cwd || ''}`.toLowerCase().includes(q)
      })
      const cleanableIds = shown.filter(row => !row.pinned && !row.running).map(row => row.sessionId)
      const isFiltered = Boolean(q || kindFilter !== 'all')
      return h('aside', { className: 'qnc-creator-side', 'aria-label': uiText('对话记录') },
        h('div', { className: 'qnc-creator-side-head' }, uiText('对话记录'), h('button', { className: 'qnc-creator-icon-button', 'aria-label': uiText('关闭对话记录'), onClick: onClose }, h(CreatorIcon, { name: 'close' }))),
        h('input', { type: 'search', value: query, onChange: event => setQuery(event.target.value), placeholder: uiText('搜索对话'), 'aria-label': uiText('搜索对话记录'), style: { width: '100%', padding: 10, border: '1px solid var(--qc-line)', borderRadius: 8, background: 'var(--qc-paper)', color: 'inherit' } }),
        h('div', { className: 'qnc-history-toolbar' },
          h('div', { className: 'qnc-history-filters', role: 'group', 'aria-label': uiText('筛选') },
            h('button', { type: 'button', 'aria-pressed': kindFilter === 'all', onClick: () => setKindFilter('all') }, uiText('全部')),
            h('button', { type: 'button', 'aria-pressed': kindFilter === 'creator', onClick: () => setKindFilter('creator') }, uiText('创造')),
            h('button', { type: 'button', 'aria-pressed': kindFilter === 'agent', onClick: () => setKindFilter('agent') }, uiText('任务'))),
          onManage && cleanableIds.length ? h('button', { type: 'button', className: 'qnc-history-clear-btn', disabled: !!busyId, onClick: () => setConfirmClear(v => !v) }, uiText('清理未置顶')) : null),
        confirmClear && cleanableIds.length ? h('div', { className: 'qnc-history-confirm', role: 'region', 'aria-label': uiText('清理未置顶') },
          h('strong', null, (isFiltered ? uiText('移出当前筛选的 {n} 条未置顶记录？') : uiText('移出全部 {n} 条未置顶记录？')).replace('{n}', String(cleanableIds.length))),
          h('small', { className: 'qnc-muted' }, uiText('仅从青囊列表移出，DSH 底层会话仍保留。')),
          h('div', { className: 'qnc-studio-actions' },
            h('button', { type: 'button', disabled: !!busyId, onClick: () => setConfirmClear(false) }, uiText('取消')),
            h('button', { type: 'button', className: 'qnc-studio-primary', disabled: !!busyId, onClick: async () => { const ok = await onManage('hide', { sessionIds: cleanableIds }); if (ok) setConfirmClear(false) } }, busyId === 'hide' ? uiText('移除中…') : uiText('确认移出')))) : null,
        loading ? h('p',{className:'qnc-muted',role:'status'},uiText('正在读取对话记录…')) : null,
        error ? h('p',{className:'qnc-muted',role:'alert'},error,h('button',{onClick:onRetry},uiText('重试'))) : null,
        shown.length ? shown.map(row => {
          const rowTitle = row.title || row.name || uiText('医学任务')
          const isCustomCwd = Boolean(row.cwd && defaultWorkspace && !sameFolder(row.cwd, defaultWorkspace))
          return h('div', { key: row.sessionId, className: 'qnc-creator-record-card', 'data-active': currentSessionId === row.sessionId ? '1' : undefined, 'data-pinned': row.pinned ? '1' : undefined },
            editingId === row.sessionId
              ? h('form', {
                  className: 'qnc-record-rename',
                  onSubmit: async event => {
                    event.preventDefault()
                    if (!editValue.trim() || busyId) return
                    const ok = await onManage?.('rename', { sessionId: row.sessionId, title: editValue.trim() })
                    if (ok) setEditingId(null)
                  },
                },
                  h('input', {
                    type: 'text',
                    value: editValue,
                    maxLength: 200,
                    autoFocus: true,
                    'aria-label': uiText('对话标题'),
                    onChange: event => setEditValue(event.target.value),
                    onKeyDown: event => { if (event.key === 'Escape') { event.stopPropagation(); setEditingId(null) } },
                  }),
                  h('div', { className: 'qnc-studio-actions' },
                    h('button', { type: 'button', disabled: !!busyId, onClick: () => setEditingId(null) }, uiText('取消')),
                    h('button', { type: 'submit', className: 'qnc-studio-primary', disabled: !!busyId || !editValue.trim() }, uiText('保存'))))
              : h(React.Fragment, null,
                  h('button', { type: 'button', className: 'qnc-creator-record', onClick: () => onResume(row) },
                    h('span', { className: 'qnc-creator-record-title' }, h('span', null, row.pinned ? '★ ' : '', rowTitle), h('span', { className: 'qnc-creator-tag' }, row.running ? uiText('执行中') : row.kind === 'creator' ? uiText('创造') : uiText('任务'))),
                    h('span', { className: 'qnc-record-meta' },
                      h('span', null, fmtWhen(row.updatedAt)),
                      isCustomCwd ? h('span', { className: 'qnc-folder-chip', title: row.cwd }, folderLabel(row.cwd)) : null)),
                  onManage ? h('div', { className: 'qnc-record-actions' },
                    h('button', { type: 'button', 'aria-pressed': !!row.pinned, disabled: !!busyId, onClick: () => onManage(row.pinned ? 'unpin' : 'pin', { sessionId: row.sessionId }) }, row.pinned ? uiText('取消置顶') : uiText('置顶')),
                    h('button', { type: 'button', disabled: !!busyId, onClick: () => { setEditingId(row.sessionId); setEditValue(rowTitle) } }, uiText('重命名')),
                    h('button', { type: 'button', disabled: !!busyId || !!row.running, title: row.running ? uiText('执行中的任务暂不可移除') : undefined, onClick: () => onManage('hide', { sessionId: row.sessionId }) }, uiText('移除'))) : null))
        }) : !loading && !error ? h('p', { className: 'qnc-muted' }, query || kindFilter !== 'all' ? uiText('没有匹配的对话') : uiText('还没有对话记录')) : null,
        h('p', { className: 'qnc-muted' }, uiText('对话自动保存在 DSH，随时可以继续。')))
    }
    const trialStatusLabels={completed:'已完成',failed:'试用失败',cancelled:'已取消','attention-required':'需要检查','outcome-unknown':'结果待核对',running:'执行中'}
    function StudioAgentInspector({actual,version,task,onClose,onRecheck}) {
      return h('aside', {className:'qnc-studio-side-panel','aria-label':uiText('当前智能体详情')},
        h('header', {className:'qnc-studio-panel-head'}, h('div',null,h('strong',null,uiText('智能体详情')),h('small',null,actual.name)),h('button',{'aria-label':uiText('关闭智能体详情'),onClick:onClose},h(CreatorIcon,{name:'close',size:16}))),
        h('div',{className:'qnc-studio-panel-body'},
          h('section',null,h('h3',null,uiText('当前版本')),h('p',null,version.id,' · ',version.preflight?.status==='failed'?uiText('启动检查未通过'):version.preflight?.status==='passed'?uiText('启动预检通过'):version.preflight?.status==='deferred'?uiText('API 待任务启动验证'):uiText('已安装')),h('code',null,version.presetId || version.bundle?.presetId || ''),version.compatibility?.issues?.includes('startup-recheck-needed') || version.preflight?.status==='failed' ? h('button',{onClick:onRecheck},uiText('复检启动配置')) : null),
          version.preflight?.status==='failed' || version.preflight?.warnings?.length ? h('section',null,h('h3',null,uiText('检查详情')),h('p',null,version.preflight.error || version.preflight.runtimeError?.message || version.preflight.missing?.join('、') || ''),...(version.preflight.schemaChecks ?? []).filter(c=>!c.valid || c.warnings?.length).map(c=>h('p',{key:c.name},c.name,' · ',[...c.errors,...c.warnings].join('；')))) : null,
          task ? h('section',null,h('h3',null,uiText('最近一次试用')),h('p',{role:'status'},uiText(trialStatusLabels[task.status] || task.status)),task.execution ? h('p',null,(uiText("工具调用完成 ") + (task.execution.completed) + "/" + (task.execution.toolCalls) + "")) : null,task.execution?.reportedFailures ? h('p',{role:'status'},uiText('工具报告失败 '),task.execution.reportedFailures) : null,task.externalEvidence?.blockedResponses ? h('p',null,(uiText("资料受阻 ") + (task.externalEvidence.blockedResponses) + "")) : null,h('small',null,uiText('任务质量未评测'))) : null,
          version.componentReview?.entries?.length ? h('section',null,h('h3',null,uiText('组件接入')),version.componentReview.entries.map(c=>h('div',{className:'qnc-studio-inspector-item',key:c.entryId},h('strong',null,c.entryId.split('/').at(-1)),h('small',null,({'bound-in-spec':uiText('已声明绑定'),'prepared-but-unbound':uiText('准备完成 · 未接入'),'source-only':uiText('仅作来源')})[c.status]),c.reason?h('p',null,c.reason):null,h('code',null,c.entryId)))) : null,
          task?.artifacts?.length ? h('section',null,h('h3',null,uiText('交付检查 · 任务结束时')),task.artifacts.map(a=>h('div',{className:'qnc-studio-inspector-item',key:a.path},h('code',null,a.path),h('p',null,({'checker-passed':uiText('检查器通过'),'checker-failed':uiText('检查未通过'),'required-checkers-missing':uiText('必要检查未完成'),'no-check-for-final-bytes':uiText('最终文件待复检'),'not-checked':uiText('未检查'),'checker-outcome-unverified':uiText('检查结果未核实'),'checker-error':uiText('检查调用失败'),'unavailable':uiText('文件不可核对'),'input-modified':uiText('输入文件被修改'),'not-inspected':uiText('未检查')})[a.status] || a.status)))) : null,
          task?.capabilities?.length ? h('section',null,h('h3',null,uiText('本次能力记录')),task.capabilities.map((binding,index)=>h('div',{className:'qnc-studio-inspector-item',key:index},h('strong',null,binding.skillName || binding.entryId),h('small',null,({'source-only':uiText('方法来源'),'skill-loaded':uiText('Skill 已加载'),'mcp-tools-available':uiText('工具可用 · 本次未调用'),'mcp-calls-completed':uiText('本次调用完成'),'cli-outcome-unverified':uiText('CLI 调用结果未核实'),'cli-call-failed':uiText('CLI 调用失败'),'mcp-tool-failure':uiText('MCP 工具调用失败'),'calls-completed':uiText('本次调用完成'),'available-untried':uiText('工具可用 · 本次未调用'),'missing-tools':uiText('缺少工具'),'tool-failure':uiText('调用失败')})[binding.status] || binding.status)))) : null))
    }
    function StudioNativeConversation(props) {
      const session = props.useSession(value => value)
      const conversation = props.useConversation(value => value)
      const input = props.useInput(value => value)
      const preset = props.useProjection('agentPreset')
      const summaryBlank = props.useSessions(state => state.byId[props.sessionId]?.blank)
      const [message, setMessage] = useState(null)
      const [settings, setSettings] = useState(false)
      const [savingOpt, setSavingOpt] = useState(false)
      const activeOpt = props.sessionOptimizationPreferences || null
      const [optimizationDefaults] = useState(() => {
        const base = { limit: '3', unlimitedRounds: false, earlyStop: true, patience: '1', qualityFloor: '', minGain: '1', changeMode: 'auto', allowedChanges: [], timeout: '3', unlimitedTime: false, repetitions:'2', focus: '' }
        try {
          const value = JSON.parse(localStorage.getItem('qingnang.creator.optimization.v1') || '{}')
          if (!value || typeof value !== 'object') return base
          const bounded = (key, min, max, integer = false) => Number.isFinite(value[key]) && value[key] >= min && value[key] <= max && (!integer || Number.isInteger(value[key])) ? String(value[key]) : base[key]
          return { ...base, limit: bounded('limit', 1, 20, true), unlimitedRounds: value.unlimitedRounds === true, timeout: bounded('timeout', 1, 60, true), unlimitedTime: value.unlimitedTime === true }
        } catch { return base }
      })
      const prefsToForm = prefs => {
        if (!prefs || typeof prefs !== 'object') return { ...optimizationDefaults, allowedChanges: [...optimizationDefaults.allowedChanges] }
        const unlimitedR = prefs.maxRounds === null
        const lim = unlimitedR ? optimizationDefaults.limit : String(prefs.maxRounds ?? 3)
        const pat = String(prefs.patience ?? 1)
        const early = unlimitedR || Number(pat) < Number(lim)
        const unlimitedT = prefs.timeoutMs === null
        const mins = unlimitedT ? optimizationDefaults.timeout : String(Math.max(1, Math.min(60, Math.round((prefs.timeoutMs ?? 180000) / 60000))))
        const scoped = Array.isArray(prefs.allowedChanges) && prefs.allowedChanges.length > 0
        return {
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
      const [repetitions,setRepetitions]=useState(initialOpt.repetitions)
      const [focus, setFocus] = useState(initialOpt.focus)
      const changeOptions = [['prompts', '提示词'], ['domain-resources', '领域资源'], ['runtime-controls', '运行控制']]
      const committedOptimization = useRef(initialOpt)
      const optimizationButton = useRef(null)
      const optWrapRef = useRef(null)
      const optPanelRef = useRef(null)
      const appliedSeed = useRef(null)
      const lastStarterRef = useRef(null)
      const syncForm = value => {
        setLimit(String(value.limit)); setUnlimitedRounds(value.unlimitedRounds === true); setEarlyStop(value.earlyStop); setPatience(String(value.patience)); setQualityFloor(value.qualityFloor == null ? '' : String(value.qualityFloor)); setMinGain(String(value.minGain)); setChangeMode(value.changeMode); setAllowedChanges([...value.allowedChanges]); setTimeoutMinutes(String(value.timeout)); setUnlimitedTime(value.unlimitedTime === true); setRepetitions(String(Math.max(2, Number(value.repetitions ?? 2)))); setFocus(value.focus || '')
      }
      useEffect(() => {
        const nextForm = prefsToForm(activeOpt)
        committedOptimization.current = nextForm
        if (!settings) syncForm(nextForm)
      }, [props.sessionId, activeOpt?.updatedAt])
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
      const active = conversation.activeTargets.size > 0 || (!session.blank && !session.awaitingFirstTurn) || session.running
      const locked = props.switching || input.phase !== 'plain'
      const creator = false
      const workspace = props.landing !== 'agent'
      const title = workspace ? uiText('今天，想研究什么？') : (uiText("与「") + (props.targetName) + uiText("」开始任务"))
      useEffect(() => {
        props.onSessionState?.({ sessionId: props.sessionId, blank: !!session.blank && !session.promptAttempted && !session.running, running: !!session.running, phase: input.phase, hasDraft: !!input.draft || input.attachmentIds.length > 0 })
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
            if (!props.inputActions.insertText(`${text}\n`, { ...span, start: 0, end })) throw new Error(uiText('草稿刚刚变化，请重新添加。原内容与附件已保留。'))
          } else {
            appendNativeInput(input, props.inputActions, text)
          }
          lastStarterRef.current = text
          setMessage(null)
        } catch (error) { setMessage(errorText(error)) }
      }
      const closeSettings = () => {
        syncForm(committedOptimization.current)
        setSettings(false); setMessage(null); optimizationButton.current?.focus?.()
      }
      const applyOptimization = async () => {
        if (savingOpt) return
        const n = Number(limit), floor = String(qualityFloor).trim() ? Number(qualityFloor) : null, gain = Number(minGain), minutes = Number(timeout), stopAfter = Number(patience)
        const validRounds = !!String(limit).trim() && Number.isInteger(n) && n >= 1 && n <= 20
        const validTime = !!String(timeout).trim() && Number.isInteger(minutes) && minutes >= 1 && minutes <= 60
        if (!unlimitedRounds && !validRounds) { setMessage(uiMessage('请输入 1–20 之间的整数。')); return }
        if ((floor !== null && (!Number.isFinite(floor) || floor < 0 || floor > 100)) || !String(minGain).trim() || !Number.isFinite(gain) || gain < 0 || gain > 100) { setMessage(uiMessage('质量分和提升幅度须在 0–100 之间。')); return }
        if (!unlimitedTime && !validTime) { setMessage(uiMessage('单任务超时须为 1–60 分钟的整数。')); return }
        const validPatience = !!String(patience).trim() && Number.isInteger(stopAfter) && stopAfter >= 1 && stopAfter <= 20
        if ((unlimitedRounds || earlyStop) && !validPatience) { setMessage(uiMessage('连续无提升轮数须为 1–20 的整数。')); return }
        if(!String(repetitions).trim()||!Number.isInteger(Number(repetitions))||Number(repetitions)<2||Number(repetitions)>5){setMessage(uiMessage('每例重复须为 2–5 次。'));return}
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
          if (typeof props.onSaveOptimizationPreferences !== 'function') throw new Error(uiText('会话尚未就绪，请重新连接'))
          await props.onSaveOptimizationPreferences(props.sessionId, payload)
          committedOptimization.current = prefsToForm(payload)
          setMessage(null); setSettings(false); optimizationButton.current?.focus?.()
        } catch (error) { setMessage(errorText(error)) }
        finally { setSavingOpt(false) }
      }
      const clearOptimization = async () => {
        if (savingOpt || typeof props.onSaveOptimizationPreferences !== 'function') return
        setSavingOpt(true)
        try {
          await props.onSaveOptimizationPreferences(props.sessionId, null)
          const reset = prefsToForm(null)
          committedOptimization.current = reset
          syncForm(reset)
          setMessage(null); setSettings(false); optimizationButton.current?.focus?.()
        } catch (error) { setMessage(errorText(error)) }
        finally { setSavingOpt(false) }
      }
      const activeOptParts = activeOpt ? [
        activeOpt.maxRounds === null ? uiText('不限轮次') : uiText('最多 {n} 轮').replace('{n}', activeOpt.maxRounds),
        activeOpt.timeoutMs === null ? uiText('不限时') : uiText('{n} 分钟').replace('{n}', Math.max(1, Math.round(activeOpt.timeoutMs / 60000))),
        uiText('重复 {n} 次').replace('{n}', activeOpt.repetitions ?? 2),
        ...(Array.isArray(activeOpt.allowedChanges) && activeOpt.allowedChanges.length ? [uiText('已限范围')] : []),
        ...(activeOpt.focus ? [uiText('已设重点')] : []),
      ] : []
      const activeOptTooltip = activeOpt ? [
        uiText('已生效 · 无需写入输入框'),
        activeOpt.maxRounds === null ? uiText('不限轮次') : uiText('最多 {n} 轮').replace('{n}', activeOpt.maxRounds),
        uiText('连续 {n} 轮无提升时停止').replace('{n}', activeOpt.patience ?? 1),
        activeOpt.timeoutMs === null ? uiText('单任务不限时') : uiText('单任务 {n} 分钟').replace('{n}', Math.max(1, Math.round(activeOpt.timeoutMs / 60000))),
        uiText('重复 {n} 次').replace('{n}', activeOpt.repetitions ?? 2),
        ...(Array.isArray(activeOpt.allowedChanges) && activeOpt.allowedChanges.length
          ? [uiText('允许修改：{changes}').replace('{changes}', changeOptions.filter(([v]) => activeOpt.allowedChanges.includes(v)).map(([, lbl]) => uiText(lbl)).join(' / '))]
          : []),
        ...(activeOpt.focus ? [uiText('重点：{focus}').replace('{focus}', activeOpt.focus)] : []),
      ].join('\n') : uiText('优化设置')
      const settingsButton = creator || workspace ? h('div', { ref: optWrapRef, className: 'qnc-opt-trigger' },
        activeOpt ? h('div', { className: 'qnc-opt-pill' },
          h('button', {
            ref: optimizationButton,
            type: 'button',
            className: 'qnc-opt-pill-main',
            disabled: locked || savingOpt,
            title: activeOptTooltip,
            'aria-expanded': settings,
            onClick: () => settings ? closeSettings() : setSettings(true),
          },
            h(CreatorIcon, { name: 'improve', size: 13 }),
            h('span', null, activeOptParts.join(' · '))),
          h('button', {
            type: 'button',
            className: 'qnc-opt-pill-clear',
            disabled: locked || savingOpt,
            title: uiText('清除优化偏好'),
            'aria-label': uiText('清除优化偏好'),
            onClick: clearOptimization,
          }, h(CreatorIcon, { name: 'close', size: 12 }))) :
          h('button', {
            ref: optimizationButton,
            type: 'button',
            className: 'qnc-studio-link',
            disabled: locked || savingOpt,
            onClick: () => settings ? closeSettings() : setSettings(true),
            'aria-expanded': settings,
          }, h(CreatorIcon, { name: creator ? 'settings' : 'improve', size: 14 }), uiText('优化设置'), h(CreatorIcon, { name: 'chevron', size: 12 }))) : null
      const settingsPanel = settings ? h('section', { ref: optPanelRef, className: 'qnc-studio-rounds', role: 'dialog', 'aria-label': uiText('优化设置'), onKeyDown: event => { if(event.key === 'Escape') { event.stopPropagation(); closeSettings() } } },
        h('div', { className: 'qnc-studio-optimization-head' }, h('strong', null, uiText('优化设置')), h('button', { type: 'button', 'aria-label': uiText('关闭优化设置'), onClick: closeSettings }, h(CreatorIcon, { name: 'close', size: 15 }))),
        h('small', { className: 'qnc-opt-hint' }, uiText('应用后自动在后台生效，不会写入输入框。')),
        h('label', { className: 'qnc-studio-focus' }, uiText('优化重点（可选）'), h('textarea', { value: focus, maxLength: 800, rows: 2, autoFocus: true, placeholder: uiText('例如：减少无效检索，保留证据完整性'), 'aria-label': uiText('优化重点'), onChange: event => setFocus(event.target.value.slice(0,800)) })),
        h('div', { className: 'qnc-opt-grid' },
          h('label', { className: 'qnc-opt-field' }, uiText('最多尝试轮数'), h('input', { type: 'number', min: 1, max: 20, step: 1, value: limit, disabled: unlimitedRounds, onChange: event => setLimit(event.target.value), 'aria-label': uiText('自定义轮次') })),
          h('label', { className: 'qnc-opt-field' }, uiText('连续无提升轮数'), h('input', { type: 'number', min: 1, max: 20, step: 1, value: patience, disabled: !unlimitedRounds && !earlyStop, onChange: event => setPatience(event.target.value), 'aria-label': uiText('连续无提升轮数') }))),
        h('div', { className: 'qnc-opt-toggles' },
          h('label', { className: 'qnc-studio-check' }, h('input', { type: 'checkbox', checked: unlimitedRounds, onChange: event => setUnlimitedRounds(event.target.checked) }), uiText('不限轮次')),
          h('label', { className: 'qnc-studio-check' }, h('input', { type: 'checkbox', checked: unlimitedRounds || earlyStop, disabled: unlimitedRounds, onChange: event => { if (!unlimitedRounds) setEarlyStop(event.target.checked) } }), uiText('提前停止'))),
        h('div', { className: 'qnc-opt-grid' },
          h('label', { className: 'qnc-opt-field' }, uiText('单任务时限（分钟）'), h('input', { type: 'number', min: 1, max: 60, step: 1, value: timeout, disabled: unlimitedTime, onChange: event => setTimeoutMinutes(event.target.value), 'aria-label': uiText('单任务超时') })),
          h('label', { className: 'qnc-opt-field' }, uiText('每例重复'), h('input', { type: 'number', min: 2, max: 5, step: 1, value: repetitions, onChange: event => setRepetitions(event.target.value), 'aria-label': uiText('每例重复次数') }))),
        h('div', { className: 'qnc-opt-toggles' },
          h('label', { className: 'qnc-studio-check' }, h('input', { type: 'checkbox', checked: unlimitedTime, onChange: event => setUnlimitedTime(event.target.checked) }), uiText('不设时限'))),
        h('details', { className: 'qnc-studio-optimization-advanced' }, h('summary', null, uiText('详细设置')),
          h('fieldset', null, h('legend', null, uiText('允许修改')),
            h('div', { className: 'qnc-opt-toggles' },
              h('label', { className: 'qnc-studio-check' }, h('input', { type: 'radio', name: `qingnang-change-mode:${props.sessionId}`, value: 'auto', checked: changeMode === 'auto', onChange: () => setChangeMode('auto') }), uiText('自动')),
              h('label', { className: 'qnc-studio-check' }, h('input', { type: 'radio', name: `qingnang-change-mode:${props.sessionId}`, value: 'specific', checked: changeMode === 'specific', onChange: () => setChangeMode('specific') }), uiText('指定'))),
            changeMode === 'specific' ? h('div', { className: 'qnc-opt-toggles' }, changeOptions.map(([value,label]) => h('label', { key:value, className:'qnc-studio-check' }, h('input', { type:'checkbox', checked:allowedChanges.includes(value), onChange:event => setAllowedChanges(current => event.target.checked ? [...new Set([...current,value])] : current.filter(item => item !== value)) }), uiText(label)))) : null),
          h('div', { className: 'qnc-opt-grid' },
            h('label', { className: 'qnc-opt-field' }, uiText('最低验收分（可选，%）'), h('input', { type: 'number', min: 0, max: 100, step: 1, value: qualityFloor, placeholder: uiText('不设'), onChange: event => setQualityFloor(event.target.value), 'aria-label': uiText('最低验收分') })),
            h('label', { className: 'qnc-opt-field' }, uiText('质量提升判定（百分点）'), h('input', { type: 'number', min: 0, max: 100, step: 0.5, value: minGain, onChange: event => setMinGain(event.target.value), 'aria-label': uiText('最低提升幅度') })))),
        message ? h('div', { className: 'qnc-creator-alert', role: 'alert', style: { margin: 0, padding: '8px 10px' } }, messageText(message)) : null,
        h('div', { className: 'qnc-opt-foot' },
          activeOpt ? h('button', { type: 'button', className: 'qnc-studio-link', disabled: locked || savingOpt, onClick: clearOptimization }, uiText('恢复默认')) : h('span'),
          h('div', { className: 'qnc-studio-actions' },
            h('button', { type: 'button', disabled: savingOpt, onClick: closeSettings }, uiText('取消')),
            h('button', { type: 'button', className: 'qnc-studio-primary', disabled: locked || savingOpt, onClick: applyOptimization }, savingOpt ? uiText('正在保存…') : uiText('应用'))))) : null
      if (active) return h(React.Fragment, null,
        settingsButton ? h('div', { className: 'qnc-studio-live-tools' }, settingsButton) : null,
        settingsPanel,
        h('div', { className: 'qnc-studio-live' },
          !settings && message ? h('div', { className: 'qnc-creator-alert', role: 'alert' }, messageText(message)) : null,
          props.renderFactorySlot('conversation.content', { variant: 'embedded', phase: 'active', hero: false }, { slots: { views: CreatorFixedChatViews } })))
      const matches = workspace && input.draft.trim().length >= 2
        ? props.agents.map(item => ({ item, score: savedAgentScore(item, input.draft) })).filter(x => x.score > 0).sort((a, b) => b.score - a.score).slice(0, 3).map(x => x.item) : []
      // The native factory owns the composer slots and their approval chain.
      // A caller may select its local views, but must not redeclare its children.
      const composer = props.renderFactorySlot('conversation.content', { variant: 'embedded', phase: 'active', hero: false }, { slots: { views: CreatorEmptyViews } })
      return h('div', { className: 'qnc-studio-welcome', 'data-landing': workspace ? 'workbench' : 'agent' },
        h('div', { className: 'qnc-studio-kicker' }, workspace ? uiText('从一个医学问题开始') : uiText('医学智能体')),
        h('h1', null, title),
        !settings && message ? h('div', { className: 'qnc-creator-alert', role: 'alert' }, messageText(message)) : null,
        h('div', { className: 'qnc-studio-composer', 'aria-busy': props.switching, inert: props.switching ? true : undefined }, composer),
        h('div', { className: 'qnc-studio-under' },
          h('div', { className: 'qnc-studio-starters' }, STUDIO_STARTERS.map(([icon, label, text]) => h('button', { key: label, disabled: locked, onClick: () => insert(uiText(text)) }, h(CreatorIcon, { name: icon, size: 15 }), uiText(label)))),
          settingsButton),
        settingsPanel,
        matches.length ? h('section', { className: 'qnc-studio-matches', 'aria-label': uiText('匹配的已保存智能体') }, h('h3', null, uiText('可用智能体')),
          matches.map(item => h('div', { key: item.id }, h('span', null, h('b', null, item.name), h('small', null, (item.tools || []).slice(0, 3).map(toolLabel).join(' · '))),
            h('button', { className: 'qnc-studio-link', disabled: locked, onClick: () => props.onSelectAgent(item, props.sessionId) }, uiText('使用'), h(CreatorIcon, { name: 'arrow', size: 14 }))))) : null,
        workspace ? h(StudioRecent, { recent: props.recent, onResume: props.onResume, onManage: props.onManageConversation, busyId: props.convBusy, onOpenHistory: props.onOpenHistory, defaultWorkspace: props.defaultWorkspace }) : null)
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

    function AgentsTab(props) {
      const { route, onRoute, SessionProvider, renderSlot, creatorOpen, agentOpen, creatorRelease, creatorSwitch } = props
      const native = props.useCreatorNative(value => value)
      const [data, setData] = useState(null), [apiError, setApiError] = useState(null), [error, setError] = useState(null)
      const [reload, setReload] = useState(0), [busy, setBusy] = useState(false), [connections, setConnections] = useState({})
      const [selectedId, setSelectedId] = useState(null), [detail, setDetail] = useState(null), [detailError, setDetailError] = useState(null)
      const [detailReload,setDetailReload]=useState(0)
      const [records, setRecords] = useState(false), [agentDetail, setAgentDetail] = useState(null), [query, setQuery] = useState(''), [filter, setFilter] = useState('all')
      const [renamingAgent, setRenamingAgent] = useState(false), [renameValue, setRenameValue] = useState(''), [removingAgent, setRemovingAgent] = useState(false), [agentActionBusy, setAgentActionBusy] = useState(null), [agentActionError, setAgentActionError] = useState(null), [hidingDraftId, setHidingDraftId] = useState(null)
      const agentDetailTitle=useRef(null),agentDetailOpener=useRef(null)
      useEffect(()=>{if(agentDetail)agentDetailTitle.current?.focus?.()},[agentDetail])
      useEffect(()=>{setRenamingAgent(false);setRenameValue(agentDetail?.name||'');setRemovingAgent(false);setAgentActionError(null)},[agentDetail?.id])
      const closeAgentDetail=()=>{if(!agentDetail)return;setAgentDetail(null);setRenamingAgent(false);setRemovingAgent(false);setAgentActionError(null);if(agentDetailOpener.current?.isConnected)agentDetailOpener.current.focus()}
      const [favorites, setFavorites] = useState([]), [history, setHistory] = useState([]), [seed, setSeed] = useState(null)
      const [sessionStates, setSessionStates] = useState({})
      const [conversationsOpen, setConversationsOpen] = useState(false), [saving, setSaving] = useState(null)
      const [saveNotice,setSaveNotice] = useState(null)
      const saveFlight=useRef(null),resolvedSaves=useRef(new Set()),summaryRequest=useRef(0),saveView=useRef(null)
      const [librarySaving,setLibrarySaving]=useState(null),[librarySaveNotice,setLibrarySaveNotice]=useState(null)
      const librarySaveFlight=useRef(null),libraryRecordRef=useRef(null)
      const [historyStatus,setHistoryStatus]=useState('idle'),[historyError,setHistoryError]=useState(null),[historyReload,setHistoryReload]=useState(0)
      const [agentInspectorOpen,setAgentInspectorOpen] = useState(false)
      const [componentsOpen,setComponentsOpen] = useState(false), [componentBusy,setComponentBusy] = useState(null), [jobChecks,setJobChecks] = useState({})
      const [configurationDismissed,setConfigurationDismissed] = useState({}), [configurationContinuations,setConfigurationContinuations] = useState({}), [authorizationDecisions,setAuthorizationDecisions] = useState({})
      const continuationFlight=useRef(new Set()), connectedRef=useRef(null), authorizationBlocks=useRef(new Set()), continuationManualOnly=useRef(new Set())
      const [loadedPrefix, setLoadedPrefix] = useState(null)
      const recordsScopeRef=useRef(null),componentFlight=useRef(null)
      const alive = useRef(false), retained = useRef(new Map()), retiredReferences = useRef(new Set()), pending = useRef(null), attempted = useRef(new Set()), explicitRestore = useRef(null), sequence = useRef(0), handledRequest = useRef(null)
      const sessionStatesRef = useRef({}), recordsButton = useRef(null), historyButton = useRef(null), componentsButton = useRef(null)
      const routeRef = useRef(route)
      routeRef.current = route
      const preferences = useRef({ history: [], favorites: [], active: null })
      const agents = data?.agents || []
      const sessionKey = route.sessionKey || (route.view === 'agent' ? `agent:${route.agent?.presetId}` : route.view === 'creator' ? 'creator' : 'workbench')
      const target = route.view === 'agent' && route.agent ? { ...route.agent, kind: 'agent' } : { presetId: CREATOR_PRESET_ID, name: uiText('医学创造'), kind: 'creator' }
      const connection = connections[sessionKey]
      const connected = native.available && connection?.generation === native.generation ? connection : null
      connectedRef.current=connected
      const visible = ['home', 'agents'].includes(route.tab)
      const library = route.view === 'library', legacy = route.view === 'legacy'
      const currentSessionId=connected?.target.presetId===target.presetId ? connected.reference.sessionId : null
      const recordsContextKey=JSON.stringify([data?.workspaceRoot??null,native.generation,library?'library':currentSessionId,library?'library':target.kind,library?null:target.presetId])
      const saveProfileKey=JSON.stringify([data?.workspaceRoot??null,native.generation])
      const recordScope=studioRecordsScope(data,{library,selectedId,sessionId:currentSessionId,presetId:target.presetId,kind:target.kind})
      const recordSelectionId=recordScope.selectedId,recordSummary=recordScope.data.experiments.find(item=>item.id===recordSelectionId)
      const sameRecordsContext=recordsScopeRef.current?.key===recordsContextKey,recordPanelVisible=records&&sameRecordsContext,componentPanelVisible=componentsOpen&&sameRecordsContext
      recordsScopeRef.current={key:recordsContextKey,profileKey:saveProfileKey,selectedId:recordSelectionId,records:recordPanelVisible,sessionId:currentSessionId}
      const recordDetail=detail?.scopeKey===recordsContextKey && detail.id===recordSelectionId && detail.value.ownerSessionId===recordSummary?.ownerSessionId ? detail.value : null
      libraryRecordRef.current=library ? recordDetail : null
      const recordDetailError=detailError?.scopeKey===recordsContextKey && detailError.id===recordSelectionId ? detailError.message : null
      useEffect(()=>{setSelectedId(null);setDetail(null);setDetailError(null);setRecords(false);setComponentsOpen(false);setAgentInspectorOpen(false);setSaveNotice(null);setLibrarySaveNotice(null);componentFlight.current=null;setComponentBusy(null)},[recordsContextKey])
      useEffect(() => {setComponentsOpen(false);setAgentInspectorOpen(false)}, [sessionKey,route.view])
      const storagePrefix = data?.workspaceRoot ? `qingnang.studio.v1:${JSON.stringify([window.location.origin, data.workspaceRoot])}` : null
      const commonMissing = [...native.missing]
      if (typeof SessionProvider !== 'function') commonMissing.push('SessionProvider')
      if (typeof renderSlot !== 'function') commonMissing.push('renderSlot')
      if (data && !data.workspaceRoot) commonMissing.push('workspaceRoot')
      const creatorMissing = data && (data.creatorPresetId !== CREATOR_PRESET_ID || !data.capabilities?.available) ? (data.capabilities?.missing?.length ? data.capabilities.missing : [uiText('医学创造运行能力')]) : []
      const missing = [...commonMissing, ...(target.kind === 'creator' ? creatorMissing : [])]
      const canOpen = !!data && native.available && !missing.length
      const closeRecords = () => { setRecords(false); recordsButton.current?.focus() }
      const closeHistory = () => { setConversationsOpen(false); historyButton.current?.focus() }
      const closeComponents = () => { setComponentsOpen(false); componentsButton.current?.focus() }
      useEffect(() => { alive.current = true; return () => { alive.current = false; pending.current?.abort(); for (const item of retained.current.values()) creatorRelease(item.reference); retained.current.clear(); for (const reference of retiredReferences.current) creatorRelease(reference); retiredReferences.current.clear() } }, [creatorRelease])
      useEffect(() => {
        // The previous native Provider may render until this state commits.
        const connectedReferences = new Set(Object.values(connections).map(item => item.reference))
        for (const reference of retiredReferences.current) if (!connectedReferences.has(reference)) {
          retiredReferences.current.delete(reference); creatorRelease(reference)
        }
      }, [connections, creatorRelease])
      useEffect(() => {
        const controller = new AbortController(); let reading = false
        const refresh = async () => { if (reading || controller.signal.aborted) return; reading = true;const request=++summaryRequest.current
          try { const result = await api('/creator', { signal: controller.signal }); if (controller.signal.aborted) return
            if(request!==summaryRequest.current)return
            if (!Array.isArray(result?.agents) || !Array.isArray(result?.experiments)) throw new Error(uiText('创造状态格式不完整'))
            setData(result); setApiError(null)
          } catch (failure) { if (!controller.signal.aborted&&request===summaryRequest.current) setApiError(errorText(failure)) } finally { reading = false }
        }; refresh(); const timer = setInterval(() => { if (!document.hidden) refresh() }, 3000)
        return () => { controller.abort(); clearInterval(timer) }
      }, [reload])
      useEffect(() => {
        if (!storagePrefix) return
        try {
          const hiddenSet=new Set(data?.hiddenSessionIds||[])
          const saved=JSON.parse(localStorage.getItem(storagePrefix)||'null')
          const nextHistory=Array.isArray(saved?.history)?saved.history.filter(x=>typeof x?.sessionId==='string'&&typeof x?.presetId==='string'&&!hiddenSet.has(x.sessionId)).slice(0,20):[]
          const nextFavorites=Array.isArray(saved?.favorites)?saved.favorites.filter(x=>typeof x==='string'):[]
          const candidate=saved?.active, child=native.sessionRows?.some(row=>row.sessionId===candidate?.sessionId&&row.origin==='subagent')
          const active=candidate&&typeof candidate.key==='string'&&candidate.key&&typeof candidate.sessionId==='string'&&candidate.sessionId&&!hiddenSet.has(candidate.sessionId)&&typeof candidate.presetId==='string'&&!child&&(candidate.kind==='creator'&&candidate.presetId===CREATOR_PRESET_ID||candidate.kind==='agent'&&agents.some(agent=>agent.presetId===candidate.presetId))?candidate:null
          preferences.current={history:nextHistory,favorites:nextFavorites,active}
          setHistory(nextHistory);setFavorites(nextFavorites)
          if(active&&routeRef.current.tab==='home'&&routeRef.current.view==='workbench'&&!routeRef.current.sessionKey){
            const agent=active.kind==='agent'?{presetId:active.presetId,name:active.name,kind:'agent'}:undefined
            onRoute({tab:'home',view:agent?'agent':active.view==='creator'?'creator':'workbench',agent,sessionKey:active.key})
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
            if(sessionId||!remembered||!['missing-session','subagent-session'].includes(failure.code)||controller.signal.aborted)throw failure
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
      const showCreator = (text = uiText('我想创造一个可复用的医学智能体。请先和我确认任务目标、材料与交付，再创建可运行版本。需要时再试用或优化，保存前等待我确认。')) => {
        if (busy) return
        const reuse = !library && !legacy && connected?.target.kind === 'creator'
        const key = reuse ? sessionKey : `creator:${Date.now()}:${++sequence.current}`
        setAgentDetail(null); setError(null)
        setSeed({ id: `create:${++sequence.current}`, key, text: typeof text === 'string' ? text : uiText('我想创造并保存一个可复用的医学智能体。请先确认任务目标，再试跑验证。') })
        onRoute({ tab: 'home', view: 'creator', sessionKey: key })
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
        setConversationsOpen(false)
        setError(null); const next = { presetId: row.presetId, name: row.name, kind: row.kind || (row.presetId === CREATOR_PRESET_ID ? 'creator' : 'agent') }
        const key = `history:${row.sessionId}`
        onRoute({ tab: 'home', view: next.kind === 'creator' ? 'creator' : 'agent', agent: next.kind === 'agent' ? next : undefined, sessionKey: key })
        open({ key, next, sessionId: row.sessionId })
      }
      const resumeRecordOwner=()=>{
        if (!library || busy || !recordDetail?.ownerSessionId || libraryRecordRef.current!==recordDetail || recordsScopeRef.current?.key!==recordsContextKey || recordsScopeRef.current?.selectedId!==recordDetail.id || !recordsScopeRef.current?.records) return
        setRecords(false)
        resume({sessionId:recordDetail.ownerSessionId,presetId:CREATOR_PRESET_ID,name:recordDetail.name || uiText('医学创造'),kind:'creator'})
      }
      useEffect(() => {
        if (!props.composeRequest || handledRequest.current === props.composeRequest.id) return
        const key = `compose:${Date.now()}:${props.composeRequest.id}`
        handledRequest.current = props.composeRequest.id; setSeed({ ...props.composeRequest, key, id: key })
        onRoute({ tab: 'home', view: 'creator', sessionKey: key })
      }, [props.composeRequest])
      const conversations = studioConversations(data?.conversations || [], history, native.sessionRows, agents, { hiddenIds: data?.hiddenSessionIds, pinnedIds: data?.pinnedSessionIds, titles: data?.conversationTitles })
      useEffect(()=>{
        if(!conversationsOpen)return
        const controller=new AbortController();let current=true
        setHistoryStatus('loading');setHistoryError(null);const request=++summaryRequest.current
        Promise.all([
          api('/creator',{signal:controller.signal}).then(result=>{if(!Array.isArray(result?.agents)||!Array.isArray(result?.experiments))throw new Error('Invalid creator metadata');if(current&&request===summaryRequest.current){setData(result);setApiError(null)}}),
          typeof props.creatorRefreshHistory==='function'?props.creatorRefreshHistory():Promise.reject(new Error('History service unavailable')),
        ]).then(()=>{if(current)setHistoryStatus('ready')}).catch(()=>{if(current){setHistoryStatus('error');setHistoryError(uiText('对话记录暂时无法读取，请重试。现有记录仍保存在 DSH。'))}})
        return()=>{current=false;controller.abort()}
      },[conversationsOpen,historyReload,native.generation,props.creatorRefreshHistory])
      const recent = conversations.slice(0, 5)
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
        } catch (failure) {if(current())setError({...uiMessage('保存未完成：'),detail:errorText(failure),saveVersionKey:token.versionKey})}
        finally {if(saveFlight.current===token){saveFlight.current=null;if(alive.current)setSaving(value=>value===requestId?null:value)}}
      }
      const refreshSaveList=async()=>{
        const notice=saveNotice,profile=saveProfileKey,request=++summaryRequest.current
        try {const result=await api('/creator');if(alive.current&&recordsScopeRef.current?.profileKey===profile&&request===summaryRequest.current){setData(result);setApiError(null);setSaveNotice(value=>value===notice?null:value)}}
        catch { /* Keep the confirmed decision; this button retries only the metadata read. */ }
      }
      const saveLibraryVersion=async versionId=>{
        const snapshot=recordDetail,version=snapshot?.versions?.find(item=>item.id===versionId),presetId=version?.presetId || version?.bundle?.presetId
        const availability=Array.isArray(snapshot?.versionAvailability)?snapshot.versionAvailability.find(item=>item.versionId===versionId && item.presetId===presetId):null
        if (!library || librarySaveFlight.current || saveFlight.current || busy || !snapshot || libraryRecordRef.current!==snapshot || recordsScopeRef.current?.key!==recordsContextKey || recordsScopeRef.current?.selectedId!==snapshot.id || !recordsScopeRef.current?.records || availability?.status!=='available' || availability.canSave!==true || typeof version?.bundle?.digest!=='string' || !version.bundle.digest || availability.bundleDigest!==version.bundle.digest || agents.some(item=>item.id===snapshot.id && item.version===versionId && item.presetId===presetId)) return
        const token={scope:recordsContextKey,profile:saveProfileKey,id:snapshot.id,versionId,presetId,digest:version.bundle.digest}
        const sameProfile=()=>alive.current && recordsScopeRef.current?.profileKey===token.profile
        const current=()=>sameProfile() && recordsScopeRef.current?.key===token.scope && recordsScopeRef.current?.records && recordsScopeRef.current?.selectedId===token.id && libraryRecordRef.current===snapshot
        const matches=receipt=>receipt?.id===token.id && receipt.version===token.versionId && receipt.presetId===token.presetId && typeof receipt.saveConfirmation?.requestId==='string' && !!receipt.saveConfirmation.requestId && receipt.saveConfirmation.source==='plugin-user-confirmation'
        librarySaveFlight.current=token;setLibrarySaving(versionId);setLibrarySaveNotice(null)
        try {
          const receipt=await post('/creator/save-version',{experimentId:token.id,versionId:token.versionId,expectedBundleDigest:token.digest},current)
          if (!sameProfile()) return
          const confirmed=matches(receipt)
          if(confirmed){summaryRequest.current++;setData(value=>({...value,agents:mergeSavedAgentReceipt(value?.agents||[],receipt)}))}
          else if(!current())return
          if(current())setLibrarySaveNotice({scope:token.scope,id:token.id,message:uiMessage(confirmed?'已保存到我的智能体。':'保存结果尚未确认，请刷新列表核对。'),refresh:!confirmed})
          const ticket=++summaryRequest.current
          try {
            const result=await api('/creator')
            if(!Array.isArray(result?.agents)||!Array.isArray(result?.experiments))throw new Error('Invalid creator metadata')
            if(sameProfile()&&ticket===summaryRequest.current){
              setData(result);setApiError(null)
              if(current()){
                if(confirmed || result.agents.some(matches))setLibrarySaveNotice({scope:token.scope,id:token.id,message:uiMessage('已保存到我的智能体。')})
                setDetailReload(value=>value+1)
              }
            }
          } catch {if(current()&&ticket===summaryRequest.current)setLibrarySaveNotice({scope:token.scope,id:token.id,message:uiMessage(confirmed?'保存已完成，列表暂未刷新。':'保存结果尚未确认，请刷新列表核对。'),refresh:true})}
        } catch(failure){if(current())setLibrarySaveNotice({scope:token.scope,id:token.id,message:{...uiMessage('保存未完成：'),detail:errorText(failure)},error:true,refresh:true})}
        finally{if(librarySaveFlight.current===token){librarySaveFlight.current=null;if(alive.current)setLibrarySaving(null)}}
      }
      const refreshLibraryVersions=async()=>{
        if(!library || !recordPanelVisible || !recordDetail)return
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
      const currentVersion = actual?.mode==='optimize' ? actual.versions?.find(v=>v.id===actual.currentVersionId && v.application==='applied') : actual?.versions?.filter(v=>v.application==='applied').at(-1)
      const currentTasks = actual && currentVersion ? (data?.taskRuns || []).filter(run=>run.ownerSessionId===connected?.reference.sessionId && run.experimentId===actual.id && run.versionId===currentVersion.id).sort((a,b)=>String(b.startedAt).localeCompare(String(a.startedAt))) : []
      const latestTask = currentTasks[0] ?? null
      const currentVersionTried = currentTasks.some(run=>run.status==='completed')
      const componentRows = (data?.componentJobs || []).filter(job=>!!currentSessionId && job?.ownerSessionId===currentSessionId).map(job=>({...job,...jobChecks[job.operationId]}))
      const activeComponentCount=componentRows.filter(job=>job.status==='running').length
      const configurationPromptKey=job=>JSON.stringify([job.ownerSessionId,job.operationId,job.configurationRequest?.runId??null])
      const requestedConfigurations=(data?.pendingConfigurations||[]).filter(item=>!!currentSessionId && item.status==='requires-configuration' && item.ownerSessionId===currentSessionId).map(item=>({operationId:item.jobId,entryId:item.entryId,ownerSessionId:item.ownerSessionId,sourceOwnerSessionId:item.sourceOwnerSessionId,status:'requires-configuration',configurationRequest:item,result:{adapter:{configurable:true}}}))
      const componentDisplayRows=[...requestedConfigurations,...componentRows.filter(job=>!requestedConfigurations.some(item=>item.operationId===job.operationId))]
      const configurationCandidates=[...requestedConfigurations,...componentRows.filter(job=>job.ownerSessionId===connected?.reference.sessionId && job.status==='requires-configuration' && job.result?.adapter?.configurable && !requestedConfigurations.some(item=>item.operationId===job.operationId))]
      const configurationComponentCount=configurationCandidates.length
      const configurationPrompts=configurationCandidates.filter(job=>!configurationDismissed[configurationPromptKey(job)]).slice(0,1)
      const currentSaveRequest=target.kind==='creator' && currentVersion ? pendingSaves.find(item=>item.experimentId===actual?.id && item.versionId===currentVersion.id) : null
      const currentSavePending=!!currentSaveRequest
      const currentSaved=agents.some(item=>item.id===actual?.id && item.version===currentVersion?.id)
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
      const bindComponent = job => {
        if(!currentSessionId||job.ownerSessionId!==currentSessionId||job.sourceOwnerSessionId&&job.sourceOwnerSessionId!==currentSessionId||recordsScopeRef.current?.key!==recordsContextKey||connectedRef.current?.reference.sessionId!==currentSessionId)return
        const binding=job.result?.mcpBinding?{mcps:[job.result.mcpBinding]}:job.result?.cliBinding?{clis:[job.result.cliBinding]}:{skills:[job.result.skillBinding]}
        const text=(uiText("将这个已准备的组件接入当前医学智能体，保留完整配置并生成新版本、安装和启动预检。组件绑定为 ") + (JSON.stringify(binding)) + uiText("，Entry 为 ") + (job.entryId) + "。")
        if(connected?.target.kind==='creator') seedMessage(text);else showCreator(text)
      }
      const retry = () => { setReload(x => x + 1); open({ sessionId: connected?.reference.sessionId }) }
      useEffect(() => {
        if (!props.homeResetSeq || handledHomeReset.current === props.homeResetSeq) return
        handledHomeReset.current = props.homeResetSeq
        setRecords(false); setConversationsOpen(false); setComponentsOpen(false); setAgentInspectorOpen(false); setAgentDetail(null); setError(null)
        const currentBlank = connected?.target?.kind === 'creator' && sessionKey === 'workbench' && sessionStatesRef.current[connected.reference.sessionId]?.blank
        if (!currentBlank) {
          open({ key: 'workbench', next: { presetId: CREATOR_PRESET_ID, name: uiText('医学创造'), kind: 'creator' }, fresh: true })
        }
      }, [props.homeResetSeq])
      const freshTask = async cwdOverride => {
        const nextCwd = typeof cwdOverride === 'string' && cwdOverride ? cwdOverride : undefined
        if (route.view === 'creator' || route.view === 'agent') {
          onRoute({ tab: 'home', view: 'workbench' })
          await open({ key: 'workbench', next: { presetId: CREATOR_PRESET_ID, name: uiText('医学创造'), kind: 'creator' }, fresh: true, cwdOverride: nextCwd })
          return
        }
        await open({ fresh: true, cwdOverride: nextCwd })
      }
      const saveOptimizationPreferences = async (sessionId, preferences) => {
        if (!data || !sessionId) throw new Error(uiText('会话尚未就绪，请重新连接'))
        const res = await post('/creator/optimization-preferences', { sessionId, preferences: preferences ?? null }, undefined, data.csrfToken)
        if (!alive.current || !res?.ok) return false
        summaryRequest.current++
        setData(current => current ? { ...current, optimizationPreferences: res.optimizationPreferences || current.optimizationPreferences || {} } : current)
        return true
      }
      const selectWorkspace = async nextPath => {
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
          const activeConn = connectedRef.current
          const activeSessionId = activeConn?.reference?.sessionId
          const st = activeSessionId ? sessionStatesRef.current[activeSessionId] : null
          const snap = activeConn?.reference?.binding?.session?.getSnapshot?.()
          const isBlankIdle = Boolean(activeConn && (st ? (st.blank && !st.running && !st.hasDraft) : (snap?.blank === true && !snap?.running && !snap?.promptAttempted)))
          const carryPrefs = isBlankIdle && activeSessionId ? data.optimizationPreferences?.[activeSessionId] : null
          if (isBlankIdle && !busy && !library && !legacy) {
            await open({ key: sessionKey, next: target, fresh: true, cwdOverride: res.activeWorkspaceRoot })
            if (carryPrefs && alive.current) {
              const nextSessionId = connectedRef.current?.reference?.sessionId
              if (nextSessionId && nextSessionId !== activeSessionId) {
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
          return true
        } catch (failure) {
          if (alive.current) setWorkspaceError(errorText(failure))
          return false
        } finally {
          if (alive.current) setWorkspaceBusy(false)
        }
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
          if (alive.current) {
            if (conversationsOpen) setHistoryError(errorText(failure))
            else setError(errorText(failure))
          }
          return false
        } finally {
          if (alive.current) setConvBusy(null)
        }
      }
      const connectedSessionCwd = connected?.cwd || (currentSessionId && conversations.find(c => c.sessionId === currentSessionId)?.cwd) || connected?.reference?.binding?.session?.getSnapshot?.()?.cwd || null
      const connectedNonBlank = Boolean(currentSessionId && sessionStates[currentSessionId] && (!sessionStates[currentSessionId].blank || sessionStates[currentSessionId].running || sessionStates[currentSessionId].hasDraft))
      return h('div', { className: 'qnc-studio', 'data-inspector-open':componentsOpen || agentInspectorOpen ? 'true' : undefined, onKeyDown: event => { if (event.key === 'Escape') { if(agentDetail)closeAgentDetail();else if(conversationsOpen)closeHistory();else if(componentPanelVisible)closeComponents();else if(recordPanelVisible)closeRecords();else if(agentInspectorOpen)setAgentInspectorOpen(false) } } },
        apiError ? h('div', { className: 'qnc-creator-alert', role: 'alert' }, (uiText("读取状态失败：") + (apiError) + ""), h('button', { onClick: () => setReload(x => x + 1) }, uiText('重试'))) : null,
        data?.componentJobsError ? h('div', { className: 'qnc-creator-alert', role: 'alert' }, uiText('组件准备记录暂不可用，原记录已保留。'), h('button', { onClick: () => setReload(x => x + 1) }, uiText('重试'))) : null,
        data?.authorizationError ? h('div',{className:'qnc-creator-alert',role:'alert'},uiText('外部服务授权暂不可用，其他本地能力仍可使用。'),h('button',{onClick:()=>setReload(value=>value+1)},uiText('重试'))):null,
        saveNotice?.scope===recordsContextKey&&saveNotice.versionKey===saveView.current.versionKey ? h('div',{className:'qnc-creator-alert',role:'status'},uiText(saveNotice.text),h('button',{onClick:refreshSaveList},uiText('刷新列表'))) : null,
        error&&(!error.saveVersionKey||error.saveVersionKey===saveView.current.versionKey) ? h('div', { className: 'qnc-creator-alert', role: 'alert' }, messageText(error), h('button', { onClick: retry, disabled: busy }, uiText('重新连接')), h('button', { onClick: () => open({ fresh: true }), disabled: busy }, uiText('新建会话'))) : null,
        library ? h('div', { className: 'qnc-studio-library' },
          h('div', { className: 'qnc-studio-page-head' }, h('h1', null, uiText('我的智能体'), h('small', null, data ? agents.length : '…'))),
          !data && !apiError ? h('p',{role:'status'},uiText('正在读取智能体…')) : null,
          h('div', { className: 'qnc-studio-library-tools' }, h('div', { className: 'qnc-studio-filters' }, h('button', { 'aria-pressed': filter === 'all', onClick: () => setFilter('all') }, uiText('全部')), h('button', { 'aria-pressed': filter === 'favorites', onClick: () => setFilter('favorites') }, uiText('收藏'))),
            h('input', { type: 'search', value: query, onChange: event => setQuery(event.target.value), placeholder: uiText('搜索名称或能力'), 'aria-label': uiText('搜索智能体') })),
          h('div', { className: 'qnc-studio-agent-grid' }, shown.map(item => h('article', { key: item.id, className: 'qnc-studio-agent-card' },
            h('div', { className: 'qnc-studio-card-top' }, h('span', { className: 'qnc-studio-avatar' }, h(CreatorIcon, { name: 'workflow' })), h('button', { className: 'qnc-studio-favorite', 'aria-label': `${favorites.includes(item.id) ? uiText('取消收藏智能体') : uiText('收藏智能体')} ${item.name}`, 'aria-pressed': favorites.includes(item.id), onClick: () => savePreferences(history, favorites.includes(item.id) ? favorites.filter(id => id !== item.id) : [...favorites, item.id]) }, favorites.includes(item.id) ? '★' : '☆')),
            h('button', { className: 'qnc-studio-agent-title', onClick: event => {agentDetailOpener.current=event.currentTarget;setAgentDetail(item)} }, item.name),
            h('p', null, item.description || uiText('已保存的医学智能体')), h('div', { className: 'qnc-studio-tags' }, (item.tools || []).slice(0, 3).map(name => h('span', { key: name }, toolLabel(name)))),
            h('div', { className: 'qnc-studio-card-bottom' }, h('small', null, item.version, item.publishedAt ? ` · ${fmtWhen(item.publishedAt)}` : ''), h('button', { className: 'qnc-studio-link', disabled: commonMissing.length > 0 || busy, onClick: () => startAgent(item) }, uiText('使用'), h(CreatorIcon, { name: 'arrow', size: 14 })))))),
          data && !shown.length ? h('section', { className: 'qnc-studio-empty' }, h(CreatorIcon, { name: 'book', size: 26 }), h('h2', null, query ? uiText('还没有合适的智能体') : filter === 'favorites' ? uiText('还没有收藏的智能体') : uiText('从第一个智能体开始')),
            h('button', { className: 'qnc-studio-primary', onClick: () => onRoute({ tab: 'home', view: 'workbench' }) }, uiText('前往工作台'))) : null,
          !query && filter === 'all' && draftExperiments.length ? h('details', { className: 'qnc-studio-drafts' }, h('summary', null, uiText('未保存的创造记录'), ` (${draftExperiments.length})`), draftExperiments.map(item => h('div', { key: item.id, className: 'qnc-studio-draft-row' }, h('button', { onClick: () => { setSelectedId(item.id); setRecords(true) } }, h('span', null, item.name), h('small', null, creatorDraftStatus(item)), h(CreatorIcon, { name: 'chevron', size: 13 })), h('button', { className: 'qnc-studio-link', disabled: hidingDraftId === item.id, onClick: () => hideDraftExperiment(item) }, hidingDraftId === item.id ? uiText('正在删除…') : uiText('删除'))))) : null,
          h('div', { className: 'qnc-studio-library-footer' }, h('button', { ref: historyButton, onClick: () => { setRecords(false); setConversationsOpen(true) } }, uiText('对话记录')), h('button', { onClick: () => onRoute({ tab: 'agents', view: 'legacy' }) }, uiText('关联目录与旧 Profile')), h('button', { onClick: () => setReload(x => x + 1) }, uiText('刷新')))) : null,
        legacy ? h(LegacyAgentsTab, { entries: props.entries, focusProfile: props.focusProfile, onLinkPicker: props.onLinkPicker, onStartAgent: startAgent, canStartAgent: !commonMissing.length }) : null,
        !library && !legacy ? h(React.Fragment, null,
          h('div', { className: 'qnc-studio-session-tools' },
            h('div', { className: 'qnc-session-left' },
              data ? h(StudioWorkspaceControl, {
                defaultRoot: defaultWorkspace,
                activeRoot: activeWorkspace,
                isCustom: isCustomWorkspace,
                sessionCwd: connectedSessionCwd,
                sessionNonBlank: connectedNonBlank,
                hostWorkspaces: native.hostWorkspaces,
                recentWorkspaces: data.recentWorkspaces,
                canPickDirectory: native.canPickDirectory,
                busy: workspaceBusy || busy,
                error: workspaceError,
                onClearError: () => setWorkspaceError(null),
                onPickDirectory: props.creatorPickDirectory,
                onSelectWorkspace: selectWorkspace,
                onRevealWorkspace: revealWorkspace,
                onNewTaskInWorkspace: freshTask,
              }) : null,
              route.view === 'agent' ? h('span', null, target.name) : null),
            actual ? h('button', { className: 'qnc-studio-contract', onClick: () => { setSelectedId(actual.id); setRecords(true) } }, actual.mode === 'build' ? (uiText("创建 · ") + (creatorStatus(actual.status)) + "") : (uiText("优化 · ") + (creatorStatus(actual.status)) + " · " + (actual.attempts) + " / " + (actual.maxRounds === null ? uiText('不限') : actual.maxRounds ?? 3) + uiText(" 轮"))) : null,
            h('div', null, h('button',{ref:componentsButton,'aria-expanded':componentsOpen,onClick:()=>{setAgentInspectorOpen(false);setConversationsOpen(false);setRecords(false);setComponentsOpen(value=>!value)}},uiText('组件准备'),activeComponentCount || configurationComponentCount ? h('span',{className:'qnc-studio-count','aria-label':configurationComponentCount?uiText('有组件需要配置'):uiText('有组件正在准备')},configurationComponentCount || activeComponentCount) : null),h('button', { ref: historyButton, 'aria-expanded': conversationsOpen, onClick: () => { setComponentsOpen(false);setAgentInspectorOpen(false);setRecords(false); setConversationsOpen(x => !x) } }, h(CreatorIcon, { name: 'history', size: 15 }), uiText('对话记录')), h('button', { ref: recordsButton, 'aria-expanded': records, onClick: () => { setComponentsOpen(false);setAgentInspectorOpen(false);setConversationsOpen(false); setRecords(x => !x) } }, uiText('版本记录')), h('button', { disabled: busy || !canOpen, onClick: () => freshTask() }, h(CreatorIcon, { name: 'plus', size: 15 }), uiText('新任务')))),
          target.kind==='creator' && currentVersion ? h('section',{className:'qnc-current-agent','aria-label':uiText('当前智能体')},
            h('span',{className:'qnc-studio-avatar','aria-hidden':true},h(CreatorIcon,{name:'workflow',size:17})),
            h('div',{className:'qnc-current-agent-copy'},h('strong',{title:actual.name},actual.name),
              h('small',null,currentVersion.id,' · ',actual.mode==='optimize'?uiText('当前接受版本'):currentVersion.preflight?.status==='failed'?uiText('启动待检查'):currentVersion.preflight?.status==='deferred'?uiText('API 待验证'):currentVersionTried?uiText('已试用 · 未评测'):latestTask?uiText(trialStatusLabels[latestTask.status] || '结果待核对'):uiText('已安装 · 待试用'),currentSaved?uiText(' · 已保存'):currentSavePending?uiText(' · 待保存'):uiText(' · 未保存'))),
            h('div',{className:'qnc-current-agent-actions'},
              h('button',{'aria-expanded':agentInspectorOpen,onClick:()=>{setComponentsOpen(false);setRecords(false);setConversationsOpen(false);setAgentInspectorOpen(value=>!value)}},uiText('详情')),
              h('button',{disabled:busy,onClick:()=>seedMessage((uiText("使用 ") + (actual.id) + " " + (currentVersion.id) + uiText(" 执行我接下来提供的任务，材料使用我上传的文件。")))},uiText('试用')),
              currentSaveRequest ? h(React.Fragment,null,
                h('button',{disabled:busy || !!saving,onClick:()=>decideSave(currentSaveRequest.id,'dismiss')},uiText('暂不保存')),
                h('button',{className:'qnc-studio-primary','aria-label':uiText('保存到我的智能体'),disabled:busy || !!saving || currentVersion.preflight?.status==='failed' || currentVersion.activation?.status==='failed',onClick:()=>decideSave(currentSaveRequest.id,'confirm')},saving===currentSaveRequest.id?uiText('正在保存…'):uiText('保存'))) : null,
              !currentSavePending && !currentSaved ? h('button',{disabled:busy || currentVersion.preflight?.status==='failed' || currentVersion.activation?.status==='failed',title:currentVersion.preflight?.status==='failed'?uiText('先修复启动问题并复检'):undefined,onClick:()=>seedMessage((uiText("请为 ") + (actual.id) + " " + (currentVersion.id) + uiText(" 请求保存确认。")))},uiText('保存')) : null)) : null,
          pendingAuthorizations.map(request=>h(StudioTaskAuthorization,{key:JSON.stringify([request.ownerSessionId,request.requestId]),request,sessionId:connected.reference.sessionId,csrfToken:data.csrfToken,onDecided:authorized})),
          !componentsOpen?configurationPrompts.map(job=>h(StudioApiConfiguration,{key:configurationPromptKey(job),job,sessionId:connected.reference.sessionId,inline:true,onLater:()=>setConfigurationDismissed(value=>({...value,[configurationPromptKey(job)]:true})),onUpdated:result=>configured(job,result)})):null,
          currentContinuations.filter(item=>item.ready).map(item=>h('div',{key:item.requestId,className:'qnc-configuration-ready',role:'status'},h('span',null,item.blocked?uiText('需核对上一操作结果'):item.error||(item.kind==='authorization'?uiText('服务已获授权'):uiText('组件已就绪'))),h('button',{disabled:item.blocked || busy || sessionStates[item.ownerSessionId]?.running || sessionStates[item.ownerSessionId]?.phase && sessionStates[item.ownerSessionId]?.phase!=='plain',onClick:()=>continueConfiguration(item)},uiText('继续当前任务')))),
          missing.length ? h('div', { className: 'qnc-creator-alert', role: 'alert' }, uiText('对话尚未就绪：'), [...new Set(missing)].join('、'), h('button', { onClick: retry, disabled: busy }, uiText('重新连接'))) : null,
          !connected ? h('div', { className: 'qnc-studio-connecting', role: 'status' }, busy || !data ? h('span', { className: 'qnc-spinner' }) : null, busy || !data ? uiText('正在准备原生输入框…') : uiText('连接后即可开始对话')) :
            h('div', { className: 'qnc-studio-conversation', 'aria-busy': busy, inert: busy ? '' : undefined },
              h(CreatorConversationBoundary, { key: `${connected.reference.sessionId}:${connected.number}`, onRetry: retry },
                h(SessionProvider, { session: connected.reference }, renderSlot(target.kind === 'creator' ? CREATOR_SLOT : AGENT_SLOT, {
                  expectedPresetId: target.presetId, targetName: target.name, landing: route.view, agents, recent,
                  defaultWorkspace, activeWorkspace, isCustomWorkspace,
                  sessionOptimizationPreferences: currentSessionId ? (data?.optimizationPreferences?.[currentSessionId] ?? null) : null,
                  onSaveOptimizationPreferences: saveOptimizationPreferences,
                  onManageConversation: manageConversation, convBusy,
                  onOpenHistory: () => { setComponentsOpen(false); setAgentInspectorOpen(false); setRecords(false); setConversationsOpen(true) },
                  seed: seed?.key === sessionKey ? seed : null, onSeedConsumed: consumeSeed, onSessionState, onCreate: showCreator, onSelectAgent: startAgent, onResume: resume, switching: busy,
                }))))) : null,
        componentPanelVisible ? h('aside',{className:'qnc-studio-side-panel','aria-label':uiText('组件准备')},
          h('header',{className:'qnc-studio-panel-head'},h('div',null,h('strong',null,uiText('组件准备')),h('small',null,data?.componentJobsError?uiText('状态待核对'):configurationComponentCount?uiText('有组件需要配置'):activeComponentCount?uiText('正在准备 ')+activeComponentCount+uiText(' 个组件'):componentRows.length+uiText(' 个组件'))),h('button',{'aria-label':uiText('关闭组件准备'),onClick:closeComponents},h(CreatorIcon,{name:'close',size:16}))),
          data?.componentJobsError ? h('p',{className:'qnc-studio-panel-empty'},uiText('记录尚未核对，暂不能判断组件准备状态。')) : componentDisplayRows.length ? h(StudioComponentJobs,{rows:componentDisplayRows,busyId:componentBusy,onAction:componentAction,onBind:bindComponent,sessionId:connected?.reference.sessionId,onConfigured:configured}) : h('p',{className:'qnc-studio-panel-empty'},uiText('当前对话暂无组件准备记录'))) : null,
        agentInspectorOpen && actual && currentVersion ? h(StudioAgentInspector,{actual,version:currentVersion,task:latestTask,onClose:()=>setAgentInspectorOpen(false),onRecheck:()=>seedMessage((uiText("请对 ") + (actual.id) + " " + (currentVersion.id) + uiText(" 执行 preflight，核对当前启动配置。不要运行病例评测、修改智能体源码或替我保存。")))}) : null,
        recordPanelVisible ? h(CreatorRecords, { data:recordScope.data, selectedId:recordSelectionId, onSelect: id => { if(recordScope.data.experiments.some(item=>item.id===id)){if(id===recordSelectionId){if(recordDetailError)setDetailReload(value=>value+1);return}setDetail(null);setDetailError(null);setSelectedId(id)} }, detail:recordDetail, detailError:recordDetailError, activeVersionId:recordScope.activeVersionId, onRetryDetail:()=>setDetailReload(value=>value+1), onStartAgent: startAgent, canStartAgent: !commonMissing.length && !busy, onClose: closeRecords,
          onResumeOwner:library?resumeRecordOwner:undefined,canResumeOwner:canOpen,onSaveVersion:library?saveLibraryVersion:undefined,savingVersionId:librarySaveFlight.current?.scope===recordsContextKey && librarySaveFlight.current.id===recordSelectionId?librarySaving:null,versionSaveNotice:librarySaveNotice?.scope===recordsContextKey && librarySaveNotice.id===recordSelectionId?librarySaveNotice:null,onRefreshVersions:library?refreshLibraryVersions:undefined,libraryActionBusy:busy || !!librarySaving }) : null,
        conversationsOpen ? h(StudioConversationHistory, { rows: conversations, currentSessionId, defaultWorkspace, onResume: resume, onManage: manageConversation, busyId: convBusy, onClose: closeHistory, loading:historyStatus==='idle'||historyStatus==='loading', error:historyError, onRetry:()=>setHistoryReload(value=>value+1) }) : null,
        agentDetail ? h('div', { className: 'qnc-studio-detail', role: 'dialog', 'aria-label': uiText('智能体详情') },
          h('div', { className: 'qnc-studio-page-head' }, h('h2', {ref:agentDetailTitle,tabIndex:-1}, agentDetail.name), h('button', { 'aria-label': uiText('关闭智能体详情'), onClick: closeAgentDetail }, h(CreatorIcon, { name: 'close' }))),
          agentActionError ? h('div', { className: 'qnc-creator-alert', role: 'alert' }, agentActionError) : null,
          renamingAgent ? h('div', { className: 'qnc-studio-detail-rename' },
            h('input', { type: 'text', value: renameValue, maxLength: 200, 'aria-label': uiText('智能体名称'), onChange: event => setRenameValue(event.target.value), onKeyDown: event => { if (event.key === 'Enter') renameSavedAgent() } }),
            h('div', { className: 'qnc-studio-actions' }, h('button', { disabled: !!agentActionBusy, onClick: () => { setRenamingAgent(false); setRenameValue(agentDetail.name); setAgentActionError(null) } }, uiText('取消')), h('button', { className: 'qnc-studio-primary', disabled: !!agentActionBusy || !renameValue.trim(), onClick: renameSavedAgent }, agentActionBusy === 'rename' ? uiText('保存中…') : uiText('保存名称')))) : null,
          removingAgent ? h('div', { className: 'qnc-studio-detail-confirm' },
            h('p', null, uiText('仅从「我的智能体」列表移除，保留底层版本与审计记录。')),
            h('div', { className: 'qnc-studio-actions' }, h('button', { disabled: !!agentActionBusy, onClick: () => { setRemovingAgent(false); setAgentActionError(null) } }, uiText('取消')), h('button', { className: 'qnc-studio-primary', disabled: !!agentActionBusy, onClick: removeSavedAgent }, agentActionBusy === 'remove' ? uiText('移除中…') : uiText('确认移除')))) : null,
          h('p', null, agentDetail.description || uiText('已保存的医学智能体')),
          h('div', { className: 'qnc-studio-tags' }, (agentDetail.tools || []).map(name => h('span', { key: name }, toolLabel(name)))),
          h('dl', null, h('dt', null, uiText('版本')), h('dd', null, agentDetail.version), h('dt', null, 'Preset'), h('dd', null, agentDetail.presetId), h('dt', null, uiText('验证状态')), h('dd', null, creatorEvidence(agentDetail.evidence))),
          h('div', { className: 'qnc-studio-actions' }, h('button', { disabled: !!agentActionBusy, onClick: () => { setRemovingAgent(false); setRenamingAgent(value => !value); setRenameValue(agentDetail.name); setAgentActionError(null) } }, uiText('重命名')), h('button', { disabled: !!agentActionBusy, onClick: () => { setRenamingAgent(false); setRemovingAgent(value => !value); setAgentActionError(null) } }, uiText('从列表移除')), h('button', { disabled: !!agentActionBusy, onClick: () => { setSelectedId(agentDetail.id); setAgentDetail(null); setRecords(true) } }, uiText('版本记录')), h('button', { className: 'qnc-studio-primary', disabled: busy || !!agentActionBusy || !!commonMissing.length, onClick: () => startAgent(agentDetail) }, uiText('使用智能体')))) : null)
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
