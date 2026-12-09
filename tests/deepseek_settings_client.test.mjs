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

function loadClient(requireFrom, globals = {}) {
  let registered;
  const source = readFileSync(new URL('../adapters/deepseek/client.js', import.meta.url), 'utf8');
  const style = { dataset: {}, remove() {} };
  const document = { querySelector: () => null, createElement: () => style, head: { append() {} } };
  vm.runInNewContext(source, { window: { localStorage: globals.localStorage, __ModuleLoader__: { load: entry => { registered = entry; } } }, document, ...globals });
  assert.equal(registered.id, 'dsh-fmage');
  const primitives = {
    Button: ({ children, ...props }) => requireFrom('react').createElement('button', props, children),
    Switch: ({ checked, label }) => requireFrom('react').createElement('button', { role: 'switch', 'aria-checked': checked, 'aria-label': label }),
  };
  return { plugin: registered.factory(id => id === '@deepseek-ai/dsh-client-ui-primitives' ? primitives : requireFrom(id)), style };
}

test('client.js parses cleanly, matches zh/en locale keys and renders settings without DSH checkout', async () => {
  let stateHook = initial => [typeof initial === 'function' ? initial() : initial, () => {}];
  const reactStub = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: initial => stateHook(initial),
    useEffect: () => {},
    useCallback: fn => fn,
    useRef: current => ({ current }),
  };
  let outcome = 'current', calls = 0, mountedEffect, captureEffect = false;
  const preferences = new Map();
  const localStorage = { getItem: k => preferences.get(k) ?? null, setItem: (k, v) => preferences.set(k, v) };
  reactStub.useEffect = fn => { if (captureEffect) mountedEffect = fn; };
  const { plugin, style } = loadClient(id => (id === 'react' ? reactStub : {}), { AbortController, localStorage, fetch: async (url, opts) => {
    assert.equal(url, 'api/fmage.version'); assert.equal(opts.method, 'POST'); calls++;
    if (outcome === null) throw Error('offline');
    return Response.json({ status: outcome, repository: 'lhc1119692022/fmage', installSpec: 'github:lhc1119692022/fmage', installed: '1.0.0', latest: '1.1.0' });
  } });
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
  assert.match(style.textContent, /\.fmg-ann-stage\{[^}]*radial-gradient/, 'workbench stage renders a subtle dot-grid background');
  assert.match(style.textContent, /\.fmg-ann-bar\{[^}]*border-radius:999px/, 'workbench toolbar uses pill shape');
  assert.match(style.textContent, /\.fmg-ann-knob\{[^}]*border-radius:50%/, 'brush slider knob is strictly circular');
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
  assert.match(serialized, /\/Users\/demo\/providers\.json/);
  assert.match(serialized, /在输入栏显示生图胶囊/);
  assert.match(serialized, /Google 搜索增强 \(Google Search\)/);
  assert.match(serialized, /导出副本（不含密钥）/);
  assert.match(serialized, /从外部 providers\.json 副本应用到本机/);
  const effectiveBar = loadedTree.children[0].children.find(node => node?.props?.className === 'fmg-effective');
  assert.ok(effectiveBar, 'single-row effective config + release bar is rendered');
  const notice = effectiveBar.children.find(node => node?.type?.name === 'ReleaseNotice');
  assert.ok(notice, 'ReleaseNotice sits inside the same single top bar');
  const states = []; let index = 0;
  stateHook = initial => {
    const i = index++;
    if (!(i in states)) states[i] = typeof initial === 'function' ? initial() : initial;
    return [states[i], val => { states[i] = val; }];
  };
  const render = () => { index = 0; return notice.type(notice.props); };
  captureEffect = true;
  render();
  const unmount = mountedEffect();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  assert.equal(render().children[0].children[0], '已是最新');
  unmount();
  // Respects stored opt-out without rendering a cluttered checkbox in the top bar.
  preferences.set('dsh-fmage:check-releases-on-settings', '0');
  states.length = 0;
  render();
  mountedEffect();
  assert.equal(calls, 1);
  for (const [status, expectedText, expectedTitle] of [
    ['update', /新版本 1\.1\.0/, /1\.0\.0 → 1\.1\.0.*github:lhc1119692022\/fmage/],
    ['current', /已是最新/, /v1\.0\.0/],
    ['unpublished', /未发布/, /lhc1119692022\/fmage/],
    [null, /检查失败/, /.*/],
  ]) {
    outcome = status;
    await render().children[1].props.onClick();
    const statusNode = render().children[0];
    assert.match(statusNode.children[0], expectedText);
    assert.match(statusNode.props.title || '', expectedTitle);
  }
  assert.equal(calls, 5);
});

test('settings prepends new providers at top, exposes per-model stream=true, and pill switches provider+model', async () => {
  let stateValues = [];
  let stateIndex = 0;
  const setStateFns = [];
  const reactStub = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: initial => {
      const idx = stateIndex++;
      if (!(idx in stateValues)) stateValues[idx] = typeof initial === 'function' ? initial() : initial;
      const setter = next => {
        stateValues[idx] = typeof next === 'function' ? next(stateValues[idx]) : next;
      };
      setStateFns[idx] = setter;
      return [stateValues[idx], setter];
    },
    useEffect: () => {},
    useCallback: fn => fn,
    useRef: current => ({ current }),
  };

  let lastPut = null;
  const multiView = {
    path: '/demo/providers.json', exists: true, revision: 'rev-1', config_source: 'host-default',
    active_providers: ['Hub'], default_provider: 'Hub', default_model: 'gpt-image-2.5', default_provider_model: 'gpt-image-2.5',
    show_provider_pill: true,
    transports: ['openai-images', 'seedream', 'gemini-generate-content', 'midjourney'],
    runninghubOrigins: ['https://www.runninghub.ai'], instanceTypes: ['default'],
    providers: [{
      name: 'Hub', enabled: true, transport: 'openai-images', base_url: 'https://hub.example/v1', model: 'gpt-image-2.5',
      stream: true, async_mode: false, api_key_set: true, api_key_masked: 'sk-***', api_key_env: '',
      models: [
        { model: 'gpt-image-2.5', transport: 'openai-images', enabled: true, stream: true, async_mode: false },
        { model: 'gemini-3.1-flash-image', transport: 'gemini-generate-content', enabled: true, stream: false, async_mode: false },
        { model: 'mj-v8.2', transport: 'midjourney', enabled: false, stream: false, async_mode: true },
      ],
    }],
    workflow_connections: [], workflows: [], active_workflow: null, output_dir: '', cache_dir: '',
    retry_on_failure: false, retry_count: 2, complexity: false,
  };

  let registered;
  const source = readFileSync(new URL('../adapters/deepseek/client.js', import.meta.url), 'utf8');
  const style = { dataset: {}, remove() {} };
  const doc = { querySelector: () => null, createElement: () => style, head: { append() {} }, addEventListener() {}, removeEventListener() {} };
  const fetchStub = async (_url, init) => {
    if (init && init.method === 'PUT') {
      lastPut = JSON.parse(init.body);
      return { ok: true, status: 200, json: async () => ({ ...multiView, ...lastPut.changes }) };
    }
    return { ok: true, status: 200, json: async () => multiView };
  };
  vm.runInNewContext(source, {
    window: { __ModuleLoader__: { load: entry => { registered = entry; } }, innerWidth: 1200, innerHeight: 800, addEventListener() {}, removeEventListener() {} },
    document: doc,
    fetch: fetchStub,
  });
  const primitives = {
    Button: ({ children, ...props }) => reactStub.createElement('button', props, children),
    Switch: ({ checked, disabled, label, onChange }) => reactStub.createElement('button', { role: 'switch', 'aria-checked': checked, disabled, 'aria-label': label, onClick: () => onChange?.(!checked) }),
  };
  const plugin = registered.factory(id => id === '@deepseek-ai/dsh-client-ui-primitives' ? primitives : id === 'react' ? reactStub : {});
  let dictionaries; let settingsComp; let pillComp;
  plugin.apply({
    effect: fn => fn(),
    inject: () => {},
    get: () => undefined,
    locale: { register: (ns, dicts) => { dictionaries = { ns, dicts }; return () => {}; }, bind: () => key => dictionaries.dicts.zh[key] ?? key },
    slots: {
      inject: (_name, cb) => cb(),
      register: (options, c) => {
        if (options.name === 'settings.section') settingsComp = c;
        if (options.id === 'fmage-provider') pillComp = c;
      },
    },
  });

  const findNodes = (node, pred, out = []) => {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) { node.forEach(item => findNodes(item, pred, out)); return out; }
    if (pred(node)) out.push(node);
    if (Array.isArray(node.children)) findNodes(node.children, pred, out);
    return out;
  };
  const t = key => dictionaries.dicts.zh[key] ?? key;

  // 1. Render Settings on providers tab with multi-model card open, then click "添加提供商" -> prepends at index 0.
  const hubDraft = {
    providers: [{
      id: 'p-hub', from: 'Hub', name: 'Hub', enabled: true, transport: 'openai-images', base_url: 'https://hub.example/v1', model: 'gpt-image-2.5',
      stream: true, async_mode: false, api_key: undefined, api_key_set: true, api_key_masked: 'sk-***', api_key_env: '', revealed: null,
      models: [
        { id: 'm1', from_model: 'gpt-image-2.5', model: 'gpt-image-2.5', transport: 'openai-images', enabled: true, stream: true, async_mode: false },
        { id: 'm2', from_model: 'gemini-3.1-flash-image', model: 'gemini-3.1-flash-image', transport: 'gemini-generate-content', enabled: true, stream: false, async_mode: false },
        { id: 'm3', from_model: 'mj-v8.2', model: 'mj-v8.2', transport: 'midjourney', enabled: false, stream: false, async_mode: true },
      ],
    }],
    defaultProvider: 'p-hub', defaultModel: 'm1', showProviderPill: true,
    connections: [], workflows: [], defaultWorkflow: null,
    output_dir: '', cache_dir: '', retry_on_failure: false, retry_count: '2', complexity: false,
  };
  stateValues = [multiView, hubDraft, false, false, '', '', false, 'providers', 'merge', null, new Set(['p-hub']), { list: null, from: null, over: null, pos: null }];
  stateIndex = 0;
  const tree = settingsComp({ t, close() {} });
  assert.doesNotMatch(JSON.stringify(tree), /在输入栏显示生图胶囊/, 'pill switch lives in Settings tab, not Providers tab');
  // Expand the ProviderCard element to inspect its drag handle and stream=true controls.
  const providerCards = findNodes(tree, n => typeof n.type === 'function' && n.type.name === 'ProviderCard');
  assert.equal(providerCards.length, 1);
  assert.equal(providerCards[0].props.showHandle, true, 'drag handle is visible by default without an Advanced toggle');
  const savedIndex = stateIndex;
  const cardTree = providerCards[0].type(providerCards[0].props);
  stateIndex = savedIndex;
  const streamToggles = findNodes(cardTree, n => String(n.props?.className || '').split(' ').includes('fmg-stream-toggle'));
  assert.equal(streamToggles.length, 3, 'every model row renders a stream=true toggle');
  assert.equal(streamToggles[0].props['data-disabled'], 'false');
  assert.equal(streamToggles[2].props['data-disabled'], 'true', 'midjourney disables stream=true');
  // Compact layout: name + Base URL share one row, API key + model actions share one row,
  // and each model row puts identity on line 1, labelled switches and text actions on line 2.
  const pairRow = findNodes(cardTree, n => n.props?.className === 'fmg-row-pair')[0];
  assert.match(JSON.stringify(pairRow), /名称[\s\S]*Base URL/);
  const keyRow = findNodes(cardTree, n => n.props?.className === 'fmg-row-key')[0];
  assert.match(JSON.stringify(keyRow), /API Key[\s\S]*拉取上游模型[\s\S]*添加模型/);
  const lines = findNodes(cardTree, n => n.props?.className === 'fmg-model-line');
  assert.equal(lines.length, 3);
  assert.match(JSON.stringify(lines[0]), /"Model"[\s\S]*"Transport"/);
  const bars = findNodes(cardTree, n => n.props?.className === 'fmg-model-bar');
  assert.equal(bars.length, 3);
  const defaultBar = JSON.stringify(bars[0]);
  for (const part of ['"启用"', '流式输出', 'fmg-default-badge', '默认模型', '移除模型']) {
    assert.match(defaultBar, new RegExp(part), `model bar shows ${part}`);
  }
  assert.match(JSON.stringify(bars[1]), /"设为默认"/, 'non-default models show a text action');
  assert.match(JSON.stringify(bars[2]), /不支持/, 'midjourney explains why streaming is off');

  // Click "添加提供商" button -> new card prepends to index 0 (top of the list).
  const addBtn = findNodes(tree, n => n.props?.onClick && n.children?.includes('添加提供商'))[0];
  assert.ok(addBtn, 'add provider button exists');
  addBtn.props.onClick();
  assert.equal(stateValues[1].providers.length, 2);
  assert.equal(stateValues[1].providers[0].from, null, 'new provider is prepended at index 0');
  assert.equal(stateValues[1].providers[1].name, 'Hub', 'existing provider shifts below');

  // 2. Render ProviderPill open: only enabled models (2 of 3) appear, clicking second writes default_provider + default_model.
  stateValues = [multiView, true, false, '', { left: 10, bottom: 10 }];
  stateIndex = 0;
  const pillTree = pillComp();
  const menuOptions = findNodes(pillTree, n => n.props?.role === 'menuitemradio');
  assert.equal(menuOptions.length, 2, 'disabled model mj-v8.2 is excluded from composer pill');
  await menuOptions[1].props.onClick();
  assert.deepEqual(lastPut.changes, { default_provider: 'Hub', default_model: 'gemini-3.1-flash-image' });
});

test('model blocks only exist when added, and changed credentials prune models upstream no longer lists', async () => {
  let stateValues = [];
  let stateIndex = 0;
  const reactStub = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: initial => {
      const idx = stateIndex++;
      if (!(idx in stateValues)) stateValues[idx] = typeof initial === 'function' ? initial() : initial;
      return [stateValues[idx], next => { stateValues[idx] = typeof next === 'function' ? next(stateValues[idx]) : next; }];
    },
    useEffect: () => {},
    useCallback: fn => fn,
    useRef: current => ({ current }),
  };
  const view = {
    path: '/demo/providers.json', exists: true, revision: 'rev-1', config_source: 'host-default',
    active_providers: ['Hub'], default_provider: 'Hub', default_model: 'gpt-image-2.5', show_provider_pill: true,
    transports: ['openai-images', 'seedream', 'gemini-generate-content', 'midjourney'],
    runninghubOrigins: ['https://www.runninghub.ai'], instanceTypes: ['default'],
    providers: [], workflow_connections: [], workflows: [], active_workflow: null, output_dir: '', cache_dir: '',
    retry_on_failure: false, retry_count: 2, complexity: false,
  };
  let lastPut = null;
  const modelCalls = [];
  const upstream = {
    'openai-images': ['gpt-image-2', 'gpt-image-2.6'],
    'gemini-generate-content': ['gemini-3.1-flash-image'],
  };
  const fetchStub = async (url, init) => {
    if (url === 'api/fmage.models') {
      const body = JSON.parse(init.body);
      modelCalls.push(body);
      assert.equal(body.api_key, 'sk-new', 'pruning asks with the newly typed key');
      return { ok: true, status: 200, json: async () => ({ models: upstream[body.transport] || [] }) };
    }
    if (init && init.method === 'PUT') {
      lastPut = JSON.parse(init.body);
      return { ok: true, status: 200, json: async () => view };
    }
    return { ok: true, status: 200, json: async () => view };
  };
  let registered;
  const source = readFileSync(new URL('../adapters/deepseek/client.js', import.meta.url), 'utf8');
  const style = { dataset: {}, remove() {} };
  const doc = { querySelector: () => null, createElement: () => style, head: { append() {} }, addEventListener() {}, removeEventListener() {} };
  vm.runInNewContext(source, {
    window: { __ModuleLoader__: { load: entry => { registered = entry; } }, innerWidth: 1200, innerHeight: 800, addEventListener() {}, removeEventListener() {} },
    document: doc,
    fetch: fetchStub,
  });
  const primitives = {
    Button: ({ children, ...props }) => reactStub.createElement('button', props, children),
    Switch: ({ checked, label }) => reactStub.createElement('button', { role: 'switch', 'aria-checked': checked, 'aria-label': label }),
  };
  const plugin = registered.factory(id => id === '@deepseek-ai/dsh-client-ui-primitives' ? primitives : id === 'react' ? reactStub : {});
  let dictionaries; let settingsComp;
  plugin.apply({
    effect: fn => fn(), inject: () => {}, get: () => undefined,
    locale: { register: (ns, dicts) => { dictionaries = { ns, dicts }; return () => {}; }, bind: () => key => dictionaries.dicts.zh[key] ?? key },
    slots: { inject: (_name, cb) => cb(), register: (options, c) => { if (options.name === 'settings.section') settingsComp = c; } },
  });
  const t = (key, params) => String(dictionaries.dicts.zh[key] ?? key).replace(/\{(\w+)\}/g, (all, name) => (params && name in params ? String(params[name]) : all));
  const findNodes = (node, pred, out = []) => {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) { node.forEach(item => findNodes(item, pred, out)); return out; }
    if (pred(node)) out.push(node);
    if (Array.isArray(node.children)) findNodes(node.children, pred, out);
    return out;
  };
  const IDLE_DRAG = { list: null, from: null, over: null, pos: null };
  const renderSettings = (draft, extra = {}) => {
    stateValues = [view, draft, true, false, '', '', false, 'providers', 'merge', null, new Set(draft.providers.map(p => p.id)), IDLE_DRAG];
    Object.assign(stateValues, extra);
    stateIndex = 0;
    return settingsComp({ t, close() {} });
  };
  const renderCard = (tree, cardState = []) => {
    const card = findNodes(tree, n => typeof n.type === 'function' && n.type.name === 'ProviderCard')[0];
    const saved = stateIndex;
    const cardStateStart = stateValues.length;
    cardState.forEach((value, offset) => { stateValues[cardStateStart + offset] = value; });
    stateIndex = cardStateStart;
    const cardTree = card.type(card.props);
    stateIndex = saved;
    return { card, cardTree, cardStateStart };
  };
  const emptyDraft = {
    providers: [], defaultProvider: null, defaultModel: null, showProviderPill: true,
    connections: [], workflows: [], defaultWorkflow: null,
    output_dir: '', cache_dir: '', retry_on_failure: false, retry_count: '2', complexity: false,
  };

  // 1. A new provider starts without any model block.
  const tree = renderSettings(emptyDraft);
  findNodes(tree, n => n.props?.onClick && n.children?.includes('添加提供商'))[0].props.onClick();
  const created = stateValues[1].providers[0];
  assert.equal(created.models.length, 0, 'new providers carry no blank model');
  let rendered = renderCard(renderSettings(stateValues[1]));
  assert.equal(findNodes(rendered.cardTree, n => n.props?.className === 'fmg-model-list').length, 0, 'no model block without models');
  // Labels sit in front of their inputs and the key toggle lives inside the key field.
  const pair = findNodes(rendered.cardTree, n => n.props?.className === 'fmg-row-pair')[0];
  assert.deepEqual(pair.children.map(n => n.type), ['label', 'input', 'label', 'input']);
  const fetchIcon = findNodes(rendered.cardTree, n => n.props?.label === '拉取上游模型')[0];
  assert.ok(fetchIcon, 'fetching is an icon button');
  assert.equal(typeof fetchIcon.type, 'function');
  // "添加模型" adds the blank block by hand.
  const draftWithNew = stateValues[1];
  findNodes(rendered.cardTree, n => n.children?.includes('添加模型'))[0].props.onClick();
  assert.equal(stateValues[1].providers[0].models.length, 1);
  assert.equal(stateValues[1].providers[0].models[0].model, '');
  rendered = renderCard(renderSettings(stateValues[1]));
  assert.equal(findNodes(rendered.cardTree, n => n.props?.className === 'fmg-model-list').length, 1, 'the added block shows');
  // The only model can be removed again, which hides the block.
  findNodes(rendered.cardTree, n => n.children?.includes('移除模型'))[0].props.onClick();
  assert.equal(stateValues[1].providers[0].models.length, 0);
  // Saving a provider without models is refused locally with a clear message.
  stateValues[1] = { ...draftWithNew, providers: [{ ...draftWithNew.providers[0], name: 'Fresh', base_url: 'https://fresh.example/v1' }] };
  const blocked = renderSettings(stateValues[1]);
  lastPut = null;
  await findNodes(blocked, n => n.children?.includes('保存'))[0].props.onClick();
  assert.equal(lastPut, null, 'no PUT without a model');
  assert.match(stateValues[4], /至少需要一个模型/);

  // 2. A changed key on fetch drops models the new upstream does not list.
  const hub = {
    id: 'p-hub', from: 'Hub', name: 'Hub', enabled: true, transport: 'openai-images', base_url: 'https://hub.example/v1',
    saved_base_url: 'https://hub.example/v1', model: 'gpt-image-2.5', stream: false, async_mode: false,
    api_key: 'sk-new', api_key_set: true, api_key_masked: 'sk-***', api_key_env: '', revealed: null,
    models: [
      { id: 'm1', from_model: 'gpt-image-2.5', model: 'gpt-image-2.5', transport: 'openai-images', enabled: true, stream: false, async_mode: false },
      { id: 'm2', from_model: 'gemini-3.1-flash-image', model: 'gemini-3.1-flash-image', transport: 'gemini-generate-content', enabled: true, stream: false, async_mode: false },
      { id: 'm3', from_model: 'mj-v8.2', model: 'mj-v8.2', transport: 'midjourney', enabled: true, stream: false, async_mode: true },
      { id: 'm4', from_model: null, model: 'gpt-image-2', transport: 'openai-images', enabled: true, stream: false, async_mode: false },
    ],
  };
  const hubDraft = { ...emptyDraft, providers: [hub], defaultProvider: 'p-hub', defaultModel: 'm1' };
  rendered = renderCard(renderSettings(hubDraft));
  await findNodes(rendered.cardTree, n => n.props?.label === '拉取上游模型')[0].props.onClick();
  assert.deepEqual(modelCalls.map(c => c.transport).sort(), ['gemini-generate-content', 'openai-images'], 'midjourney is never listed');
  assert.deepEqual([...stateValues[1].providers[0].models.map(m => m.id)], ['m2', 'm3', 'm4']);
  assert.equal(stateValues[1].providers[0].model, 'gemini-3.1-flash-image', 'primary model follows the pruned list');
  assert.deepEqual([...stateValues[rendered.cardStateStart].pruned], ['gpt-image-2.5']);

  // 3. Saving directly also prunes first, then saves only supported models.
  modelCalls.length = 0;
  const withBlank = { ...hub, models: [...hub.models, { id: 'm5', from_model: null, model: '', transport: 'openai-images', enabled: true, stream: false, async_mode: false }] };
  const saveTree = renderSettings({ ...hubDraft, providers: [withBlank] });
  await findNodes(saveTree, n => n.children?.includes('保存'))[0].props.onClick();
  assert.ok(modelCalls.length >= 2, 'save checks the upstream lists first');
  assert.ok(lastPut, 'save goes through after pruning');
  assert.deepEqual(lastPut.changes.providers[0].models.map(m => m.model), ['gemini-3.1-flash-image', 'mj-v8.2', 'gpt-image-2'],
    'unlisted and blank models are not saved');
  assert.equal(lastPut.changes.default_model, 'gemini-3.1-flash-image', 'a pruned default falls back to the first enabled model');
  assert.match(stateValues[5], /gpt-image-2\.5/, 'the notice names the removed model');

  // 4. Unchanged credentials never trigger an upstream check on save.
  modelCalls.length = 0;
  const untouched = { ...hub, api_key: undefined };
  await findNodes(renderSettings({ ...hubDraft, providers: [untouched] }), n => n.children?.includes('保存'))[0].props.onClick();
  assert.equal(modelCalls.length, 0);
  assert.equal(lastPut.changes.providers[0].models.length, 4);
});

test('sidebar workbench separates Mask from Annotate, provides cancel buttons, and renders mask selection overlay', async () => {
  let stateValues = [];
  let stateIndex = 0;
  const setStateFns = [];
  const effects = [];
  const reactStub = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: initial => {
      const idx = stateIndex++;
      if (idx >= stateValues.length) stateValues.push(typeof initial === 'function' ? initial() : initial);
      const setter = val => { stateValues[idx] = typeof val === 'function' ? val(stateValues[idx]) : val; };
      setStateFns[idx] = setter;
      return [stateValues[idx], setter];
    },
    useEffect: fn => { effects.push(fn); },
    useCallback: fn => fn,
    useRef: current => ({ current }),
  };
  const preferences = new Map();
  const localStorage = { getItem: k => preferences.get(k) ?? null, setItem: (k, v) => preferences.set(k, v) };
  const sampleConfig = {
    default_provider: 'relay',
    default_model: 'gemini-nano-banana-3',
    providers: [{
      name: 'relay', enabled: true, transport: 'openai-images', model: 'gpt-image-2.5-sunburst',
      models: [
        { model: 'gpt-image-2.5-sunburst', transport: 'openai-images', enabled: true },
        { model: 'gemini-nano-banana-3', transport: 'gemini-generate-content', enabled: true },
      ],
    }],
  };
  const { plugin, style } = loadClient(id => (id === 'react' ? reactStub : {}), {
    localStorage,
    fetch: async () => Response.json(sampleConfig),
  });

  let dictionaries; let panelComponent; let pillComponent;
  const owner = {
    get: () => ({ register: () => () => {} }),
    effect: fn => fn(),
    slots: {
      inject: (_name, cb) => cb(),
      register: (_options, c) => { panelComponent = c; },
    },
  };
  const ctx = {
    effect: fn => fn(),
    inject: (_names, cb) => cb(owner),
    get: () => undefined,
    locale: {
      register: (_ns, dicts) => { dictionaries = dicts; return () => {}; },
      bind: () => (key, vars = {}) => String(dictionaries.zh[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? `{${k}}`),
    },
    slots: {
      inject: (_name, cb) => cb(),
      register: (options, c) => { if (options.name === 'conversation.input.right') pillComponent = c; },
    },
  };
  plugin.apply(ctx);
  assert.ok(panelComponent && pillComponent);
  assert.doesNotMatch(style.textContent, /fmg-ann-knob-core/, 'slider knob stays a clean crisp circle without inner dots');
  assert.match(style.textContent, /\.fmg-ann-knob\{[^}]*border-radius:50%;corner-shape:round/, 'slider knob overrides DSH squircle with corner-shape: round');
  assert.match(style.textContent, /\.fmg-ann-bar\{[^}]*border-radius:999px;corner-shape:round/, 'toolbar pill overrides DSH squircle with corner-shape: round');
  assert.match(style.textContent, /fmg-marching-ants/, 'mask selection renders dashed marching-ants outline');

  const findNodes = (node, pred, out = []) => {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) { node.forEach(n => findNodes(n, pred, out)); return out; }
    if (pred(node)) out.push(node);
    findNodes(node.children, pred, out);
    return out;
  };

  const renderPanel = (initialMenu = 'main') => {
    stateIndex = 0;
    effects.length = 0;
    return panelComponent({
      inputActions: { insertText: () => false, captureInsertion: () => ({}) },
      initialSource: { url: 'blob:test', name: 'sample.png', draftIndex: 0, width: 640, height: 480 },
      initialMenu,
    });
  };

  renderPanel('main');
  for (const fn of effects) { try { fn(); } catch { /* ignore DOM-only effects */ } }
  await new Promise(resolve => setTimeout(resolve, 10));
  const stageIdx = stateValues.findIndex(v => v && typeof v === 'object' && 'width' in v && 'height' in v && v.width === 0);
  assert.ok(stageIdx >= 0);
  setStateFns[stageIdx]({ width: 640, height: 480 });

  // Main bar: separate 标注 and 蒙版 buttons (蒙版 enabled for NB3; inapplicable 合成/分层 hidden)
  const mainTree = renderPanel('main');
  const maskEntryBtn = findNodes(mainTree, n => n.type === 'button' && n.props?.['aria-label'] === '蒙版')[0];
  assert.ok(maskEntryBtn, 'top-level bar has dedicated 蒙版 button');
  assert.equal(findNodes(mainTree, n => typeof n.props?.className === 'string' && n.props.className.includes('fmg-ann-mode')).length, 0, 'inapplicable 合成/分层 toggle is hidden on NB3');
  const statusNodes = findNodes(mainTree, n => typeof n.props?.className === 'string' && n.props.className.includes('fmg-ann-status-text'));
  assert.ok(statusNodes.some(n => String(n.children?.[0] || '').includes('支持硬蒙版') && String(n.children?.[0] || '').includes('gemini-nano-banana-3')));

  // Enter 蒙版 submenu: dedicated mask tools + close/cancel + done, no arrow/text, no banner, cursor visible outside image
  maskEntryBtn.props.onClick();
  const maskTree = renderPanel('main');
  for (const label of ['涂抹选区', '套索选区', '矩形选区', '椭圆选区', '擦除选区', '关闭并放弃本次改动', '完成']) {
    const btn = findNodes(maskTree, n => n.type === 'button' && n.props?.['aria-label'] === label)[0];
    assert.ok(btn, `mask bar has ${label}`);
  }
  assert.equal(findNodes(maskTree, n => n.type === 'button' && n.props?.['aria-label'] === '箭头').length, 0);
  assert.equal(findNodes(maskTree, n => typeof n.props?.className === 'string' && n.props.className.includes('fmg-ann-banner')).length, 0);
  const maskStage = findNodes(maskTree, n => n.props?.className === 'fmg-ann-stage')[0];
  assert.notEqual(maskStage.props.style.cursor, 'none', 'cursor stays visible outside the image in mask mode');
  assert.ok(findNodes(maskTree, n => n.props?.className === 'fmg-ann-mask-overlay').length === 1);
  // Clicking close returns to main bar
  const maskCloseBtn = findNodes(maskTree, n => n.type === 'button' && n.props?.['aria-label'] === '关闭并放弃本次改动')[0];
  maskCloseBtn.props.onClick();
  const backMain = renderPanel('main');
  assert.ok(findNodes(backMain, n => n.type === 'button' && n.props?.['aria-label'] === '蒙版').length === 1);

  // Enter 标注 submenu: keeps full drawing tools (including arrow/text) + close/cancel button, no banner, cursor visible outside image
  const drawBtn = findNodes(backMain, n => n.type === 'button' && JSON.stringify(n.children).includes('标注'))[0];
  drawBtn.props.onClick();
  const drawTree = renderPanel('main');
  for (const label of ['画笔', '箭头', '方框', '椭圆', '文字', '关闭并放弃本次改动', '完成']) {
    const btn = findNodes(drawTree, n => n.type === 'button' && n.props?.['aria-label'] === label)[0];
    assert.ok(btn, `draw bar has ${label}`);
    assert.notEqual(btn.props.disabled, true, `${label} stays usable in 标注`);
  }
  assert.equal(findNodes(drawTree, n => typeof n.props?.className === 'string' && n.props.className.includes('fmg-ann-banner')).length, 0);
  const drawStage = findNodes(drawTree, n => n.props?.className === 'fmg-ann-stage')[0];
  assert.notEqual(drawStage.props.style.cursor, 'none', 'cursor stays visible outside the image in draw mode');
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
