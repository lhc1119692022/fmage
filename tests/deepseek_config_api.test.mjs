import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createConfigApi, maskSecret, ConfigError, registerConfigRoutes,
  CONFIG_ROUTE, REVEAL_ROUTE, MODELS_ROUTE, EXPORT_ROUTE, IMPORT_ROUTE, VERSION_ROUTE,
  DEFAULT_RETRY_COUNT, MAX_RETRY_COUNT, COMPLEXITY_LEVELS,
  SEEDREAM_TRANSPORTS,
} from '../adapters/deepseek/config-api.mjs';
import { DEFAULT_RETRY_COUNT as POLICY_DEFAULT_RETRY_COUNT, MAX_RETRY_COUNT as POLICY_MAX_RETRY_COUNT } from '../mcp/retry-policy.mjs';

const SECRET = 'sk-abcdefghijklmnop1234';

async function fixture(t, config) {
  const dir = await mkdtemp(join(tmpdir(), 'fmage-config-api-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'providers.json');
  if (config) await writeFile(path, JSON.stringify(config));
  return { dir, path, api: createConfigApi(path) };
}

const base = () => ({
  active_providers: ['b', 'a'],
  retry_on_failure: true, retry_count: 3,
  output_dir: '', cache_dir: '',
  providers: {
    a: { transport: 'openai-images', base_url: 'https://a.example/v1', model: 'gpt-image-2', api_key: SECRET, async_mode: true, image_field: 'image[]' },
    b: { transport: 'gemini-generate-content', base_url: 'https://b.example', model: 'gemini-3-pro-image', api_key: '' },
    c: { transport: 'midjourney', base_url: 'https://c.example', model: 'mj', api_key: 'xyz' },
  },
  workflow_connections: { runninghub: { base_url: 'https://www.runninghub.cn', api_key: 'rh-secret-value-1' } },
  active_workflow: 'up',
  workflows: { up: { connection: 'runninghub', workflow_id: '123', inputs: {}, output_node_ids: ['9'], instance_type: 'default', extra: 1 } },
  unrelated: { keep: true },
});

test('masks secrets with edges and stars only', () => {
  assert.equal(maskSecret(''), '');
  assert.equal(maskSecret('abc'), '***');
  assert.equal(maskSecret(SECRET), 'sk-a********1234');
  assert.ok(!maskSecret(SECRET).includes('efgh'));
});

test('read orders enabled providers by priority and never returns raw keys', async t => {
  const { api } = await fixture(t, base());
  const view = await api.read();
  assert.deepEqual(view.providers.map(p => [p.name, p.enabled]), [['b', true], ['a', true], ['c', false]]);
  assert.ok(!JSON.stringify(view).includes(SECRET));
  assert.ok(!JSON.stringify(view).includes('rh-secret-value-1'));
  assert.equal(view.providers[1].api_key_set, true);
  assert.equal(view.providers[0].api_key_set, false);
  assert.equal(view.active_workflow, 'up');
});

test('update reorders, toggles, renames, deletes and preserves unshown fields', async t => {
  const { api, path, dir } = await fixture(t, base());
  const { revision } = await api.read();
  await api.update({ revision, changes: {
    providers: [
      { name: 'a2', from: 'a', enabled: true, transport: 'openai-images', base_url: 'https://a.example/v1/', model: 'gpt-image-2' },
      { name: 'b', from: 'b', enabled: false, transport: 'gemini-generate-content', base_url: 'https://b.example', model: 'gemini-3-pro-image', api_key: 'new-key' },
      { name: 'n', from: null, enabled: true, transport: 'midjourney', base_url: 'https://n.example', model: 'm' },
    ],
  } });
  const saved = JSON.parse(await readFile(path, 'utf8'));
  assert.deepEqual(saved.active_providers, ['a2', 'n']);
  assert.deepEqual(Object.keys(saved.providers), ['a2', 'b', 'n']);
  assert.equal(saved.providers.a2.api_key, SECRET, 'omitted api_key keeps stored value');
  assert.equal(saved.providers.a2.async_mode, true);
  assert.equal(saved.providers.a2.base_url, 'https://a.example/v1');
  assert.equal(saved.providers.b.api_key, 'new-key');
  assert.equal(saved.providers.n.api_key, '');
  assert.deepEqual(saved.unrelated, { keep: true });
  assert.equal(saved.retry_on_failure, true, 'top-level retry settings survive provider edits');
  assert.equal(saved.retry_count, 3);
  assert.equal(saved.workflows.up.extra, 1, 'sections not submitted stay untouched');
  assert.equal((await readdir(join(dir, 'backups'))).length, 1);
});

test('retry settings read, validate and round-trip', async t => {
  const { api, path } = await fixture(t, base());
  const view = await api.read();
  assert.equal(view.retry_on_failure, true);
  assert.equal(view.retry_count, 3);

  await api.update({ revision: view.revision, changes: { retry_on_failure: false, retry_count: 0 } });
  const saved = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(saved.retry_on_failure, false);
  assert.equal(saved.retry_count, 0);

  const next = await api.read();
  for (const bad of [-1, 11, 1.5, '3', null]) {
    await assert.rejects(
      api.update({ revision: next.revision, changes: { retry_count: bad } }),
      error => error instanceof ConfigError && /integer from 0 to 10/.test(error.message),
    );
  }
  await assert.rejects(api.update({ revision: next.revision, changes: { retry_on_failure: 'yes' } }), /must be a boolean/);
});

test('canonical Seedream is the only selectable Seedream transport and preserves credentials', async t => {
  const config = base();
  config.providers.ark = { transport: 'seedream', base_url: 'https://relay.example/v1',
    model: 'ep-20261110-custom', model_family: 'seedream-5.0-pro', api_key: SECRET,
    api_key_env: 'ARK_KEY', extra: { keep: true } };
  const { api, path } = await fixture(t, config);
  const initial = await api.read();
  assert.deepEqual(SEEDREAM_TRANSPORTS, ['seedream-ark', 'seedream-compat']);
  assert.ok(initial.transports.includes('seedream'));
  for (const retired of [...SEEDREAM_TRANSPORTS, 'seedream-test']) {
    assert.ok(!initial.transports.includes(retired));
  }
  assert.ok(!Object.hasOwn(initial, 'seedreamModelFamilies'));
  const ark = initial.providers.find(p => p.name === 'ark');
  assert.ok(!Object.hasOwn(ark, 'model_family'));
  assert.equal(ark.model, 'ep-20261110-custom');
  assert.ok(!JSON.stringify(initial).includes(SECRET));
  await api.update({ revision: initial.revision, changes: { providers: [
    { name: 'ark-renamed', from: 'ark', enabled: true, transport: 'seedream', base_url: ark.base_url, model: ark.model },
    { name: 'compatible', enabled: true, transport: 'seedream', base_url: 'https://sync.example/v1', model: 'studio-alias' },
  ] } });
  const saved = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(saved.providers['ark-renamed'].model, ark.model);
  assert.equal(saved.providers['ark-renamed'].api_key, SECRET);
  assert.equal(saved.providers['ark-renamed'].api_key_env, 'ARK_KEY');
  assert.deepEqual(saved.providers['ark-renamed'].extra, { keep: true });
  assert.ok(!Object.hasOwn(saved.providers['ark-renamed'], 'model_family'));
  assert.equal(saved.providers.compatible.model, 'studio-alias');
});

test('disabled legacy Seedream entries survive unrelated saves but cannot be enabled implicitly', async t => {
  const config = base();
  config.providers.legacy = { transport: 'seedream-seedrouter', base_url: 'https://old.example',
    model: 'seedream-5.5', api_key: SECRET };
  const { api, path } = await fixture(t, config);
  const row = { from: 'legacy', name: 'legacy', enabled: false, transport: 'seedream-seedrouter',
    base_url: 'https://old.example', model: 'seedream-5.5' };
  const update = async changes => api.update({ revision: (await api.read()).revision,
    changes: { providers: [{ ...row, ...changes }] } });
  await update({});
  assert.equal(JSON.parse(await readFile(path, 'utf8')).providers.legacy.api_key, SECRET);
  await assert.rejects(update({ enabled: true }), /verified synchronous/);
  await assert.rejects(update({ name: 'new', from: null }), /unsupported transport/);
  await assert.rejects(update({ enabled: true, transport: 'seedream-compat', base_url: 'https://verified.example/v1' }), /unsupported transport/);
  await update({ enabled: true, transport: 'seedream', base_url: 'https://verified.example/v1' });
  assert.equal(JSON.parse(await readFile(path, 'utf8')).providers.legacy.transport, 'seedream');
});

test('retired Seedream protocols and incompatible canonical endpoints are rejected', async t => {
  const { api, path } = await fixture(t, base());
  const { revision } = await api.read();
  for (const transport of ['seedream-ark', 'seedream-compat', 'seedream-test']) {
    await assert.rejects(api.update({ revision, changes: { providers: [
      { name: 'sd', enabled: true, transport, base_url: 'https://ark.example/api/v3', model: 'seedream-5.5' },
    ] } }), /unsupported transport/);
  }
  for (const base_url of ['https://ark.example/api/v3', 'https://relay.example/v2',
    'https://relay.example/v1/images/generations', 'https://relay.example/v1?key=private']) {
    await assert.rejects(api.update({ revision, changes: { providers: [
      { name: 'sd', enabled: true, transport: 'seedream', base_url, model: 'seedream-5.5' },
    ] } }), ConfigError);
  }
  await api.update({ revision, changes: { providers: [
    { name: 'sd', enabled: true, transport: 'seedream', base_url: 'https://relay.example/v1', model: 'seedream-5.5' },
  ] } });
  assert.equal(JSON.parse(await readFile(path, 'utf8')).providers.sd.base_url, 'https://relay.example/v1');
});

test('retry defaults apply to missing and invalid stored values', async t => {
  const missing = await fixture(t, { providers: {} });
  const missingView = await missing.api.read();
  assert.equal(missingView.retry_on_failure, false);
  assert.equal(missingView.retry_count, DEFAULT_RETRY_COUNT);

  const invalid = await fixture(t, { providers: {}, retry_on_failure: 'yes', retry_count: 12 });
  const invalidView = await invalid.api.read();
  assert.equal(invalidView.retry_on_failure, false);
  assert.equal(invalidView.retry_count, DEFAULT_RETRY_COUNT);
});

test('complexity reads, validates and round-trips as a global switch', async t => {
  const { api, path } = await fixture(t, base());
  const view = await api.read();
  assert.equal(view.complexity, false, 'missing complexity reads as off');
  for (const level of [...COMPLEXITY_LEVELS, false]) {
    const { revision } = await api.read();
    await api.update({ revision, changes: { complexity: level } });
    assert.equal(JSON.parse(await readFile(path, 'utf8')).complexity, level);
    assert.equal((await api.read()).complexity, level);
  }
  const { revision } = await api.read();
  for (const bad of ['xhigh', 'High', true, 1, null]) {
    await assert.rejects(
      api.update({ revision, changes: { complexity: bad } }),
      error => error instanceof ConfigError && /complexity must be false/.test(error.message),
    );
  }
  const invalid = await fixture(t, { providers: {}, complexity: 'max' });
  assert.equal((await invalid.api.read()).complexity, false);
});

test('google_search reads, validates and round-trips as a global boolean switch', async t => {
  const { api, path } = await fixture(t, base());
  const view = await api.read();
  assert.equal(view.google_search, false, 'missing google_search reads as false');
  for (const enabled of [true, false]) {
    const { revision } = await api.read();
    await api.update({ revision, changes: { google_search: enabled } });
    assert.equal(JSON.parse(await readFile(path, 'utf8')).google_search, enabled);
    assert.equal((await api.read()).google_search, enabled);
  }
  const { revision } = await api.read();
  for (const bad of ['true', 'web', 1, null]) {
    await assert.rejects(
      api.update({ revision, changes: { google_search: bad } }),
      error => error instanceof ConfigError && /google_search must be a boolean/.test(error.message),
    );
  }
  const invalid = await fixture(t, { providers: {}, google_search: 'yes' });
  assert.equal((await invalid.api.read()).google_search, false);
});

test('retry bounds match the generation retry policy', () => {
  assert.equal(DEFAULT_RETRY_COUNT, POLICY_DEFAULT_RETRY_COUNT);
  assert.equal(MAX_RETRY_COUNT, POLICY_MAX_RETRY_COUNT);
});

test('default provider resolves explicitly, then falls back to the first active', async t => {
  const { api, path } = await fixture(t, base());
  const view = await api.read();
  assert.equal(view.default_provider, 'b', 'missing field falls back to the first active provider');

  await api.update({ revision: view.revision, changes: { default_provider: 'a' } });
  assert.equal(JSON.parse(await readFile(path, 'utf8')).default_provider, 'a');
  assert.equal((await api.read()).default_provider, 'a');

  // A stored name that is not active is ignored on read.
  const stale = await fixture(t, { ...base(), default_provider: 'c' });
  assert.equal((await stale.api.read()).default_provider, 'b');
});

test('default provider and pill visibility round-trip with validation', async t => {
  const { api, path } = await fixture(t, base());
  const { revision } = await api.read();
  await api.update({ revision, changes: { default_provider: 'a', show_provider_pill: false } });
  const saved = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(saved.default_provider, 'a');
  assert.equal(saved.show_provider_pill, false);
  assert.equal((await api.read()).show_provider_pill, false);

  // Disabling the default clears it so resolution falls back instead of dangling.
  const next = await api.read();
  await api.update({ revision: next.revision, changes: {
    providers: [
      { name: 'b', from: 'b', enabled: true, transport: 'gemini-generate-content', base_url: 'https://b.example', model: 'gemini-3-pro-image' },
      { name: 'a', from: 'a', enabled: false, transport: 'openai-images', base_url: 'https://a.example/v1', model: 'gpt-image-2' },
    ],
  } });
  assert.equal((await api.read()).default_provider, 'b');
  assert.equal(JSON.parse(await readFile(path, 'utf8')).default_provider, '');

  const after = await api.read();
  await assert.rejects(api.update({ revision: after.revision, changes: { default_provider: 3 } }), /string or null/);
  await assert.rejects(api.update({ revision: after.revision, changes: { show_provider_pill: 'yes' } }), /must be a boolean/);
});

test('update rejects stale revisions, bad transports and duplicate names', async t => {
  const { api } = await fixture(t, base());
  const { revision } = await api.read();
  await assert.rejects(api.update({ revision: 'old', changes: {} }), e => e instanceof ConfigError && e.status === 409);
  const row = { enabled: true, transport: 'openai-images', base_url: 'https://x.example', model: 'm' };
  await assert.rejects(api.update({ revision, changes: { providers: [{ ...row, name: 'x', transport: 'bogus' }] } }), /unsupported transport/);
  await assert.rejects(api.update({ revision, changes: { providers: [{ ...row, name: 'x' }, { ...row, name: 'x' }] } }), /Duplicate/);
  await assert.rejects(api.update({ revision, changes: { providers: [{ ...row, name: 'x', base_url: 'ftp://x' }] } }), /http or https/);
});

test('workflows, connections and folders round-trip with validation', async t => {
  const { api, path } = await fixture(t, base());
  const { revision } = await api.read();
  await api.update({ revision, changes: {
    workflow_connections: [{ name: 'rh', from: 'runninghub', base_url: 'https://www.runninghub.ai' }],
    workflows: [{ name: 'up2', from: 'up', connection: 'rh', workflow_id: '456', output_node_ids: ['1', '2'], instance_type: 'plus', description: 'd', inputs: {} }],
    active_workflow: 'up2', output_dir: 'D:/out', cache_dir: '',
  } });
  const saved = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(saved.workflow_connections.rh.api_key, 'rh-secret-value-1');
  assert.equal(saved.workflows.up2.extra, 1);
  assert.equal(saved.workflows.up2.connection, 'rh');
  assert.equal(saved.active_workflow, 'up2');
  assert.equal(saved.output_dir, 'D:/out');
  const next = await api.read();
  await assert.rejects(api.update({ revision: next.revision, changes: { workflows: [{ name: 'w', connection: 'missing', workflow_id: '1', output_node_ids: ['1'] }] } }), /unknown connection/);
  await assert.rejects(api.update({ revision: next.revision, changes: { workflow_connections: [{ name: 'r', base_url: 'https://evil.example' }] } }), /base_url must be one of/);
});

test('reveal returns one stored key on explicit request', async t => {
  const { api } = await fixture(t, base());
  assert.deepEqual(await api.reveal({ kind: 'provider', name: 'a' }), { api_key: SECRET });
  assert.deepEqual(await api.reveal({ kind: 'connection', name: 'runninghub' }), { api_key: 'rh-secret-value-1' });
  await assert.rejects(api.reveal({ kind: 'provider', name: 'missing' }), e => e.status === 404);
});

test('missing config file reads as empty and save creates it', async t => {
  const { api, path } = await fixture(t);
  const view = await api.read();
  assert.equal(view.exists, false);
  await api.update({ revision: null, changes: { providers: [{ name: 'p', enabled: true, transport: 'openai-images', base_url: 'https://p.example', model: 'm', api_key: 'k' }] } });
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).active_providers, ['p']);
});

test('fetch routes answer JSON and map errors to status codes', async t => {
  const { path } = await fixture(t, base());
  const api = createConfigApi(path, { fetch: async url => {
    assert.equal(url, 'https://api.github.com/repos/lhc1119692022/fmage/releases/latest');
    return new Response(null, { status: 404 });
  } });
  const routes = new Map();
  registerConfigRoutes({ connection: { fetch: { register: r => { routes.set(r.path, r); return async () => {}; } } } }, api);
  assert.deepEqual([...routes.keys()], [CONFIG_ROUTE, REVEAL_ROUTE, MODELS_ROUTE, EXPORT_ROUTE, IMPORT_ROUTE, VERSION_ROUTE]);
  const get = await routes.get(CONFIG_ROUTE).fetch(new Request('http://h' + CONFIG_ROUTE));
  assert.equal(get.status, 200);
  assert.equal(get.headers.get('cache-control'), 'no-store');
  const release = await routes.get(VERSION_ROUTE).fetch(new Request('http://h' + VERSION_ROUTE, { method: 'POST' }));
  assert.equal(release.headers.get('cache-control'), 'no-store');
  const checked = await release.json();
  assert.equal(checked.status, 'unpublished');
  assert.equal(checked.installSpec, 'dsh-fmage');
  assert.ok(checked.installed);
  const stale = await routes.get(CONFIG_ROUTE).fetch(new Request('http://h' + CONFIG_ROUTE, { method: 'PUT', body: JSON.stringify({ revision: 'x', changes: {} }) }));
  assert.equal(stale.status, 409);
  const bad = await routes.get(REVEAL_ROUTE).fetch(new Request('http://h' + REVEAL_ROUTE, { method: 'POST', body: 'not json' }));
  assert.equal(bad.status, 400);
  const models = await routes.get(MODELS_ROUTE).fetch(new Request('http://h' + MODELS_ROUTE, { method: 'POST', body: JSON.stringify({}) }));
  assert.equal(models.status, 400);
});

test('model list uses the stored key and normalizes OpenAI-compatible payloads', async t => {
  const { path } = await fixture(t, base());
  const calls = [];
  const api = createConfigApi(path, { fetch: async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ data: [{ id: 'gpt-image-2.5' }, { id: 'gpt-image-2.5-sunburst' }] }), { status: 200 });
  } });
  const result = await api.listModels({ provider: 'a', transport: 'openai-images', base_url: 'https://a.example/v1' });
  assert.deepEqual(result.models, ['gpt-image-2.5', 'gpt-image-2.5-sunburst']);
  assert.equal(calls[0].url, 'https://a.example/v1/models');
  assert.equal(calls[0].init.headers.authorization, `Bearer ${SECRET}`);
  assert.ok(!JSON.stringify(result).includes(SECRET));
});

test('model list follows Gemini naming and keeps generateContent models only', async t => {
  const { path } = await fixture(t, base());
  const calls = [];
  const api = createConfigApi(path, { fetch: async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ models: [
      { name: 'models/gemini-3-pro-image', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
    ] }), { status: 200 });
  } });
  const result = await api.listModels({ provider: 'b', transport: 'gemini-generate-content', base_url: 'https://b.example', api_key: 'fresh-key' });
  assert.deepEqual(result.models, ['gemini-3-pro-image']);
  assert.equal(calls[0].url, 'https://b.example/v1beta/models');
  assert.equal(calls[0].init.headers['x-goog-api-key'], 'fresh-key');
  assert.equal(calls[0].init.headers.authorization, undefined);
});

test('model list retries another path on 404 and reports upstream failures', async t => {
  const { path } = await fixture(t, base());
  const urls = [];
  const api = createConfigApi(path, { fetch: async url => {
    urls.push(url);
    if (url.endsWith('/v1/models')) return new Response('not found', { status: 404 });
    return new Response(JSON.stringify([{ id: 'mj-v8.2' }]), { status: 200 });
  } });
  const result = await api.listModels({ provider: 'c', transport: 'midjourney', base_url: 'https://c.example' });
  assert.deepEqual(result.models, ['mj-v8.2']);
  assert.deepEqual(urls, ['https://c.example/v1/models', 'https://c.example/models']);

  const failing = createConfigApi(path, { fetch: async () => new Response('busy', { status: 429 }) });
  await assert.rejects(
    failing.listModels({ provider: 'c', transport: 'midjourney', base_url: 'https://c.example' }),
    error => error instanceof ConfigError && error.status === 502 && /HTTP 429/.test(error.message),
  );
  await assert.rejects(
    failing.listModels({ provider: 'c', transport: 'midjourney', base_url: 'https://c.example', api_key: '' }),
    /Fill in an API key/,
  );
});

test('view exposes config source, active providers and default model', async t => {
  const { path } = await fixture(t, base());
  const api = createConfigApi(path, { source: 'FMAGE_CONFIG' });
  const result = await api.read();
  assert.equal(result.config_source, 'FMAGE_CONFIG');
  assert.deepEqual(result.active_providers, ['b', 'a']);
  assert.equal(result.default_provider, 'b');
  assert.equal(result.default_provider_model, 'gemini-3-pro-image');
});

test('exportCopy produces a standalone copy without modifying active config', async t => {
  const { api, path } = await fixture(t, base());
  const before = await readFile(path, 'utf8');
  const sanitized = await api.exportCopy({ include_secrets: false });
  assert.equal(sanitized.includes_secrets, false);
  assert.equal(sanitized.source_path, path);
  assert.equal(sanitized.payload.providers.a.api_key, '');
  assert.equal(sanitized.payload.workflow_connections.runninghub.api_key, '');
  assert.equal(await readFile(path, 'utf8'), before, 'exportCopy must never touch the active file');

  const full = await api.exportCopy({ include_secrets: true });
  assert.equal(full.includes_secrets, true);
  assert.equal(full.payload.providers.a.api_key, SECRET);
  assert.equal(full.payload.workflow_connections.runninghub.api_key, 'rh-secret-value-1');
  assert.equal(await readFile(path, 'utf8'), before);
});

test('applyImport previews and merges exported copy while preserving existing keys and workflows', async t => {
  const { api, path, dir } = await fixture(t, base());
  const { revision } = await api.read();
  const imported = {
    active_providers: ['808-SD', 'a'],
    default_provider: '808-SD',
    providers: {
      '808-SD': { transport: 'seedream', base_url: 'https://relay.example/v1', model: 'seedream-5.5', api_key: 'sd-key' },
      // Empty/masked key for existing provider "a" must keep stored SECRET.
      a: { transport: 'openai-images', base_url: 'https://a.example/v1', model: 'gpt-image-2.5', api_key: '' },
    },
    workflows: {
      extra: { connection: 'runninghub', workflow_id: '456', output_node_ids: ['12'], inputs: {} },
    },
  };

  const preview = await api.applyImport({ revision, mode: 'merge', dry_run: true, config: imported });
  assert.equal(preview.dry_run, true);
  assert.deepEqual(preview.summary.added_providers, ['808-SD']);
  assert.deepEqual(preview.summary.updated_providers, ['a']);
  assert.deepEqual(preview.summary.preserved_providers.sort(), ['b', 'c']);
  assert.deepEqual(preview.summary.added_workflows, ['extra']);
  assert.equal(JSON.parse(await readFile(path, 'utf8')).providers['808-SD'], undefined, 'dry_run must not write');

  const applied = await api.applyImport({ revision, mode: 'merge', dry_run: false, config: imported });
  assert.equal(applied.dry_run, false);
  assert.equal(applied.backup_created, true);
  assert.equal((await readdir(join(dir, 'backups'))).length, 1);
  const saved = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(saved.providers['808-SD'].model, 'seedream-5.5');
  assert.equal(saved.providers.a.api_key, SECRET, 'existing local key preserved when imported copy has empty key');
  assert.equal(saved.providers.a.model, 'gpt-image-2.5');
  assert.equal(saved.providers.b.model, 'gemini-3-pro-image', 'existing local providers preserved');
  assert.equal(saved.workflow_connections.runninghub.api_key, 'rh-secret-value-1', 'existing workflow secret preserved');
  assert.ok(saved.workflows.up && saved.workflows.extra, 'existing and imported workflows both kept');
  assert.ok(saved.active_providers.includes('808-SD'));

  // Stale revision rejected with 409.
  await assert.rejects(
    api.applyImport({ revision, mode: 'replace', config: imported }),
    error => error instanceof ConfigError && error.status === 409,
  );
});

test('multi-model provider supports mixed transports, per-model stream=true, default_model and preserves extras', async t => {
  const config = {
    active_providers: ['hub'],
    default_provider: 'hub',
    default_model: 'gemini-3.1-flash-image',
    providers: {
      hub: {
        base_url: 'https://hub.example/v1',
        api_key: SECRET,
        transport: 'openai-images',
        model: 'gpt-image-2.5',
        models: [
          { model: 'gpt-image-2.5', transport: 'openai-images', enabled: true, stream: true, image_field: 'image[]' },
          { model: 'gemini-3.1-flash-image', transport: 'gemini-generate-content', enabled: true, auth_scheme: 'bearer' },
          { model: 'mj-v8.2', transport: 'midjourney', enabled: false },
        ],
      },
    },
  };
  const { api, path } = await fixture(t, config);
  const initial = await api.read();
  assert.equal(initial.default_provider, 'hub');
  assert.equal(initial.default_model, 'gemini-3.1-flash-image');
  assert.equal(initial.default_provider_model, 'gemini-3.1-flash-image');
  assert.equal(initial.providers[0].models.length, 3);
  assert.equal(initial.providers[0].models[0].stream, true);
  assert.equal(initial.providers[0].models[2].async_mode, true);

  // Update models: enable stream on Gemini, keep MJ disabled, preserve image_field/auth_scheme.
  const updated = await api.update({
    revision: initial.revision,
    changes: {
      providers: [{
        name: 'hub',
        from: 'hub',
        enabled: true,
        base_url: 'https://hub.example/v1',
        models: [
          { model: 'gpt-image-2.5', from_model: 'gpt-image-2.5', transport: 'openai-images', enabled: true, stream: true },
          { model: 'gemini-3.1-flash-image', from_model: 'gemini-3.1-flash-image', transport: 'gemini-generate-content', enabled: true, stream: true },
          { model: 'mj-v8.2', from_model: 'mj-v8.2', transport: 'midjourney', enabled: false, stream: false },
        ],
      }],
      default_provider: 'hub',
      default_model: 'gemini-3.1-flash-image',
    },
  });
  const saved = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(saved.default_model, 'gemini-3.1-flash-image');
  assert.equal(saved.providers.hub.api_key, SECRET);
  assert.equal(saved.providers.hub.models[0].image_field, 'image[]');
  assert.equal(saved.providers.hub.models[1].auth_scheme, 'bearer');
  assert.equal(saved.providers.hub.models[1].stream, true);
  assert.equal(saved.providers.hub.stream, undefined, 'top-level stream omitted for multi-model provider');

  // Validation: midjourney stream=true rejected, duplicate models rejected, empty models rejected.
  await assert.rejects(
    api.update({
      revision: updated.revision,
      changes: {
        providers: [{
          name: 'hub', from: 'hub', enabled: true, base_url: 'https://hub.example/v1',
          models: [{ model: 'mj-v8.2', transport: 'midjourney', enabled: true, stream: true }],
        }],
      },
    }),
    /midjourney.*does not support stream/,
  );
  await assert.rejects(
    api.update({
      revision: updated.revision,
      changes: {
        providers: [{
          name: 'hub', from: 'hub', enabled: true, base_url: 'https://hub.example/v1',
          models: [
            { model: 'dup', transport: 'openai-images', enabled: true },
            { model: 'dup', transport: 'seedream', enabled: true },
          ],
        }],
      },
    }),
    /duplicate model/,
  );
  await assert.rejects(
    api.update({
      revision: updated.revision,
      changes: {
        providers: [{ name: 'hub', from: 'hub', enabled: true, base_url: 'https://hub.example/v1', models: [] }],
      },
    }),
    /at least one model/,
  );

  // Disabling the default model clears stale default_model and collapses to single-model layout when 1 enabled remains.
  const collapsed = await api.update({
    revision: updated.revision,
    changes: {
      providers: [{
        name: 'hub', from: 'hub', enabled: true, base_url: 'https://hub.example/v1',
        models: [{ model: 'gpt-image-2.5', from_model: 'gpt-image-2.5', transport: 'openai-images', enabled: true, stream: true }],
      }],
      default_provider: 'hub',
      default_model: 'gemini-3.1-flash-image',
    },
  });
  const savedCollapsed = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(savedCollapsed.providers.hub.models, undefined);
  assert.equal(savedCollapsed.providers.hub.model, 'gpt-image-2.5');
  assert.equal(savedCollapsed.providers.hub.stream, true);
  assert.equal(savedCollapsed.providers.hub.image_field, 'image[]');
  assert.equal(savedCollapsed.default_model, undefined);
  assert.equal(collapsed.default_model, 'gpt-image-2.5');
});

test('multi-model provider rejects stream=true when per-model async_mode=true', async t => {
  const { api } = await fixture(t, base());
  const { revision } = await api.read();
  await assert.rejects(
    api.update({
      revision,
      changes: {
        providers: [{
          name: 'a', from: 'a', enabled: true, base_url: 'https://a.example/v1',
          models: [{ model: 'gpt-image-2', from_model: 'gpt-image-2', transport: 'openai-images', enabled: true, stream: true }],
        }],
      },
    }),
    /cannot enable both async_mode and stream/,
  );
});
