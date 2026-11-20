// Loads the browser half through the published __ModuleLoader__ protocol with the
// DSH checkout's React; skipped when no checkout is available.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import vm from 'node:vm';

const DSH = process.env.FMAGE_DSH_SOURCE || 'D:/deepseek-harness';
const reactDom = join(DSH, 'node_modules/.pnpm/react-dom@18.3.1_react@18.3.1/node_modules/react-dom');
const available = existsSync(reactDom);

function loadClient(requireFrom) {
  let registered;
  const source = readFileSync(new URL('../adapters/deepseek/client.js', import.meta.url), 'utf8');
  const style = { dataset: {}, remove() {} };
  const document = { querySelector: () => null, createElement: () => style, head: { append() {} } };
  vm.runInNewContext(source, { window: { __ModuleLoader__: { load: entry => { registered = entry; } } }, document });
  assert.equal(registered.id, 'dsh-fmage');
  const primitives = {
    Button: ({ children, ...props }) => requireFrom('react').createElement('button', props, children),
    Switch: ({ checked, label }) => requireFrom('react').createElement('button', { role: 'switch', 'aria-checked': checked, 'aria-label': label }),
  };
  return { plugin: registered.factory(id => id === '@deepseek-ai/dsh-client-ui-primitives' ? primitives : requireFrom(id)), style };
}

test('client.js parses cleanly, matches zh/en locale keys and renders settings without DSH checkout', () => {
  let stateHook = initial => [typeof initial === 'function' ? initial() : initial, () => {}];
  const reactStub = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: initial => stateHook(initial),
    useEffect: () => {},
    useCallback: fn => fn,
    useRef: current => ({ current }),
  };
  const { plugin, style } = loadClient(id => (id === 'react' ? reactStub : {}));
  let dictionaries; let component;
  const ctx = {
    effect: fn => fn(),
    inject: () => {},
    get: () => undefined,
    locale: { register: (ns, dicts) => { dictionaries = { ns, dicts }; return () => {}; }, bind: () => key => dictionaries.dicts.zh[key] ?? key },
    slots: {
      inject: (_name, cb) => cb(),
      register: (options, c) => { if (options.name === 'settings.section') component = c; },
    },
  };
  plugin.apply(ctx);
  assert.deepEqual([...Object.keys(dictionaries.dicts.zh)].sort(), [...Object.keys(dictionaries.dicts.en)].sort());
  assert.match(style.textContent, /\.fmg-effective\{/);
  // Loading state renders cleanly.
  const loadingTree = component({ t: key => dictionaries.dicts.zh[key] ?? key, close() {} });
  assert.equal(loadingTree.type, 'section');
  // Loaded state (with mocked useState returning view/draft) renders without ReferenceError.
  let stateCall = 0;
  const sampleView = {
    path: '/Users/demo/providers.json', exists: true, revision: 'r1', config_source: 'FMAGE_CONFIG',
    active_providers: ['808-SD'], default_provider: '808-SD', default_provider_model: 'seedream-5.5',
    transports: ['openai-images', 'seedream'], runninghubOrigins: ['https://www.runninghub.ai'], instanceTypes: ['default'],
    providers: [{ name: '808-SD', enabled: true, transport: 'seedream', base_url: 'https://relay.invalid/v1', model: 'seedream-5.5', api_key_set: true, api_key_masked: 'sk-***', api_key_env: '' }],
    workflow_connections: [], workflows: [], active_workflow: null, output_dir: '', cache_dir: '', retry_on_failure: false, retry_count: 2, complexity: false,
  };
  const sampleDraft = {
    providers: [{ id: 'p1', from: '808-SD', name: '808-SD', enabled: true, transport: 'seedream', base_url: 'https://relay.invalid/v1', model: 'seedream-5.5', api_key: '', api_key_set: true, api_key_masked: 'sk-***', api_key_env: '', revealed: null }],
    defaultProvider: 'p1', showProviderPill: true, connections: [], workflows: [], defaultWorkflow: null,
    output_dir: '', cache_dir: '', retry_on_failure: false, retry_count: 2, complexity: false,
  };
  stateHook = initial => {
    stateCall += 1;
    if (stateCall === 1) return [sampleView, () => {}];
    if (stateCall === 2) return [sampleDraft, () => {}];
    if (stateCall === 8) return ['settings', () => {}];
    return [typeof initial === 'function' ? initial() : initial, () => {}];
  };
  const loadedTree = component({ t: key => dictionaries.dicts.zh[key] ?? key, close() {} });
  const serialized = JSON.stringify(loadedTree);
  assert.match(serialized, /FMAGE_CONFIG 覆盖/);
  assert.match(serialized, /808-SD/);
  assert.match(serialized, /导出副本（不含密钥）/);
  assert.match(serialized, /从外部 providers\.json 副本应用到本机/);
});

test('client registers the Fmage settings section and renders its loading state', { skip: !available && 'DSH checkout not found' }, () => {
  const requireReact = createRequire(join(reactDom, 'package.json'));
  const { plugin, style } = loadClient(id => requireReact(id));
  assert.deepEqual([...plugin.inject], ['slots', 'locale']);
  let dictionaries; let registration; let component;
  const pills = [];
  const injected = [];
  const effects = [];
  const tabTypes = [];
  const tabBodies = [];
  const injects = [];
  const ctx = {
    effect: fn => effects.push(fn()),
    inject: (names, cb) => { injects.push(names); },
    get: () => undefined,
    locale: { register: (ns, dicts) => { dictionaries = { ns, dicts }; return () => {}; }, bind: () => key => dictionaries.dicts.zh[key] ?? key },
    slots: {
      inject: (name, cb) => { injected.push(name); cb(); },
      register: (options, c) => {
        if (options.name === 'settings.section') { registration = options; component = c; }
        else if (options.name === 'sidebar.right.pane.tab') tabBodies.push({ options, component: c });
        else pills.push({ options, component: c });
      },
    },
    // The sidebar services resolve through ctx.inject; simulate the owner side.
    injectOwner: null,
  };
  plugin.apply(ctx);
  assert.deepEqual(injected, ['settings.section', 'conversation.input.right']);
  assert.equal(JSON.stringify(injects), JSON.stringify([['sidebarRightTabs']]));
  assert.equal(registration.id, 'fmage');
  assert.equal(registration.locale, 'settings.fmage');
  assert.equal(registration.label(), 'Fmage 生图');
  assert.deepEqual(pills.map(entry => entry.options.id), ['fmage-provider']);
  assert.equal(pills[0].options.label(), '生图');
  assert.equal(typeof pills[0].component, 'function');
  assert.equal(tabBodies.length, 0, 'tab body only registers once the sidebar services resolve');
  assert.deepEqual([...Object.keys(dictionaries.dicts.zh)].sort(), [...Object.keys(dictionaries.dicts.en)].sort());
  // Fixed frame: the section fills the host's options column, the title/tabs
  // and action bar stay out of the scroll region, and only the panel scrolls.
  assert.match(style.textContent, /\.fmg\{[^}]*height:100%/);
  assert.match(style.textContent, /\.fmg-top\{[^}]*flex:none/);
  assert.match(style.textContent, /\.fmg-panel\{[^}]*flex:1 1 0[^}]*overflow-y:auto/);
  assert.match(style.textContent, /\.fmg-bar\{[^}]*flex:none/);
  const { renderToString } = requireReact('react-dom/server');
  const html = renderToString(requireReact('react').createElement(component, { t: key => dictionaries.dicts.zh[key], close() {} }));
  assert.match(html, /Fmage 生图/);
  assert.match(html, /读取中/);
});

test('the sidebar tab body only appears when the right sidebar services resolve', { skip: !available && 'DSH checkout not found' }, () => {
  const requireReact = createRequire(join(reactDom, 'package.json'));
  const { plugin } = loadClient(id => requireReact(id));
  let dictionaries;
  let registration;
  let tabBody;
  const calls = [];
  const owner = {
    get: name => (name === 'sidebarRightTabs'
      ? { register: definition => { registration = definition; return () => {}; } }
      : undefined),
    effect: fn => { calls.push('effect'); fn(); },
    slots: {
      inject: (name, cb) => { calls.push(name); cb(); },
      register: (options, component) => { if (options.name === 'sidebar.right.pane.tab') tabBody = { options, component }; return () => {}; },
    },
  };
  const ctx = {
    effect: fn => { fn(); },
    inject: (names, cb) => { if (names.includes('sidebarRightTabs')) cb(owner); },
    locale: { register: (ns, dicts) => { dictionaries = dicts; return () => {}; }, bind: () => key => dictionaries.zh[key] ?? key },
    slots: {
      inject: (name, cb) => {
        if (name === 'settings.section' || name === 'conversation.input.right') cb();
      },
      register: () => () => {},
    },
  };
  plugin.apply(ctx);
  assert.equal(registration.id, 'dsh-fmage/annotation');
  assert.equal(registration.kind, 'fmage-annotation');
  assert.equal(registration.priority, 'extension');
  // The start page lists the workbench as a card; the composer row stays clean.
  assert.equal(Array.isArray(registration.guide), true);
  assert.equal(registration.guide.length, 1);
  assert.equal(registration.guide[0].id, 'annotation');
  assert.equal(registration.guide[0].order, 90);
  assert.equal(registration.guide[0].title(), 'Fmage 工作台');
  assert.equal(registration.guide[0].description, undefined, 'the card carries no description line');
  assert.ok(tabBody);
  assert.equal(tabBody.options.key, 'dsh-fmage/annotation');
  assert.equal(typeof tabBody.component, 'function');

  const { renderToString } = requireReact('react-dom/server');
  const html = renderToString(requireReact('react').createElement(tabBody.component, {
    inputActions: { insertText: () => false, captureInsertion: () => ({}) },
  }));
  assert.match(html, /fmg-ann/);
  assert.match(html, /fmg-ann-empty/);

  const render = initialMenu => renderToString(requireReact('react').createElement(tabBody.component, {
    inputActions: { insertText: () => false, captureInsertion: () => ({}) },
    initialSource: { url: 'about:blank', name: 'cat.png', draftIndex: 0, width: 640, height: 480 },
    initialMenu,
  }));
  const bars = html => (html.match(/class="fmg-ann-bar"/g) || []).length;

  // Main bar: icon + label for 标注 / 添加评论 / 分层·合成 / 保存, no slider.
  const loaded = render();
  assert.equal(bars(loaded), 1, 'exactly one toolbar');
  assert.match(loaded, /viewBox="0 0 640 480"/);
  for (const label of ['标注', '添加评论', '分层', '保存']) {
    assert.match(loaded, new RegExp(`<svg[^>]*>(?:<path[^>]*>(?:</path>)?)+</svg><span[^>]*>${label}<`), `${label} carries an icon`);
  }
  assert.match(loaded, /<span class="is-on">合成<\/span>/, 'the toggle highlights the active half');
  assert.match(loaded, /class="fmg-ann-sep"[^>]*><\/span><button[^>]*class="fmg-ann-save"/, 'a separator keeps 保存 apart');
  assert.doesNotMatch(loaded, /fmg-ann-slider/, 'the stroke slider belongs to the draw menu');
  assert.match(loaded, /mask id="fmg-ann-erase"/, 'eraser strokes are a real mask');
  assert.doesNotMatch(loaded, /aria-label="画笔"/, 'tools are behind the submenu');

  const draw = render('draw');
  assert.equal(bars(draw), 1, 'the submenu replaces the bar, never adds one');
  for (const label of ['选择', '画笔', '箭头', '文字', '换颜色', '橡皮', '撤销', '重做', '完成']) {
    assert.match(draw, new RegExp(`aria-label="${label}"`), `draw bar has ${label}`);
  }
  assert.match(draw, /role="slider"[^>]*aria-valuenow="6"/, 'the slider shows with the pen');
  assert.doesNotMatch(draw, />保存</, 'saving lives on the main bar');

  const comment = render('comment');
  assert.equal(bars(comment), 1);
  assert.match(comment, />点击图像以添加评论</);
  assert.match(comment, />完成</);
  assert.doesNotMatch(comment, /fmg-ann-slider/);
});
