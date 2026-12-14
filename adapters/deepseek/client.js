/** Fmage settings page for the DeepSeek Desktop settings panel (browser half). */
window.__ModuleLoader__.load({
  id: 'dsh-fmage',
  factory(require) {
    const React = require('react');
    const { Button, Switch } = require('@deepseek-ai/dsh-client-ui-primitives');
    // Menus portal to <body> as the host's own pickers do: the composer sits in
    // a container that becomes the containing block for position:fixed, which
    // would shift an inline menu by the width of the left sidebar.
    let createPortal = null;
    try { ({ createPortal } = require('react-dom')); } catch { /* render inline */ }
    const h = React.createElement;
    const { useEffect, useState, useCallback, useRef } = React;
    const NS = 'settings.fmage';
    const ROUTE = 'api/fmage.config';
    const REVEAL = 'api/fmage.config.reveal';
    const MODELS = 'api/fmage.models';
    const EXPORT = 'api/fmage.config.export';
    const IMPORT = 'api/fmage.config.import';
    // Mirrors adapters/deepseek/config-api.mjs; the Host rejects anything else.
    const DEFAULT_RETRY_COUNT = 2;
    const MAX_RETRY_COUNT = 10;
    const CSS_ID = 'dsh-fmage/settings.css';
    const CSS = `
/* The settings shell hands this section a fixed-height, already-scrolling
   options column. Filling that height lets the title/tabs row and the action
   bar stay put while only the tab panel scrolls inside. */
.fmg{max-width:760px;display:flex;flex-direction:column;gap:12px;height:100%;color:var(--dsw-alias-label-primary);font-size:13px}
.fmg-top{flex:none;display:flex;flex-direction:column;gap:10px;min-width:0}
.fmg h3{margin:0;font-size:18px;font-weight:600}
.fmg-intro{margin:0;color:var(--dsw-alias-label-tertiary)}
.fmg-path{font-family:var(--dsw-font-mono,monospace);color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;flex:0 1 auto}
.fmg-effective{border:.5px solid var(--dsw-alias-border-l2);border-radius:10px;padding:6px 10px;display:flex;align-items:center;gap:8px;flex-wrap:nowrap;min-width:0;background:var(--dsw-alias-bg-layer-1);font-size:12px}
.fmg-effective-config{flex:1 1 0;min-width:0;display:flex;align-items:center;gap:6px}
.fmg-meta-sep{flex:none;width:1px;height:14px;background:var(--dsw-alias-border-l2)}
.fmg-release{flex:none;display:flex;align-items:center;gap:6px;white-space:nowrap}
.fmg-release-status{color:var(--dsw-alias-label-tertiary);white-space:nowrap}
.fmg-release-status.is-update{color:var(--dsw-alias-state-business-primary,#4f6ef7);font-weight:500}
.fmg-meta-btn{flex:none;background:0 0;border:.5px solid var(--dsw-alias-border-l2);border-radius:6px;padding:2px 8px;height:24px;font:inherit;font-size:11px;line-height:18px;color:var(--dsw-alias-label-secondary);cursor:pointer;white-space:nowrap}
.fmg-meta-btn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.04));color:var(--dsw-alias-label-primary)}
.fmg-meta-btn:disabled{opacity:.5;cursor:default}
.fmg-meta-btn:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
.fmg-badge{flex:none;display:inline-flex;align-items:center;padding:1px 6px;border-radius:999px;font-size:11px;font-weight:500;border:.5px solid var(--dsw-alias-border-l3);color:var(--dsw-alias-label-secondary)}
.fmg-badge-env{color:var(--dsw-alias-state-business-primary,#4f6ef7);border-color:currentColor}
.fmg-transfer-row{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.fmg-transfer-preview{border:.5px solid var(--dsw-alias-border-l2);border-radius:10px;padding:10px 12px;display:flex;flex-direction:column;gap:6px;background:var(--dsw-alias-bg-layer-1);font-size:12px}
.fmg-transfer-preview p{margin:0}
.fmg-tabs{display:flex;gap:22px;border-bottom:.5px solid var(--dsw-alias-border-l2)}
.fmg-tab{background:0 0;border:0;padding:7px 1px 9px;font:inherit;color:var(--dsw-alias-label-tertiary);cursor:pointer;position:relative}
.fmg-tab[aria-selected=true]{color:var(--dsw-alias-label-primary)}
.fmg-tab[aria-selected=true]:after{content:"";position:absolute;left:0;right:0;bottom:-1px;height:2px;border-radius:2px 2px 0 0;background:var(--dsw-alias-label-primary)}
.fmg-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:10px}
.fmg-card{border:.5px solid var(--dsw-alias-border-l2);border-radius:14px;padding:10px 12px;display:flex;flex-direction:column;gap:10px}
.fmg-card[data-off=true] .fmg-fields{opacity:.6}
.fmg-card[data-dragging=true]{opacity:.5}
.fmg-card{position:relative}
.fmg-card[data-drop]::before{content:"";position:absolute;left:4px;right:4px;height:2px;border-radius:2px;background:var(--dsw-alias-state-business-primary);pointer-events:none}
.fmg-card[data-drop=before]::before{top:-6px}
.fmg-card[data-drop=after]::before{bottom:-6px}
.fmg-head{display:flex;align-items:center;gap:8px;min-height:32px}
.fmg-toggle{flex:1;min-width:0;display:flex;align-items:baseline;gap:8px;background:0 0;border:0;padding:0;font:inherit;color:inherit;cursor:pointer;text-align:left}
.fmg-toggle:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px;border-radius:6px}
.fmg-handle{cursor:grab;color:var(--dsw-alias-label-tertiary);display:inline-flex;align-items:center;flex:none;padding:2px;border-radius:6px}
.fmg-handle:active{cursor:grabbing}
.fmg-name{min-width:0;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.fmg-sub{flex:none;color:var(--dsw-alias-label-tertiary);font-size:12px;font-weight:400;max-width:46%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.fmg-actions{display:flex;justify-content:flex-start}
.fmg-fields{display:grid;grid-template-columns:1fr 1fr;gap:10px 12px;align-items:start}
.fmg-field{display:flex;flex-direction:column;gap:4px;min-width:0}
.fmg-field>label{color:var(--dsw-alias-label-secondary);font-size:12px}
.fmg-wide{grid-column:1/-1}
.fmg input,.fmg select,.fmg textarea{box-sizing:border-box;width:100%;font:inherit;color:inherit;background:var(--dsw-alias-bg-layer-1);border:.5px solid var(--dsw-alias-border-l4);border-radius:8px;padding:6px 8px}
.fmg textarea{min-height:90px;font-family:var(--dsw-font-mono,monospace);resize:vertical}
.fmg input[readonly]{color:var(--dsw-alias-label-tertiary)}
.fmg-key{position:relative;display:flex;align-items:center;min-width:0}
.fmg-key>input{flex:1;min-width:0;padding-right:34px}
/* The reveal toggle sits inside the field's right edge instead of beside it. */
.fmg-key>.fmg-key-eye{position:absolute;right:3px;top:50%;transform:translateY(-50%);width:26px;height:26px;border:0;border-radius:6px;background:0 0}
.fmg-key>.fmg-key-eye:hover{background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.05))}
.fmg-models{display:flex;flex-wrap:wrap;gap:6px;max-height:150px;overflow:auto;padding:2px 0}
.fmg-card[data-off=true] .fmg-provider-fields{opacity:.6}
.fmg-provider-fields{display:flex;flex-direction:column;gap:10px}
/* Credentials: one grid so every label sits in front of its field and the
   label column lines up across rows; the row wrappers only group the markup. */
.fmg-cred{display:grid;grid-template-columns:max-content minmax(0,1fr) max-content minmax(0,2fr);gap:8px 10px;align-items:center}
.fmg-row-pair,.fmg-row-key{display:contents}
.fmg-cred label{color:var(--dsw-alias-label-secondary);font-size:12px;white-space:nowrap}
.fmg-row-key-main{grid-column:2/-1;display:flex;align-items:center;gap:8px;min-width:0}
.fmg-row-key-main>.fmg-key{flex:1;min-width:0}
.fmg-row-actions{display:flex;gap:8px;flex:none;align-items:center}
.fmg-icon.fmg-busy svg{animation:fmg-spin 1s linear infinite}
@keyframes fmg-spin{to{transform:rotate(360deg)}}
.fmg-model-list{display:flex;flex-direction:column;gap:8px}
.fmg-model-row{border:.5px solid var(--dsw-alias-border-l2);border-radius:10px;padding:8px 10px;display:flex;flex-direction:column;gap:6px;background:var(--dsw-alias-bg-layer-1)}
.fmg-model-row[data-off=true]{opacity:.6}
/* Groups wrap as whole units, so a narrow card breaks between groups, never inside one. */
.fmg-model-line{display:flex;align-items:center;gap:8px 12px;flex-wrap:wrap}
.fmg-inline{display:flex;align-items:center;gap:6px;min-width:0;flex:1 1 200px}
.fmg-inline-transport{flex:0 1 210px}
.fmg-inline>label{flex:none;color:var(--dsw-alias-label-secondary);font-size:12px}
.fmg-inline>input,.fmg-inline>select{flex:1;min-width:0}
.fmg-model-bar{display:flex;align-items:center;justify-content:space-between;gap:8px 16px;flex-wrap:wrap}
.fmg-model-toggles{display:flex;align-items:center;gap:8px 18px;flex-wrap:wrap}
.fmg-toggle-item{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--dsw-alias-label-secondary)}
.fmg-toggle-note{color:var(--dsw-alias-label-tertiary)}
.fmg-model-actions{display:flex;align-items:center;gap:4px;margin-left:auto}
.fmg-default-badge{display:inline-flex;align-items:center;gap:4px;height:26px;padding:0 10px;border-radius:999px;font-size:12px;color:var(--dsw-alias-state-business-primary,#4f6ef7);border:.5px solid currentColor}
.fmg-default-badge svg{width:13px;height:13px;fill:currentColor}
.fmg-danger-text{color:var(--dsw-alias-state-danger-primary,#d33)}
.fmg-stream-toggle{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--dsw-alias-label-secondary)}
.fmg-stream-toggle[data-disabled=true]{opacity:.55}
.fmg-model{font:inherit;font-size:12px;padding:3px 9px;border-radius:999px;border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);cursor:pointer;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.fmg-model[aria-pressed=true]{border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-label-primary)}
.fmg-model:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}
.fmg-hint{margin:0;font-size:12px;color:var(--dsw-alias-label-tertiary)}
.fmg-icon{background:0 0;border:.5px solid var(--dsw-alias-border-l2);border-radius:8px;width:30px;height:30px;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;color:var(--dsw-alias-label-secondary);flex:none}
.fmg-icon:disabled{opacity:.35;cursor:default}
.fmg-icon:focus-visible,.fmg-tab:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}
.fmg-bar{flex:none;display:flex;flex-wrap:wrap;gap:8px;align-items:center;padding:10px 0 0;margin-top:6px;background:var(--dsw-alias-bg-layer-2);border-top:.5px solid var(--dsw-alias-border-l4)}
/* The only scroll region: flex-basis 0 keeps the shell at bay regardless of
   how tall the tab content grows; the reserved gutter stops the cards from
   shifting when a scrollbar appears. */
.fmg-panel{flex:1 1 0;min-height:0;overflow-y:auto;overscroll-behavior:contain;scrollbar-gutter:stable;display:flex;flex-direction:column;gap:10px;padding-bottom:8px}
.fmg-group{display:flex;flex-direction:column;gap:10px}
.fmg-group+.fmg-group{border-top:.5px solid var(--dsw-alias-border-l2);padding-top:14px;margin-top:4px}
.fmg-group-title{margin:0}
.fmg-setting{display:flex;align-items:center;gap:14px;border:.5px solid var(--dsw-alias-border-l2);border-radius:12px;padding:10px 12px}
.fmg-setting-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.fmg-setting-title{font-weight:600}
.fmg-setting .fmg-hint{margin:0}
.fmg-count{max-width:120px}
.fmg-grow{flex:1}
.fmg-error{color:var(--dsw-alias-state-danger-primary,#d33)}
.fmg-ok{color:var(--dsw-alias-label-tertiary)}
.fmg-empty{margin:0;color:var(--dsw-alias-label-tertiary)}
.fmg-star-on{color:var(--dsw-alias-state-business-primary,#4f6ef7)}
.fmg-star-on svg{fill:currentColor}
.fmg-pill-setting{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:10px 12px;border:.5px solid var(--dsw-alias-border-l2);border-radius:12px}
.fmg-pill-setting-text{min-width:0}
.fmg-pill-setting-text strong{font-size:13px;font-weight:600}
.fmg-pill-setting-text p{margin:4px 0 0}
/* Composer pill: sits in the conversation.input.right seat. */
.fmg-pill{position:relative;display:inline-flex;align-items:center}
/* Same ghost trigger as the host's composer model selector. */
.fmg-pill-button{display:inline-flex;align-items:center;gap:4px;height:28px;padding:0 6px 0 9px;border:1px solid var(--dsw-alias-border-l2,#e5e7eb);border-radius:999px;corner-shape:round;background:transparent;color:var(--dsw-alias-label-secondary,#4b5563);font:inherit;font-size:13px;font-weight:400;line-height:20px;cursor:pointer;transition:background .15s}
.fmg-pill-button:hover:not(:disabled),.fmg-pill-button.is-open{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.05))}
.fmg-pill-button:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#4c78ff);outline-offset:1px}
.fmg-pill-button svg{flex:none}
.fmg-pill-icon{flex:none;color:var(--dsw-alias-brand-primary,#4c78ff)}
.fmg-pill-label{max-width:190px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.fmg-pill-caret{display:inline-flex;flex:none;color:var(--dsw-alias-label-caption,#9ca3af);transition:transform .12s}
.fmg-pill-button.is-open .fmg-pill-caret{transform:rotate(180deg)}
@container (max-width:700px){.fmg-pill-caret{display:none}.fmg-pill-button{padding:0 6px 0 8px}}
/* One left-aligned line, "<provider> · <model>", with the selected check on the right.
   The line is one run of text, so only its end is truncated with an ellipsis. */
.fmg-pill-menu{position:fixed;z-index:1200;display:flex;flex-direction:column;width:min(248px,calc(100vw - 24px));max-height:min(360px,calc(100vh - 48px));padding:4px;border:1px solid var(--dsw-alias-border-l2,#e5e7eb);border-radius:12px;background:var(--dsw-alias-bg-layer-3,#fff);box-shadow:0 10px 28px rgba(0,0,0,.16);overflow:hidden;color:var(--dsw-alias-label-primary)}
.fmg-pill-list{min-height:0;overflow-y:auto;display:flex;flex-direction:column;gap:2px;padding-right:2px}
.fmg-pill-list::-webkit-scrollbar{width:8px}
.fmg-pill-list::-webkit-scrollbar-track{background:transparent}
.fmg-pill-list::-webkit-scrollbar-thumb{background:var(--dsw-alias-scrollbar-bg-l2,rgba(0,0,0,.2));border:2px solid transparent;border-radius:999px;background-clip:padding-box}
.fmg-pill-option{display:flex;align-items:center;gap:10px;width:100%;min-height:34px;padding:7px 10px;border:0;border-radius:8px;background:transparent;font:inherit;font-size:13px;line-height:18px;color:var(--dsw-alias-label-primary);text-align:left;cursor:pointer}
.fmg-pill-option:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.05))}
.fmg-pill-option:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#4c78ff);outline-offset:-2px}
.fmg-pill-option:disabled{color:var(--dsw-alias-label-dimmed);cursor:default}
.fmg-pill-text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;font-weight:400}
.fmg-pill-sep{margin:0 6px;color:var(--dsw-alias-label-tertiary,#6b7280)}
.fmg-pill-check{display:grid;place-items:center;flex:0 0 16px;color:var(--dsw-alias-label-primary)}
.fmg-pill-check svg{width:16px;height:16px}
.fmg-pill-error{margin:4px;padding:6px 7px;border-radius:8px;background:rgba(239,68,68,.08);color:#ef4444;font-size:11px;line-height:16px;word-break:break-all}
/* Sidebar annotation & mask workbench: neutral pill UI, dot-grid stage, crisp circular slider.
   DSH's global corner-shape.css applies corner-shape: superellipse(1.5) to all elements, which
   deforms circles and pill radii into squircles unless paired with corner-shape: round. */
.fmg-ann{position:relative;display:flex;flex-direction:column;height:100%;min-height:0;background:var(--dsw-alias-bg-layer-1,#f5f6f8);overflow:hidden;user-select:none;container-type:inline-size}
.fmg-ann-stage{position:relative;flex:1 1 0;min-height:0;overflow:hidden;touch-action:none;background-color:var(--dsw-alias-bg-layer-1,#f5f6f8);background-image:radial-gradient(circle,var(--dsw-alias-border-l3,rgba(128,136,150,.28)) 1px,transparent 1px);background-size:16px 16px;background-position:8px 8px}
.fmg-ann-frame{position:absolute;transform-origin:50% 50%;will-change:transform}
.fmg-ann-frame img{display:block;width:100%;height:100%;user-select:none;-webkit-user-drag:none;pointer-events:none;border-radius:4px;box-shadow:0 3px 14px rgba(0,0,0,.14),0 0 0 .5px rgba(0,0,0,.08)}
.fmg-ann-svg{position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none}
.fmg-ann-layer{position:absolute;inset:0;pointer-events:none;z-index:4}
.fmg-ann-bar{position:absolute;top:12px;left:50%;transform:translateX(-50%);z-index:8;display:flex;flex-wrap:wrap;justify-content:center;align-items:center;gap:3px;min-height:40px;padding:4px 5px;border-radius:999px;corner-shape:round;background:var(--dsw-alias-bg-layer-3,#fff);border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.09));box-shadow:0 6px 20px rgba(0,0,0,.09),0 1px 2px rgba(0,0,0,.04);white-space:nowrap;width:max-content;max-width:calc(100% - 16px);box-sizing:border-box}
.fmg-ann-tb{display:inline-flex;align-items:center;justify-content:center;gap:5px;height:30px;padding:0 11px;border:0;border-radius:999px;corner-shape:round;background:transparent;color:var(--dsw-alias-label-primary,#1c2024);font:inherit;font-size:12.5px;font-weight:500;line-height:1;cursor:pointer;flex:none;transition:background .15s,color .15s}
.fmg-ann-tb svg{flex:none;width:15px;height:15px;color:var(--dsw-alias-label-secondary,#646a73);transition:color .15s}
.fmg-ann-tb:hover:not(:disabled):not([aria-disabled=true]){background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.055))}
.fmg-ann-tb:hover:not(:disabled):not([aria-disabled=true]) svg{color:var(--dsw-alias-label-primary,#1c2024)}
.fmg-ann-tb:disabled,.fmg-ann-tb[aria-disabled=true]{opacity:.45;cursor:default}
.fmg-ann-tb.is-active{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.075));color:var(--dsw-alias-label-primary,#1c2024)}
.fmg-ann-tb.is-active svg{color:var(--dsw-alias-label-primary,#1c2024)}
.fmg-ann-mode{padding:0 10px;gap:5px}
.fmg-ann-mode span{transition:color .12s}
.fmg-ann-mode .is-on{color:var(--dsw-alias-label-primary,#1c2024);font-weight:600}
.fmg-ann-mode .is-off{color:var(--dsw-alias-label-tertiary,#8b8d98);font-weight:400}
.fmg-ann-mode .is-slash{color:var(--dsw-alias-border-l3,#c5c9d2);margin:0 -2px}
.fmg-ann-save{display:inline-flex;align-items:center;justify-content:center;gap:5px;height:30px;padding:0 13px;border:0;border-radius:999px;corner-shape:round;background:var(--dsw-alias-label-primary,#1c2024);color:var(--dsw-alias-bg-layer-3,#fff);font:inherit;font-size:12.5px;font-weight:500;line-height:1;cursor:pointer;flex:none;transition:opacity .15s}
.fmg-ann-save svg{flex:none;width:14px;height:14px;color:currentColor}
.fmg-ann-save:hover:not(:disabled){opacity:.86}
.fmg-ann-save:disabled{opacity:.42;cursor:default}
.fmg-ann-sep{width:1px;height:16px;margin:0 4px;background:var(--dsw-alias-border-l2,rgba(0,0,0,.1));flex:none}
.fmg-ann-ib{display:inline-grid;place-items:center;width:30px;height:30px;padding:0;border:0;border-radius:50%;corner-shape:round;background:transparent;color:var(--dsw-alias-label-secondary,#646a73);cursor:pointer;flex:none;transition:background .15s,color .15s}
.fmg-ann-ib svg{width:15px;height:15px}
.fmg-ann-ib:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.055));color:var(--dsw-alias-label-primary,#1c2024)}
.fmg-ann-ib[aria-pressed=true]{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.09));color:var(--dsw-alias-label-primary,#1c2024)}
.fmg-ann-ib:disabled{opacity:.3;cursor:default}
.fmg-ann-ib.is-done{background:var(--dsw-alias-label-primary,#1c2024);color:var(--dsw-alias-bg-layer-3,#fff)}
.fmg-ann-ib.is-done:hover:not(:disabled){opacity:.86;background:var(--dsw-alias-label-primary,#1c2024);color:var(--dsw-alias-bg-layer-3,#fff)}
.fmg-ann-ib.is-cancel{color:var(--dsw-alias-label-secondary,#646a73)}
.fmg-ann-dot{display:grid;place-items:center;width:30px;height:30px;padding:0;border:0;border-radius:50%;corner-shape:round;background:transparent;cursor:pointer;transition:background .15s}
.fmg-ann-dot:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.055))}
.fmg-ann-dot i{display:block;width:15px;height:15px;border-radius:50%;corner-shape:round;box-shadow:inset 0 0 0 1px rgba(0,0,0,.18)}
/* Narrow sidebars: tighten pill padding while preserving round pill shape. */
@container (max-width:440px){.fmg-ann-bar{gap:2px;padding:4px 5px}.fmg-ann-tb{gap:4px;padding:0 8px}.fmg-ann-mode{padding:0 7px}.fmg-ann-save{gap:4px;padding:0 10px}.fmg-ann-sep{margin:0 2px}.fmg-ann-ib{width:28px;height:28px}.fmg-ann-dot{width:28px;height:28px}}
@container (max-width:360px){.fmg-ann-tb,.fmg-ann-save,.fmg-ann-prompt{font-size:12px;padding:0 7px}.fmg-ann-tb svg,.fmg-ann-save svg{width:13.5px;height:13.5px}.fmg-ann-sep{margin:0 1px}.fmg-ann-ib{width:25px;height:25px}.fmg-ann-ib svg{width:14px;height:14px}.fmg-ann-dot{width:25px;height:25px}}
.fmg-ann-palette{position:absolute;top:58px;left:50%;transform:translateX(-50%);display:flex;align-items:center;gap:8px;padding:7px 11px;border-radius:999px;corner-shape:round;background:var(--dsw-alias-bg-layer-3,#fff);border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.09));box-shadow:0 8px 24px rgba(0,0,0,.14);z-index:9}
.fmg-ann-palette button{width:20px;height:20px;padding:0;border:0;border-radius:50%;corner-shape:round;cursor:pointer;box-shadow:inset 0 0 0 1px rgba(0,0,0,.18);transition:transform .12s}
.fmg-ann-palette button:hover{transform:scale(1.08)}
.fmg-ann-palette button[aria-pressed=true]{box-shadow:0 0 0 2px var(--dsw-alias-bg-layer-3,#fff),0 0 0 3.5px var(--dsw-alias-label-primary,#1c2024)}
.fmg-ann-prompt{display:inline-flex;align-items:center;gap:6px;padding:0 10px 0 8px;color:var(--dsw-alias-label-primary,#1c2024);font-size:12.5px}
.fmg-ann-prompt svg{width:15px;height:15px;color:var(--dsw-alias-label-secondary,#646a73)}
/* Stroke slider: minimal pill rail with a clean, crisp white circular knob. */
.fmg-ann-slider{position:absolute;left:12px;top:50%;transform:translateY(-50%);z-index:7;width:32px;height:min(200px,56%);border-radius:999px;corner-shape:round;background:var(--dsw-alias-bg-layer-3,#fff);border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.09));box-shadow:0 4px 14px rgba(0,0,0,.09);cursor:pointer;touch-action:none;outline:none;box-sizing:border-box}
.fmg-ann-slider:focus-visible{box-shadow:0 0 0 2px var(--dsw-alias-label-primary,#1c2024)}
.fmg-ann-track{position:absolute;left:50%;top:16px;bottom:16px;width:2px;margin-left:-1px;border-radius:999px;corner-shape:round;background:var(--dsw-alias-border-l2,rgba(0,0,0,.16))}
.fmg-ann-knob{position:absolute;left:50%;width:16px;height:16px;transform:translate(-50%,-50%);border-radius:50%;corner-shape:round;background:#fff;border:0;box-shadow:0 0 0 1px rgba(0,0,0,.18),0 2px 5px rgba(0,0,0,.16);cursor:grab;box-sizing:border-box}
.fmg-ann-slider.is-sliding,.fmg-ann-slider.is-sliding .fmg-ann-knob{cursor:grabbing}
.fmg-ann-bubble{position:absolute;left:28px;top:50%;transform:translateY(-50%);display:flex;align-items:center;gap:7px;height:26px;padding:0 10px;border-radius:999px;corner-shape:round;background:#1c2024;color:#fff;font-size:11.5px;white-space:nowrap;pointer-events:none;font-variant-numeric:tabular-nums;box-shadow:0 4px 12px rgba(0,0,0,.18)}
.fmg-ann-bubble i{display:block;border-radius:50%;corner-shape:round;flex:none;box-shadow:0 0 0 1px rgba(255,255,255,.5)}
.fmg-ann-pip{position:absolute;border-radius:50%;corner-shape:round;transform:translate(-50%,-50%);pointer-events:none;box-shadow:0 0 0 1.5px rgba(255,255,255,.95),0 0 0 2.5px rgba(0,0,0,.35)}
/* Mask selection overlay: marching-ants dashed outline + translucent selection tint. */
@keyframes fmg-marching-ants{to{stroke-dashoffset:-16}}
.fmg-ann-mask-ants{animation:fmg-marching-ants .85s linear infinite}
/* Comments: teardrop pin, pill for a new one, card for editing. */
.fmg-ann-pin{position:absolute;width:24px;height:24px;margin-top:-24px;display:grid;place-items:center;box-sizing:border-box;padding:0;border:2px solid #fff;border-radius:12px 12px 12px 2px;corner-shape:round;background:#1c2024;color:#fff;font:inherit;font-size:11.5px;font-weight:700;line-height:1;box-shadow:0 2px 6px rgba(0,0,0,.28);cursor:pointer;pointer-events:auto}
.fmg-ann-pin.is-flip{margin-left:-24px;border-radius:12px 12px 2px 12px}
.fmg-ann-pin[aria-pressed=true]{background:#3e63dd}
.fmg-ann-pill{position:absolute;display:flex;align-items:center;gap:6px;height:40px;padding:0 5px 0 15px;border-radius:999px;corner-shape:round;background:#fff;box-shadow:0 6px 22px rgba(0,0,0,.18),0 0 0 .5px rgba(0,0,0,.06);transform:translateY(-50%);box-sizing:border-box;pointer-events:auto}
.fmg-ann-pill input{flex:1;min-width:0;height:100%;padding:0;border:0;outline:none;background:transparent;color:#1c2024;font:inherit;font-size:13px}
.fmg-ann-pill input::placeholder,.fmg-ann-card textarea::placeholder{color:#8b8d98}
.fmg-ann-send{flex:none;display:grid;place-items:center;width:30px;height:30px;padding:0;border:0;border-radius:50%;corner-shape:round;background:#1c2024;color:#fff;cursor:pointer}
.fmg-ann-card{position:absolute;display:flex;flex-direction:column;gap:8px;padding:12px 12px 10px 15px;border-radius:18px;background:#fff;box-shadow:0 8px 28px rgba(0,0,0,.2),0 0 0 .5px rgba(0,0,0,.06);transform:translateY(-50%);box-sizing:border-box;pointer-events:auto}
.fmg-ann-card textarea{display:block;width:100%;min-height:56px;max-height:160px;margin:0;padding:0;border:0;outline:none;resize:none;background:transparent;color:#1c2024;font:inherit;font-size:13px;line-height:20px;user-select:text}
.fmg-ann-card-foot{display:flex;align-items:center;gap:6px}
.fmg-ann-card-foot .fmg-ann-ib{width:28px;height:28px;margin:0 auto 0 -6px;color:#1c2024}
.fmg-ann-ghost{height:28px;padding:0 13px;border:.5px solid rgba(0,0,0,.16);border-radius:999px;corner-shape:round;background:#fff;color:#1c2024;font:inherit;font-size:12.5px;cursor:pointer}
.fmg-ann-confirm{height:28px;padding:0 13px;border:0;border-radius:999px;corner-shape:round;background:#1c2024;color:#fff;font:inherit;font-size:12.5px;cursor:pointer}
/* Text: typed in place, then held by a selection box with corner handles. */
.fmg-ann-textin{position:absolute;margin:0;padding:0;border:0;outline:1px dashed rgba(28,32,36,.85);outline-offset:3px;background:transparent;resize:none;overflow:hidden;white-space:pre;line-height:1.25;z-index:3;user-select:text;box-sizing:content-box;pointer-events:auto;caret-color:currentColor}
.fmg-ann-sel{position:absolute;box-sizing:border-box;border:1.5px solid #1c2024;border-radius:4px;cursor:move;pointer-events:auto}
.fmg-ann-handle{position:absolute;width:22px;height:22px;display:grid;place-items:center;padding:0;border:0;border-radius:50%;corner-shape:round;background:#fff;color:#1c2024;box-shadow:0 1px 4px rgba(0,0,0,.32);cursor:pointer}
.fmg-ann-handle.is-rotate{left:-11px;top:-11px;background:#1c2024;color:#fff;cursor:grab}
.fmg-ann-handle.is-del{right:-11px;top:-11px;background:#e5484d;color:#fff}
.fmg-ann-handle.is-size{right:-11px;bottom:-11px;cursor:nwse-resize}
.fmg-ann-handle.is-move{left:-11px;bottom:-11px;cursor:move}
.fmg-ann-zoom{position:absolute;right:12px;bottom:12px;z-index:7;display:flex;align-items:center;gap:2px;height:34px;padding:0 4px;border-radius:999px;corner-shape:round;background:var(--dsw-alias-bg-layer-3,#fff);border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.09));box-shadow:0 4px 14px rgba(0,0,0,.08);box-sizing:border-box}
.fmg-ann-zoom .fmg-ann-ib{width:26px;height:26px;border-radius:50%;corner-shape:round}
.fmg-ann-zoom-val{min-width:44px;height:26px;padding:0 4px;border:0;border-radius:999px;corner-shape:round;background:transparent;color:var(--dsw-alias-label-primary,#1c2024);font:inherit;font-size:12px;font-weight:500;cursor:pointer;font-variant-numeric:tabular-nums}
.fmg-ann-zoom-val:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.055))}
.fmg-ann-toast{position:absolute;left:50%;bottom:56px;transform:translateX(-50%);z-index:9;max-width:calc(100% - 32px);padding:7px 14px;border-radius:999px;corner-shape:round;background:#1c2024;color:#fff;font-size:12px;line-height:17px;box-shadow:0 6px 18px rgba(0,0,0,.18);pointer-events:none;box-sizing:border-box}
.fmg-ann-toast.is-error{background:#e5484d}
.fmg-ann-status{position:absolute;left:12px;bottom:12px;z-index:7;display:flex;align-items:center;gap:6px;max-width:calc(100% - 148px);height:34px;padding:0 6px 0 12px;border-radius:999px;corner-shape:round;background:var(--dsw-alias-bg-layer-3,#fff);border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.09));box-shadow:0 4px 14px rgba(0,0,0,.08);box-sizing:border-box;font-size:12px;color:var(--dsw-alias-label-secondary,#646a73)}
.fmg-ann-status-dot{flex:none;width:6px;height:6px;border-radius:50%;corner-shape:round;background:#12a594}
.fmg-ann-status.is-stale .fmg-ann-status-dot{background:#f5a524}
.fmg-ann-status.is-idle .fmg-ann-status-dot{background:var(--dsw-alias-border-l3,#9ca3af)}
.fmg-ann-status.is-mask .fmg-ann-status-dot{background:#1c2024}
.fmg-ann-status-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.fmg-ann-status button{flex:none;height:24px;padding:0 10px;border:0;border-radius:999px;corner-shape:round;background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06));color:var(--dsw-alias-label-primary,#1c2024);font:inherit;font-size:11.5px;font-weight:500;cursor:pointer;transition:background .15s}
.fmg-ann-status button:hover:not(:disabled){background:var(--dsw-alias-border-l2,rgba(0,0,0,.12))}
.fmg-ann-status button:disabled{opacity:.4;cursor:default}
.fmg-ann-recent{margin:0;max-width:100%;color:var(--dsw-alias-label-secondary,#646a73)}
.fmg-ann-empty{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;padding:24px 14px;text-align:center;color:var(--dsw-alias-label-tertiary);font-size:12.5px}
.fmg-ann-thumbs{display:flex;flex-wrap:wrap;gap:8px;justify-content:center;max-width:100%}
.fmg-ann-thumbs button{padding:0;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1));background:var(--dsw-alias-bg-layer-3,#fff);cursor:pointer;line-height:0;border-radius:10px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,.08)}
.fmg-ann-thumbs img{width:56px;height:56px;object-fit:cover;border-radius:9px;display:block}
.fmg-ann-drop{position:absolute;inset:10px;display:flex;align-items:center;justify-content:center;border:1.5px dashed var(--dsw-alias-label-secondary,#646a73);border-radius:16px;background:rgba(0,0,0,.04);color:var(--dsw-alias-label-primary,#1c2024);font-size:13px;z-index:10;pointer-events:none}
`;
    const zh = {
      releaseCheck: '检查更新', releaseChecking: '检查中…',
      releaseUpdate: '新版本', releaseCurrent: '已是最新',
      releaseUnpublished: '未发布', releaseUnavailable: '检查失败',
      nav: 'Fmage 生图', title: 'Fmage 生图',
      tabProviders: '提供商', tabWorkflows: '工作流', tabSettings: '设置',
      groupDisplay: '界面', groupPaths: '目录', groupRetry: '重试', groupGeneration: '生成', groupTransfer: '配置副本与本机应用',
      effectiveSourceDefault: '本机默认', effectiveSourceEnv: 'FMAGE_CONFIG 覆盖',
      effectiveNone: '未设置', effectiveNoActive: '暂无已启用服务', copyPath: '复制路径', copyPathShort: '复制', pathCopied: '已复制生效配置路径。',
      transferHint: '“导出副本”仅下载外部 JSON 副本，不会改动本机生效配置；若修改了外部副本，必须通过下方“导入并应用到本机”写入生效路径后才会生效。普通插件升级会保留现有服务、密钥与工作流。',
      exportSanitized: '导出副本（不含密钥）', exportFull: '导出完整副本（含密钥）',
      exportedNotice: '已导出副本 {file}（仅副本文件，未修改本机生效配置）。',
      importTitle: '从外部 providers.json 副本应用到本机', importPick: '选择副本 JSON…',
      importModeLabel: '应用方式', importModeMerge: '合并到本机（保留现有服务、密钥与工作流）',
      importModeReplace: '替换本机配置（自动备份原文件）',
      importPreviewTitle: '即将写入本机生效配置：{path}',
      importPreviewStats: '新增服务 {added} · 更新服务 {updated} · 保留服务 {preserved} · 新增工作流 {workflows}',
      importPreviewActive: '应用后默认服务：{def}；已启用：{active}',
      importApply: '确认应用到本机', importCancel: '取消',
      importApplied: '已应用到本机生效配置（原配置已自动备份）。',
      importInvalidFile: '所选文件不是有效的 JSON 配置文件。',
      complexity: '复杂度 (complexity)', complexityOff: 'False（不发送）', complexityLow: 'Low', complexityMedium: 'Medium', complexityHigh: 'High',
      complexityHint: '仅对 gpt-image-2.6 系列模型生效，生成与编辑都会发送；2.5 及更早模型永不发送。False 表示不发送，由官方默认按 high 处理。',
      googleSearch: 'Google 搜索增强 (Google Search)',
      googleSearchHint: '统一控制 Nano Banana 系列（gemini-generate-content）是否启用 Google Search 联网搜索；Nano Banana 2 / 2.1 / 3 同时启用网页与图片搜索，Nano Banana Pro 启用网页搜索。默认关闭。',
      add: '添加提供商', addWorkflow: '添加工作流', addModel: '添加模型', removeModel: '移除模型',
      modelsSection: '模型列表', modelCount: '{count} 个模型', enableModel: '启用模型 {model}',
      setDefaultModel: '设为默认', defaultModel: '默认模型',
      stream: '流式响应 (stream=true)', streamShort: '流式输出 (stream)', streamUnsupported: '不支持', enabledShort: '启用',
      streamHint: '同步模式下发送 stream=true 以接收 SSE 心跳，防止网关静默断流',
      streamBlockedMidjourney: 'Midjourney 固定走异步模式，不支持 stream=true',
      streamBlockedAsync: '该模型已开启 async_mode，与 stream=true 互斥',
      modelsPickHint: '点击上方拉取的模型即可一键添加（再点移除）；输入框仍可手动编辑。',
      modelsPruned: '凭据已更改，已移除上游不存在的模型：{models}',
      modelsPrunedOnSave: '已移除上游不存在的模型：{models}',
      modelsRequired: '{name}：至少需要一个模型。请拉取上游模型后选择，或点击“添加模型”手动填写。',
      name: '名称', transport: 'Transport', baseUrl: 'Base URL', model: 'Model', apiKey: 'API Key',
      legacySeedream: '旧 Seedream 接口已停用。请先确认服务支持同步 Ark 请求与图片响应，再选择对应的 Transport。',
      enable: '启用 {name}', remove: '移除', show: '显示密钥', hide: '隐藏密钥',
      pill: '生图', pillTitle: '生图提供商', pillKeySet: 'Key 已配置', pillKeyMissing: '未配置 Key',
      pillSwitchFailed: '切换失败',
      annTitle: 'Fmage 工作台', annEmpty: '还没有图片。先在输入框添加一张图片。',
      annNeedsComposerImage: '标注只能作用于输入框里的图片。',
      annSourceGone: '这张图已从输入框移除，请重新选图。',
      annToolArrow: '箭头', annToolRect: '方框', annToolEllipse: '椭圆', annToolPen: '画笔',
      annToolText: '文字',
      annColor: '换颜色', annUndo: '撤销', annRedo: '重做', annClear: '清空',
      annCommentHint: '点击图像以添加评论',
      annDropHere: '松开即在此打开', annDropUnsupported: '拖入的内容不是输入框里的图片。',
      annMustBeFirst: '标记层只能作用于第一张输入图；这张是第 {n} 张。换成第一张，或改用合成。',
      annMaskMustBeFirst: '硬蒙版只能作用于第一张输入图。请把第 {n} 张图移到首位后再保存蒙版。',
      annMaskEmpty: '硬蒙版里没有可编辑区域；请先用画笔、方框或椭圆涂选要修改的范围。',
      annMaskBindFailed: '无法核对首图，请等上传完成后重新保存蒙版。',
      annMaskStale: '未保存 · 仍将发送旧蒙版',
      annExported: '已保存，评论已插入输入框。', annExportedCopy: '已保存，评论已复制。',
      annExportedSilent: '已保存',
      annPending: '已保存（{mode}）· 待发送', annPendingHint: '下一次编辑这张图的生图请求会带上它',
      annPendingStale: '有新改动未保存', annPendingStaleHint: '发送的仍是上次保存的版本；点保存更新',
      annWithdraw: '撤销保存', annWithdrawn: '已撤销保存', annWithdrawUsed: '这份标注已被生图请求使用，无法撤销。',
      annRecentSent: '上一次标注（{mode}）已随生图请求发送 · {time}',
      annRecentWaiting: '上一次标注（{mode}）已保存，还没有生图请求使用它',
      annRecentReleased: '上一次标注已作废：同一张图被重新上传了',
      annRecentExpired: '上一次标注已失效，没有被使用',
      annModeMarkup: '分层', annModeMask: '硬蒙版', annModeFlatten: '合成',
      annModeMarkupHint: '把透明标注层作为 markup 单独发送；原图不变，标记由模型抹除。',
      annModeMaskHint: '将高亮选区作为硬蒙版发送给 Nano Banana 3（gemini-generate-content）。由模型处理选区，插件原样保存回图。',
      annModeFlattenHint: '保存时用合成图替换输入框里的原图，发送前可恢复；标记可能残留在结果里。',
      annModeUnsupported: '当前模型不支持独立分层标注，仅可使用合成标注。',
      annModeSeedream: 'Seedream 仅使用合成标记，支持画笔、方框和文字；不发送独立 markup，也不改写提示词。',
      annMaskEntry: '蒙版',
      annMaskUnsupported: '蒙版仅支持 Nano Banana 3（gemini-generate-content）；当前模型不可用。',
      annMaskToolBrush: '涂抹选区', annMaskToolLasso: '套索选区', annMaskToolRect: '矩形选区', annMaskToolEllipse: '椭圆选区',
      annMaskToolEraser: '擦除选区',
      annIdleStatus: '当前：{mode} · {model}',
      annIdleStatusNoModel: '当前：{mode}',
      annIdleMaskReady: '支持硬蒙版 · {model}',
      annIdleHint: '完成后点「保存」，下一次改图请求会自动带上',
      annUnsavedDraft: '未保存（{mode}）· 点「保存」后生效',
      annUnsavedDraftHint: '目前仅在画布预览；点击顶部「保存」后，下一次改图请求才会带上',
      annDiscard: '关闭并放弃本次改动',
      annComment: '评论', annCommentPlaceholder: '添加评论…',
      annToolSelect: '选择', annDone: '完成', annSend: '发送', annRotate: '旋转', annMove: '移动', annDeleteText: '删除文字',
      annZoomIn: '放大', annZoomOut: '缩小', annZoomFit: '适应窗口', annNothing: '还没有标注或评论。',
      annExport: '保存', annExporting: '保存中…',
      annAnnotate: '标注', annBack: '返回', annStroke: '粗细', annAddComment: '添加评论', annResize: '缩放文字',
      annToolEraser: '橡皮', annCancel: '取消', annSaveComment: '保存',
      annTextPrompt: '输入文字',
      annRemoveComment: '删除这条评论',
      annLoadFailed: '图片读取失败。', annFailed: '操作失败',
      annReplaced: '已用合成图替换原图，评论已插入输入框。', annReplacedCopy: '已用合成图替换原图，评论已复制。',
      annReplacedSilent: '已用合成图替换原图',
      annFallback: '没能替换输入框里的图片，改为生图时合成；评论已插入输入框。',
      annFallbackCopy: '没能替换输入框里的图片，改为生图时合成；评论已复制。',
      annFallbackSilent: '没能替换输入框里的图片，改为生图时合成。',
      annSwapped: '输入框里是合成图', annSwappedHint: '发送的是合成图；原图仍保留，发送前可以换回',
      annRestore: '恢复原图', annRestored: '已恢复原图，标注可以继续修改。', annRestoreFailed: '没能恢复原图。',
      showPill: '在输入栏显示生图胶囊', showPillHint: '关闭后仍可在「提供商」页切换默认提供商；改动在下一次请求生效。',
      orderHint: '拖动左侧手柄调整回退顺序；默认提供商由星标决定。',
      conflict: '配置文件已在别处修改。', overwrite: '重新读取并覆盖',
      fetchModels: '拉取上游模型', fetchingModels: '拉取中…', noModels: '上游未返回模型。',
      needCredentials: '先填写 Base URL 和 API Key，再拉取模型。',
      modelsHint: '点击模型即可切换；输入框仍可手动编辑。',
      drag: '拖动排序', expand: '展开', collapse: '折叠',
      keyEmpty: '未设置', keyEnv: '使用环境变量 {env}', default: '默认', setDefault: '设为默认',
      connections: 'RunningHub 连接', workflows: '工作流', connection: '连接', workflowId: '工作流 ID', workflowIdHint: '公共或私有工作流 ID',
      outputs: '输出节点', outputsHint: '多个节点 ID 用逗号分隔', instance: '实例类型', inputs: '输入映射 (JSON)',
      outputDir: '输出目录', cacheDir: '缓存目录', pathHint: '留空使用 Fmage 默认位置。',
      retryEnabled: '失败后自动重试', retryEnabledHint: '每次重试都发起一次全新的上游请求，不会复用已失败的结果。',
      retryHint: '对所有提供商生效：仅对限流、并发不足、网关 5xx、超时和网络中断等临时失败重试；鉴权或参数错误会立即返回，已提交到远端的任务不会重复提交。',
      retryCount: '重试次数', retryCountHint: '额外尝试次数，0–10，默认 2；0 表示不额外尝试，开关关闭时该值不生效。',
      retryInvalid: '重试次数必须是 0 到 10 之间的整数。',
      save: '保存', saving: '保存中…', reset: '放弃修改', reload: '重新读取', loading: '读取中…', saved: '已保存，新请求即生效。',
      dirty: '有未保存的修改', none: '暂无条目', noFile: '配置文件尚不存在，保存后自动创建。',
      invalidJson: '{name} 的输入映射不是有效 JSON', confirmRemove: '移除“{name}”？保存后生效。',
    };
    const en = {
      releaseCheck: 'Check updates', releaseChecking: 'Checking…',
      releaseUpdate: 'Update', releaseCurrent: 'Up to date',
      releaseUnpublished: 'Unpublished', releaseUnavailable: 'Check failed',
      nav: 'Fmage images', title: 'Fmage images',
      tabProviders: 'Providers', tabWorkflows: 'Workflows', tabSettings: 'Settings',
      groupDisplay: 'Interface', groupPaths: 'Folders', groupRetry: 'Retry', groupGeneration: 'Generation', groupTransfer: 'Config copy & local apply',
      effectiveSourceDefault: 'Local default', effectiveSourceEnv: 'FMAGE_CONFIG override',
      effectiveNone: 'Not set', effectiveNoActive: 'No enabled providers', copyPath: 'Copy path', copyPathShort: 'Copy', pathCopied: 'Active config path copied.',
      transferHint: '"Export copy" only downloads an external JSON copy and never changes the active local config. After editing an external copy, use "Apply to local" below to write it to the active path. Normal plugin upgrades preserve existing providers, keys, and workflows.',
      exportSanitized: 'Export copy (no keys)', exportFull: 'Export full copy (with keys)',
      exportedNotice: 'Exported copy {file} (copy only; active local config unchanged).',
      importTitle: 'Apply an external providers.json copy to this machine', importPick: 'Choose copy JSON…',
      importModeLabel: 'Apply mode', importModeMerge: 'Merge into local (preserve existing providers, keys & workflows)',
      importModeReplace: 'Replace local config (automatic backup first)',
      importPreviewTitle: 'Will write to active local config: {path}',
      importPreviewStats: 'Added providers {added} · Updated {updated} · Preserved {preserved} · Added workflows {workflows}',
      importPreviewActive: 'Result default: {def}; enabled: {active}',
      importApply: 'Apply to local', importCancel: 'Cancel',
      importApplied: 'Applied to the active local config (previous file backed up).',
      importInvalidFile: 'The selected file is not a valid JSON config file.',
      complexity: 'Complexity', complexityOff: 'False (not sent)', complexityLow: 'Low', complexityMedium: 'Medium', complexityHigh: 'High',
      complexityHint: 'Applies only to gpt-image-2.6 series models, on both generation and edits; never sent to 2.5 or earlier. False omits the field, so the API default (high) applies.',
      googleSearch: 'Google Search grounding',
      googleSearchHint: 'Applies to Nano Banana series models on gemini-generate-content. Enables web + image search on Nano Banana 2 / 2.1 / 3 and web search on Nano Banana Pro. Off by default.',
      add: 'Add provider', addWorkflow: 'Add workflow', addModel: 'Add model', removeModel: 'Remove model',
      modelsSection: 'Models', modelCount: '{count} models', enableModel: 'Enable model {model}',
      setDefaultModel: 'Set as default', defaultModel: 'Default model',
      stream: 'Stream (stream=true)', streamShort: 'Streaming (stream)', streamUnsupported: 'not supported', enabledShort: 'Enabled',
      streamHint: 'Send stream=true in sync mode to receive SSE heartbeats and avoid idle gateway timeouts',
      streamBlockedMidjourney: 'Midjourney is always asynchronous and does not support stream=true',
      streamBlockedAsync: 'async_mode is enabled for this model and cannot be combined with stream=true',
      modelsPickHint: 'Click a fetched model to add or remove it; model fields stay editable.',
      modelsPruned: 'Credentials changed; removed models the provider no longer lists: {models}',
      modelsPrunedOnSave: 'Removed models the provider no longer lists: {models}',
      modelsRequired: '{name}: add at least one model. Fetch upstream models and pick one, or use “Add model” to type it.',
      name: 'Name', transport: 'Transport', baseUrl: 'Base URL', model: 'Model', apiKey: 'API key',
      legacySeedream: 'Legacy Seedream transport is disabled. Verify synchronous Ark requests and image responses before choosing a transport.',
      enable: 'Enable {name}', remove: 'Remove', show: 'Show key', hide: 'Hide key',
      pill: 'Image', pillTitle: 'Image provider', pillKeySet: 'Key configured', pillKeyMissing: 'No key',
      pillSwitchFailed: 'Switch failed',
      annTitle: 'Fmage workspace', annEmpty: 'No image yet. Add one to the composer first.',
      annToolArrow: 'Arrow', annToolRect: 'Box', annToolEllipse: 'Ellipse', annToolPen: 'Pen',
      annToolText: 'Text',
      annColor: 'Change colour', annUndo: 'Undo', annRedo: 'Redo', annClear: 'Clear',
      annCommentHint: 'Click the image to add a comment',
      annDropHere: 'Drop to open it here', annDropUnsupported: 'That drop was not an image from the composer.',
      annNeedsComposerImage: 'Annotations only apply to an image in the composer.',
      annSourceGone: 'That image left the composer; pick it again.',
      annMustBeFirst: 'The markup layer applies only to the first input image; this is image {n}. Use the first one, or flatten instead.',
      annMaskMustBeFirst: 'The hard mask applies only to the first input image. Move image {n} to the first position before saving the mask.',
      annMaskEmpty: 'The hard mask has no editable area yet; paint or box the region to edit first.',
      annMaskBindFailed: 'Cannot verify Image 1. Wait for the upload to finish and save the mask again.',
      annMaskStale: 'Unsaved · previous mask still pending',
      annModeMarkup: 'Layer', annModeMask: 'Mask', annModeFlatten: 'Flatten',
      annModeMarkupHint: 'Send the transparent layer as markup; the target image stays untouched and the model removes the marks.',
      annModeMaskHint: 'Send the highlighted selection to Nano Banana 3 (gemini-generate-content) as a hard mask. The model handles masking; Fmage saves its output unchanged.',
      annModeFlattenHint: 'Saving swaps the composer image for a copy with the marks burned in; you can undo it before sending. The marks may survive into the result.',
      annModeUnsupported: 'This model does not support independent markup layers; only flatten is available.',
      annModeSeedream: 'Seedream uses flattened pen, box, and text marks only; no independent markup or prompt rewriting.',
      annMaskEntry: 'Mask',
      annMaskUnsupported: 'Hard mask is available only on Nano Banana 3 (gemini-generate-content).',
      annMaskToolBrush: 'Mask brush', annMaskToolLasso: 'Lasso selection', annMaskToolRect: 'Rectangle selection', annMaskToolEllipse: 'Ellipse selection',
      annMaskToolEraser: 'Erase mask',
      annIdleStatus: 'Mode: {mode} · {model}',
      annIdleStatusNoModel: 'Mode: {mode}',
      annIdleMaskReady: 'Hard mask ready · {model}',
      annIdleHint: 'Click Save when done; the next edit request attaches it automatically',
      annUnsavedDraft: 'Unsaved ({mode}) · click Save to apply',
      annUnsavedDraftHint: 'Preview only; click Save in the top bar so the next edit request uses it',
      annDiscard: 'Close and discard changes',
      annComment: 'Comment', annCommentPlaceholder: 'Add a comment…',
      annToolSelect: 'Select', annDone: 'Done', annSend: 'Send', annRotate: 'Rotate', annMove: 'Move', annDeleteText: 'Delete text',
      annZoomIn: 'Zoom in', annZoomOut: 'Zoom out', annZoomFit: 'Fit to view', annNothing: 'Nothing to save yet.',
      annExport: 'Save', annExporting: 'Saving…',
      annAnnotate: 'Annotate', annBack: 'Back', annStroke: 'Stroke width', annAddComment: 'Add a comment', annResize: 'Resize text',
      annToolEraser: 'Eraser', annCancel: 'Cancel', annSaveComment: 'Save',
      annExported: 'Saved; the comments were inserted into the composer.', annExportedCopy: 'Saved; the comments were copied.',
      annExportedSilent: 'Saved',
      annPending: 'Saved ({mode}) · pending', annPendingHint: 'The next image request that edits this picture takes it',
      annPendingStale: 'Unsaved changes', annPendingStaleHint: 'The last saved version is what gets sent; save to update it',
      annWithdraw: 'Withdraw', annWithdrawn: 'Save withdrawn', annWithdrawUsed: 'An image request already used this annotation, so it cannot be withdrawn.',
      annRecentSent: 'Last annotation ({mode}) went out with an image request · {time}',
      annRecentWaiting: 'Last annotation ({mode}) is saved; no image request has used it yet',
      annRecentReleased: 'Last annotation was dropped: the same picture was uploaded again',
      annRecentExpired: 'Last annotation expired unused',
      annTextPrompt: 'Type text',
      annRemoveComment: 'Remove this comment',
      annLoadFailed: 'The image could not be read.', annFailed: 'The operation failed',
      annReplaced: 'The composer image now has the marks; the comments were inserted into the composer.',
      annReplacedCopy: 'The composer image now has the marks; the comments were copied.',
      annReplacedSilent: 'The composer image now has the marks',
      annFallback: 'The composer image could not be swapped, so the marks are flattened at edit time; the comments were inserted into the composer.',
      annFallbackCopy: 'The composer image could not be swapped, so the marks are flattened at edit time; the comments were copied.',
      annFallbackSilent: 'The composer image could not be swapped, so the marks are flattened at edit time.',
      annSwapped: 'The composer holds the marked copy', annSwappedHint: 'The marked copy is what gets sent; the original is kept and can come back before sending',
      annRestore: 'Restore original', annRestored: 'The original is back; the marks can be edited again.', annRestoreFailed: 'The original could not be restored.',
      showPill: 'Show the image provider pill in the composer', showPillHint: 'Turning it off keeps the Providers tab and the saved default; changes apply to the next request.',
      orderHint: 'Drag the handle to change fallback order; the star sets the default provider.',
      conflict: 'The config file changed elsewhere.', overwrite: 'Reload and overwrite',
      fetchModels: 'Fetch upstream models', fetchingModels: 'Fetching…', noModels: 'The provider returned no models.',
      needCredentials: 'Fill in the Base URL and API key before fetching models.',
      modelsHint: 'Click a model to use it; the field stays editable.',
      drag: 'Drag to reorder', expand: 'Expand', collapse: 'Collapse',
      keyEmpty: 'Not set', keyEnv: 'Uses environment variable {env}', default: 'Default', setDefault: 'Make default',
      connections: 'RunningHub connections', workflows: 'Workflows', connection: 'Connection', workflowId: 'Workflow ID', workflowIdHint: 'Public or private workflow ID',
      outputs: 'Output nodes', outputsHint: 'Separate node IDs with commas', instance: 'Instance type', inputs: 'Input mapping (JSON)',
      outputDir: 'Output folder', cacheDir: 'Cache folder', pathHint: 'Leave empty to use the Fmage default.',
      retryEnabled: 'Retry failed generations', retryEnabledHint: 'Each retry sends a fresh upstream request and never reuses the failed result.',
      retryHint: 'Applies to every provider: only transient failures are retried — rate limits, concurrency limits, gateway 5xx, timeouts, and network errors. Auth and validation errors return immediately, and a task already submitted upstream is never resubmitted.',
      retryCount: 'Retries', retryCountHint: 'Extra attempts, 0–10, default 2. 0 means no extra attempt; ignored while the switch is off.',
      retryInvalid: 'Retries must be a whole number from 0 to 10.',
      save: 'Save', saving: 'Saving…', reset: 'Discard changes', reload: 'Reload', loading: 'Loading…', saved: 'Saved. New requests use it.',
      dirty: 'Unsaved changes', none: 'No entries', noFile: 'The config file does not exist yet; saving creates it.',
      invalidJson: 'Input mapping for {name} is not valid JSON', confirmRemove: 'Delete "{name}"? Takes effect after saving.',
    };
    const icon = d => h('svg', { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, h('path', { d }));
    const ICON = {
      eye: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
      eyeOff: 'M3 3l18 18M10.6 5.1A10 10 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-3.2 4.1M6.6 6.6C3.8 8.4 2 12 2 12s3.5 7 10 7a9.6 9.6 0 0 0 5.4-1.6M9.9 9.9a3 3 0 0 0 4.2 4.2',
      grip: 'M9 6h6M9 12h6M9 18h6',
      download: 'M12 3v12m0 0l-4-4m4 4l4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2',
      // Cloud with a down arrow: pull the provider's model list.
      fetch: 'M7 18a4.5 4.5 0 0 1-.6-8.96A6 6 0 0 1 17.8 8.2 4 4 0 0 1 17 18M12 11v8m0 0l-3-3m3 3l3-3',
      spinner: 'M21 12a9 9 0 1 1-6.2-8.56',
      star: 'M12 3.5l2.7 5.6 6.1.9-4.4 4.3 1 6.1-5.4-2.9-5.4 2.9 1-6.1L3.2 10l6.1-.9z',
      trash: 'M3 6h18M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2M10 11v6M14 11v6',
    };
    // Same glyph as the reference composer pill: rounded frame, dot, ridge.
    const pillIcon = () => h('svg', {
      className: 'fmg-pill-icon', width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none',
      stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
    },
      h('rect', { x: 1.5, y: 2.5, width: 13, height: 11, rx: 2 }),
      h('circle', { cx: 5.5, cy: 6.5, r: 1.3 }),
      h('path', { d: 'M14.5 10.5l-3.2-3.2-6.3 6.2' }));
    const IconButton = ({ label, path, onClick, disabled, className }) => h('button', {
      type: 'button', className: `fmg-icon${className ? ` ${className}` : ''}`, 'aria-label': label, title: label, onClick, disabled,
    }, icon(path));

    async function request(url, init) {
      const response = await fetch(url, { cache: 'no-store', ...init, headers: { 'content-type': 'application/json', ...(init && init.headers) } });
      let data = null;
      try { data = await response.json(); } catch { /* non-JSON failure */ }
      if (!response.ok) {
        const error = new Error((data && data.error) || `HTTP ${response.status}`);
        error.status = response.status;
        throw error;
      }
      return data;
    }

    let uid = 0;
    const SEEDREAM_TRANSPORTS = ['seedream'];
    const isSeedreamTransport = transport => SEEDREAM_TRANSPORTS.includes(transport);
    const key = () => `row-${++uid}`;
    const providerModelsOf = p => {
      if (Array.isArray(p?.models) && p.models.length) {
        return p.models.map(m => ({
          model: String(m.model ?? ''),
          transport: String(m.transport ?? p.transport ?? ''),
          enabled: m.enabled !== false,
          stream: m.stream === true,
          async_mode: m.async_mode === true || m.transport === 'midjourney',
        }));
      }
      // No model at all means no model block: a provider starts empty until
      // the user fetches upstream models or adds one by hand.
      if (!String(p?.model ?? '').trim()) return [];
      return [{
        model: String(p?.model ?? ''),
        transport: String(p?.transport ?? ''),
        enabled: true,
        stream: p?.stream === true,
        async_mode: p?.async_mode === true || p?.transport === 'midjourney',
      }];
    };
    /** Keep the provider's mirrored primary fields in step with its model rows. */
    const withModels = (p, models) => {
      const primary = models.find(m => m.enabled) || models[0];
      return {
        ...p, models,
        model: primary?.model ?? '',
        transport: primary?.transport ?? p.transport,
        stream: primary?.stream === true,
      };
    };
    const hasModelName = m => Boolean(String(m?.model ?? '').trim());
    const upstreamModelId = id => String(id ?? '').trim().replace(/^models\//i, '');
    // Mirrors MODEL_LIST_LIMIT in config-api.mjs: a full page may be truncated,
    // so it cannot prove that a model is missing.
    const MODEL_LIST_LIMIT = 500;
    // Midjourney relays do not list their bot versions on a models endpoint.
    const UNLISTED_TRANSPORTS = ['midjourney'];
    const providerKeyReady = p => (p.api_key === undefined
      ? Boolean(p.api_key_set || p.api_key_env)
      : Boolean(String(p.api_key).trim()));
    /** A new provider, a typed key or an edited address leaves the stored model list unverified. */
    const credentialsChanged = p => !p.from || p.api_key !== undefined
      || (p.saved_base_url !== undefined && String(p.base_url ?? '') !== String(p.saved_base_url));
    const fetchUpstreamModels = async (p, transport) => {
      const data = await request(MODELS, { method: 'POST', body: JSON.stringify({
        provider: p.from || undefined, transport, base_url: p.base_url,
        ...(p.api_key === undefined ? {} : { api_key: p.api_key }),
      }) });
      return Array.isArray(data?.models) ? data.models : [];
    };
    /**
     * Split a provider's model rows into the ones its upstream still lists and
     * the ones it does not. Each transport asks its own list endpoint; a list
     * that fails, comes back empty or may be truncated proves nothing, so those
     * rows stay. `known` holds lists already fetched, keyed by transport.
     */
    async function pruneToUpstream(p, known = {}) {
      const rows = Array.isArray(p.models) ? p.models : [];
      const lists = { ...known };
      const asked = new Set(rows.filter(hasModelName).map(m => m.transport)
        .filter(transport => transport && !UNLISTED_TRANSPORTS.includes(transport)));
      for (const transport of asked) {
        if (lists[transport] !== undefined) continue;
        try { lists[transport] = await fetchUpstreamModels(p, transport); }
        catch { lists[transport] = null; }
      }
      const kept = [];
      const removed = [];
      for (const m of rows) {
        const ids = hasModelName(m) && asked.has(m.transport) ? lists[m.transport] : null;
        if (!Array.isArray(ids) || !ids.length || ids.length >= MODEL_LIST_LIMIT) { kept.push(m); continue; }
        const offered = new Set(ids.map(upstreamModelId));
        (offered.has(upstreamModelId(m.model)) ? kept : removed).push(m);
      }
      return { kept, removed };
    }
    const inferTransportForModel = (modelId, fallback = 'openai-images') => {
      const text = String(modelId || '').trim();
      if (/^(?:models\/)?(?:gemini|nano[-_\s]?banana)/i.test(text)) return 'gemini-generate-content';
      if (/seedream/i.test(text)) return 'seedream';
      if (/^(?:mj|midjourney)/i.test(text)) return 'midjourney';
      return fallback || 'openai-images';
    };
    // Editable draft rows; `from` remembers the stored name so renames keep unshown fields.
    const toDraft = view => {
      const workflows = view.workflows.map(w => ({ ...w, id: key(), from: w.name, outputs: w.output_node_ids.join(', '), inputsText: JSON.stringify(w.inputs, null, 2) }));
      const defaultTransport = (Array.isArray(view.transports) && view.transports[0]) || 'openai-images';
      const providers = view.providers.map(p => {
        const models = providerModelsOf(p).map(m => ({
          id: key(),
          from_model: m.model,
          model: m.model,
          transport: m.transport || defaultTransport,
          enabled: m.enabled !== false,
          stream: m.stream === true,
          async_mode: m.async_mode === true || m.transport === 'midjourney',
        }));
        const primary = models.find(m => m.enabled) || models[0];
        return {
          ...p,
          id: key(),
          from: p.name,
          transport: primary?.transport || p.transport || defaultTransport,
          model: primary?.model ?? p.model ?? '',
          stream: primary?.stream === true,
          async_mode: primary?.async_mode === true,
          models,
          saved_base_url: p.base_url,
          api_key: undefined,
          revealed: null,
        };
      });
      const defaultProviderRow = providers.find(p => p.name === view.default_provider) || null;
      const defaultModelName = view.default_model || view.default_provider_model || '';
      const defaultModelRow = defaultProviderRow
        ? (defaultProviderRow.models.find(m => m.enabled && m.model === defaultModelName)
          || defaultProviderRow.models.find(m => m.enabled)
          || defaultProviderRow.models[0]
          || null)
        : null;
      return {
        providers,
        connections: view.workflow_connections.map(c => ({ ...c, id: key(), from: c.name, api_key: undefined, revealed: null })),
        workflows,
        // Both defaults are tracked by row id, so renaming the row keeps the marker.
        defaultWorkflow: (workflows.find(w => w.name === view.active_workflow) || {}).id || null,
        defaultProvider: defaultProviderRow ? defaultProviderRow.id : null,
        defaultModel: defaultModelRow ? defaultModelRow.id : null,
        showProviderPill: view.show_provider_pill !== false,
        output_dir: view.output_dir, cache_dir: view.cache_dir,
        retry_on_failure: view.retry_on_failure === true,
        retry_count: String(view.retry_count ?? DEFAULT_RETRY_COUNT),
        complexity: ['low', 'medium', 'high'].includes(view.complexity) ? view.complexity : false,
        google_search: view.google_search === true,
      };
    };
    /** Retry count stays a string while editing, so the field can be empty mid-edit. */
    function retryCountOf(value, t) {
      const raw = String(value).trim();
      const count = Number(raw);
      if (!raw || !Number.isInteger(count) || count < 0 || count > MAX_RETRY_COUNT) throw new Error(t('retryInvalid'));
      return count;
    }
    function toChanges(draft, t) {
      const active = draft.workflows.find(w => w.id === draft.defaultWorkflow);
      const secret = row => row.api_key === undefined ? {} : { api_key: row.api_key };
      const defaultProviderRow = draft.providers.find(p => p.id === draft.defaultProvider) || null;
      // Model blocks left blank are drafts the user never filled in; they are
      // dropped rather than saved, and a provider needs at least one real model.
      const savedModelsOf = p => (Array.isArray(p.models) ? p.models : providerModelsOf(p)).filter(hasModelName);
      const defaultProviderModels = defaultProviderRow ? savedModelsOf(defaultProviderRow) : [];
      const defaultModelRow = defaultProviderRow
        ? (defaultProviderModels.find(m => m.id === draft.defaultModel && m.enabled !== false)
          || defaultProviderModels.find(m => m.enabled !== false)
          || defaultProviderModels[0]
          || null)
        : null;
      return {
        providers: draft.providers.map(p => {
          const modelRows = savedModelsOf(p);
          if (!modelRows.length) throw new Error(t('modelsRequired', { name: p.name || '?' }));
          return {
            name: p.name, from: p.from, enabled: p.enabled, base_url: p.base_url,
            models: modelRows.map(m => ({
              model: m.model,
              ...(m.from_model ? { from_model: m.from_model } : {}),
              transport: m.transport,
              enabled: m.enabled !== false,
              stream: m.stream === true,
            })),
            ...secret(p),
          };
        }),
        workflow_connections: draft.connections.map(c => ({ name: c.name, from: c.from, base_url: c.base_url, ...secret(c) })),
        workflows: draft.workflows.map(w => {
          let inputs;
          try { inputs = w.inputsText.trim() ? JSON.parse(w.inputsText) : {}; }
          catch { throw new Error(t('invalidJson', { name: w.name || '?' })); }
          return { name: w.name, from: w.from, connection: w.connection, workflow_id: w.workflow_id, description: w.description,
            instance_type: w.instance_type, output_node_ids: w.outputs.split(/[,\s]+/).filter(Boolean), inputs };
        }),
        active_workflow: active ? active.name : null,
        default_provider: defaultProviderRow ? defaultProviderRow.name : null,
        default_model: defaultModelRow && defaultModelRow.model ? defaultModelRow.model : null,
        show_provider_pill: draft.showProviderPill !== false,
        output_dir: draft.output_dir, cache_dir: draft.cache_dir,
        retry_on_failure: draft.retry_on_failure === true, retry_count: retryCountOf(draft.retry_count, t),
        complexity: draft.complexity || false,
        google_search: draft.google_search === true,
      };
    }
    /** Insertion slot in the original list for dropping before/after a target row. */
    const slotOf = (list, toId, pos) => {
      const to = list.findIndex(r => r.id === toId);
      return to < 0 ? -1 : pos === 'before' ? to : to + 1;
    };
    /** True when the slot leaves the dragged row where it already is. */
    const isNoop = (list, fromId, toId, pos) => {
      const from = list.findIndex(r => r.id === fromId);
      const slot = slotOf(list, toId, pos);
      return from < 0 || slot < 0 || slot === from || slot === from + 1;
    };
    /** Drag reorder: insert the source row at the slot before or after the target row. */
    const reorder = (list, fromId, toId, pos) => {
      if (isNoop(list, fromId, toId, pos)) return list;
      const from = list.findIndex(r => r.id === fromId);
      const slot = slotOf(list, toId, pos);
      const next = list.slice();
      const [item] = next.splice(from, 1);
      next.splice(slot > from ? slot - 1 : slot, 0, item);
      return next;
    };
    /** Upper or lower half of the hovered card decides the insertion side. */
    const dropSide = e => {
      const rect = e.currentTarget.getBoundingClientRect();
      return e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
    };
    /** API key input: masked placeholder by default, eye toggles the full value. */
    function SecretField({ t, row, kind, id, onChange, setError }) {
      const [visible, setVisible] = useState(false);
      const edited = row.api_key !== undefined;
      const toggle = async () => {
        if (visible) { setVisible(false); return; }
        if (!edited && row.from && row.api_key_set && row.revealed === null) {
          try {
            const { api_key } = await request(REVEAL, { method: 'POST', body: JSON.stringify({ kind, name: row.from }) });
            onChange({ revealed: api_key }, false);
          } catch (error) { setError(error.message); return; }
        }
        setVisible(true);
      };
      const value = edited ? row.api_key : visible && row.revealed !== null ? row.revealed : '';
      const placeholder = row.api_key_env ? t('keyEnv', { env: row.api_key_env })
        : row.api_key_set && !edited ? row.api_key_masked : t('keyEmpty');
      return h('div', { className: 'fmg-key' },
        h('input', {
          id, type: visible ? 'text' : 'password', value, placeholder, autoComplete: 'off', spellCheck: false,
          onChange: e => onChange({ api_key: e.target.value }),
        }),
        h(IconButton, { label: visible ? t('hide') : t('show'), path: visible ? ICON.eyeOff : ICON.eye, onClick: toggle, className: 'fmg-key-eye' }));
    }

    const Field = ({ id, label, wide, children }) => h('div', { className: wide ? 'fmg-field fmg-wide' : 'fmg-field' },
      h('label', { htmlFor: id }, label), children);
    const Select = ({ id, value, options, onChange, retired = false }) => h('select', { id, value, onChange: e => onChange(e.target.value) },
      (options.includes(value) ? options : [value, ...options]).map(o => h('option', { key: o, value: o, disabled: retired && o === value && !options.includes(o) }, o || '—')));

    /** Drag handle: the only draggable node, so text inside the card stays selectable. */
    function CardHandle({ t, id, onDragStart, onDragEnd }) {
      return h('span', {
        className: 'fmg-handle', draggable: true, title: t('drag'), 'aria-hidden': true,
        onDragStart: e => {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', id);
          onDragStart();
        },
        onDragEnd,
      }, icon(ICON.grip));
    }

    function ProviderCard({ t, row, transports, update, onRemove, onDefault, onDefaultModel, isDefault, defaultModelId, showHandle, setError, open, onToggle, dragging, drop, onDragStart, onDragOver, onDrop, onDragEnd }) {
      const f = field => `fmg-${row.id}-${field}`;
      const remove = () => { if (window.confirm(t('confirmRemove', { name: row.name || '?' }))) onRemove(); };
      const modelRows = Array.isArray(row.models)
        ? row.models
        : providerModelsOf(row).map((m, idx) => ({ ...m, id: `${row.id}-m${idx}`, from_model: m.model || null, transport: m.transport || transports[0] || 'openai-images' }));
      const primaryModel = modelRows.find(m => m.enabled) || modelRows[0];
      const fetchTransport = transports.includes(primaryModel?.transport) ? primaryModel.transport : (transports[0] || 'openai-images');
      const IDLE_MODELS = { base: '', transport: '', loading: false, error: '', items: null, pruned: [] };
      const [modelList, setModelList] = useState(IDLE_MODELS);
      // Fetching is an upstream call, so it needs the same two inputs the call
      // uses: an address and a key (typed now, stored, or from the environment).
      const keyReady = providerKeyReady(row);
      const syncModels = nextModels => {
        const next = withModels(row, nextModels);
        update({ models: nextModels, model: next.model, transport: next.transport, stream: next.stream });
      };
      const updateModel = (modelId, patch) => {
        syncModels(modelRows.map(m => {
          if (m.id !== modelId) return m;
          const next = { ...m, ...patch };
          if (next.transport === 'midjourney' || next.async_mode) next.stream = false;
          return next;
        }));
      };
      const addModelRow = (initial = {}) => {
        const nextTransport = initial.transport || fetchTransport;
        const nextRow = {
          id: key(),
          from_model: null,
          model: initial.model || '',
          transport: nextTransport,
          enabled: true,
          stream: false,
          async_mode: nextTransport === 'midjourney',
        };
        syncModels([...modelRows, nextRow]);
      };
      // The last model may go too: with no models the block disappears until
      // the user fetches or adds one again.
      const removeModelRow = modelId => syncModels(modelRows.filter(m => m.id !== modelId));
      const toggleFetchedModel = modelName => {
        const existing = modelRows.find(m => m.model === modelName);
        if (existing) {
          removeModelRow(existing.id);
          return;
        }
        const inferred = transports.includes(inferTransportForModel(modelName, fetchTransport))
          ? inferTransportForModel(modelName, fetchTransport)
          : fetchTransport;
        // A blank block the user added by hand is filled instead of left behind.
        const blank = modelRows.find(m => !hasModelName(m));
        if (blank) {
          updateModel(blank.id, { model: modelName, transport: inferred });
          return;
        }
        addModelRow({ model: modelName, transport: inferred });
      };
      const fetchModels = async () => {
        const base = row.base_url;
        const transport = fetchTransport;
        if (!String(base).trim() || !keyReady) {
          setModelList({ ...IDLE_MODELS, base, transport, error: t('needCredentials') });
          return;
        }
        setModelList({ ...IDLE_MODELS, base, transport, loading: true });
        let items;
        try {
          items = await fetchUpstreamModels(row, transport);
        } catch (error) {
          setModelList({ ...IDLE_MODELS, base, transport, error: error.message });
          return;
        }
        // New credentials may reach a different catalogue: models the upstream
        // no longer lists are removed so they cannot be picked by mistake.
        let pruned = [];
        if (credentialsChanged(row) && modelRows.some(hasModelName)) {
          const { kept, removed } = await pruneToUpstream(row, { [transport]: items });
          if (removed.length) {
            pruned = removed.map(m => m.model);
            syncModels(kept);
          }
        }
        setModelList({ ...IDLE_MODELS, base, transport, items, pruned });
      };
      // A fetched list belongs to the form values it was requested for.
      const currentModels = modelList.base === row.base_url ? modelList : null;
      const fetching = currentModels?.loading === true;
      const models = currentModels && currentModels.items && currentModels.items.length
        ? h('div', { className: 'fmg-models' }, currentModels.items.map(model => {
          const selected = modelRows.some(m => m.model === model);
          return h('button', {
            key: model, type: 'button', className: 'fmg-model', 'aria-pressed': selected,
            onClick: () => toggleFetchedModel(model),
          }, model);
        }))
        : null;
      const summaryText = modelRows.length > 1
        ? `${primaryModel?.model ? `${primaryModel.model} · ` : ''}${t('modelCount', { count: modelRows.length })}`
        : `${primaryModel?.model || ''}${primaryModel?.stream ? ' · SSE' : ''}`;
      return h('li', {
        className: 'fmg-card',
        'data-off': String(!row.enabled), 'data-dragging': String(dragging), 'data-drop': drop || undefined,
        onDragOver: e => { e.preventDefault(); onDragOver(dropSide(e)); },
        onDrop: e => { e.preventDefault(); e.stopPropagation(); onDrop(); },
      },
        h('div', { className: 'fmg-head' },
          showHandle ? h(CardHandle, { t, id: row.id, onDragStart, onDragEnd }) : null,
          // The title row is the disclosure control; no separate chevron.
          h('button', {
            type: 'button', className: 'fmg-toggle', onClick: onToggle, 'aria-expanded': open, title: t(open ? 'collapse' : 'expand'),
          },
            h('span', { className: 'fmg-name' }, row.name || '—', isDefault ? ` · ${t('default')}` : ''),
            open ? null : h('span', { className: 'fmg-sub' }, summaryText)),
          h(IconButton, {
            label: t(isDefault ? 'default' : 'setDefault'), path: ICON.star, onClick: onDefault,
            disabled: !row.enabled || isDefault, className: isDefault ? 'fmg-star-on' : undefined,
          }),
          h(Switch, { checked: row.enabled, label: t('enable', { name: row.name }), onChange: enabled => update({ enabled }) })),
        open ? h('div', { className: 'fmg-provider-fields' },
          // Labels sit in front of their fields; one grid keeps the label column aligned.
          h('div', { className: 'fmg-cred' },
            // Row 1: name and address side by side; the address gets the wider column.
            h('div', { className: 'fmg-row-pair' },
              h('label', { htmlFor: f('name') }, t('name')),
              h('input', { id: f('name'), value: row.name, onChange: e => update({ name: e.target.value }) }),
              h('label', { htmlFor: f('base') }, t('baseUrl')),
              h('input', { id: f('base'), value: row.base_url, spellCheck: false, onChange: e => update({ base_url: e.target.value }) })),
            // Row 2: credentials with the model actions beside them, in the order the
            // upstream call needs: a URL and a key are what make fetching possible.
            h('div', { className: 'fmg-row-key' },
              h('label', { htmlFor: f('key') }, t('apiKey')),
              h('div', { className: 'fmg-row-key-main' },
                h(SecretField, { t, row, kind: 'provider', id: f('key'), onChange: update, setError }),
                h('div', { className: 'fmg-row-actions' },
                  h(IconButton, {
                    label: fetching ? t('fetchingModels') : t('fetchModels'),
                    path: fetching ? ICON.spinner : ICON.fetch,
                    onClick: fetchModels, disabled: fetching, className: fetching ? 'fmg-busy' : undefined,
                  }),
                  h(Button, { size: 'sm', variant: 'outline', onClick: () => addModelRow() }, t('addModel')))))),
          currentModels?.error ? h('p', { className: 'fmg-hint fmg-error', role: 'alert' }, currentModels.error) : null,
          currentModels?.items && !currentModels.items.length ? h('p', { className: 'fmg-hint' }, t('noModels')) : null,
          currentModels?.pruned?.length ? h('p', { className: 'fmg-hint', role: 'status' }, t('modelsPruned', { models: currentModels.pruned.join(', ') })) : null,
          models,
          models ? h('p', { className: 'fmg-hint' }, t('modelsPickHint')) : null,
          // Only providers that have models show the model block; a blank one
          // appears when the user clicks "Add model".
          modelRows.length ? h('div', { className: 'fmg-model-list', role: 'group', 'aria-label': t('modelsSection') }, modelRows.map((m, idx) => {
            const mf = field => `fmg-${row.id}-${m.id}-${field}`;
            const isMidjourney = m.transport === 'midjourney';
            const isAsync = m.async_mode === true && !isMidjourney;
            const streamDisabled = isMidjourney || isAsync;
            const streamTitle = isMidjourney ? t('streamBlockedMidjourney')
              : isAsync ? t('streamBlockedAsync')
                : `${t('stream')}: ${t('streamHint')}`;
            const modelIsDefault = isDefault && (m.id === defaultModelId || (!defaultModelId && idx === 0));
            const multi = modelRows.length > 1;
            // Line 1 holds what the model is; line 2 holds labelled switches on the
            // left and text actions on the right, so every control says what it does.
            return h('div', { key: m.id, className: 'fmg-model-row', 'data-off': String(!m.enabled) },
              h('div', { className: 'fmg-model-line' },
                h('span', { className: 'fmg-inline' },
                  h('label', { htmlFor: mf('model') }, t('model')),
                  h('input', {
                    id: mf('model'), value: m.model, spellCheck: false,
                    onChange: e => updateModel(m.id, { model: e.target.value }),
                  })),
                h('span', { className: 'fmg-inline fmg-inline-transport' },
                  h('label', { htmlFor: mf('transport') }, t('transport')),
                  h(Select, {
                    id: mf('transport'), value: m.transport, options: transports, retired: true,
                    onChange: transport => updateModel(m.id, { transport }),
                  }))),
              h('div', { className: 'fmg-model-bar' },
                h('span', { className: 'fmg-model-toggles' },
                  multi
                    ? h('span', { className: 'fmg-toggle-item' },
                      h(Switch, {
                        checked: m.enabled !== false,
                        label: t('enableModel', { model: m.model || `#${idx + 1}` }),
                        onChange: enabled => updateModel(m.id, { enabled }),
                      }),
                      h('span', null, t('enabledShort')))
                    : null,
                  h('span', { className: 'fmg-toggle-item fmg-stream-toggle', 'data-disabled': String(streamDisabled), title: streamTitle },
                    h(Switch, {
                      checked: !streamDisabled && m.stream === true,
                      disabled: streamDisabled,
                      label: `${m.model || row.name || '?'} ${t('stream')}`,
                      onChange: stream => { if (!streamDisabled) updateModel(m.id, { stream }); },
                    }),
                    h('span', null, t('streamShort')),
                    streamDisabled ? h('span', { className: 'fmg-toggle-note' }, t('streamUnsupported')) : null)),
                h('span', { className: 'fmg-model-actions' },
                  modelIsDefault
                    ? h('span', { className: 'fmg-default-badge', title: t('defaultModel') }, icon(ICON.star), t('defaultModel'))
                    : h(Button, {
                      size: 'sm', variant: 'ghost', title: t('setDefaultModel'),
                      onClick: () => onDefaultModel && onDefaultModel(m.id),
                      disabled: !row.enabled || !m.enabled,
                    }, t('setDefaultModel')),
                  h(Button, { size: 'sm', variant: 'ghost', className: 'fmg-danger-text', onClick: () => removeModelRow(m.id) }, t('removeModel')))),
              m.transport && !transports.includes(m.transport) ? h('p', { className: 'fmg-hint fmg-error', role: 'alert' }, t('legacySeedream')) : null);
          })) : null) : null,
        open ? h('div', { className: 'fmg-actions' },
          h(Button, { size: 'sm', variant: 'ghost', onClick: remove }, t('remove'))) : null);
    }
    function ConnectionCard({ t, row, update, setError }) {
      const f = field => `fmg-${row.id}-${field}`;
      return h('li', { className: 'fmg-card' },
        h('div', { className: 'fmg-fields' },
          Field({ id: f('key'), label: t('apiKey'), wide: true, children: h(SecretField, { t, row, kind: 'connection', id: f('key'), onChange: update, setError }) })));
    }

    function WorkflowCard({ t, row, connections, instances, isDefault, onDefault, update, onRemove, open, onToggle, dragging, drop, onDragStart, onDragOver, onDrop, onDragEnd }) {
      const f = field => `fmg-${row.id}-${field}`;
      const remove = () => { if (window.confirm(t('confirmRemove', { name: row.name || '?' }))) onRemove(); };
      return h('li', {
        className: 'fmg-card', 'data-dragging': String(dragging), 'data-drop': drop || undefined,
        onDragOver: e => { e.preventDefault(); onDragOver(dropSide(e)); },
        onDrop: e => { e.preventDefault(); e.stopPropagation(); onDrop(); },
      },
        h('div', { className: 'fmg-head' },
          h(CardHandle, { t, id: row.id, onDragStart, onDragEnd }),
          h('button', {
            type: 'button', className: 'fmg-toggle', onClick: onToggle, 'aria-expanded': open, title: t(open ? 'collapse' : 'expand'),
          },
            h('span', { className: 'fmg-name' }, row.name || '—', isDefault ? ` · ${t('default')}` : ''),
            open ? null : h('span', { className: 'fmg-sub' }, row.workflow_id)),
          isDefault ? null : h(Button, { size: 'sm', variant: 'outline', onClick: onDefault }, t('setDefault'))),
        open ? h('div', { className: 'fmg-fields' },
          Field({ id: f('name'), label: t('name'), children: h('input', { id: f('name'), value: row.name, onChange: e => update({ name: e.target.value }) }) }),
          connections.length > 1
            ? Field({ id: f('conn'), label: t('connection'), children: h(Select, { id: f('conn'), value: row.connection, options: connections, onChange: connection => update({ connection }) }) })
            : null,
          Field({ id: f('wid'), label: t('workflowId'), children: h('input', { id: f('wid'), value: row.workflow_id, inputMode: 'numeric', placeholder: t('workflowIdHint'), onChange: e => update({ workflow_id: e.target.value }) }) }),
          Field({ id: f('inst'), label: t('instance'), children: h(Select, { id: f('inst'), value: row.instance_type, options: instances, onChange: instance_type => update({ instance_type }) }) }),
          Field({ id: f('out'), label: t('outputs'), children: h('input', { id: f('out'), value: row.outputs, placeholder: t('outputsHint'), onChange: e => update({ outputs: e.target.value }) }) }),
          Field({ id: f('in'), label: t('inputs'), wide: true, children: h('textarea', { id: f('in'), value: row.inputsText, spellCheck: false, onChange: e => update({ inputsText: e.target.value }) }) }),
          h('div', { className: 'fmg-actions' }, h(Button, { size: 'sm', variant: 'ghost', onClick: remove }, t('remove')))) : null);
    }

    function useList(setDraft, setDirty, field) {
      return {
        update: (id, patch, dirty = true) => {
          setDraft(d => ({ ...d, [field]: d[field].map(r => r.id === id ? { ...r, ...patch } : r) }));
          if (dirty) setDirty(true);
        },
        moveTo: (fromId, toId, pos) => { setDraft(d => ({ ...d, [field]: reorder(d[field], fromId, toId, pos) })); setDirty(true); },
        remove: id => { setDraft(d => ({ ...d, [field]: d[field].filter(r => r.id !== id) })); setDirty(true); },
        add: row => { setDraft(d => ({ ...d, [field]: [...d[field], row] })); setDirty(true); },
        prepend: row => { setDraft(d => ({ ...d, [field]: [row, ...d[field]] })); setDirty(true); },
      };
    }
    function releaseStatus(result, t) {
      if (!result) return { text: '', title: '', isUpdate: false };
      switch (result.status) {
        case 'update':
          return {
            text: `${t('releaseUpdate')} ${result.latest}`,
            title: `${result.installed} → ${result.latest}${result.installSpec ? ` · ${result.installSpec}` : ''}`,
            isUpdate: true,
          };
        case 'current':
          return { text: t('releaseCurrent'), title: result.installed ? `v${result.installed}` : '', isUpdate: false };
        case 'ahead':
          return {
            text: result.installed ? `v${result.installed}` : t('releaseCurrent'),
            title: `${result.installed} > ${result.latest}`,
            isUpdate: false,
          };
        case 'unpublished':
          return {
            text: t('releaseUnpublished'),
            title: [result.installed, result.repository].filter(Boolean).join(' · '),
            isUpdate: false,
          };
        default:
          return { text: t('releaseUnavailable'), title: result.installed ? `v${result.installed}` : '', isUpdate: false };
      }
    }

    function ReleaseNotice({ t }) {
      const preferenceKey = 'dsh-fmage:check-releases-on-settings';
      const [auto] = useState(() => {
        try {
          const saved = window.localStorage.getItem(preferenceKey) ?? window.localStorage.getItem('dsh-fmage:check-npm-on-settings');
          return saved !== '0';
        } catch {
          return true;
        }
      });
      const [result, setResult] = useState(null);
      const [busy, setBusy] = useState(false);
      const active = useRef(null);
      const check = useCallback(async () => {
        if (active.current) return;
        const task = new AbortController();
        active.current = task;
        setBusy(true);
        try {
          const data = await request('api/fmage.version', { method: 'POST', signal: task.signal });
          if (!task.signal.aborted) setResult(data ?? { status: 'unavailable' });
        } catch {
          if (!task.signal.aborted) setResult({ status: 'unavailable' });
        } finally {
          if (active.current === task) {
            active.current = null;
            setBusy(false);
          }
        }
      }, []);
      useEffect(() => {
        if (auto) void check();
        return () => {
          active.current?.abort();
          active.current = null;
        };
      }, [auto, check]);
      const status = releaseStatus(result, t);
      return h('div', { className: 'fmg-release' },
        status.text
          ? h('span', {
            role: 'status', 'aria-live': 'polite',
            className: `fmg-release-status${status.isUpdate ? ' is-update' : ''}`,
            title: status.title || undefined,
          }, status.text)
          : null,
        h('button', { type: 'button', className: 'fmg-meta-btn', disabled: busy, onClick: check }, t(busy ? 'releaseChecking' : 'releaseCheck')));
    }

    function FmageSection({ t }) {
      const [view, setView] = useState(null);
      const [draft, setDraft] = useState(null);
      const [dirty, setDirty] = useState(false);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const [notice, setNotice] = useState('');
      // Set only for a 409 from the revision guard, so the bar can offer an
      // explicit overwrite instead of a dead end.
      const [conflict, setConflict] = useState(false);
      const [tab, setTab] = useState('providers');
      const [importMode, setImportMode] = useState('merge');
      const [pendingImport, setPendingImport] = useState(null);
      const importInputRef = useRef(null);
      const panelRef = useRef(null);
      // Collapsed by default; the summary row keeps the list scannable.
      const [open, setOpen] = useState(() => new Set());
      const IDLE = { list: null, from: null, over: null, pos: null };
      const [drag, setDrag] = useState(IDLE);
      // Commit the slot the insertion line currently shows; dropping in a gap uses the same slot.
      const commitDrop = (list, api) => {
        if (drag.list === list && drag.from && drag.over) api.moveTo(drag.from, drag.over, drag.pos);
        setDrag(IDLE);
      };
      const dragProps = (list, id, api, rows) => ({
        dragging: drag.list === list && drag.from === id,
        // Only draw a line where the drop would actually move the row.
        drop: drag.list === list && drag.over === id && drag.from && !isNoop(rows, drag.from, id, drag.pos) ? drag.pos : null,
        onDragStart: () => setDrag({ list, from: id, over: null, pos: null }),
        onDragOver: pos => setDrag(d => (d.list !== list ? d : d.over === id && d.pos === pos ? d : { ...d, over: id, pos })),
        onDrop: () => commitDrop(list, api),
        onDragEnd: () => setDrag(IDLE),
      });
      // The gaps between cards belong to the list, so a drop there is not lost.
      const listProps = (list, api) => ({
        onDragOver: e => { if (drag.list === list) e.preventDefault(); },
        onDrop: e => { e.preventDefault(); commitDrop(list, api); },
      });
      const toggleOpen = id => setOpen(prev => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id); else next.add(id);
        return next;
      });
      const load = useCallback(async () => {
        setBusy(true); setError(''); setNotice(''); setConflict(false); setPendingImport(null);
        try { const next = await request(ROUTE); setView(next); setDraft(toDraft(next)); setDirty(false); }
        catch (e) { setError(e.message); }
        finally { setBusy(false); }
      }, []);
      useEffect(() => { void load(); }, [load]);
      const providers = useList(setDraft, setDirty, 'providers');
      const connections = useList(setDraft, setDirty, 'connections');
      const workflows = useList(setDraft, setDirty, 'workflows');
      if (draft === null) return h('section', { className: 'fmg' }, h('h3', null, t('title')),
        error ? h('p', { className: 'fmg-error', role: 'alert' }, error, ' ', h(Button, { size: 'sm', variant: 'outline', onClick: load }, t('reload')))
          : h('p', { className: 'fmg-intro' }, t('loading')));
      // `force` is an explicit user choice after a 409: re-read the file for the
      // current revision, then apply the draft on top of it.
      const save = async (force = false) => {
        setBusy(true); setError(''); setNotice(''); setConflict(false);
        try {
          // Providers whose key or address changed are checked against their
          // upstream list first, so a model the new credentials cannot reach is
          // removed before it is saved. Unreachable lists leave rows untouched.
          // Validate the form before any upstream call; pruning only removes rows,
          // so whatever fails here would fail after it too.
          toChanges(draft, t);
          let working = draft;
          const pruned = [];
          const removedIds = new Set();
          const checked = await Promise.all(draft.providers.map(async p => {
            if (!credentialsChanged(p) || !providerKeyReady(p) || !String(p.base_url ?? '').trim()
              || !Array.isArray(p.models) || !p.models.some(hasModelName)) return p;
            const { kept, removed } = await pruneToUpstream(p);
            if (!removed.length) return p;
            for (const m of removed) {
              removedIds.add(m.id);
              pruned.push(`${p.name || '?'} / ${m.model}`);
            }
            return withModels(p, kept);
          }));
          if (removedIds.size) {
            working = { ...draft, providers: checked };
            // The live draft loses only the removed rows, so it shows what was
            // dropped even when the save itself is then refused.
            const strip = p => (Array.isArray(p.models) && p.models.some(m => removedIds.has(m.id))
              ? withModels(p, p.models.filter(m => !removedIds.has(m.id)))
              : p);
            setDraft(d => ({ ...d, providers: d.providers.map(strip) }));
            setDirty(true);
          }
          const changes = toChanges(working, t);
          const base = force ? await request(ROUTE) : view;
          if (force) setView(base);
          const next = await request(ROUTE, { method: 'PUT', body: JSON.stringify({ revision: base.revision, changes }) });
          setView(next); setDraft(toDraft(next)); setDirty(false);
          notifyConfigChanged(next);
          setNotice(pruned.length ? `${t('saved')} ${t('modelsPrunedOnSave', { models: pruned.join(', ') })}` : t('saved'));
        } catch (e) {
          setError(e.message);
          setConflict(e.status === 409);
        } finally { setBusy(false); }
      };
      const set = patch => { setDraft(d => ({ ...d, ...patch })); setDirty(true); };
      const addProvider = () => {
        const firstTransport = view.transports[0] || 'openai-images';
        // No model block until the user fetches upstream models or adds one.
        const row = {
          id: key(), from: null, name: '', enabled: true, transport: firstTransport, base_url: '', model: '',
          stream: false, async_mode: false, models: [],
          api_key: '', api_key_set: false, api_key_masked: '', api_key_env: '', revealed: null,
        };
        providers.prepend(row);
        setOpen(prev => new Set(prev).add(row.id));
        if (panelRef.current) panelRef.current.scrollTop = 0;
      };
      const addWorkflow = () => workflows.add({
        id: key(), from: null, name: '', connection: connectionNames[0] || '', workflow_id: '',
        description: '', instance_type: 'default', outputs: '', inputsText: '{}',
      });
      const tabs = [['providers', t('tabProviders')], ['workflows', t('tabWorkflows')], ['settings', t('tabSettings')]];
      const group = (id, title, children) => h('section', { key: id, className: 'fmg-group', 'aria-labelledby': `fmg-group-${id}` },
        h('h4', { id: `fmg-group-${id}`, className: 'fmg-group-title' }, title), ...children);
      const empty = list => list.length ? null : h('p', { className: 'fmg-empty' }, t('none'));
      const connectionNames = draft.connections.map(c => c.name).filter(Boolean);
      const copyActivePath = async () => {
        try {
          if (window.navigator?.clipboard?.writeText) {
            await window.navigator.clipboard.writeText(view.path);
            setNotice(t('pathCopied'));
          }
        } catch { /* clipboard unavailable */ }
      };
      const exportConfigCopy = async includeSecrets => {
        setBusy(true); setError(''); setNotice('');
        try {
          const data = await request(EXPORT, { method: 'POST', body: JSON.stringify({ include_secrets: includeSecrets }) });
          const text = JSON.stringify(data.payload, null, 2) + '\n';
          if (typeof window.Blob === 'function' && window.URL?.createObjectURL) {
            const url = window.URL.createObjectURL(new window.Blob([text], { type: 'application/json' }));
            const link = document.createElement('a');
            link.href = url;
            link.download = data.filename || 'providers-copy.json';
            document.body?.appendChild(link);
            link.click();
            link.remove();
            window.URL.revokeObjectURL?.(url);
          }
          setNotice(t('exportedNotice').replace('{file}', data.filename || 'providers-copy.json'));
        } catch (e) { setError(e.message); }
        finally { setBusy(false); }
      };
      const previewImportConfig = async (rawConfig, mode) => {
        setBusy(true); setError(''); setNotice(''); setConflict(false);
        try {
          const preview = await request(IMPORT, {
            method: 'POST',
            body: JSON.stringify({ revision: view.revision, mode, dry_run: true, config: rawConfig }),
          });
          setPendingImport({ ...preview, rawConfig });
        } catch (e) {
          setPendingImport(null);
          setError(e.message);
          setConflict(e.status === 409);
        } finally { setBusy(false); }
      };
      const onPickImportFile = async event => {
        const file = event.target.files?.[0];
        if (!file) return;
        let parsed;
        try {
          const content = await file.text();
          parsed = JSON.parse(content.replace(/^\uFEFF/, ''));
        } catch {
          setPendingImport(null);
          setError(t('importInvalidFile'));
          return;
        }
        await previewImportConfig(parsed, importMode);
      };
      const applyPendingImport = async () => {
        if (!pendingImport?.rawConfig) return;
        setBusy(true); setError(''); setNotice(''); setConflict(false);
        try {
          const result = await request(IMPORT, {
            method: 'POST',
            body: JSON.stringify({ revision: view.revision, mode: importMode, dry_run: false, config: pendingImport.rawConfig }),
          });
          setView(result.view); setDraft(toDraft(result.view)); setDirty(false);
          setPendingImport(null);
          if (importInputRef.current) importInputRef.current.value = '';
          setNotice(t('importApplied'));
        } catch (e) {
          setError(e.message);
          setConflict(e.status === 409);
        } finally { setBusy(false); }
      };
      const panels = {
        providers: [
          draft.providers.length > 1 ? h('p', { key: 'order-hint', className: 'fmg-hint' }, t('orderHint')) : null,
          h('ul', { key: 'l', className: 'fmg-list', ...listProps('providers', providers) }, draft.providers.map(row => {
            const firstEnabledModel = (Array.isArray(row.models) ? row.models : []).find(m => m.enabled !== false) || row.models?.[0];
            return h(ProviderCard, {
              key: row.id, t, row, transports: view.transports, setError,
              open: open.has(row.id), onToggle: () => toggleOpen(row.id),
              isDefault: row.id === draft.defaultProvider,
              defaultModelId: row.id === draft.defaultProvider ? draft.defaultModel : null,
              showHandle: true,
              onDefault: () => set({ defaultProvider: row.id, defaultModel: firstEnabledModel ? firstEnabledModel.id : null }),
              onDefaultModel: modelId => set({ defaultProvider: row.id, defaultModel: modelId }),
              ...dragProps('providers', row.id, providers, draft.providers),
              update: (patch, d) => providers.update(row.id, patch, d), onRemove: () => providers.remove(row.id),
            });
          })),
          h(React.Fragment, { key: 'e' }, empty(draft.providers)),
        ],
        workflows: [
          h('h4', { key: 'ch', style: { margin: 0 } }, t('connections')),
          h('ul', { key: 'cl', className: 'fmg-list' }, draft.connections.map(row => h(ConnectionCard, {
            key: row.id, t, row, setError, update: patch => connections.update(row.id, patch),
          }))),
          h(React.Fragment, { key: 'ce' }, empty(draft.connections)),
          h('h4', { key: 'wh', style: { margin: '8px 0 0' } }, t('workflows')),
          h('ul', { key: 'wl', className: 'fmg-list', ...listProps('workflows', workflows) }, draft.workflows.map(row => h(WorkflowCard, {
            key: row.id, t, row, connections: connectionNames, instances: view.instanceTypes,
            isDefault: draft.defaultWorkflow === row.id,
            onDefault: () => set({ defaultWorkflow: row.id }),
            open: open.has(row.id), onToggle: () => toggleOpen(row.id),
            ...dragProps('workflows', row.id, workflows, draft.workflows),
            update: patch => workflows.update(row.id, patch), onRemove: () => workflows.remove(row.id),
          }))),
          h(React.Fragment, { key: 'we' }, empty(draft.workflows)),
        ],
        settings: [group('display', t('groupDisplay'), [
          h('div', { key: 'pill-toggle', className: 'fmg-setting' },
            h('div', { className: 'fmg-setting-main' },
              h('span', { className: 'fmg-setting-title' }, t('showPill')),
              h('p', { className: 'fmg-hint' }, t('showPillHint'))),
            h(Switch, { checked: draft.showProviderPill, label: t('showPill'), onChange: showProviderPill => set({ showProviderPill }) })),
        ]), group('paths', t('groupPaths'), [
          h('p', { key: 'i', className: 'fmg-intro' }, t('pathHint')),
          h('div', { key: 'f', className: 'fmg-fields' },
            Field({ id: 'fmg-out', label: t('outputDir'), children: h('input', { id: 'fmg-out', value: draft.output_dir, spellCheck: false, onChange: e => set({ output_dir: e.target.value }) }) }),
            Field({ id: 'fmg-cache', label: t('cacheDir'), children: h('input', { id: 'fmg-cache', value: draft.cache_dir, spellCheck: false, onChange: e => set({ cache_dir: e.target.value }) }) })),
        ]), group('retry', t('groupRetry'), [
          h('p', { key: 'i', className: 'fmg-intro' }, t('retryHint')),
          h('div', { key: 's', className: 'fmg-setting' },
            h('div', { className: 'fmg-setting-main' },
              h('span', { className: 'fmg-setting-title' }, t('retryEnabled')),
              h('p', { className: 'fmg-hint' }, t('retryEnabledHint'))),
            h(Switch, {
              checked: draft.retry_on_failure, label: t('retryEnabled'),
              onChange: retry_on_failure => set({ retry_on_failure }),
            })),
          h('div', { key: 'f', className: 'fmg-fields' },
            Field({ id: 'fmg-retry-count', label: t('retryCount'), wide: true, children: h(React.Fragment, null,
              h('input', {
                id: 'fmg-retry-count', className: 'fmg-count', type: 'number', min: 0, max: MAX_RETRY_COUNT, step: 1,
                inputMode: 'numeric', value: draft.retry_count, onChange: e => set({ retry_count: e.target.value }),
              }),
              h('p', { className: 'fmg-hint' }, t('retryCountHint'))) })),
        ]), group('generation', t('groupGeneration'), [
          h('p', { key: 'i', className: 'fmg-intro' }, t('complexityHint')),
          h('div', { key: 'f', className: 'fmg-fields' },
            Field({ id: 'fmg-complexity', label: t('complexity'), children: h('select', {
              id: 'fmg-complexity', value: draft.complexity || 'false',
              onChange: e => set({ complexity: e.target.value === 'false' ? false : e.target.value }),
            }, [['false', 'complexityOff'], ['low', 'complexityLow'], ['medium', 'complexityMedium'], ['high', 'complexityHigh']]
              .map(([value, label]) => h('option', { key: value, value }, t(label)))) })),
          h('div', { key: 'google-search', className: 'fmg-setting' },
            h('div', { className: 'fmg-setting-main' },
              h('span', { className: 'fmg-setting-title' }, t('googleSearch')),
              h('p', { className: 'fmg-hint' }, t('googleSearchHint'))),
            h(Switch, {
              checked: draft.google_search, label: t('googleSearch'),
              onChange: google_search => set({ google_search }),
            })),
        ]), group('transfer', t('groupTransfer'), [
          h('p', { key: 'i', className: 'fmg-intro' }, t('transferHint')),
          h('div', { key: 'exp', className: 'fmg-transfer-row' },
            h(Button, { size: 'sm', variant: 'outline', disabled: busy, onClick: () => void exportConfigCopy(false) }, t('exportSanitized')),
            h(Button, { size: 'sm', variant: 'ghost', disabled: busy, onClick: () => void exportConfigCopy(true) }, t('exportFull'))),
          h('div', { key: 'imp', className: 'fmg-fields' },
            Field({ id: 'fmg-import-mode', label: t('importModeLabel'), wide: true, children: h('select', {
              id: 'fmg-import-mode', value: importMode,
              onChange: e => {
                const nextMode = e.target.value === 'replace' ? 'replace' : 'merge';
                setImportMode(nextMode);
                if (pendingImport?.rawConfig) void previewImportConfig(pendingImport.rawConfig, nextMode);
              },
            }, [
              h('option', { key: 'merge', value: 'merge' }, t('importModeMerge')),
              h('option', { key: 'replace', value: 'replace' }, t('importModeReplace')),
            ]) }),
            h('div', { className: 'fmg-field fmg-wide' },
              h('label', { htmlFor: 'fmg-import-file' }, t('importTitle')),
              h('div', { className: 'fmg-transfer-row' },
                h('input', {
                  ref: importInputRef, id: 'fmg-import-file', type: 'file', accept: '.json,application/json',
                  disabled: busy, onChange: onPickImportFile,
                })))),
          pendingImport ? h('div', { key: 'prev', className: 'fmg-transfer-preview' },
            h('p', null, h('strong', null, t('importPreviewTitle').replace('{path}', pendingImport.target_path || view.path))),
            h('p', null, t('importPreviewStats')
              .replace('{added}', String(pendingImport.summary.added_providers.length))
              .replace('{updated}', String(pendingImport.summary.updated_providers.length))
              .replace('{preserved}', String(pendingImport.summary.preserved_providers.length))
              .replace('{workflows}', String(pendingImport.summary.added_workflows.length))),
            h('p', null, t('importPreviewActive')
              .replace('{def}', pendingImport.summary.default_provider || t('effectiveNone'))
              .replace('{active}', pendingImport.summary.active_providers.length
                ? pendingImport.summary.active_providers.join(', ')
                : t('effectiveNoActive'))),
            h('div', { className: 'fmg-transfer-row' },
              h(Button, { size: 'sm', variant: 'primary', disabled: busy, onClick: () => void applyPendingImport() }, t('importApply')),
              h(Button, { size: 'sm', variant: 'ghost', disabled: busy, onClick: () => { setPendingImport(null); if (importInputRef.current) importInputRef.current.value = ''; } }, t('importCancel')))) : null,
        ])],
      };
      const isEnvOverride = view.config_source === 'FMAGE_CONFIG';
      const sourceLabel = t(isEnvOverride ? 'effectiveSourceEnv' : 'effectiveSourceDefault');
      return h('section', { className: 'fmg', 'aria-labelledby': 'fmg-title' },
        // Title, single-line config + update bar, and tabs stay outside the scroll region.
        h('div', { className: 'fmg-top' },
          h('h3', { id: 'fmg-title' }, t('title')),
          h('div', { className: 'fmg-effective', 'data-config-source': view.config_source || 'host-default' },
            h('div', { className: 'fmg-effective-config' },
              isEnvOverride ? h('span', { className: 'fmg-badge fmg-badge-env', title: sourceLabel }, 'FMAGE_CONFIG') : null,
              h('span', { className: 'fmg-path', title: `${sourceLabel}: ${view.path}` }, view.path),
              h('button', { type: 'button', className: 'fmg-meta-btn', title: t('copyPath'), onClick: () => void copyActivePath() }, t('copyPathShort'))),
            h('span', { className: 'fmg-meta-sep', 'aria-hidden': true }),
            h(ReleaseNotice, { t })),
          view.exists ? null : h('p', { className: 'fmg-intro' }, t('noFile')),
          h('div', { className: 'fmg-tabs', role: 'tablist' }, tabs.map(([id, label]) => h('button', {
            key: id, type: 'button', role: 'tab', id: `fmg-tab-${id}`, 'aria-selected': tab === id, 'aria-controls': `fmg-panel-${id}`,
            className: 'fmg-tab', onClick: () => setTab(id),
          }, label)))),
        // Keyed by tab so a new panel starts at its own top instead of keeping
        // the previous tab's scroll offset.
        h('div', { key: tab, ref: panelRef, role: 'tabpanel', id: `fmg-panel-${tab}`, 'aria-labelledby': `fmg-tab-${tab}`, className: 'fmg-panel' }, panels[tab]),
        h('div', { className: 'fmg-bar' },
          // The add action belongs to the reserved button area, so nothing renders below it.
          tab === 'providers' ? h(Button, { size: 'sm', variant: 'outline', onClick: addProvider }, t('add')) : null,
          tab === 'workflows' ? h(Button, { size: 'sm', variant: 'outline', onClick: addWorkflow }, t('addWorkflow')) : null,
          h('span', { className: 'fmg-grow', role: 'status', 'aria-live': 'polite' },
            error ? h('span', { className: 'fmg-error' }, conflict ? t('conflict') : error, ' ') : dirty ? t('dirty') : notice ? h('span', { className: 'fmg-ok' }, notice) : null,
            conflict ? h(Button, { size: 'sm', variant: 'outline', disabled: busy, onClick: () => save(true) }, t('overwrite')) : null),
          h(Button, { size: 'sm', variant: 'ghost', disabled: busy, onClick: load }, dirty ? t('reset') : t('reload')),
          h(Button, { size: 'sm', variant: 'primary', disabled: busy || !dirty, onClick: () => save() }, busy ? t('saving') : t('save'))));
    }

    // ---- Sidebar annotation workbench -------------------------------------
    // The panel never touches draft attachments. It reads a composer
    // thumbnail's blob URL (or a local file), draws a layer, and writes the
    // result through the Host route; the only thing it adds to the draft is a
    // plain text path.
    const ANN_ROUTE = 'api/fmage.annotation';
    const ANN_KIND = 'fmage-annotation';
    const ANN_TAB_ID = 'dsh-fmage/annotation';
    const ANN_MODEL = /gpt[-_\s]+image[-_\s]+2\.[56](?:\.[0-9]+)*(?=$|[^a-z0-9.])/i;
    const ANN_MASK_MODEL = /^(?:gemini-)?nano-banana-3$/i;
    const ANN_COLORS = ['#e5484d', '#f5a524', '#12a594', '#4c78ff'];
    // Marks belong to one composer attachment, not to the picture: a draft is
    // keyed by the attachment's object URL (new for every upload) and kept in
    // memory only, so it survives closing the panel or switching thumbnails but
    // is dropped once the attachment leaves the composer (sent or removed).
    // Uploading the same image again therefore starts from a blank canvas.
    const annDrafts = new Map();
    // Earlier builds kept drafts in localStorage keyed by file name and size,
    // which brought old marks back on a new task. Clear those once.
    try {
      const legacy = [];
      for (let i = 0; i < window.localStorage.length; i += 1) {
        const key = window.localStorage.key(i);
        if (key && key.startsWith('dsh-fmage/annotation/')) legacy.push(key);
      }
      legacy.forEach(key => window.localStorage.removeItem(key));
    } catch { /* storage unavailable */ }
    // Saves the server is holding for an edit, per composer upload, plus the
    // last few whose upload has left the composer (normally: it was sent).
    // `release` drops a sent save once the same picture is uploaded again, so
    // a new task never inherits it. In memory only, like the drafts.
    const annSaved = new Map();
    const annRecent = [];
    const annListeners = new Set();
    const annNotify = () => { annListeners.forEach(listener => listener()); };
    // Live config broadcast across settings, provider pill, and sidebar workbench so
    // switching provider/model in the composer pill immediately updates the workbench
    // mode (e.g. showing 硬蒙版 for Nano Banana 3 without waiting for a window focus).
    const configListeners = new Set();
    const notifyConfigChanged = next => {
      configListeners.forEach(listener => { try { listener(next); } catch { /* ignore */ } });
    };
    let annText = key => key;
    // The user's last 分层/合成 choice, kept across panels and restarts.
    // Flatten until the user picks 分层; a model without the markup channel
    // shows 合成 but keeps the stored choice for when it is back.
    const ANN_MODE_KEY = 'dsh-fmage/annotation-mode';
    function storedAnnMode() {
      try {
        const value = window.localStorage.getItem(ANN_MODE_KEY);
        return value === 'markup' || value === 'mask' ? value : 'flatten';
      } catch {
        return 'flatten';
      }
    }
    function storeAnnMode(value) {
      try { window.localStorage.setItem(ANN_MODE_KEY, value); } catch { /* storage unavailable */ }
    }

    function isMarkupModel(model) { return ANN_MODEL.test(String(model || '')); }
    function isHardMaskModel(model) { return ANN_MASK_MODEL.test(String(model || '').trim()); }

    // Draft images keep their browser object URL, so the rail is the only place
    // the bytes are reachable before send. Read-only: no state is touched.
    function composerImages() {
      const card = document.querySelector('[data-composer-card]');
      if (!card) return [];
      return Array.from(card.querySelectorAll('img[src^="blob:"]')).map((img, index) => ({
        index, url: img.src, name: img.getAttribute('alt') || `image-${index + 1}`,
      }));
    }

    /** SHA-256 of the bytes behind a composer object URL, or null. */
    async function fileSha256(url) {
      try {
        if (!window.crypto || !window.crypto.subtle) return null;
        const bytes = await (await fetch(url)).arrayBuffer();
        const digest = await window.crypto.subtle.digest('SHA-256', bytes);
        return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
      } catch {
        return null;
      }
    }

    // 16x16 luma grid; must match scripts/image_fingerprint.py, which the
    // edit uses to recognize this picture in a resized or re-encoded copy.
    const ANN_GRID = 16;
    function annFingerprint(image) {
      try {
        const scale = Math.min(1, Math.sqrt(4e6 / (image.naturalWidth * image.naturalHeight)));
        const width = Math.max(ANN_GRID, Math.round(image.naturalWidth * scale));
        const height = Math.max(ANN_GRID, Math.round(image.naturalHeight * scale));
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext('2d', { willReadFrequently: true });
        context.drawImage(image, 0, 0, width, height);
        const data = context.getImageData(0, 0, width, height).data;
        const bounds = size => Array.from({ length: ANN_GRID }, (_, index) => {
          const start = Math.floor(index * size / ANN_GRID);
          const end = Math.max(start + 1, Math.floor((index + 1) * size / ANN_GRID));
          return [Math.min(start, size - 1), Math.min(end, size)];
        });
        const rows = bounds(height);
        const columns = bounds(width);
        const grid = [];
        for (const [top, bottom] of rows) {
          for (const [left, right] of columns) {
            let total = 0;
            for (let y = top; y < bottom; y += 1) {
              for (let x = left; x < right; x += 1) {
                const at = (y * width + x) * 4;
                const luma = (data[at] * 19595 + data[at + 1] * 38470 + data[at + 2] * 7471 + 0x8000) >> 16;
                total += Math.floor(luma * data[at + 3] / 255);
              }
            }
            grid.push(Math.round(total / ((bottom - top) * (right - left)) * 10) / 10);
          }
        }
        return grid;
      } catch {
        return null;
      }
    }

    function trackDepartedUploads(live) {
      let changed = false;
      for (const [url, saved] of annSaved) {
        if (live.has(url)) continue;
        annSaved.delete(url);
        annRecent.unshift({ ...saved, status: 'waiting' });
        changed = true;
      }
      annRecent.splice(5);
      if (changed) annNotify();
    }

    // The conversation keeps a normalized copy of each attached picture (at
    // most 2048x2048) and hands tools that copy. The composer still holds the
    // file the user picked, so its bytes go to the Host as soon as the picture
    // appears; edit_image recognizes the copy and sends this original instead.
    // Read-only toward the composer: attachments, their order and the draft
    // are never touched, and every failure is silent (the copy still goes).
    const ORIG_ROUTE = 'api/fmage.original';
    const ORIG_MAX_BYTES = 64 * 1024 * 1024;
    const origSeen = new Set();
    let origQueue = Promise.resolve();

    function hexDigest(buffer) {
      return Array.from(new Uint8Array(buffer), byte => byte.toString(16).padStart(2, '0')).join('');
    }

    async function collectOriginal(url) {
      if (!window.crypto || !window.crypto.subtle) return;
      const blob = await (await fetch(url)).blob();
      if (!blob.size || blob.size > ORIG_MAX_BYTES) return;
      const sha256 = hexDigest(await window.crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
      // A new upload must not inherit an unsent mask, even after a reload
      // when annRecent is empty. Never release the current upload's save.
      const keep = composerImages().map(item => item.url);
      if (keep.includes(url)) {
        const hits = annRecent.filter(item => item.status === 'waiting' && item.sha256 === sha256);
        try {
          const released = await request(ANN_ROUTE, { method: 'POST',
            body: JSON.stringify({ action: 'release', sha256, keep, masksOnly: !hits.length }) });
          if (released.released && hits.length) {
            hits.forEach(item => { item.status = 'released'; });
            annNotify();
          }
        } catch { /* allow the original upload even if cleanup fails */ }
      }
      const known = await fetch(`${ORIG_ROUTE}?sha256=${sha256}`, { cache: 'no-store' });
      if (known.ok) {
        const state = await known.json();
        if (state && (state.status === 'ready' || state.status === 'uploading')) return;
      }
      const image = await loadImageElement(url);
      const width = image.naturalWidth;
      const height = image.naturalHeight;
      const grid = annFingerprint(image);
      if (!width || !height || !grid) return;
      const query = new URLSearchParams({ sha256, width: String(width), height: String(height), fingerprint: grid.join(',') });
      await fetch(`${ORIG_ROUTE}?${query}`, {
        method: 'POST', cache: 'no-store', headers: { 'content-type': 'application/octet-stream' }, body: blob,
      });
    }

    /** Uploads each new composer picture once, one at a time. Returns the stop function. */
    function watchOriginals() {
      if (typeof MutationObserver !== 'function' || !document.body) return () => {};
      let frame = 0;
      const check = () => {
        frame = 0;
        if (!document.querySelector('[data-composer-card]')) return;
        const live = new Set(composerImages().map(item => item.url));
        trackDepartedUploads(live);
        for (const url of live) {
          if (origSeen.has(url)) continue;
          origSeen.add(url);
          origQueue = origQueue.then(() => collectOriginal(url)).catch(() => { /* the copy still goes */ });
        }
        for (const url of Array.from(origSeen)) if (!live.has(url)) origSeen.delete(url);
      };
      const schedule = () => { if (!frame) frame = window.requestAnimationFrame(check); };
      const observer = new MutationObserver(schedule);
      observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });
      window.addEventListener('focus', schedule);
      check();
      return () => {
        observer.disconnect();
        window.removeEventListener('focus', schedule);
        if (frame) window.cancelAnimationFrame(frame);
      };
    }

    // Flatten saves swap the composer image for the marked copy. Keyed by the
    // copy's object URL; holds what 恢复原图 needs. The host's plugin
    // removeAttachment only takes an id off the draft and leaves the browser
    // attachment alive, so the original can be put back until the send.
    const annReplaced = new Map();

    const annPause = ms => new Promise(resolve => { setTimeout(resolve, ms); });

    async function annWaitFor(check, timeout) {
      const end = Date.now() + timeout;
      for (;;) {
        const value = check();
        if (value) return value;
        if (Date.now() > end) return null;
        await annPause(16);
      }
    }

    /** Position of a composer image in the attachment rail, which lists every attachment in draft order. */
    function railSlot(url) {
      const card = document.querySelector('[data-composer-card]');
      if (!card) return null;
      const image = Array.from(card.querySelectorAll('img[src^="blob:"]')).find(item => item.src === url);
      const group = image ? image.closest('[role="group"]') : null;
      if (!group || !card.contains(group)) return null;
      const items = Array.from(group.children);
      const index = items.findIndex(item => item.contains(image));
      return index < 0 ? null : { index, count: items.length };
    }

    /** Reorder the draft with the plugin actions: keep the common prefix, append the rest. */
    function arrangeAttachments(actions, current, target) {
      let keep = 0;
      while (keep < current.length && keep < target.length && current[keep] === target[keep]) keep += 1;
      if (keep < current.length) actions.pruneAttachments(current.slice(0, keep));
      if (keep < target.length) actions.addAttachments(target.slice(keep));
    }

    /**
     * Hand a file to the composer the way a dropped file arrives, so it goes
     * through the host's own checks and upload. False when nothing took it.
     */
    function dropIntoComposer(file) {
      const card = document.querySelector('[data-composer-card]');
      if (!card || typeof DataTransfer !== 'function' || typeof DragEvent !== 'function') return false;
      try {
        const transfer = new DataTransfer();
        transfer.items.add(file);
        if (!Array.from(transfer.types).includes('Files')) return false;
        const event = new DragEvent('drop', { bubbles: true, cancelable: true, composed: true, dataTransfer: transfer });
        card.dispatchEvent(event);
        return event.defaultPrevented;
      } catch {
        return false;
      }
    }

    // The host admits at most 50 MiB per image; a larger copy would be refused.
    const COMPOSITE_MAX_BYTES = 50 * 1024 * 1024;
    // Chrome encodes WebP only up to this many pixels per side.
    const WEBP_MAX_SIDE = 16383;

    function canvasBlob(canvas, type, quality) {
      return new Promise(resolve => { canvas.toBlob(resolve, type, quality); });
    }

    /**
     * The source with the marks painted on, in the source's format where it
     * fits. A copy over the host's 50 MiB per-image limit is re-encoded as
     * WebP at quality 100; one still too large is scaled down, keeping its
     * aspect ratio, until it fits.
     */
    async function compositeFile(source, shapes) {
      const original = await (await fetch(source.url)).blob();
      const image = await loadImageElement(source.url);
      const layer = document.createElement('canvas');
      layer.width = source.width;
      layer.height = source.height;
      drawShapes(layer.getContext('2d'), shapes);
      const canvas = document.createElement('canvas');
      canvas.width = source.width;
      canvas.height = source.height;
      const context = canvas.getContext('2d');
      context.drawImage(image, 0, 0, source.width, source.height);
      context.drawImage(layer, 0, 0);
      const stem = String(source.name || '').replace(/\.[^./\\]+$/, '') || 'image';
      const fileOf = (blob, extension) => new File([blob], `${stem}-annotated.${extension}`, { type: blob.type, lastModified: Date.now() });
      const jpeg = original.type === 'image/jpeg';
      const native = await canvasBlob(canvas, jpeg ? 'image/jpeg' : 'image/png', jpeg ? 0.95 : undefined);
      if (native && native.size <= COMPOSITE_MAX_BYTES) return fileOf(native, jpeg ? 'jpg' : 'png');
      // A browser that cannot encode WebP at this size hands back PNG instead,
      // so only a blob that really is WebP counts.
      const webpOf = async target => {
        const blob = await canvasBlob(target, 'image/webp', 1);
        return blob && blob.type === 'image/webp' ? blob : null;
      };
      let blob = Math.max(canvas.width, canvas.height) <= WEBP_MAX_SIDE ? await webpOf(canvas) : null;
      if (blob && blob.size <= COMPOSITE_MAX_BYTES) return fileOf(blob, 'webp');
      let scale = Math.min(1, WEBP_MAX_SIDE / Math.max(canvas.width, canvas.height));
      // The first try sizes from the WebP just measured, or else only from the
      // side cap; a PNG's size says little about how large the WebP will be.
      let measured = blob ? blob.size : 0;
      for (let attempt = 0; attempt < 8; attempt += 1) {
        // Bytes grow roughly with area, so shrink each side by the square
        // root of the overshoot, with a margin so the next try usually fits.
        if (measured > COMPOSITE_MAX_BYTES) scale *= Math.sqrt(COMPOSITE_MAX_BYTES / measured) * 0.95;
        else if (attempt > 0) scale *= 0.85;
        const width = Math.max(1, Math.round(canvas.width * scale));
        const height = Math.max(1, Math.round(canvas.height * scale));
        const smaller = document.createElement('canvas');
        smaller.width = width;
        smaller.height = height;
        const small = smaller.getContext('2d');
        small.imageSmoothingEnabled = true;
        small.imageSmoothingQuality = 'high';
        small.drawImage(canvas, 0, 0, width, height);
        blob = await webpOf(smaller);
        if (blob && blob.size <= COMPOSITE_MAX_BYTES) return fileOf(blob, 'webp');
        measured = blob ? blob.size : 0;
      }
      throw new Error('composite encode failed');
    }

    function loadImageElement(url) {
      return new Promise((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve(image);
        image.onerror = () => reject(new Error('image decode failed'));
        image.src = url;
      });
    }

    function blobToDataUrl(blob) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error || new Error('read failed'));
        reader.readAsDataURL(blob);
      });
    }

    function pngBlobOf(canvas) {
      return new Promise(resolve => { canvas.toBlob(blob => resolve(blob), 'image/png'); });
    }

    function readAnnotation(url) {
      return annDrafts.get(url) || null;
    }

    function writeAnnotation(url, value) {
      if ((value.shapes && value.shapes.length) || (value.maskShapes && value.maskShapes.length) || (value.comments && value.comments.length)) {
        annDrafts.set(url, value);
      } else {
        annDrafts.delete(url);
      }
    }

    /** Forget drafts whose attachment is no longer in the composer. */
    function pruneAnnotations(live) {
      for (const url of Array.from(annDrafts.keys())) if (!live.has(url)) annDrafts.delete(url);
    }

    function arrowHead(from, to, size) {
      const angle = Math.atan2(to.y - from.y, to.x - from.x);
      const spread = 0.42;
      return [
        `${to.x},${to.y}`,
        `${to.x - size * Math.cos(angle - spread)},${to.y - size * Math.sin(angle - spread)}`,
        `${to.x - size * Math.cos(angle + spread)},${to.y - size * Math.sin(angle + spread)}`,
      ].join(' ');
    }

    // Shapes live in source pixels so the exported layer matches the image
    // exactly. Text boxes are measured with a canvas so CJK and Latin glyphs
    // get real widths, and the same numbers drive the SVG, the export and the
    // selection box.
    const ANN_LINE = 1.25;
    // Baseline within a 1.25em line, matching where a textarea draws it.
    const ANN_ASCENT = 1.0;
    const ANN_FONT = '"PingFang SC","Microsoft YaHei","Segoe UI",sans-serif';
    let annMeasure;
    function measureLines(text, size) {
      if (annMeasure === undefined) {
        try {
          const canvas = document.createElement('canvas');
          annMeasure = canvas && typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
        } catch { annMeasure = null; }
      }
      const lines = String(text || '').split('\n');
      let width = 0;
      lines.forEach(line => {
        let w = line.length * size * 0.6;
        if (annMeasure) {
          annMeasure.font = `${size}px ${ANN_FONT}`;
          w = annMeasure.measureText(line).width;
        }
        width = Math.max(width, w);
      });
      return { lines, width: Math.max(size * 0.5, width), height: lines.length * size * ANN_LINE };
    }

    function textBox(shape) {
      const measured = measureLines(shape.text, shape.size);
      return { x: shape.x, y: shape.y, width: measured.width, height: measured.height, lines: measured.lines };
    }

    function boxOf(shape) {
      return {
        x: Math.min(shape.x1, shape.x2), y: Math.min(shape.y1, shape.y2),
        width: Math.abs(shape.x2 - shape.x1), height: Math.abs(shape.y2 - shape.y1),
      };
    }

    const polyPoints = points => (points || []).map(point => `${point.x},${point.y}`).join(' ');

    function renderShape(shape) {
      const stroke = {
        stroke: shape.color, strokeWidth: shape.width, fill: 'none', strokeLinecap: 'round', strokeLinejoin: 'round',
      };
      if (shape.type === 'arrow') {
        return h('g', { key: shape.id },
          h('line', { ...stroke, x1: shape.x1, y1: shape.y1, x2: shape.x2, y2: shape.y2 }),
          h('polygon', {
            fill: shape.color, stroke: shape.color, strokeWidth: shape.width * 0.5, strokeLinejoin: 'round',
            points: arrowHead({ x: shape.x1, y: shape.y1 }, { x: shape.x2, y: shape.y2 }, shape.width * 3.2),
          }));
      }
      if (shape.type === 'rect') return h('rect', { key: shape.id, ...stroke, ...boxOf(shape) });
      if (shape.type === 'ellipse') {
        const box = boxOf(shape);
        return h('ellipse', {
          key: shape.id, ...stroke,
          cx: box.x + box.width / 2, cy: box.y + box.height / 2, rx: box.width / 2, ry: box.height / 2,
        });
      }
      if (shape.type === 'pen') return h('polyline', { key: shape.id, ...stroke, points: polyPoints(shape.points) });
      if (shape.type === 'text') {
        const box = textBox(shape);
        const cx = box.x + box.width / 2;
        const cy = box.y + box.height / 2;
        return h('text', {
          key: shape.id, fill: shape.color, fontSize: shape.size, fontFamily: ANN_FONT, xmlSpace: 'preserve',
          transform: shape.rotation ? `rotate(${shape.rotation} ${cx} ${cy})` : undefined,
        }, box.lines.map((line, index) => h('tspan', {
          key: index, x: shape.x, y: shape.y + shape.size * (ANN_ASCENT + index * ANN_LINE),
        }, line || ' ')));
      }
      return null;
    }

    /** Render a mask selection shape onto the translucent mask overlay or outline layer. */
    function renderMaskShape(shape, kind, outlineWidth) {
      const fillOnly = kind === 'fill';
      const fillColor = '#ff4d6d';
      if (shape.type === 'mask-brush') {
        const pts = polyPoints(shape.points && shape.points.length === 1
          ? [shape.points[0], { x: shape.points[0].x + 0.01, y: shape.points[0].y }]
          : shape.points);
        if (!fillOnly) return null;
        return h('polyline', {
          key: shape.id, points: pts, fill: 'none', stroke: fillColor,
          strokeWidth: shape.width, strokeLinecap: 'round', strokeLinejoin: 'round',
        });
      }
      if (shape.type === 'mask-lasso') {
        const pts = polyPoints(shape.points);
        if (fillOnly) return h('polygon', { key: shape.id, points: pts, fill: fillColor, stroke: 'none' });
        return h('g', { key: `${shape.id}-outline` },
          h('polygon', { points: pts, fill: 'none', stroke: 'rgba(0,0,0,.65)', strokeWidth: outlineWidth, strokeLinejoin: 'round' }),
          h('polygon', {
            className: 'fmg-ann-mask-ants', points: pts, fill: 'none', stroke: '#fff',
            strokeWidth: outlineWidth, strokeDasharray: `${outlineWidth * 4} ${outlineWidth * 4}`, strokeLinejoin: 'round',
          }));
      }
      if (shape.type === 'mask-rect') {
        const box = boxOf(shape);
        if (fillOnly) return h('rect', { key: shape.id, ...box, fill: fillColor, stroke: 'none' });
        return h('g', { key: `${shape.id}-outline` },
          h('rect', { ...box, fill: 'none', stroke: 'rgba(0,0,0,.65)', strokeWidth: outlineWidth }),
          h('rect', {
            className: 'fmg-ann-mask-ants', ...box, fill: 'none', stroke: '#fff',
            strokeWidth: outlineWidth, strokeDasharray: `${outlineWidth * 4} ${outlineWidth * 4}`,
          }));
      }
      if (shape.type === 'mask-ellipse') {
        const box = boxOf(shape);
        const geom = { cx: box.x + box.width / 2, cy: box.y + box.height / 2, rx: box.width / 2, ry: box.height / 2 };
        if (fillOnly) return h('ellipse', { key: shape.id, ...geom, fill: fillColor, stroke: 'none' });
        return h('g', { key: `${shape.id}-outline` },
          h('ellipse', { ...geom, fill: 'none', stroke: 'rgba(0,0,0,.65)', strokeWidth: outlineWidth }),
          h('ellipse', {
            className: 'fmg-ann-mask-ants', ...geom, fill: 'none', stroke: '#fff',
            strokeWidth: outlineWidth, strokeDasharray: `${outlineWidth * 4} ${outlineWidth * 4}`,
          }));
      }
      return null;
    }

    function drawShape(ctx, shape) {
      ctx.save();
      ctx.strokeStyle = shape.color;
      ctx.fillStyle = shape.color;
      ctx.lineWidth = shape.width;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      if (shape.type === 'arrow') {
        const head = shape.width * 3.2;
        const angle = Math.atan2(shape.y2 - shape.y1, shape.x2 - shape.x1);
        ctx.beginPath();
        ctx.moveTo(shape.x1, shape.y1);
        ctx.lineTo(shape.x2, shape.y2);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(shape.x2, shape.y2);
        ctx.lineTo(shape.x2 - head * Math.cos(angle - 0.42), shape.y2 - head * Math.sin(angle - 0.42));
        ctx.lineTo(shape.x2 - head * Math.cos(angle + 0.42), shape.y2 - head * Math.sin(angle + 0.42));
        ctx.closePath();
        ctx.lineWidth = shape.width * 0.5;
        ctx.fill();
        ctx.stroke();
      } else if (shape.type === 'rect' || shape.type === 'ellipse') {
        const box = boxOf(shape);
        ctx.beginPath();
        if (shape.type === 'rect') ctx.rect(box.x, box.y, box.width, box.height);
        else ctx.ellipse(box.x + box.width / 2, box.y + box.height / 2, box.width / 2, box.height / 2, 0, 0, Math.PI * 2);
        ctx.stroke();
      } else if (shape.type === 'pen') {
        ctx.beginPath();
        const points = shape.points || [];
        points.forEach((point, index) => {
          if (index === 0) ctx.moveTo(point.x, point.y);
          else ctx.lineTo(point.x, point.y);
        });
        if (points.length === 1) ctx.lineTo(points[0].x + 0.01, points[0].y);
        ctx.stroke();
      } else if (shape.type === 'text') {
        const box = textBox(shape);
        const cx = box.x + box.width / 2;
        const cy = box.y + box.height / 2;
        ctx.translate(cx, cy);
        ctx.rotate(((shape.rotation || 0) * Math.PI) / 180);
        ctx.translate(-cx, -cy);
        ctx.font = `${shape.size}px ${ANN_FONT}`;
        ctx.textBaseline = 'alphabetic';
        box.lines.forEach((line, index) => {
          ctx.fillText(line, shape.x, shape.y + shape.size * (ANN_ASCENT + index * ANN_LINE));
        });
      }
      ctx.restore();
    }

    function drawMaskShape(ctx, shape) {
      ctx.save();
      if (shape.type === 'mask-erase') {
        ctx.globalCompositeOperation = 'destination-out';
        ctx.strokeStyle = '#000';
        ctx.lineWidth = shape.width;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.beginPath();
        (shape.points || []).forEach((point, index) => {
          if (index === 0) ctx.moveTo(point.x, point.y);
          else ctx.lineTo(point.x, point.y);
        });
        if ((shape.points || []).length === 1) ctx.lineTo(shape.points[0].x + 0.01, shape.points[0].y);
        ctx.stroke();
        ctx.restore();
        return;
      }
      ctx.strokeStyle = '#fff';
      ctx.fillStyle = '#fff';
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      if (shape.type === 'mask-brush') {
        ctx.lineWidth = shape.width;
        ctx.beginPath();
        const points = shape.points || [];
        points.forEach((point, index) => {
          if (index === 0) ctx.moveTo(point.x, point.y);
          else ctx.lineTo(point.x, point.y);
        });
        if (points.length === 1) ctx.lineTo(points[0].x + 0.01, points[0].y);
        ctx.stroke();
      } else if (shape.type === 'mask-lasso') {
        const points = shape.points || [];
        if (points.length >= 3) {
          ctx.beginPath();
          points.forEach((point, index) => {
            if (index === 0) ctx.moveTo(point.x, point.y);
            else ctx.lineTo(point.x, point.y);
          });
          ctx.closePath();
          ctx.fill();
        }
      } else if (shape.type === 'mask-rect') {
        const box = boxOf(shape);
        ctx.fillRect(box.x, box.y, box.width, box.height);
      } else if (shape.type === 'mask-ellipse') {
        const box = boxOf(shape);
        ctx.beginPath();
        ctx.ellipse(box.x + box.width / 2, box.y + box.height / 2, box.width / 2, box.height / 2, 0, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    /** Paint annotation shapes in order; an eraser stroke removes only what was drawn before it. */
    function drawShapes(ctx, shapes) {
      shapes.forEach(shape => {
        if (shape.type !== 'erase') { drawShape(ctx, shape); return; }
        ctx.save();
        ctx.globalCompositeOperation = 'destination-out';
        ctx.strokeStyle = '#000';
        ctx.lineWidth = shape.width;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.beginPath();
        shape.points.forEach((point, index) => {
          if (index === 0) ctx.moveTo(point.x, point.y);
          else ctx.lineTo(point.x, point.y);
        });
        if (shape.points.length === 1) ctx.lineTo(shape.points[0].x + 0.01, shape.points[0].y);
        ctx.stroke();
        ctx.restore();
      });
    }

    /** Export dedicated mask shapes as a strict monochrome PNG hard mask (white = edit, black = keep). */
    function buildBinaryMaskCanvas(width, height, maskShapes) {
      const alphaCanvas = document.createElement('canvas');
      alphaCanvas.width = width;
      alphaCanvas.height = height;
      const alphaCtx = alphaCanvas.getContext('2d', { willReadFrequently: true });
      (maskShapes || []).forEach(shape => drawMaskShape(alphaCtx, shape));
      const src = alphaCtx.getImageData(0, 0, width, height).data;

      const maskCanvas = document.createElement('canvas');
      maskCanvas.width = width;
      maskCanvas.height = height;
      const maskCtx = maskCanvas.getContext('2d');
      const out = maskCtx.createImageData(width, height);
      const dst = out.data;
      let hasEditable = false;
      for (let i = 0; i < src.length; i += 4) {
        const white = src[i + 3] > 0;
        if (white) hasEditable = true;
        const value = white ? 255 : 0;
        dst[i] = value;
        dst[i + 1] = value;
        dst[i + 2] = value;
        dst[i + 3] = 255;
      }
      maskCtx.putImageData(out, 0, 0);
      return { canvas: maskCanvas, hasEditable };
    }

    // Glyphs are Lucide icons (ISC licence, lucide.dev) on their 24px grid with
    // a refined 1.75px round stroke so icons read cleanly beside 12.5px pill labels.
    function annGlyph(paths, size, weight) {
      return h('svg', {
        width: size || 15, height: size || 15, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: weight || 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
      }, (Array.isArray(paths) ? paths : [paths]).map((d, index) => h('path', { key: index, d })));
    }

    const ANN_ICONS = {
      // pencil-line
      annotate: ['M12 20h9', 'M16.376 3.622a1 1 0 0 1 3.002 3.002L7.368 18.635a2 2 0 0 1-.855.506l-2.872.838a.5.5 0 0 1-.62-.62l.838-2.872a2 2 0 0 1 .506-.854z', 'm15 5 3 3'],
      // message-square-plus
      comment: ['M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z', 'M12 7v6', 'M9 10h6'],
      // layers
      layers: ['M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83z', 'M2 12a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 12', 'M2 17a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 17'],
      // lasso / marquee selection
      mask: ['M4 7V5a1 1 0 0 1 1-1h2', 'M17 4h2a1 1 0 0 1 1 1v2', 'M20 17v2a1 1 0 0 1-1 1h-2', 'M7 20H5a1 1 0 0 1-1-1v-2', 'M9 4h6', 'M9 20h6', 'M4 9v6', 'M20 9v6', 'M9 9h6v6H9z'],
      // paintbrush (mask brush)
      brush: ['m9.06 11.9 8.07-8.06a2.85 2.85 0 1 1 4.03 4.03l-8.06 8.08', 'M7.07 14.94c-1.66 0-3 1.35-3 3.02 0 1.33-2.5 1.52-2 2.02 1.08 1.1 2.49 2.02 4 2.02 2.2 0 4-1.8 4-4.04a3.01 3.01 0 0 0-3-3.02z'],
      // lasso
      lasso: ['M7 22a5 5 0 0 1-2-4', 'M3.3 14A6.8 6.8 0 0 1 2 10c0-4.4 4.5-8 10-8s10 3.6 10 8-4.5 8-10 8a12 12 0 0 1-5-1', 'M5 18a2 2 0 1 0 0-4 2 2 0 0 0 0 4z'],
      // dashed rect (mask rect)
      maskRect: ['M5 3a2 2 0 0 0-2 2', 'M19 3a2 2 0 0 1 2 2', 'M21 19a2 2 0 0 1-2 2', 'M5 21a2 2 0 0 1-2-2', 'M9 3h1', 'M9 21h1', 'M14 3h1', 'M14 21h1', 'M3 9v1', 'M21 9v1', 'M3 14v1', 'M21 14v1'],
      // dashed ellipse (mask ellipse)
      maskEllipse: ['M10.1 2.18a9.93 9.93 0 0 1 3.8 0', 'M17.6 3.71a9.95 9.95 0 0 1 2.69 2.7', 'M21.82 10.1a9.93 9.93 0 0 1 0 3.8', 'M20.29 17.6a9.95 9.95 0 0 1-2.7 2.69', 'M13.9 21.82a9.94 9.94 0 0 1-3.8 0', 'M6.4 20.29a9.95 9.95 0 0 1-2.69-2.7', 'M2.18 13.9a9.93 9.93 0 0 1 0-3.8', 'M3.71 6.4a9.95 9.95 0 0 1 2.7-2.69'],
      // check
      save: ['M20 6 9 17l-5-5'],
      // mouse-pointer-2
      select: ['M4.037 4.688a.495.495 0 0 1 .651-.651l16 6.5a.5.5 0 0 1-.063.947l-6.124 1.58a2 2 0 0 0-1.438 1.435l-1.579 6.126a.5.5 0 0 1-.947.063z'],
      // arrow-up-right
      arrow: ['M7 7h10v10', 'M7 17 17 7'],
      // pencil
      pen: ['M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z', 'm15 5 4 4'],
      // square
      rect: ['M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z'],
      // circle
      ellipse: ['M12 2a10 10 0 1 0 0 20a10 10 0 1 0 0-20z'],
      // type
      text: ['M4 7V4h16v3', 'M9 20h6', 'M12 4v16'],
      // eraser
      eraser: ['m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21', 'M22 21H7', 'm5 11 9 9'],
      // undo-2 / redo-2
      undo: ['M9 14 4 9l5-5', 'M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11'],
      redo: ['m15 14 5-5-5-5', 'M20 9H9.5A5.5 5.5 0 0 0 4 14.5A5.5 5.5 0 0 0 9.5 20H13'],
      // trash-2
      trash: ['M3 6h18', 'M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6', 'M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2', 'M10 11v6', 'M14 11v6'],
      check: ['M20 6 9 17l-5-5'],
      // x
      close: ['M18 6 6 18', 'm6 6 12 12'],
      // arrow-up
      send: ['m5 12 7-7 7 7', 'M12 19V5'],
      // rotate-cw
      rotate: ['M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8', 'M21 3v5h-5'],
      // move-diagonal-2
      resize: ['M19 13v6h-6', 'M5 11V5h6', 'm5 5 14 14'],
      // move
      move: ['M12 2v20', 'm15 19-3 3-3-3', 'm19 9 3 3-3 3', 'M2 12h20', 'm5 9-3 3 3 3', 'm9 5 3-3 3 3'],
      // minus / plus
      minus: ['M5 12h14'],
      plus: ['M5 12h14', 'M12 5v14'],
    };

    const ANN_DRAW_TOOLS = [
      ['select', 'annToolSelect'], ['pen', 'annToolPen'], ['arrow', 'annToolArrow'],
      ['rect', 'annToolRect'], ['ellipse', 'annToolEllipse'], ['text', 'annToolText'],
    ];
    const ANN_MASK_TOOLS = [
      ['mask-brush', 'annMaskToolBrush', 'brush'],
      ['mask-lasso', 'annMaskToolLasso', 'lasso'],
      ['mask-rect', 'annMaskToolRect', 'maskRect'],
      ['mask-ellipse', 'annMaskToolEllipse', 'maskEllipse'],
    ];
    // Tools whose size is the stroke slider; only these show it.
    const ANN_STROKE_TOOLS = ['pen', 'arrow', 'rect', 'ellipse', 'eraser'];
    const ANN_MASK_STROKE_TOOLS = ['mask-brush', 'mask-erase'];
    // Tools that show the brush circle instead of a cursor.
    const ANN_PIP_TOOLS = ['pen', 'arrow', 'eraser'];
    const ANN_MASK_PIP_TOOLS = ['mask-brush', 'mask-erase'];
    const ANN_STROKE_MIN = 2;
    const ANN_STROKE_MAX = 40;
    const ANN_MASK_STROKE_MIN = 8;
    const ANN_MASK_STROKE_MAX = 96;
    const ANN_ZOOM_MIN = 0.25;
    const ANN_ZOOM_MAX = 8;
    const ANN_PAD = { top: 64, right: 20, bottom: 56, left: 20 };
    const annId = () => `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

    // Codex-style workbench. Top-level bar separates 标注 / 蒙版 (NB3) / 添加评论 / 分层·合成 / 保存;
    // drawing and mask submenus each have their own focused tools plus Cancel (×) and Done (✓).
    // `initialSource`/`initialMenu` exist for the render test; the slot never passes them.
    function AnnotationPanel({ inputActions, useInput, initialSource, initialMenu }) {
      const t = annText;
      // Draft attachment ids in order; the swap needs them to put the marked
      // copy where the original was.
      const attachmentIds = typeof useInput === 'function' ? useInput(state => state.attachmentIds) : null;
      const idsRef = useRef(null);
      idsRef.current = Array.isArray(attachmentIds) ? attachmentIds : null;
      const swapping = useRef(false);
      const [source, setSource] = useState(initialSource || null);
      const [shapes, setShapes] = useState([]);
      const [maskShapes, setMaskShapes] = useState([]);
      const [comments, setComments] = useState([]);
      const [past, setPast] = useState([]);
      const [future, setFuture] = useState([]);
      const [menu, setMenu] = useState(
        initialMenu === 'draw' || initialMenu === 'mask' || initialMenu === 'comment' ? initialMenu : 'main',
      );
      const [tool, setTool] = useState('pen');
      const [maskTool, setMaskTool] = useState('mask-brush');
      const [color, setColor] = useState(ANN_COLORS[0]);
      const [palette, setPalette] = useState(false);
      const [stroke, setStroke] = useState(6);
      const [maskStroke, setMaskStroke] = useState(28);
      const [sliding, setSliding] = useState(false);
      const [preferredMode, setPreferredMode] = useState(storedAnnMode);
      const [layerChannel, setLayerChannel] = useState(null);
      const [maskCapable, setMaskCapable] = useState(false);
      const [activeModelName, setActiveModelName] = useState('');
      const [seedream, setSeedream] = useState(false);
      // Annotation mode (for 标注): markup when GPT Image 2.5/2.6, else flatten.
      const capable = layerChannel === 'markup';
      const hasMask = maskShapes.some(shape => shape.type !== 'mask-erase');
      const annotationMode = capable && preferredMode === 'markup' ? 'markup' : 'flatten';
      const mode = maskCapable && (menu === 'mask' || hasMask) ? 'mask' : annotationMode;
      const [busy, setBusy] = useState(false);
      const [toast, setToast] = useState(null);
      const [view, setView] = useState({ zoom: 1, x: 0, y: 0 });
      const [stageSize, setStageSize] = useState({ width: 0, height: 0 });
      const [editing, setEditing] = useState(null);
      const [textEdit, setTextEdit] = useState(null);
      const [selected, setSelected] = useState(null);
      const [hover, setHover] = useState(null);
      const [spaceHeld, setSpaceHeld] = useState(false);
      const [panning, setPanning] = useState(false);
      const [drafts, setDrafts] = useState([]);
      // Which attachment the current shapes belong to; writes wait until the
      // restore for a newly opened attachment has landed.
      const [owner, setOwner] = useState(null);
      const [dragging, setDragging] = useState(false);
      const [, setSavedTick] = useState(0);
      const rootRef = useRef(null);
      const stageRef = useRef(null);
      const sliderRef = useRef(null);
      const dragRef = useRef(null);
      const wheelRef = useRef(null);
      const textLive = useRef(null);
      const commentLive = useRef(null);
      const subSnapshotRef = useRef(null);
      textLive.current = textEdit;
      commentLive.current = editing;

      const notify = (text, error) => setToast(text ? { text, error: Boolean(error), at: Date.now() } : null);

      useEffect(() => {
        const listener = () => setSavedTick(tick => tick + 1);
        annListeners.add(listener);
        return () => { annListeners.delete(listener); };
      }, []);

      // With the composer empty, follow the last save until a request uses it.
      const recent = annRecent[0] || null;
      const recentStatus = recent ? recent.status : null;
      useEffect(() => {
        if (source || !recent || recent.status !== 'waiting') return undefined;
        let alive = true;
        let timer = 0;
        const settle = (status, consumedAt) => {
          recent.status = status;
          if (consumedAt) recent.consumedAt = consumedAt;
          annNotify();
        };
        const poll = async () => {
          if (Date.now() - recent.savedAt > 24 * 60 * 60 * 1000) { settle('expired'); return; }
          try {
            const meta = await request(`${ANN_ROUTE}?id=${encodeURIComponent(recent.id)}`);
            if (!alive) return;
            if (meta && meta.consumedAt) { settle('sent', meta.consumedAt); return; }
          } catch (failure) {
            if (!alive) return;
            if (failure && failure.status === 404) { settle('expired'); return; }
          }
          if (alive && recent.status === 'waiting') timer = setTimeout(poll, 3000);
        };
        timer = setTimeout(poll, 0);
        return () => { alive = false; clearTimeout(timer); };
      }, [source, recent, recentStatus]);

      useEffect(() => {
        if (!toast) return undefined;
        const timer = setTimeout(() => setToast(null), toast.error ? 6000 : 3200);
        return () => clearTimeout(timer);
      }, [toast]);

      useEffect(() => {
        let alive = true;
        const applyConfig = config => {
          if (!alive || !config) return;
          const providers = Array.isArray(config.providers) ? config.providers : [];
          const active = providers.find(item => item.name === config.default_provider && item.enabled)
            || providers.find(item => item.enabled) || null;
          const activeModels = active ? providerModelsOf(active).filter(m => m.enabled !== false) : [];
          const activeModel = activeModels.find(m => m.model === (config.default_model || config.default_provider_model))
            || activeModels[0]
            || (active ? { transport: active.transport, model: active.model } : null);
          const channel = !activeModel ? null
            : activeModel.transport === 'openai-images' && isMarkupModel(activeModel.model) ? 'markup'
              : null;
          const canMask = Boolean(activeModel
            && activeModel.transport === 'gemini-generate-content'
            && isHardMaskModel(activeModel.model));
          setLayerChannel(channel);
          setMaskCapable(canMask);
          setActiveModelName(String(activeModel?.model || ''));
          setSeedream(isSeedreamTransport(activeModel?.transport));
        };
        const sync = () => {
          request(ROUTE).then(applyConfig).catch(() => { /* config unavailable: keep the current mode */ });
        };
        sync();
        configListeners.add(applyConfig);
        window.addEventListener('focus', sync);
        const onVisibility = () => { if (document.visibilityState === 'visible') sync(); };
        document.addEventListener('visibilitychange', onVisibility);
        return () => {
          alive = false;
          configListeners.delete(applyConfig);
          window.removeEventListener('focus', sync);
          document.removeEventListener('visibilitychange', onVisibility);
        };
      }, []);

      // If the user switches away from Nano Banana 3 while inside the mask submenu, exit back to main.
      useEffect(() => {
        if (!maskCapable && menu === 'mask') setMenu('main');
      }, [maskCapable, menu]);

      // Stage size drives the fit scale.
      useEffect(() => {
        const element = stageRef.current;
        if (!element) return undefined;
        const measure = () => setStageSize({ width: element.clientWidth, height: element.clientHeight });
        measure();
        if (typeof ResizeObserver !== 'function') {
          window.addEventListener('resize', measure);
          return () => window.removeEventListener('resize', measure);
        }
        const observer = new ResizeObserver(measure);
        observer.observe(element);
        return () => observer.disconnect();
      }, [source]);

      // React's wheel listener is passive, so preventDefault there is ignored
      // and the pane would scroll. Bind natively and read the latest handler.
      useEffect(() => {
        const element = stageRef.current;
        if (!element) return undefined;
        const onWheel = event => {
          event.preventDefault();
          if (wheelRef.current) wheelRef.current(event);
        };
        element.addEventListener('wheel', onWheel, { passive: false });
        return () => element.removeEventListener('wheel', onWheel);
      }, [source]);

      useEffect(() => {
        const reset = () => { setSpaceHeld(false); };
        window.addEventListener('blur', reset);
        return () => window.removeEventListener('blur', reset);
      }, []);

      useEffect(() => {
        if (!source) return;
        const stored = readAnnotation(source.url);
        setShapes(stored ? (stored.shapes || []) : []);
        setMaskShapes(stored ? (stored.maskShapes || []) : []);
        setComments(stored ? (stored.comments || []) : []);
        setOwner(source.url);
        setPast([]);
        setFuture([]);
        setEditing(null);
        setTextEdit(null);
        setSelected(null);
        setView({ zoom: 1, x: 0, y: 0 });
      }, [source]);

      useEffect(() => {
        if (!source || owner !== source.url) return;
        writeAnnotation(source.url, { shapes, maskShapes, comments });
      }, [source, owner, shapes, maskShapes, comments]);


      const openSource = async candidate => {
        try {
          const image = await loadImageElement(candidate.url);
          setSource({
            url: candidate.url,
            name: candidate.name,
            draftIndex: candidate.draftIndex ?? null,
            width: image.naturalWidth,
            height: image.naturalHeight,
          });
          setMenu('main');
        } catch {
          notify(t('annLoadFailed'), true);
        }
      };

      // Follow the composer. With nothing open, the first attachment opens by
      // itself; once the open attachment is sent or removed, its draft goes
      // and the panel moves on, so a later upload of the same picture starts
      // blank.
      const opening = useRef(null);
      useEffect(() => {
        let frame = 0;
        const check = () => {
          frame = 0;
          // A swap in progress moves attachments on purpose; it opens the result itself.
          if (swapping.current) return;
          // No composer on screen (another view): nothing to compare against.
          if (!document.querySelector('[data-composer-card]')) return;
          const found = composerImages();
          const live = new Set(found.map(item => item.url));
          pruneAnnotations(live);
          for (const url of Array.from(annReplaced.keys())) if (!live.has(url)) annReplaced.delete(url);
          if (source && live.has(source.url)) return;
          if (source) { setSource(null); setOwner(null); }
          setDrafts(found);
          if (found.length && opening.current !== found[0].url) {
            opening.current = found[0].url;
            void openSource({ ...found[0], draftIndex: 0 }).finally(() => { opening.current = null; });
          }
        };
        const schedule = () => { if (!frame) frame = window.requestAnimationFrame(check); };
        const observer = new MutationObserver(schedule);
        observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });
        window.addEventListener('focus', schedule);
        check();
        return () => {
          observer.disconnect();
          window.removeEventListener('focus', schedule);
          if (frame) window.cancelAnimationFrame(frame);
        };
      }, [source]);

      // ---- layout ---------------------------------------------------------
      const availWidth = Math.max(1, stageSize.width - ANN_PAD.left - ANN_PAD.right);
      const availHeight = Math.max(1, stageSize.height - ANN_PAD.top - ANN_PAD.bottom);
      const fit = source && stageSize.width
        ? Math.min(1, availWidth / source.width, availHeight / source.height)
        : 1;
      const layoutFor = state => {
        const scale = fit * state.zoom;
        const width = source.width * scale;
        const height = source.height * scale;
        return {
          scale, width, height,
          left: ANN_PAD.left + (availWidth - width) / 2 + state.x,
          top: ANN_PAD.top + (availHeight - height) / 2 + state.y,
        };
      };
      const frame = source ? layoutFor(view) : null;
      const scale = frame ? frame.scale : 1;
      const toScreen = (x, y) => ({ left: frame.left + x * scale, top: frame.top + y * scale });
      const stagePoint = event => {
        const rect = stageRef.current.getBoundingClientRect();
        return { x: event.clientX - rect.left, y: event.clientY - rect.top };
      };
      const pointOf = event => {
        const at = stagePoint(event);
        return { x: (at.x - frame.left) / scale, y: (at.y - frame.top) / scale };
      };
      const insideImage = point => point.x >= 0 && point.y >= 0 && point.x <= source.width && point.y <= source.height;

      // Zoom about a stage point so the pixel under the pointer stays put.
      const zoomTo = (nextZoom, anchor) => {
        if (!source) return;
        setView(current => {
          const zoom = Math.min(ANN_ZOOM_MAX, Math.max(ANN_ZOOM_MIN, nextZoom(current.zoom)));
          const at = anchor || { x: ANN_PAD.left + availWidth / 2, y: ANN_PAD.top + availHeight / 2 };
          const before = layoutFor(current);
          const px = (at.x - before.left) / before.scale;
          const py = (at.y - before.top) / before.scale;
          const after = layoutFor({ zoom, x: 0, y: 0 });
          return { zoom, x: at.x - px * after.scale - after.left, y: at.y - py * after.scale - after.top };
        });
      };
      wheelRef.current = event => {
        if (!source || !stageRef.current) return;
        const delta = Math.max(-60, Math.min(60, event.deltaY));
        zoomTo(zoom => zoom * Math.exp(-delta * 0.006), stagePoint(event));
      };

      // ---- history --------------------------------------------------------
      const snapshot = () => ({ shapes, maskShapes, comments });
      const remember = (state = snapshot()) => {
        setPast(list => [...list.slice(-79), state]);
        setFuture([]);
      };
      const closeEditors = () => { setEditing(null); setTextEdit(null); setSelected(null); };
      const undo = () => {
        if (!past.length) return;
        const previous = past[past.length - 1];
        setPast(past.slice(0, -1));
        setFuture([...future, snapshot()]);
        setShapes(previous.shapes);
        setMaskShapes(previous.maskShapes || []);
        setComments(previous.comments);
        closeEditors();
      };
      const redoLast = () => {
        if (!future.length) return;
        const next = future[future.length - 1];
        setFuture(future.slice(0, -1));
        setPast([...past, snapshot()]);
        setShapes(next.shapes);
        setMaskShapes(next.maskShapes || []);
        setComments(next.comments);
        closeEditors();
      };
      const enterSubmenu = target => {
        subSnapshotRef.current = { shapes, maskShapes, comments, past, future };
        setEditing(null);
        setTextEdit(null);
        setSelected(null);
        setPalette(false);
        setMenu(target);
      };
      const cancelSubmenu = () => {
        const snap = subSnapshotRef.current;
        subSnapshotRef.current = null;
        if (snap) {
          setShapes(snap.shapes);
          setMaskShapes(snap.maskShapes || []);
          setComments(snap.comments);
          setPast(snap.past || []);
          setFuture(snap.future || []);
        }
        closeEditors();
        setPalette(false);
        setMenu('main');
      };
      const finishSubmenu = () => {
        if (textEdit) commitText();
        if (editing) commitComment();
        subSnapshotRef.current = null;
        setSelected(null);
        setPalette(false);
        setMenu('main');
      };

      // ---- text -----------------------------------------------------------
      const hitText = point => {
        const slack = 6 / scale;
        for (let index = shapes.length - 1; index >= 0; index -= 1) {
          const shape = shapes[index];
          if (shape.type !== 'text') continue;
          const box = textBox(shape);
          const cx = box.x + box.width / 2;
          const cy = box.y + box.height / 2;
          const angle = (-(shape.rotation || 0) * Math.PI) / 180;
          const dx = point.x - cx;
          const dy = point.y - cy;
          const lx = dx * Math.cos(angle) - dy * Math.sin(angle);
          const ly = dx * Math.sin(angle) + dy * Math.cos(angle);
          if (Math.abs(lx) <= box.width / 2 + slack && Math.abs(ly) <= box.height / 2 + slack) return shape;
        }
        return null;
      };

      const beginTextEdit = shape => {
        setSelected(null);
        setTextEdit({
          id: shape.id, isNew: false, x: shape.x, y: shape.y, size: shape.size,
          rotation: shape.rotation || 0, color: shape.color, value: shape.text,
        });
      };

      // The editor unmounts on commit; return focus to the panel so Delete,
      // Space and Ctrl+Z keep working without another click.
      const refocus = () => window.requestAnimationFrame(() => {
        const root = rootRef.current;
        // Only reclaim focus that was dropped; never steal it from elsewhere.
        const active = document.activeElement;
        if (root && typeof root.focus === 'function' && (!active || active === document.body)) root.focus({ preventScroll: true });
      });

      // Idempotent: blur and an outside click may both commit the same edit,
      // so the live ref is cleared before React re-renders.
      const commitText = () => {
        const edit = textLive.current;
        if (!edit) return;
        textLive.current = null;
        setTextEdit(null);
        refocus();
        const value = edit.value.replace(/\s+$/, '');
        const existing = shapes.find(item => item.id === edit.id);
        if (!value.trim()) {
          if (existing) { remember(); setShapes(list => list.filter(item => item.id !== edit.id)); }
          return;
        }
        if (existing) {
          if (existing.text === value) return;
          remember();
          setShapes(list => list.map(item => (item.id === edit.id ? { ...item, text: value } : item)));
        } else {
          remember();
          setShapes(list => (list.some(item => item.id === edit.id) ? list : [...list, {
            id: edit.id, type: 'text', color: edit.color, text: value, size: edit.size,
            rotation: edit.rotation, x: edit.x, y: edit.y,
          }]));
        }
        setSelected(edit.id);
      };

      // ---- comments -------------------------------------------------------
      const openComment = comment => {
        setTextEdit(null);
        setSelected(null);
        setEditing({ id: comment.id, x: comment.x, y: comment.y, text: comment.text, isNew: false });
      };

      // A new comment exists only in the editor until it has text, so an empty
      // one never leaves a pin behind.
      const commitComment = () => {
        const edit = commentLive.current;
        if (!edit) return;
        commentLive.current = null;
        setEditing(null);
        refocus();
        const value = edit.text.trim();
        const existing = comments.find(item => item.id === edit.id);
        if (!value) {
          if (existing) { remember(); setComments(list => list.filter(item => item.id !== edit.id)); }
          return;
        }
        if (existing) {
          if (existing.text === value) return;
          remember();
          setComments(list => list.map(item => (item.id === edit.id ? { ...item, text: value } : item)));
        } else {
          remember();
          setComments(list => (list.some(item => item.id === edit.id) ? list
            : [...list, { id: edit.id, x: edit.x, y: edit.y, text: value }]));
        }
      };

      const removeComment = id => {
        setEditing(null);
        if (!comments.some(item => item.id === id)) return;
        remember();
        setComments(list => list.filter(item => item.id !== id));
      };

      // ---- pointer --------------------------------------------------------
      const capture = event => {
        try { stageRef.current.setPointerCapture(event.pointerId); } catch { /* pointer already gone */ }
      };

      const startPan = event => {
        dragRef.current = { kind: 'pan', startX: event.clientX, startY: event.clientY, x: view.x, y: view.y };
        setPanning(true);
        capture(event);
      };

      // Handle drags (move, rotate, resize) start from the overlay but are
      // captured by the stage so they keep tracking outside the handle.
      const startHandle = (kind, shape) => event => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        const box = textBox(shape);
        const center = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
        const point = pointOf(event);
        dragRef.current = {
          kind, id: shape.id, snapshot: snapshot(), changed: false, center, start: point,
          origin: { x: shape.x, y: shape.y, size: shape.size, rotation: shape.rotation || 0 },
          startAngle: Math.atan2(point.y - center.y, point.x - center.x),
          startDistance: Math.max(1, Math.hypot(point.x - center.x, point.y - center.y)),
        };
        setSelected(shape.id);
        capture(event);
      };

      const onPointerDown = event => {
        if (!source) return;
        if (palette) setPalette(false);
        // Clicking away commits an open editor and does nothing else.
        if (textLive.current) { event.preventDefault(); commitText(); return; }
        if (commentLive.current) { event.preventDefault(); commitComment(); return; }
        // Keyboard shortcuts (space-pan, undo, delete) need focus in the panel.
        if (rootRef.current && typeof rootRef.current.focus === 'function') rootRef.current.focus({ preventScroll: true });
        if (event.button === 1 || (event.button === 0 && spaceHeld)) { event.preventDefault(); startPan(event); return; }
        if (event.button !== 0) return;
        const point = pointOf(event);
        const inside = insideImage(point);

        if (menu === 'comment') {
          event.preventDefault();
          if (!inside) return;
          setEditing({ id: annId(), x: point.x, y: point.y, text: '', isNew: true });
          return;
        }
        if (menu === 'mask') {
          setSelected(null);
          if (!inside) { event.preventDefault(); startPan(event); return; }
          event.preventDefault();
          const width = Number((maskStroke / scale).toFixed(2));
          const id = annId();
          const shape = maskTool === 'mask-brush' || maskTool === 'mask-erase' || maskTool === 'mask-lasso'
            ? { id, type: maskTool, width, points: [point] }
            : { id, type: maskTool, width, x1: point.x, y1: point.y, x2: point.x, y2: point.y };
          dragRef.current = { kind: 'mask', id, snapshot: snapshot(), changed: false };
          if (maskTool === 'mask-brush' || maskTool === 'mask-erase') {
            remember();
            dragRef.current.changed = true;
            setMaskShapes(list => [...list, shape]);
          } else {
            dragRef.current.pending = shape;
          }
          capture(event);
          return;
        }
        if (menu !== 'draw') { event.preventDefault(); startPan(event); return; }

        if (tool === 'select' || tool === 'text') {
          const hit = hitText(point);
          if (hit && tool === 'text') { event.preventDefault(); beginTextEdit(hit); return; }
          if (hit) { startHandle('move', hit)(event); return; }
          setSelected(null);
          if (tool === 'select' || !inside) { event.preventDefault(); startPan(event); return; }
          event.preventDefault();
          const size = Math.max(6, Math.round(18 / scale));
          setTextEdit({
            id: annId(), isNew: true, x: point.x, y: point.y - size * 0.62, size, rotation: 0, color, value: '',
          });
          return;
        }

        setSelected(null);
        if (!inside) { event.preventDefault(); startPan(event); return; }
        event.preventDefault();
        const width = Number((stroke / scale).toFixed(2));
        const id = annId();
        const shape = tool === 'pen' || tool === 'eraser'
          ? { id, type: tool === 'eraser' ? 'erase' : 'pen', color, width, points: [point] }
          : { id, type: tool, color, width, x1: point.x, y1: point.y, x2: point.x, y2: point.y };
        dragRef.current = { kind: 'draw', id, snapshot: snapshot(), changed: false };
        // An eraser tap still erases a dot; other tools wait for movement.
        if (tool === 'eraser') { remember(); dragRef.current.changed = true; setShapes(list => [...list, shape]); }
        else dragRef.current.pending = shape;
        capture(event);
      };

      const onPointerMove = event => {
        if (!source || !stageRef.current) return;
        setHover(stagePoint(event));
        const drag = dragRef.current;
        if (!drag) return;
        if (drag.kind === 'pan') {
          setView(current => ({ ...current, x: drag.x + event.clientX - drag.startX, y: drag.y + event.clientY - drag.startY }));
          return;
        }
        const point = pointOf(event);
        const touch = () => {
          if (drag.changed) return;
          drag.changed = true;
          remember(drag.snapshot);
          if (drag.pending) {
            const pending = drag.pending;
            drag.pending = null;
            if (drag.kind === 'mask') setMaskShapes(list => [...list, pending]);
            else setShapes(list => [...list, pending]);
          }
        };
        if (drag.kind === 'mask') {
          touch();
          setMaskShapes(list => list.map(item => {
            if (item.id !== drag.id) return item;
            if (item.type === 'mask-brush' || item.type === 'mask-erase' || item.type === 'mask-lasso') {
              const last = item.points[item.points.length - 1];
              if (last && Math.hypot(last.x - point.x, last.y - point.y) * scale < 1.5) return item;
              return { ...item, points: [...item.points, point] };
            }
            return { ...item, x2: point.x, y2: point.y };
          }));
          return;
        }
        if (drag.kind === 'draw') {
          touch();
          setShapes(list => list.map(item => {
            if (item.id !== drag.id) return item;
            if (item.type === 'pen' || item.type === 'erase') {
              const last = item.points[item.points.length - 1];
              if (last && Math.hypot(last.x - point.x, last.y - point.y) * scale < 1.5) return item;
              return { ...item, points: [...item.points, point] };
            }
            return { ...item, x2: point.x, y2: point.y };
          }));
          return;
        }
        const update = patch => {
          touch();
          setShapes(list => list.map(item => (item.id === drag.id ? { ...item, ...patch } : item)));
        };
        if (drag.kind === 'move') {
          const dx = point.x - drag.start.x;
          const dy = point.y - drag.start.y;
          if (!drag.changed && Math.hypot(dx, dy) * scale < 2) return;
          update({ x: drag.origin.x + dx, y: drag.origin.y + dy });
        } else if (drag.kind === 'rotate') {
          let rotation = drag.origin.rotation
            + ((Math.atan2(point.y - drag.center.y, point.x - drag.center.x) - drag.startAngle) * 180) / Math.PI;
          rotation = ((rotation % 360) + 540) % 360 - 180;
          if (event.shiftKey) rotation = Math.round(rotation / 15) * 15;
          else if (Math.abs(rotation % 90) < 3) rotation = Math.round(rotation / 90) * 90;
          update({ rotation: Number(rotation.toFixed(1)) });
        } else if (drag.kind === 'resize') {
          // Scale about the box center so the text grows in place.
          const ratio = Math.hypot(point.x - drag.center.x, point.y - drag.center.y) / drag.startDistance;
          const size = Math.max(4, Math.round(drag.origin.size * ratio));
          const target = shapes.find(item => item.id === drag.id);
          if (!target || size === target.size) return;
          const after = measureLines(target.text, size);
          update({ size, x: drag.center.x - after.width / 2, y: drag.center.y - after.height / 2 });
        }
      };

      const onPointerUp = () => {
        const drag = dragRef.current;
        dragRef.current = null;
        setPanning(false);
        if (!drag || !drag.changed) return;
        if (drag.kind === 'mask') {
          const shape = maskShapes.find(item => item.id === drag.id);
          if (!shape || shape.type === 'mask-brush' || shape.type === 'mask-erase') return;
          const tiny = shape.type === 'mask-lasso'
            ? (shape.points || []).length < 3
            : Math.hypot(shape.x2 - shape.x1, shape.y2 - shape.y1) * scale < 4;
          if (!tiny) return;
          setPast(entries => entries.slice(0, -1));
          setMaskShapes(list => list.filter(item => item.id !== drag.id));
          return;
        }
        if (drag.kind !== 'draw') return;
        // Drop a shape too small to see, and its history entry with it.
        const shape = shapes.find(item => item.id === drag.id);
        if (!shape || shape.type === 'erase') return;
        const tiny = shape.type === 'pen'
          ? shape.points.length < 2
          : Math.hypot(shape.x2 - shape.x1, shape.y2 - shape.y1) * scale < 4;
        if (!tiny) return;
        setPast(entries => entries.slice(0, -1));
        setShapes(list => list.filter(item => item.id !== drag.id));
      };

      const onDoubleClick = event => {
        if (!source) return;
        const hit = hitText(pointOf(event));
        if (!hit) return;
        event.preventDefault();
        setMenu('draw');
        beginTextEdit(hit);
      };

      const onKeyDown = event => {
        const typing = event.target instanceof Element && event.target.closest('input,textarea,[contenteditable="true"]');
        if (typing) return;
        const mod = event.ctrlKey || event.metaKey;
        if (event.code === 'Space') { event.preventDefault(); setSpaceHeld(true); return; }
        if (mod && event.key.toLowerCase() === 'z') { event.preventDefault(); if (event.shiftKey) redoLast(); else undo(); return; }
        if (mod && event.key.toLowerCase() === 'y') { event.preventDefault(); redoLast(); return; }
        if ((event.key === 'Delete' || event.key === 'Backspace') && selected) {
          event.preventDefault();
          remember();
          setShapes(list => list.filter(item => item.id !== selected));
          setSelected(null);
          return;
        }
        if (event.key === 'Escape') {
          if (selected) setSelected(null);
          else if (menu !== 'main') cancelSubmenu();
        }
      };

      // ---- export ---------------------------------------------------------
      const normalizedComments = list => list.filter(entry => entry.text.trim()).map((entry, index) => ({
        id: index + 1,
        text: entry.text.trim(),
        x: Number((entry.x / source.width).toFixed(4)),
        y: Number((entry.y / source.height).toFixed(4)),
      }));

      const commentText = list => {
        if (!list.length) return '';
        const lines = list.map(entry => `${entry.id}. (x: ${(entry.x * 100).toFixed(1)}%, y: ${(entry.y * 100).toFixed(1)}%) ${entry.text}`);
        return `图像 ${(source.draftIndex ?? 0) + 1}：\n${lines.join('\n')}\n`;
      };

      // Comments go into the prompt at the caret, else to the clipboard.
      const ANN_SAVED_KEYS = ['annExported', 'annExportedCopy', 'annExportedSilent'];
      const deliverComments = async (kept, keys = ANN_SAVED_KEYS) => {
        const text = commentText(kept);
        if (!text) { notify(t(keys[2])); return; }
        let inserted = false;
        if (inputActions) {
          try { inserted = inputActions.insertText(text, inputActions.captureInsertion()); } catch { inserted = false; }
        }
        if (!inserted) {
          try { await navigator.clipboard.writeText(text); } catch { /* no clipboard */ }
        }
        notify(inserted ? t(keys[0]) : t(keys[1]));
      };

      const swapActions = () => Boolean(inputActions && idsRef.current
        && ['removeAttachment', 'addAttachments', 'pruneAttachments'].every(name => typeof inputActions[name] === 'function'));

      // Put the marked copy where the original sits. The original is taken
      // off first so the copy fits under the host's per-message image limits;
      // any failure puts the draft back as it was. Returns the copy's URL.
      const swapInComposer = async (file, original, marks) => {
        const before = idsRef.current.slice();
        const slot = railSlot(original.url);
        if (!slot || slot.count !== before.length) return null;
        const originalId = before[slot.index];
        const beforeUrls = new Set(composerImages().map(item => item.url));
        inputActions.removeAttachment(originalId);
        const gone = await annWaitFor(() => idsRef.current && !idsRef.current.includes(originalId)
          && !composerImages().some(item => item.url === original.url), 1500);
        if (!gone) {
          if (idsRef.current && !idsRef.current.includes(originalId)) arrangeAttachments(inputActions, idsRef.current, before);
          return null;
        }
        // Let the composer re-arm its drop handler with the shorter list.
        await annPause(60);
        const dropped = dropIntoComposer(file);
        const addedId = dropped
          ? await annWaitFor(() => (idsRef.current || []).find(id => !before.includes(id)), 2500)
          : null;
        if (!addedId) {
          arrangeAttachments(inputActions, idsRef.current || [], before);
          await annWaitFor(() => composerImages().some(item => item.url === original.url), 1500);
          return null;
        }
        const target = before.slice();
        target[slot.index] = addedId;
        arrangeAttachments(inputActions, idsRef.current, target);
        const url = await annWaitFor(() => {
          const ids = idsRef.current || [];
          if (ids.join('\n') !== target.join('\n')) return null;
          const found = composerImages().find(item => !beforeUrls.has(item.url));
          return found && railSlot(found.url) && railSlot(found.url).index === slot.index ? found.url : null;
        }, 2500);
        if (!url) {
          // The copy arrived but did not settle into place: back to the original.
          arrangeAttachments(inputActions, idsRef.current || [], before);
          return null;
        }
        // Saving a marked copy again still restores to the first original,
        // carrying the marks of every round so far.
        const prior = annReplaced.get(original.url);
        annReplaced.delete(original.url);
        annReplaced.set(url, prior ? {
          ...prior, copyId: addedId,
          shapes: [...prior.shapes, ...marks.shapes], comments: [...prior.comments, ...marks.comments],
        } : {
          originalId, copyId: addedId, originalUrl: original.url, name: original.name,
          draftIndex: original.draftIndex, shapes: marks.shapes, comments: marks.comments,
        });
        return url;
      };

      const restoreOriginal = async () => {
        const entry = source ? annReplaced.get(source.url) : null;
        if (!entry || busy || !swapActions()) return;
        setBusy(true);
        swapping.current = true;
        let restored = false;
        try {
          const ids = idsRef.current.slice();
          const at = ids.indexOf(entry.copyId);
          if (at >= 0) {
            const target = ids.slice();
            target[at] = entry.originalId;
            arrangeAttachments(inputActions, ids, target);
            restored = Boolean(await annWaitFor(() => composerImages().some(item => item.url === entry.originalUrl)
              && !composerImages().some(item => item.url === source.url), 1500));
            if (!restored) arrangeAttachments(inputActions, idsRef.current || [], ids);
          }
          if (restored) {
            annReplaced.delete(source.url);
            writeAnnotation(entry.originalUrl, { shapes: entry.shapes, comments: entry.comments });
            await openSource({ url: entry.originalUrl, name: entry.name, draftIndex: entry.draftIndex });
          }
        } finally {
          swapping.current = false;
          setBusy(false);
        }
        notify(restored ? t('annRestored') : t('annRestoreFailed'), !restored);
      };

      const exportAnnotation = async () => {
        if (!source || busy) return;
        if (source.draftIndex === null) { notify(t('annNeedsComposerImage'), true); return; }
        const exportMask = maskCapable && hasMask;
        const effectiveMode = exportMask ? 'mask' : annotationMode;
        // 分层/硬蒙版/合成 applies to drawn marks only; comments travel as prompt text.
        const marked = exportMask
          ? true
          : shapes.some(shape => shape.type !== 'erase');
        const liveIndex = composerImages().findIndex(item => item.url === source.url);
        if (liveIndex < 0) {
          notify(t('annSourceGone'), true);
          setSource(null);
          return;
        }
        if (marked && (effectiveMode === 'markup' || effectiveMode === 'mask') && liveIndex !== 0) {
          notify(t(effectiveMode === 'mask' ? 'annMaskMustBeFirst' : 'annMustBeFirst', { n: String(liveIndex + 1) }), true);
          return;
        }
        // A comment still open in its editor counts: commit it and export it.
        let list = comments;
        const open = commentLive.current;
        if (open) {
          const value = open.text.trim();
          list = comments.some(item => item.id === open.id)
            ? comments.map(item => (item.id === open.id ? { ...item, text: value } : item)).filter(item => item.text)
            : value ? [...comments, { id: open.id, x: open.x, y: open.y, text: value }] : comments;
          commitComment();
        }
        const kept = normalizedComments(list);
        if (!marked && !kept.length) {
          if (annSaved.get(source.url)?.mode === 'mask') await withdrawSave();
          else notify(t('annNothing'), true);
          return;
        }
        setBusy(true);
        notify('');
        try {
          const built = exportMask ? buildBinaryMaskCanvas(source.width, source.height, maskShapes) : null;
          if (built && !built.hasEditable && annSaved.get(source.url)?.mode !== 'mask') {
            notify(t('annMaskEmpty'), true);
            return;
          }
          if (!marked || (built && !built.hasEditable)) {
            // Comments only: no layer file. A layer saved earlier for this
            // upload would still ride the next edit, so withdraw it.
            const earlier = annSaved.get(source.url);
            if (earlier) {
              await request(ANN_ROUTE, { method: 'POST', body: JSON.stringify({ action: 'withdraw', id: earlier.id }) });
              annSaved.delete(source.url);
              annNotify();
            }
            if (kept.length) await deliverComments(kept);
            else notify(t('annWithdrawn'));
            return;
          }
          let keys = ANN_SAVED_KEYS;
          if (effectiveMode === 'flatten' && swapActions()) {
            // A layer saved earlier for this upload must not also ride the
            // edit of the marked copy, so withdraw it before the swap.
            const earlier = annSaved.get(source.url);
            if (earlier) {
              await request(ANN_ROUTE, { method: 'POST', body: JSON.stringify({ action: 'withdraw', id: earlier.id }) });
              annSaved.delete(source.url);
              annNotify();
            }
            let url = null;
            swapping.current = true;
            try {
              url = await swapInComposer(await compositeFile(source, shapes), source, { shapes, comments: list });
              if (url) await openSource({ url, name: source.name, draftIndex: source.draftIndex });
            } catch {
              url = null;
            } finally {
              swapping.current = false;
            }
            if (url) {
              await deliverComments(kept, ['annReplaced', 'annReplacedCopy', 'annReplacedSilent']);
              return;
            }
            // Could not swap: the edit flattens the saved layer instead.
            keys = ['annFallback', 'annFallbackCopy', 'annFallbackSilent'];
          }
          let layer = built?.canvas;
          if (!layer) {
            layer = document.createElement('canvas');
            layer.width = source.width;
            layer.height = source.height;
            drawShapes(layer.getContext('2d'), shapes);
          }
          const layerData = await blobToDataUrl(await pngBlobOf(layer));
          // Bind the layer to this picture so it only goes with an edit of it.
          const [sha256, fingerprint] = await Promise.all([
            fileSha256(source.url),
            exportMask ? null : loadImageElement(source.url).then(annFingerprint, () => null),
          ]);
          if (exportMask) {
            await origQueue;
            if (!sha256 || composerImages()[0]?.url !== source.url) { notify(t('annMaskBindFailed'), true); return; }
          }
          const saved = await request(ANN_ROUTE, {
            method: 'POST',
            body: JSON.stringify({
              mode: effectiveMode, layer: layerData, width: source.width, height: source.height,
              comments: kept, sourceName: source.name, sha256, fingerprint, upload: source.url,
            }),
          });
          annSaved.set(source.url, {
            id: saved.id, mode: effectiveMode, sha256, savedAt: Date.now(), shapes, maskShapes, signature: JSON.stringify(kept),
          });
          annNotify();
          await deliverComments(kept, keys);
        } catch (failure) {
          notify(exportMask && failure?.status === 409 ? t('annMaskBindFailed')
            : `${t('annFailed')}: ${failure && failure.message ? failure.message : ''}`, true);
        } finally {
          setBusy(false);
        }
      };

      const withdrawSave = async () => {
        const saved = source ? annSaved.get(source.url) : null;
        if (!saved || busy) return;
        setBusy(true);
        try {
          const result = await request(ANN_ROUTE, { method: 'POST', body: JSON.stringify({ action: 'withdraw', id: saved.id }) });
          annSaved.delete(source.url);
          if (result && result.consumedAt) {
            annRecent.unshift({ ...saved, status: 'sent', consumedAt: result.consumedAt });
            notify(t('annWithdrawUsed'), true);
          } else {
            notify(t('annWithdrawn'));
          }
          annNotify();
        } catch (failure) {
          notify(`${t('annFailed')}: ${failure && failure.message ? failure.message : ''}`, true);
        } finally {
          setBusy(false);
        }
      };

      const modeName = value => (value === 'markup' ? t('annModeMarkup') : value === 'mask' ? t('annModeMask') : t('annModeFlatten'));
      const savedEntry = source ? annSaved.get(source.url) : null;
      const savedStale = Boolean(savedEntry) && (savedEntry.shapes !== shapes || savedEntry.maskShapes !== maskShapes
        || savedEntry.mode !== mode || savedEntry.signature !== JSON.stringify(normalizedComments(comments)));
      const hasDraftContent = shapes.some(shape => shape.type !== 'erase')
        || (maskCapable && hasMask)
        || comments.length > 0;
      const savedStatus = savedEntry
        ? h('div', { className: `fmg-ann-status${savedStale ? ' is-stale' : savedEntry.mode === 'mask' ? ' is-mask' : ''}`, role: 'status', onPointerDown: event => { event.stopPropagation(); } },
          h('span', { className: 'fmg-ann-status-dot', 'aria-hidden': true }),
          h('span', { className: 'fmg-ann-status-text', title: savedStale ? t('annPendingStaleHint') : t('annPendingHint') },
            savedStale ? t(savedEntry.mode === 'mask' ? 'annMaskStale' : 'annPendingStale') : t('annPending', { mode: modeName(savedEntry.mode) })),
          h('button', { type: 'button', disabled: busy, onClick: () => { void withdrawSave(); } }, t('annWithdraw')))
        : null;
      const swappedEntry = source ? annReplaced.get(source.url) : null;
      const swappedStatus = swappedEntry
        ? h('div', { className: 'fmg-ann-status', role: 'status', onPointerDown: event => { event.stopPropagation(); } },
          h('span', { className: 'fmg-ann-status-dot', 'aria-hidden': true }),
          h('span', { className: 'fmg-ann-status-text', title: t('annSwappedHint') }, t('annSwapped')),
          h('button', { type: 'button', disabled: busy, onClick: () => { void restoreOriginal(); } }, t('annRestore')))
        : null;
      const idleStatus = !swappedStatus && !savedStatus && source
        ? h('div', {
          className: `fmg-ann-status${hasDraftContent ? ' is-stale' : (mode === 'mask' || maskCapable) ? ' is-mask' : ' is-idle'}`,
          role: 'status',
          onPointerDown: event => { event.stopPropagation(); },
        },
          h('span', { className: 'fmg-ann-status-dot', 'aria-hidden': true }),
          h('span', {
            className: 'fmg-ann-status-text',
            title: hasDraftContent ? t('annUnsavedDraftHint') : t('annIdleHint'),
          }, hasDraftContent
            ? t('annUnsavedDraft', { mode: modeName(mode) })
            : maskCapable && activeModelName
              ? t('annIdleMaskReady', { model: activeModelName })
              : activeModelName
                ? t('annIdleStatus', { mode: modeName(mode), model: activeModelName })
                : t('annIdleStatusNoModel', { mode: modeName(mode) })))
        : null;
      const recentText = !recent ? null
        : recent.status === 'sent'
          ? t('annRecentSent', { mode: modeName(recent.mode), time: new Date(recent.consumedAt).toLocaleTimeString() })
          : recent.status === 'released' ? t('annRecentReleased')
            : recent.status === 'expired' ? t('annRecentExpired')
              : t('annRecentWaiting', { mode: modeName(recent.mode) });

      // ---- controls -------------------------------------------------------
      const stopUi = event => { event.stopPropagation(); };

      const isMaskMenu = menu === 'mask';
      const sliderMin = isMaskMenu ? ANN_MASK_STROKE_MIN : ANN_STROKE_MIN;
      const sliderMax = isMaskMenu ? ANN_MASK_STROKE_MAX : ANN_STROKE_MAX;
      const activeStroke = isMaskMenu ? maskStroke : stroke;
      const setActiveStroke = isMaskMenu ? setMaskStroke : setStroke;
      const strokeFromPointer = event => {
        const rect = sliderRef.current.getBoundingClientRect();
        const rail = { top: rect.top + 16, height: Math.max(1, rect.height - 32) };
        const fromTop = Math.min(1, Math.max(0, (event.clientY - rail.top) / rail.height));
        setActiveStroke(Math.round(sliderMin + (1 - fromTop) * (sliderMax - sliderMin)));
      };
      const strokeRatio = (activeStroke - sliderMin) / (sliderMax - sliderMin);
      const activeBubbleColor = isMaskMenu
        ? (maskTool === 'mask-erase' ? '#fff' : '#ff4d6d')
        : (tool === 'eraser' ? '#fff' : color);

      // The slider captures its own pointer, so the knob follows the drag
      // anywhere on screen, not only while the pointer is over the rail.
      const slider = h('div', {
        ref: sliderRef,
        className: `fmg-ann-slider${sliding ? ' is-sliding' : ''}`,
        role: 'slider', tabIndex: 0, title: t('annStroke'), 'aria-label': t('annStroke'),
        'aria-valuemin': sliderMin, 'aria-valuemax': sliderMax, 'aria-valuenow': activeStroke,
        onPointerDown: event => {
          if (event.button !== 0) return;
          event.preventDefault();
          event.stopPropagation();
          try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* ignore */ }
          setSliding(true);
          strokeFromPointer(event);
        },
        onPointerMove: event => {
          event.stopPropagation();
          setHover(null);
          if (sliding) strokeFromPointer(event);
        },
        onPointerUp: event => { event.stopPropagation(); setSliding(false); },
        onLostPointerCapture: () => setSliding(false),
        onKeyDown: event => {
          const step = event.key === 'ArrowUp' || event.key === 'ArrowRight' ? 1
            : event.key === 'ArrowDown' || event.key === 'ArrowLeft' ? -1 : 0;
          if (!step) return;
          event.preventDefault();
          event.stopPropagation();
          setActiveStroke(value => Math.min(sliderMax, Math.max(sliderMin, value + step)));
        },
      },
        h('span', { className: 'fmg-ann-track', 'aria-hidden': true }),
        h('span', {
          className: 'fmg-ann-knob',
          style: { top: `calc(16px + ${(1 - strokeRatio).toFixed(4)} * (100% - 32px))` },
        }, sliding
          ? h('span', { className: 'fmg-ann-bubble' },
            h('i', { style: { width: Math.min(activeStroke, 20), height: Math.min(activeStroke, 20), background: activeBubbleColor } }),
            `${activeStroke}px`)
          : null));

      const iconButton = (name, label, props, extraClass) => h('button', {
        type: 'button', className: extraClass ? `fmg-ann-ib ${extraClass}` : 'fmg-ann-ib', title: label, 'aria-label': label, ...props,
      }, annGlyph(ANN_ICONS[name], 16));

      const textButton = (name, label, props, className) => h('button', {
        type: 'button', className: className || 'fmg-ann-tb', ...props,
      }, annGlyph(ANN_ICONS[name], 15), h('span', null, label));

      const modeTitle = seedream ? t('annModeSeedream') : !capable ? t('annModeUnsupported')
        : annotationMode === 'markup' ? t('annModeMarkupHint') : t('annModeFlattenHint');

      const mainBar = h('div', { className: 'fmg-ann-bar', role: 'toolbar', onPointerDown: stopUi },
        textButton('annotate', t('annAnnotate'), { onClick: () => enterSubmenu('draw') }),
        maskCapable
          ? h('button', {
            type: 'button',
            className: `fmg-ann-tb${hasMask ? ' is-active' : ''}`,
            title: t('annModeMaskHint'),
            'aria-label': t('annMaskEntry'),
            onClick: () => enterSubmenu('mask'),
          }, annGlyph(ANN_ICONS.mask, 15), h('span', null, t('annMaskEntry')))
          : null,
        textButton('comment', t('annAddComment'), { onClick: () => enterSubmenu('comment') }),
        !maskCapable
          ? h('button', {
            type: 'button',
            className: 'fmg-ann-tb fmg-ann-mode',
            title: modeTitle,
            'aria-label': `${t('annModeFlatten')}/${t('annModeMarkup')}`,
            'aria-disabled': !capable,
            onClick: () => {
              if (!capable) { notify(modeTitle, true); return; }
              const next = annotationMode === 'markup' ? 'flatten' : 'markup';
              setPreferredMode(next);
              storeAnnMode(next);
            },
          },
            annGlyph(ANN_ICONS.layers, 15),
            h('span', { className: annotationMode === 'flatten' ? 'is-on' : 'is-off' }, t('annModeFlatten')),
            h('span', { className: 'is-slash', 'aria-hidden': true }, '/'),
            h('span', { className: annotationMode === 'markup' ? 'is-on' : 'is-off' }, t('annModeMarkup')))
          : null,
        h('span', { className: 'fmg-ann-sep', 'aria-hidden': true }),
        textButton('save', busy ? t('annExporting') : t('annExport'), {
          disabled: busy, onClick: () => { void exportAnnotation(); },
        }, 'fmg-ann-save'));

      const drawBar = h('div', { className: 'fmg-ann-bar', role: 'toolbar', onPointerDown: stopUi },
        ANN_DRAW_TOOLS.map(([name, labelKey]) => h('button', {
          key: name, type: 'button', className: 'fmg-ann-ib',
          title: t(labelKey), 'aria-label': t(labelKey), 'aria-pressed': tool === name,
          onClick: () => { setTool(name); if (name !== 'select' && name !== 'text') setSelected(null); },
        }, annGlyph(ANN_ICONS[name], 16))),
        h('button', {
          type: 'button', className: 'fmg-ann-dot', title: t('annColor'), 'aria-label': t('annColor'),
          'aria-expanded': palette, onClick: () => setPalette(open => !open),
        }, h('i', { style: { background: color } })),
        iconButton('eraser', t('annToolEraser'), { 'aria-pressed': tool === 'eraser', onClick: () => { setTool('eraser'); setSelected(null); } }),
        h('span', { className: 'fmg-ann-sep', 'aria-hidden': true }),
        iconButton('undo', t('annUndo'), { disabled: !past.length, onClick: undo }),
        iconButton('redo', t('annRedo'), { disabled: !future.length, onClick: redoLast }),
        iconButton('trash', t('annClear'), {
          disabled: !shapes.length,
          onClick: () => { remember(); setShapes([]); setSelected(null); setTextEdit(null); },
        }),
        h('span', { className: 'fmg-ann-sep', 'aria-hidden': true }),
        iconButton('close', t('annDiscard'), { onClick: cancelSubmenu }, 'is-cancel'),
        iconButton('check', t('annDone'), { onClick: finishSubmenu }, 'is-done'));

      const maskBar = h('div', { className: 'fmg-ann-bar', role: 'toolbar', onPointerDown: stopUi },
        ANN_MASK_TOOLS.map(([name, labelKey, iconKey]) => h('button', {
          key: name, type: 'button', className: 'fmg-ann-ib',
          title: t(labelKey), 'aria-label': t(labelKey), 'aria-pressed': maskTool === name,
          onClick: () => setMaskTool(name),
        }, annGlyph(ANN_ICONS[iconKey], 16))),
        iconButton('eraser', t('annMaskToolEraser'), { 'aria-pressed': maskTool === 'mask-erase', onClick: () => setMaskTool('mask-erase') }),
        h('span', { className: 'fmg-ann-sep', 'aria-hidden': true }),
        iconButton('undo', t('annUndo'), { disabled: !past.length, onClick: undo }),
        iconButton('redo', t('annRedo'), { disabled: !future.length, onClick: redoLast }),
        iconButton('trash', t('annClear'), {
          disabled: !maskShapes.length,
          onClick: () => { remember(); setMaskShapes([]); },
        }),
        h('span', { className: 'fmg-ann-sep', 'aria-hidden': true }),
        iconButton('close', t('annDiscard'), { onClick: cancelSubmenu }, 'is-cancel'),
        iconButton('check', t('annDone'), { onClick: finishSubmenu }, 'is-done'));

      const commentBar = h('div', { className: 'fmg-ann-bar', role: 'toolbar', onPointerDown: stopUi },
        h('span', { className: 'fmg-ann-prompt' }, annGlyph(ANN_ICONS.comment, 15), t('annCommentHint')),
        iconButton('close', t('annDiscard'), { onClick: cancelSubmenu }, 'is-cancel'),
        textButton('check', t('annDone'), {
          onClick: finishSubmenu,
        }, 'fmg-ann-save'));

      const paletteMenu = palette && menu === 'draw'
        ? h('div', { className: 'fmg-ann-palette', role: 'menu', onPointerDown: stopUi },
          ANN_COLORS.map(value => h('button', {
            key: value, type: 'button', 'aria-label': value, 'aria-pressed': value === color,
            style: { background: value },
            onClick: () => {
              setColor(value);
              setPalette(false);
              if (selected) {
                remember();
                setShapes(list => list.map(item => (item.id === selected ? { ...item, color: value } : item)));
              }
            },
          })))
        : null;

      // ---- overlays -------------------------------------------------------
      const overlays = [];
      if (source && frame) {
        const pinList = comments.map((comment, index) => ({ comment, n: index + 1 }));
        if (editing && editing.isNew) pinList.push({ comment: editing, n: comments.length + 1 });
        pinList.forEach(({ comment, n }) => {
          const at = toScreen(comment.x, comment.y);
          overlays.push(h('button', {
            // Near the right edge the badge flips to the tip's left so it stays visible.
            key: `pin-${comment.id}`, type: 'button',
            className: at.left + 26 > stageSize.width ? 'fmg-ann-pin is-flip' : 'fmg-ann-pin',
            'aria-pressed': Boolean(editing && editing.id === comment.id),
            'aria-label': `${t('annComment')} ${n}`, title: comment.text || undefined,
            style: { left: at.left, top: at.top },
            onPointerDown: stopUi,
            onClick: () => { if (!editing || editing.id !== comment.id) { if (editing) commitComment(); openComment(comment); } },
          }, String(n)));
        });

        if (editing) {
          // The pin's tip is at `at`; its 24px badge sits above-right of it.
          // Put the editor to the right of the badge, else to its left, else
          // below it, so the pin being edited is never covered.
          const at = toScreen(editing.x, editing.y);
          const width = Math.min(editing.isNew ? 280 : 300, stageSize.width - 16);
          const tall = editing.isNew ? 40 : 128;
          let left = at.left + 32;
          let top = at.top - 12;
          if (left + width > stageSize.width - 8) left = at.left - 8 - width;
          if (left < 8) {
            left = Math.max(8, Math.min(at.left - width / 2, stageSize.width - width - 8));
            top = at.top + 10 + tall / 2;
          }
          top = Math.max(60 + tall / 2, Math.min(top, stageSize.height - 8 - tall / 2));
          const update = event => {
            const value = event.target.value;
            setEditing(current => (current ? { ...current, text: value } : current));
          };
          const cancel = () => setEditing(null);
          overlays.push(editing.isNew
            ? h('div', { key: 'comment-editor', className: 'fmg-ann-pill', style: { left, top, width }, onPointerDown: stopUi },
              h('input', {
                autoFocus: true, value: editing.text, placeholder: t('annCommentPlaceholder'), 'aria-label': t('annComment'),
                onChange: update,
                onKeyDown: event => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); commitComment(); }
                  if (event.key === 'Escape') { event.preventDefault(); cancel(); }
                },
              }),
              h('button', {
                type: 'button', className: 'fmg-ann-send', title: t('annSend'), 'aria-label': t('annSend'),
                onClick: commitComment,
              }, annGlyph(ANN_ICONS.send, 16, 2.4)))
            : h('div', { key: 'comment-editor', className: 'fmg-ann-card', style: { left, top, width }, onPointerDown: stopUi },
              h('textarea', {
                autoFocus: true, value: editing.text, placeholder: t('annCommentPlaceholder'), 'aria-label': t('annComment'),
                onChange: update,
                onFocus: event => { const end = event.target.value.length; event.target.setSelectionRange(end, end); },
                onKeyDown: event => {
                  if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); commitComment(); }
                  if (event.key === 'Escape') { event.preventDefault(); cancel(); }
                },
              }),
              h('div', { className: 'fmg-ann-card-foot' },
                iconButton('trash', t('annRemoveComment'), { onClick: () => removeComment(editing.id) }),
                h('button', { type: 'button', className: 'fmg-ann-ghost', onClick: cancel }, t('annCancel')),
                h('button', { type: 'button', className: 'fmg-ann-confirm', onClick: commitComment }, t('annSaveComment')))));
        }

        const selectedShape = selected && !textEdit ? shapes.find(item => item.id === selected && item.type === 'text') : null;
        if (selectedShape) {
          const box = textBox(selectedShape);
          const pad = 6;
          const at = toScreen(box.x, box.y);
          overlays.push(h('div', {
            key: 'selection', className: 'fmg-ann-sel',
            style: {
              left: at.left - pad, top: at.top - pad,
              width: box.width * scale + pad * 2, height: box.height * scale + pad * 2,
              transform: selectedShape.rotation ? `rotate(${selectedShape.rotation}deg)` : undefined,
            },
            onPointerDown: startHandle('move', selectedShape),
            onDoubleClick: event => { event.stopPropagation(); beginTextEdit(selectedShape); },
          },
            h('span', {
              className: 'fmg-ann-handle is-rotate', title: t('annRotate'), 'aria-label': t('annRotate'), role: 'button',
              onPointerDown: startHandle('rotate', selectedShape),
            }, annGlyph(ANN_ICONS.rotate, 13, 2.6)),
            h('button', {
              type: 'button', className: 'fmg-ann-handle is-del', title: t('annDeleteText'), 'aria-label': t('annDeleteText'),
              onPointerDown: stopUi,
              onClick: () => { remember(); setShapes(list => list.filter(item => item.id !== selectedShape.id)); setSelected(null); },
            }, annGlyph(ANN_ICONS.close, 13, 2.6)),
            h('span', {
              className: 'fmg-ann-handle is-size', title: t('annResize'), 'aria-label': t('annResize'), role: 'button',
              onPointerDown: startHandle('resize', selectedShape),
            }, annGlyph(ANN_ICONS.resize, 13, 2.6)),
            h('span', {
              className: 'fmg-ann-handle is-move', title: t('annMove'), 'aria-label': t('annMove'), role: 'button',
              onPointerDown: startHandle('move', selectedShape),
            }, annGlyph(ANN_ICONS.move, 13, 2.6))));
        }

        if (textEdit) {
          const measured = measureLines(textEdit.value || t('annTextPrompt'), textEdit.size);
          const at = toScreen(textEdit.x, textEdit.y);
          overlays.push(h('textarea', {
            key: `text-${textEdit.id}`, className: 'fmg-ann-textin',
            autoFocus: true, value: textEdit.value, placeholder: t('annTextPrompt'), 'aria-label': t('annTextPrompt'),
            spellCheck: false, wrap: 'off',
            style: {
              left: at.left, top: at.top,
              width: measured.width * scale + 6, height: measured.height * scale,
              fontSize: textEdit.size * scale, fontFamily: ANN_FONT, color: textEdit.color,
              transform: textEdit.rotation ? `rotate(${textEdit.rotation}deg)` : undefined,
              transformOrigin: 'center center',
            },
            onPointerDown: stopUi,
            onFocus: event => { const end = event.target.value.length; event.target.setSelectionRange(end, end); },
            onChange: event => {
              const value = event.target.value;
              setTextEdit(current => (current ? { ...current, value } : current));
            },
            onKeyDown: event => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); commitText(); }
              if (event.key === 'Escape') { event.preventDefault(); setTextEdit(null); }
            },
            onBlur: () => commitText(),
          }));
        }
      }

      const overImage = Boolean(source && frame && hover
        && hover.x >= frame.left && hover.x <= frame.left + frame.width
        && hover.y >= frame.top && hover.y <= frame.top + frame.height);
      const showDrawPip = menu === 'draw' && ANN_PIP_TOOLS.includes(tool);
      const showMaskPip = menu === 'mask' && ANN_MASK_PIP_TOOLS.includes(maskTool);
      const pipVisible = Boolean((showDrawPip || showMaskPip) && overImage && !spaceHeld && !panning && !sliding && !textEdit);
      if (pipVisible) {
        const pipSize = Math.max(4, showMaskPip ? maskStroke : stroke);
        const pipBg = showMaskPip
          ? (maskTool === 'mask-erase' ? 'rgba(255,255,255,.35)' : 'rgba(255,77,109,.35)')
          : (tool === 'eraser' ? 'rgba(255,255,255,.35)' : `${color}55`);
        overlays.push(h('div', {
          key: 'pip', className: 'fmg-ann-pip',
          style: { left: hover.x, top: hover.y, width: pipSize, height: pipSize, background: pipBg },
        }));
      }

      const drawCursor = () => {
        if (panning) return 'grabbing';
        if (spaceHeld || menu === 'main') return 'grab';
        if (pipVisible) return 'none';
        if (!overImage && (menu === 'draw' || menu === 'mask')) return 'grab';
        if (menu === 'comment') return 'crosshair';
        if (menu === 'mask') return 'crosshair';
        if (tool === 'text') return 'text';
        if (tool === 'select') return 'default';
        return 'crosshair';
      };

      const hiddenText = textEdit ? textEdit.id : null;
      const maskOutlineWidth = Number((1.5 / Math.max(scale, 0.1)).toFixed(2));
      const maskFillElements = maskShapes.reduce((painted, shape) => {
        if (shape.type === 'mask-erase') {
          return painted.length ? [h('g', { key: `mask-erase-${shape.id}`, mask: `url(#fmg-ann-mask-erase-${shape.id})` }, painted)] : painted;
        }
        const node = renderMaskShape(shape, 'fill', maskOutlineWidth);
        return node ? [...painted, node] : painted;
      }, []);
      const maskOutlineElements = maskShapes
        .filter(shape => shape.type !== 'mask-erase')
        .map(shape => renderMaskShape(shape, 'outline', maskOutlineWidth))
        .filter(Boolean);
      const showMaskOverlay = maskCapable && (menu === 'mask' || hasMask);
      const showSlider = (menu === 'draw' && ANN_STROKE_TOOLS.includes(tool))
        || (menu === 'mask' && ANN_MASK_STROKE_TOOLS.includes(maskTool));

      const stage = source && frame
        ? h('div', {
          ref: stageRef,
          className: 'fmg-ann-stage',
          style: { cursor: drawCursor() },
          onPointerDown, onPointerMove, onPointerUp,
          // Stop the browser from moving focus or selecting text on a canvas
          // press; editors would otherwise blur the instant they open.
          onMouseDown: event => {
            if (!(event.target instanceof Element && event.target.closest('input,textarea'))) event.preventDefault();
          },
          onPointerCancel: onPointerUp,
          onLostPointerCapture: onPointerUp,
          onPointerLeave: () => setHover(null),
          onDoubleClick,
          onContextMenu: event => event.preventDefault(),
        },
          h('div', {
            className: 'fmg-ann-frame',
            style: { left: frame.left, top: frame.top, width: frame.width, height: frame.height },
          },
            h('img', { src: source.url, alt: source.name, draggable: false }),
            h('svg', {
              className: 'fmg-ann-svg', viewBox: `0 0 ${source.width} ${source.height}`, preserveAspectRatio: 'none',
            },
              // One mask per eraser stroke, wrapped around only the shapes
              // drawn before it, so later strokes paint over erased spots.
              h('defs', null,
                shapes.filter(shape => shape.type === 'erase').map(shape => h('mask', {
                  key: shape.id, id: `fmg-ann-erase-${shape.id}`, maskUnits: 'userSpaceOnUse',
                  x: 0, y: 0, width: source.width, height: source.height,
                },
                  h('rect', { x: 0, y: 0, width: source.width, height: source.height, fill: '#fff' }),
                  h('polyline', {
                    points: polyPoints(shape.points.length === 1
                      ? [shape.points[0], { x: shape.points[0].x + 0.01, y: shape.points[0].y }]
                      : shape.points),
                    fill: 'none', stroke: '#000', strokeWidth: shape.width, strokeLinecap: 'round', strokeLinejoin: 'round',
                  }))),
                maskShapes.filter(shape => shape.type === 'mask-erase').map(shape => h('mask', {
                  key: shape.id, id: `fmg-ann-mask-erase-${shape.id}`, maskUnits: 'userSpaceOnUse',
                  x: 0, y: 0, width: source.width, height: source.height,
                },
                  h('rect', { x: 0, y: 0, width: source.width, height: source.height, fill: '#fff' }),
                  h('polyline', {
                    points: polyPoints(shape.points.length === 1
                      ? [shape.points[0], { x: shape.points[0].x + 0.01, y: shape.points[0].y }]
                      : shape.points),
                    fill: 'none', stroke: '#000', strokeWidth: shape.width, strokeLinecap: 'round', strokeLinejoin: 'round',
                  })))),
              shapes.reduce((painted, shape) => {
                if (shape.type === 'erase') {
                  return painted.length ? [h('g', { key: `erase-${shape.id}`, mask: `url(#fmg-ann-erase-${shape.id})` }, painted)] : painted;
                }
                return shape.id === hiddenText ? painted : [...painted, renderShape(shape)];
              }, []),
              showMaskOverlay
                ? h('g', { key: 'mask-overlay', className: 'fmg-ann-mask-overlay' },
                  h('g', { opacity: 0.42 }, maskFillElements),
                  maskOutlineElements)
                : null)),
          h('div', { className: 'fmg-ann-layer' }, overlays),
          showSlider ? slider : null,
          swappedStatus || savedStatus || idleStatus,
          h('div', { className: 'fmg-ann-zoom', onPointerDown: stopUi },
            iconButton('minus', t('annZoomOut'), { onClick: () => zoomTo(zoom => zoom / 1.25) }),
            h('button', {
              type: 'button', className: 'fmg-ann-zoom-val', title: t('annZoomFit'),
              onClick: () => setView({ zoom: 1, x: 0, y: 0 }),
            }, `${Math.round(scale * 100)}%`),
            iconButton('plus', t('annZoomIn'), { onClick: () => zoomTo(zoom => zoom * 1.25) })))
        : h('div', { ref: stageRef, className: 'fmg-ann-stage' },
          h('div', { className: 'fmg-ann-empty' },
            h('p', null, t('annEmpty')),
            recentText ? h('p', { className: 'fmg-ann-recent', role: 'status' }, recentText) : null,
            drafts.length
              ? h('div', { className: 'fmg-ann-thumbs' }, drafts.map(item => h('button', {
                key: item.index, type: 'button', title: item.name,
                onClick: () => { void openSource({ ...item, draftIndex: item.index }); },
              }, h('img', { src: item.url, alt: item.name }))))
              : null));

      const acceptsDrop = event => {
        const types = event.dataTransfer ? Array.from(event.dataTransfer.types || []) : [];
        return types.includes('text/uri-list') || types.includes('text/plain');
      };

      const bar = !source ? null
        : menu === 'draw' ? drawBar
          : menu === 'mask' ? maskBar
            : menu === 'comment' ? commentBar
              : mainBar;

      return h('section', {
        ref: rootRef,
        className: 'fmg-ann',
        tabIndex: -1,
        'aria-label': t('annTitle'),
        onKeyDown,
        onKeyUp: event => { if (event.code === 'Space') setSpaceHeld(false); },
        onDragOver: event => {
          if (!acceptsDrop(event)) return;
          event.preventDefault();
          event.stopPropagation();
          setDragging(true);
        },
        onDragLeave: () => setDragging(false),
        onDrop: async event => {
          if (!acceptsDrop(event)) return;
          event.preventDefault();
          event.stopPropagation();
          setDragging(false);
          const uri = (event.dataTransfer.getData('text/uri-list') || event.dataTransfer.getData('text/plain') || '')
            .split(/\r?\n/).map(line => line.trim()).find(line => line && !line.startsWith('#'));
          if (!uri) { notify(t('annDropUnsupported'), true); return; }
          const known = composerImages().find(item => item.url === uri);
          if (!known) { notify(t('annNeedsComposerImage'), true); return; }
          await openSource({ ...known, draftIndex: known.index });
        },
      },
        bar,
        paletteMenu,
        stage,
        toast ? h('div', { className: `fmg-ann-toast${toast.error ? ' is-error' : ''}`, role: toast.error ? 'alert' : 'status' }, toast.text) : null,
        dragging ? h('div', { className: 'fmg-ann-drop' }, t('annDropHere')) : null);
    }

    // Composer pill: reads the same config route as the settings page and writes
    // only `default_provider`, so the two surfaces cannot disagree.
    let pillText = key => key;
    const portal = node => (createPortal && typeof document !== 'undefined' ? createPortal(node, document.body) : node);
    function ProviderPill() {
      const [view, setView] = useState(null);
      const [open, setOpen] = useState(false);
      const [pending, setPending] = useState(false);
      const [error, setError] = useState('');
      const [menu, setMenu] = useState(null);
      const buttonRef = useRef(null);
      const menuRef = useRef(null);
      const load = useCallback(async () => {
        try { setView(await request(ROUTE)); }
        catch (e) { setError(e.message); }
      }, []);
      useEffect(() => { void load(); }, [load]);
      useEffect(() => {
        if (!open) return undefined;
        const place = () => {
          const rect = buttonRef.current && buttonRef.current.getBoundingClientRect();
          if (!rect) return;
          // Above the pill, left edges aligned, 8px gap, 12px from the window
          // edge; below the pill only when the menu does not fit above it.
          const width = menuRef.current ? menuRef.current.offsetWidth : Math.min(248, window.innerWidth - 24);
          const left = Math.max(12, Math.min(rect.left, window.innerWidth - 12 - width));
          const height = menuRef.current ? menuRef.current.offsetHeight : 360;
          setMenu(rect.top - 8 - 12 >= height || rect.top > window.innerHeight - rect.bottom
            ? { left, bottom: window.innerHeight - rect.top + 8 }
            : { left, top: rect.bottom + 8 });
        };
        place();
        // Measured again once the list has rendered, so the flip uses its real height.
        const frame = requestAnimationFrame(place);
        const onDown = event => {
          if (buttonRef.current && buttonRef.current.contains(event.target)) return;
          if (event.target instanceof Element && event.target.closest('.fmg-pill-menu')) return;
          setOpen(false);
        };
        const onKey = event => { if (event.key === 'Escape') setOpen(false); };
        document.addEventListener('mousedown', onDown, true);
        document.addEventListener('keydown', onKey, true);
        window.addEventListener('resize', place);
        window.addEventListener('scroll', place, true);
        return () => {
          cancelAnimationFrame(frame);
          document.removeEventListener('mousedown', onDown, true);
          document.removeEventListener('keydown', onKey, true);
          window.removeEventListener('resize', place);
          window.removeEventListener('scroll', place, true);
        };
      }, [open]);

      const t = pillText;
      // Re-read on open so a settings edit made in another surface is visible.
      const toggle = () => { if (!open) void load(); setOpen(!open); };
      const select = async (providerName, modelName) => {
        if (pending) return;
        const currentDefaultModel = view?.default_model || view?.default_provider_model || '';
        if (view && providerName === view.default_provider && modelName === currentDefaultModel) {
          setOpen(false);
          return;
        }
        setPending(true); setError('');
        try {
          const next = await request(ROUTE, {
            method: 'PUT',
            body: JSON.stringify({
              revision: view.revision,
              changes: { default_provider: providerName, default_model: modelName },
            }),
          });
          setView(next); setOpen(false);
          notifyConfigChanged(next);
        } catch (e) {
          setError(e.message);
          if (e.status === 409) void load();
        } finally { setPending(false); }
      };

      if (!view || view.show_provider_pill === false) return null;
      const enabledProviders = view.providers.filter(provider => provider.enabled);
      if (!enabledProviders.length) return null;
      const options = [];
      for (const provider of enabledProviders) {
        const ready = Boolean(provider.api_key_set || provider.api_key_env);
        const enabledModels = providerModelsOf(provider).filter(m => m.enabled !== false && m.model);
        const rows = enabledModels.length ? enabledModels : [{ model: provider.model || '', transport: provider.transport || '', stream: provider.stream === true }];
        for (const entry of rows) {
          options.push({
            key: `${provider.name}\0${entry.model}`,
            provider: provider.name,
            model: entry.model,
            transport: entry.transport,
            stream: entry.stream === true,
            ready,
            multiModel: rows.length > 1,
          });
        }
      }
      if (!options.length) return null;
      const activeDefaultModel = view.default_model || view.default_provider_model || '';
      const current = options.find(o => o.provider === view.default_provider && o.model === activeDefaultModel)
        || options.find(o => o.provider === view.default_provider)
        || options[0];
      const pillLabel = current.multiModel && current.model
        ? `${current.provider} · ${current.model}`
        : current.provider;
      return h('div', { className: 'fmg-pill' },
        h('button', {
          type: 'button', ref: buttonRef, className: `fmg-pill-button${open ? ' is-open' : ''}`,
          'aria-haspopup': 'menu', 'aria-expanded': open,
          title: `${current.provider} · ${current.model || '—'}`,
          onClick: toggle,
        },
          pillIcon(),
          h('span', { className: 'fmg-pill-label' }, pillLabel),
          h('span', { className: 'fmg-pill-caret', 'aria-hidden': true },
            h('svg', { width: 10, height: 10, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' },
              h('path', { d: 'M4 10l4-4 4 4' })))),
        open && menu ? portal(h('div', { ref: menuRef, className: 'fmg-pill-menu', role: 'menu', 'aria-label': t('pillTitle'), style: menu },
          h('div', { className: 'fmg-pill-list' },
            options.map(option => {
              const active = option.key === current.key;
              return h('button', {
                key: option.key, type: 'button', role: 'menuitemradio', 'aria-checked': active,
                className: 'fmg-pill-option', disabled: pending,
                title: `${option.provider} · ${option.model || '—'}${option.stream ? ' · SSE' : ''}${option.ready ? '' : ` · ${t('pillKeyMissing')}`}`,
                onClick: () => { void select(option.provider, option.model); },
              },
                h('span', { className: 'fmg-pill-text' },
                  h('span', { className: 'fmg-pill-provider' }, option.provider),
                  h('span', { className: 'fmg-pill-sep', 'aria-hidden': true }, '·'),
                  h('span', { className: 'fmg-pill-model' }, option.model || '—')),
                h('span', { className: 'fmg-pill-check', 'aria-hidden': true }, active
                  ? h('svg', {
                    width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor',
                    strokeWidth: 2.2, strokeLinecap: 'round', strokeLinejoin: 'round',
                  }, h('path', { d: 'M2.5 8.5l3.5 3.5 7-8' }))
                  : null));
            })),
          error ? h('div', { className: 'fmg-pill-error', role: 'alert' }, `${t('pillSwitchFailed')}: ${error}`) : null)) : null);
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => {
          if (document.querySelector(`style[data-plugin-css="${CSS_ID}"]`)) return () => {};
          const style = document.createElement('style');
          style.dataset.plugin = 'dsh-fmage';
          style.dataset.pluginCss = CSS_ID;
          style.textContent = CSS;
          document.head.append(style);
          return () => style.remove();
        }, 'fmage: settings styles');
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'fmage: settings dictionaries');
        // From load on, not only after a first save: any picture may be edited.
        ctx.effect(() => watchOriginals(), 'fmage: original sidecar');
        const t = ctx.locale.bind(NS);
        pillText = t;
        annText = t;
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: 'fmage', order: 18, label: () => t('nav'), locale: NS,
        }, FmageSection));
        // Official composer seat beside the model picker; a host without the
        // conversation UI never declares this slot, so the pill simply never mounts.
        ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
          name: 'conversation.input.right', id: 'fmage-provider', order: 20, label: () => t('pill'),
        }, ProviderPill));
        // Deferred so a host without the right sidebar keeps the rest of the
        // plugin. The tab type carries a guide entry, so the sidebar's start
        // page lists the workbench as a card instead of a composer button.
        if (typeof ctx.inject !== 'function') return;
        ctx.inject(['sidebarRightTabs'], owner => {
          const tabs = owner.get('sidebarRightTabs');
          if (!tabs || typeof tabs.register !== 'function') return;
          owner.effect(() => tabs.register({
            id: ANN_TAB_ID,
            kind: ANN_KIND,
            priority: 'extension',
            title: () => t('annTitle'),
            // Title only: the card reads as a tool name, not a feature blurb.
            guide: [{ id: 'annotation', order: 90, title: () => t('annTitle') }],
          }), 'fmage: annotation tab type');
          owner.slots.inject('sidebar.right.pane.tab', () => owner.slots.register({
            name: 'sidebar.right.pane.tab',
            key: ANN_TAB_ID,
          }, AnnotationPanel));
        });
      },
    };
  },
});
