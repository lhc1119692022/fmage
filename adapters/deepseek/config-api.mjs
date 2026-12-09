// Fmage settings page data layer: a narrow view of providers.json for the
// DeepSeek Desktop settings section. Unknown fields are preserved on write;
// secrets leave the Host masked unless one value is revealed explicitly.
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export const SEEDREAM_TRANSPORTS = ['seedream-ark', 'seedream-compat'];
// Retired protocols are readable only on existing, disabled provider rows.
const LEGACY_SEEDREAM_TRANSPORTS = ['seedream-ark', 'seedream-compat', 'seedream-apimart', 'seedream-seedrouter'];
// Legacy Seedream protocol entries remain readable for existing configurations,
// but new selections use one OpenAI-compatible Seedream transport.
export const TRANSPORTS = ['openai-images', 'seedream', 'gemini-generate-content', 'midjourney'];
export const RUNNINGHUB_ORIGINS = ['https://www.runninghub.cn', 'https://www.runninghub.ai'];
export const INSTANCE_TYPES = ['default', 'plus', 'ultra'];
// Mirrors mcp/retry-policy.mjs; the adapter is packaged at the bundle root, so
// the bounds are repeated here and a test keeps both copies identical.
export const DEFAULT_RETRY_COUNT = 2;
export const MAX_RETRY_COUNT = 10;
// Mirrors COMPLEXITY_LEVELS in mcp/server.mjs. false (default) never sends the
// field; a level is sent only to gpt-image-2.6 series models.
export const COMPLEXITY_LEVELS = ['low', 'medium', 'high'];
const NAME = /^[^\u0000-\u001f]{1,100}$/;
const DIGITS = /^\d{1,40}$/;
const MODEL_LIST_TIMEOUT_MS = 15000;
const MODEL_LIST_LIMIT = 500;
const MODEL_AUTH_SCHEMES = ['bearer', 'x-goog-api-key'];
const MODEL_LIST_USER_AGENT = 'fmage-model-list/1.0';

export class ConfigError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

/** Mask a secret: keep a few edge characters, never the middle. */
export function maskSecret(value) {
  if (typeof value !== 'string' || value === '') return '';
  if (value.length <= 4) return '*'.repeat(value.length);
  const edge = value.length >= 12 ? 4 : value.length >= 8 ? 2 : 1;
  return value.slice(0, edge) + '*'.repeat(Math.min(8, value.length - edge * 2)) + value.slice(-edge);
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function seedreamApiBase(transport, base) {
  const root = transport === 'seedream-ark' ? '/api/v3' : '/v1';
  const url = new URL(base);
  if (url.search || url.hash) throw new ConfigError('Seedream base_url must not contain a query or fragment.');
  const path = url.pathname.replace(/\/+$/, '');
  if (path.endsWith('/images/generations')) throw new ConfigError('Seedream base_url must be an API root, not the full images/generations endpoint.');
  if (!path.endsWith(root) && (/\/v\d+(?:beta)?$/i.test(path) || path.endsWith('/api'))) {
    throw new ConfigError(`${transport} requires a ${root} base URL; the configured base_url names a different API root.`);
  }
  return path.endsWith(root) ? base : `${base}${root}`;
}

function canonicalSeedreamBase(base) {
  const url = new URL(base);
  const path = url.pathname.replace(/\/+$/, '');
  if (url.search || url.hash || /\/images\/(?:generations|edits)$/i.test(path)) {
    throw new ConfigError('Seedream base_url must be an API root without query, fragment, or images endpoint.');
  }
  if (/\/(?:api\/v3|v\d+(?:beta)?)(?:\/|$)/i.test(path) && !/\/v1$/i.test(path)) {
    throw new ConfigError('Canonical Seedream requires an OpenAI-compatible /v1 base URL, not an Ark or other versioned endpoint; review this provider endpoint.');
  }
}

function modelEndpoints(transport, base) {
  if (SEEDREAM_TRANSPORTS.includes(transport)) {
    return [`${seedreamApiBase(transport, base)}/models`];
  }
  const versioned = /\/v\d+(?:beta)?$/i.test(base);
  if (transport === 'gemini-generate-content') {
    return versioned ? [`${base}/models`] : [`${base}/v1beta/models`, `${base}/v1/models`];
  }
  return versioned ? [`${base}/models`] : [`${base}/v1/models`, `${base}/models`];
}

function modelHeaders(transport, apiKey, authScheme) {
  const headers = { accept: 'application/json', 'user-agent': MODEL_LIST_USER_AGENT };
  if (transport === 'gemini-generate-content' && authScheme !== 'bearer') {
    headers['x-goog-api-key'] = apiKey;
  } else {
    headers.authorization = `Bearer ${apiKey}`;
  }
  return headers;
}

function modelIds(payload, transport) {
  const rows = Array.isArray(payload) ? payload
    : Array.isArray(payload?.data) ? payload.data
      : Array.isArray(payload?.models) ? payload.models
        : [];
  const ids = [];
  for (const row of rows) {
    if (typeof row === 'string') {
      ids.push(row);
      continue;
    }
    if (!isObject(row)) continue;
    const methods = row.supportedGenerationMethods ?? row.supported_generation_methods;
    if (
      transport === 'gemini-generate-content' &&
      Array.isArray(methods) &&
      !methods.includes('generateContent')
    ) continue;
    const id = row.id ?? row.name ?? row.model;
    if (typeof id === 'string') ids.push(id);
  }
  const seen = new Set();
  return ids
    .map(id => id.trim())
    .map(id => transport === 'gemini-generate-content' ? id.replace(/^models\//i, '') : id)
    .filter(id => id && !seen.has(id) && seen.add(id))
    .slice(0, MODEL_LIST_LIMIT);
}

async function fetchModelPayload(url, headers, fetchImpl, timeoutMs = MODEL_LIST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const response = await fetchImpl(url, {
      method: 'GET', headers, cache: 'no-store', signal: controller.signal,
    });
    const body = await response.text();
    if (!response.ok) {
      const detail = body.trim().slice(0, 300);
      const error = new Error(`HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
      error.status = response.status;
      throw error;
    }
    if (!body.trim()) return {};
    try { return JSON.parse(body); }
    catch { throw new ConfigError('Provider model list did not return JSON.', 502); }
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    if (controller.signal.aborted) throw new ConfigError('Provider model list request timed out.', 502);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** Resolve the key for a model-list request without returning it to the browser. */
function modelApiKey(body, stored) {
  if (typeof body.api_key === 'string') {
    const provided = body.api_key.trim();
    if (!provided) throw new ConfigError('Fill in an API key before fetching models.');
    return provided;
  }
  if (!isObject(stored)) throw new ConfigError('Fill in an API key before fetching models.');
  const storedKey = typeof stored.api_key === 'string' ? stored.api_key.trim() : '';
  if (storedKey) return storedKey;
  const envName = typeof stored.api_key_env === 'string' ? stored.api_key_env.trim() : '';
  const envKey = envName ? String(process.env[envName] ?? '').trim() : '';
  if (envKey) return envKey;
  throw new ConfigError('Fill in an API key before fetching models.');
}

/** Fetch the upstream model list for the current (possibly unsaved) provider form. */
export async function listProviderModels(path, body, options = {}) {
  if (!isObject(body)) throw new ConfigError('Model list request must be a JSON object.');
  const rawTransport = body.transport === undefined || body.transport === '' || body.transport === 'auto'
    ? 'openai-images'
    : text(body.transport, 'transport', { required: true });
  if (!TRANSPORTS.includes(rawTransport)) throw new ConfigError(`Unsupported transport: ${rawTransport}.`);
  const transport = rawTransport;
  const base = httpUrl(body.base_url, 'base_url');
  const { config } = await load(path);
  const storedName = typeof body.provider === 'string' ? body.provider : '';
  const stored = storedName && isObject(config.providers?.[storedName]) ? config.providers[storedName] : null;
  const apiKey = modelApiKey(body, stored);
  const authScheme = body.auth_scheme === undefined
    ? (typeof stored?.auth_scheme === 'string' ? stored.auth_scheme : 'x-goog-api-key')
    : body.auth_scheme;
  if (!MODEL_AUTH_SCHEMES.includes(authScheme)) throw new ConfigError(`Unsupported auth_scheme: ${authScheme}.`);
  const fetchImpl = options.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new ConfigError('Model list fetching is unavailable.', 500);

  const headers = modelHeaders(transport, apiKey, authScheme);
  let lastError = null;
  for (const url of modelEndpoints(transport, base)) {
    try {
      const payload = await fetchModelPayload(url, headers, fetchImpl, options.timeoutMs);
      return { models: modelIds(payload, transport), endpoint: url };
    } catch (error) {
      lastError = error;
      if ([404, 405].includes(error.status)) continue;
      throw new ConfigError(`Could not fetch models: ${error.message}`, 502);
    }
  }
  throw new ConfigError(`Could not fetch models: ${lastError?.message ?? 'no endpoint answered'}.`, 502);
}

async function load(path) {
  let bytes;
  try { bytes = await readFile(path); }
  catch (error) { if (error.code === 'ENOENT') return { exists: false, revision: null, config: {} }; throw error; }
  const revision = createHash('sha256').update(bytes).digest('hex');
  let config;
  try { config = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')); }
  catch { throw new ConfigError(`providers.json is not valid JSON: ${path}`, 422); }
  if (!isObject(config)) throw new ConfigError('providers.json must contain a JSON object.', 422);
  return { exists: true, revision, config };
}

/** Stored retry count, falling back to the default so an invalid value stays editable. */
function normalizeRetryCount(value) {
  return Number.isInteger(value) && value >= 0 && value <= MAX_RETRY_COUNT ? value : DEFAULT_RETRY_COUNT;
}

/** Normalize a stored provider's model entries (multi-model array or legacy single model). */
export function normalizeProviderModels(p) {
  if (!isObject(p)) return [];
  if (Array.isArray(p.models) && p.models.length > 0) {
    return p.models.filter(isObject).map(entry => {
      const transport = String(entry.transport ?? '');
      const asyncMode = entry.async_mode === true || transport === 'midjourney';
      return {
        model: String(entry.model ?? ''),
        transport,
        enabled: entry.enabled !== false,
        stream: entry.stream === true,
        async_mode: asyncMode,
      };
    });
  }
  const transport = String(p.transport ?? '');
  const model = String(p.model ?? '');
  if (!transport && !model) return [];
  return [{
    model,
    transport,
    enabled: true,
    stream: p.stream === true,
    async_mode: p.async_mode === true || transport === 'midjourney',
  }];
}

function resolveDefaultModelForProvider(config, providerObj) {
  const models = normalizeProviderModels(providerObj);
  const enabled = models.filter(m => m.enabled && m.model);
  if (!enabled.length) return models[0]?.model ?? '';
  const configured = typeof config?.default_model === 'string' ? config.default_model.trim() : '';
  if (configured && enabled.some(m => m.model === configured)) return configured;
  return enabled[0].model;
}

/** Build the page view; secrets are masked. */
export function view(path, { exists, revision, config }, meta = {}) {
  const providers = isObject(config.providers) ? config.providers : {};
  const active = Array.isArray(config.active_providers) ? config.active_providers.filter(n => Object.hasOwn(providers, n)) : [];
  const names = Object.keys(providers);
  // Enabled providers first in their priority order, then the disabled ones in file order.
  const ordered = [...active, ...names.filter(n => !active.includes(n))];
  const connections = isObject(config.workflow_connections) ? config.workflow_connections : {};
  const workflows = isObject(config.workflows) ? config.workflows : {};
  // The default provider is the explicit field when it still names an enabled
  // provider; otherwise the first active entry keeps the legacy behaviour.
  const configuredDefault = typeof config.default_provider === 'string' ? config.default_provider.trim() : '';
  const defaultProvider = configuredDefault !== '' && active.includes(configuredDefault)
    ? configuredDefault
    : (active[0] ?? null);
  const defaultModel = defaultProvider && isObject(providers[defaultProvider])
    ? resolveDefaultModelForProvider(config, providers[defaultProvider])
    : '';
  return {
    path, exists, revision,
    config_source: meta.source || 'host-default',
    active_providers: active,
    transports: TRANSPORTS,
    runninghubOrigins: RUNNINGHUB_ORIGINS, instanceTypes: INSTANCE_TYPES,
    default_provider: defaultProvider,
    default_model: defaultModel,
    default_provider_model: defaultModel,
    show_provider_pill: config.show_provider_pill !== false,
    providers: ordered.map(name => {
      const p = isObject(providers[name]) ? providers[name] : {};
      const models = normalizeProviderModels(p);
      const primary = models.find(m => m.enabled) || models[0] || {
        model: String(p.model ?? ''), transport: String(p.transport ?? ''), stream: p.stream === true, async_mode: p.async_mode === true,
      };
      return {
        name, enabled: active.includes(name), transport: primary.transport,
        base_url: String(p.base_url ?? ''), model: primary.model,
        stream: primary.stream === true,
        async_mode: primary.async_mode === true,
        models,
        api_key_set: typeof p.api_key === 'string' && p.api_key !== '', api_key_masked: maskSecret(p.api_key),
        api_key_env: typeof p.api_key_env === 'string' ? p.api_key_env : '',
      };
    }),
    workflow_connections: Object.entries(connections).map(([name, c]) => ({
      name, base_url: String(c?.base_url ?? ''),
      api_key_set: typeof c?.api_key === 'string' && c.api_key !== '', api_key_masked: maskSecret(c?.api_key),
    })),
    active_workflow: typeof config.active_workflow === 'string' && Object.hasOwn(workflows, config.active_workflow) ? config.active_workflow : null,
    workflows: Object.entries(workflows).map(([name, w]) => ({
      name, connection: String(w?.connection ?? ''), workflow_id: String(w?.workflow_id ?? ''),
      description: String(w?.description ?? ''), instance_type: String(w?.instance_type ?? 'default'),
      output_node_ids: Array.isArray(w?.output_node_ids) ? w.output_node_ids.map(String) : [],
      inputs: isObject(w?.inputs) ? w.inputs : {},
    })),
    output_dir: typeof config.output_dir === 'string' ? config.output_dir : '',
    cache_dir: typeof config.cache_dir === 'string' ? config.cache_dir : '',
    retry_on_failure: config.retry_on_failure === true,
    retry_count: normalizeRetryCount(config.retry_count),
    complexity: COMPLEXITY_LEVELS.includes(config.complexity) ? config.complexity : false,
    google_search: config.google_search === true,
  };
}
function text(value, field, { required = false, max = 2000 } = {}) {
  if (value === undefined || value === null) value = '';
  if (typeof value !== 'string') throw new ConfigError(`${field} must be a string.`);
  const trimmed = value.trim();
  if (required && !trimmed) throw new ConfigError(`${field} is required.`);
  if (trimmed.length > max) throw new ConfigError(`${field} is too long.`);
  return trimmed;
}

function name(value, field, seen) {
  const result = text(value, field, { required: true, max: 100 });
  if (!NAME.test(result)) throw new ConfigError(`${field} contains invalid characters.`);
  if (seen.has(result)) throw new ConfigError(`Duplicate name: ${result}`);
  seen.add(result);
  return result;
}

function httpUrl(value, field) {
  const result = text(value, field, { required: true });
  let url;
  try { url = new URL(result); } catch { throw new ConfigError(`${field} must be a valid URL.`); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new ConfigError(`${field} must use http or https.`);
  if (url.username || url.password) throw new ConfigError(`${field} must not embed credentials.`);
  return result.replace(/\/+$/, '');
}

/** api_key: undefined keeps the stored value, a string replaces it ('' clears). */
function applySecret(target, value, field) {
  if (value === undefined) return;
  if (typeof value !== 'string' || value.length > 4000 || /[\r\n]/.test(value)) throw new ConfigError(`${field} is invalid.`);
  target.api_key = value.trim();
}

function validInputs(inputs, field) {
  if (inputs === undefined) return {};
  if (!isObject(inputs)) throw new ConfigError(`${field} must be a JSON object.`);
  for (const [key, spec] of Object.entries(inputs)) {
    if (!isObject(spec) || !spec.node_id || !spec.field_name) throw new ConfigError(`${field}.${key} needs node_id and field_name.`);
    if (!['image', 'string', 'number', 'boolean'].includes(spec.type)) throw new ConfigError(`${field}.${key} has an unsupported type.`);
  }
  return inputs;
}

function validateStreamOption(streamValue, { transport, asyncMode, label }) {
  if (streamValue === undefined) return undefined;
  if (typeof streamValue !== 'boolean') throw new ConfigError(`${label}.stream must be a boolean.`);
  if (streamValue) {
    if (transport === 'midjourney') {
      throw new ConfigError(`${label}: midjourney is asynchronous and does not support stream.`);
    }
    if (asyncMode === true) {
      throw new ConfigError(`${label}: cannot enable both async_mode and stream.`);
    }
  }
  return streamValue;
}

function validateModelTransport(transport, { key, enabled, storedTransport, baseUrl }) {
  if (!TRANSPORTS.includes(transport) && !(storedTransport !== null && enabled !== true &&
    transport === storedTransport && LEGACY_SEEDREAM_TRANSPORTS.includes(transport))) {
    throw new ConfigError(`${key}: unsupported transport ${transport}; choose a verified synchronous Seedream provider before enabling.`);
  }
  if (transport === 'seedream') canonicalSeedreamBase(baseUrl);
  if (SEEDREAM_TRANSPORTS.includes(transport)) seedreamApiBase(transport, baseUrl);
}

/**
 * Apply one submitted page state onto the stored config. Each row may carry
 * `from` (its stored name) so renames keep unshown fields.
 */
export function applyUpdate(config, update) {
  if (!isObject(update)) throw new ConfigError('Update must be a JSON object.');
  const next = structuredClone(config);
  const oldProviders = isObject(config.providers) ? config.providers : {};
  if (update.providers !== undefined) {
    if (!Array.isArray(update.providers)) throw new ConfigError('providers must be an array.');
    const seen = new Set();
    const providers = {};
    const active = [];
    for (const [index, row] of update.providers.entries()) {
      if (!isObject(row)) throw new ConfigError(`providers[${index}] must be an object.`);
      const key = name(row.name, `providers[${index}].name`, seen);
      const from = typeof row.from === 'string' && Object.hasOwn(oldProviders, row.from) ? row.from : null;
      const oldProvider = from && isObject(oldProviders[from]) ? oldProviders[from] : null;
      const target = oldProvider ? structuredClone(oldProvider) : {};
      const baseUrl = httpUrl(row.base_url, `${key}.base_url`);
      target.base_url = baseUrl;

      if (Array.isArray(row.models)) {
        if (row.models.length === 0) throw new ConfigError(`${key}: at least one model is required.`);
        const oldModelList = oldProvider && Array.isArray(oldProvider.models)
          ? oldProvider.models.filter(isObject)
          : (oldProvider && oldProvider.model ? [oldProvider] : []);
        const oldModelsByName = new Map(oldModelList.map(item => [String(item.model ?? ''), item]));
        const seenModels = new Set();
        const builtModels = [];
        for (const [mIndex, modelRow] of row.models.entries()) {
          if (!isObject(modelRow)) throw new ConfigError(`${key}.models[${mIndex}] must be an object.`);
          const modelId = text(modelRow.model, `${key}.models[${mIndex}].model`, { required: true, max: 200 });
          if (seenModels.has(modelId)) throw new ConfigError(`${key}: duplicate model ${modelId}.`);
          seenModels.add(modelId);
          const fromModel = typeof modelRow.from_model === 'string' && oldModelsByName.has(modelRow.from_model)
            ? oldModelsByName.get(modelRow.from_model)
            : (oldModelsByName.has(modelId) ? oldModelsByName.get(modelId) : null);
          const transport = text(modelRow.transport, `${key}.${modelId}.transport`, { required: true });
          const modelEnabled = modelRow.enabled !== false;
          validateModelTransport(transport, {
            key: `${key}.${modelId}`,
            enabled: row.enabled === true && modelEnabled,
            storedTransport: fromModel ? String(fromModel.transport ?? '') : null,
            baseUrl,
          });
          // Preserve per-model unshown fields (async_mode, auth_scheme, image_field, timeout, etc.).
          const entry = fromModel && Array.isArray(oldProvider?.models)
            ? structuredClone(fromModel)
            : {};
          if (fromModel && !Array.isArray(oldProvider?.models)) {
            for (const extra of ['async_mode', 'auth_scheme', 'generation_config_format', 'image_field', 'response_format', 'timeout']) {
              if (fromModel[extra] !== undefined) entry[extra] = structuredClone(fromModel[extra]);
            }
          }
          entry.model = modelId;
          entry.transport = transport;
          entry.enabled = modelEnabled;
          if (transport === 'seedream' || LEGACY_SEEDREAM_TRANSPORTS.includes(transport)) delete entry.model_family;
          const streamVal = validateStreamOption(modelRow.stream, {
            transport,
            asyncMode: entry.async_mode === true,
            label: `${key}.${modelId}`,
          });
          if (streamVal === true) entry.stream = true;
          else if (streamVal === false) delete entry.stream;
          builtModels.push(entry);
        }
        const primary = builtModels.find(m => m.enabled) || builtModels[0];
        if (builtModels.length === 1 && builtModels[0].enabled) {
          const only = builtModels[0];
          delete target.models;
          target.transport = only.transport;
          target.model = only.model;
          for (const extra of ['async_mode', 'auth_scheme', 'generation_config_format', 'image_field', 'response_format', 'timeout']) {
            if (only[extra] !== undefined) target[extra] = only[extra];
          }
          if (only.stream === true) target.stream = true;
          else delete target.stream;
          if (only.transport === 'seedream' || LEGACY_SEEDREAM_TRANSPORTS.includes(only.transport)) delete target.model_family;
        } else {
          target.models = builtModels;
          target.transport = primary.transport;
          target.model = primary.model;
          delete target.stream;
          if (primary.transport === 'seedream' || LEGACY_SEEDREAM_TRANSPORTS.includes(primary.transport)) delete target.model_family;
        }
      } else {
        const transport = text(row.transport, `${key}.transport`, { required: true });
        validateModelTransport(transport, {
          key,
          enabled: row.enabled === true,
          storedTransport: oldProvider ? String(oldProvider.transport ?? '') : null,
          baseUrl,
        });
        target.transport = transport;
        target.model = text(row.model, `${key}.model`, { required: true, max: 200 });
        if (transport === 'seedream' || LEGACY_SEEDREAM_TRANSPORTS.includes(transport)) delete target.model_family;
        const streamVal = validateStreamOption(row.stream, {
          transport,
          asyncMode: target.async_mode === true,
          label: key,
        });
        if (streamVal === true) target.stream = true;
        else if (streamVal === false) delete target.stream;
        delete target.models;
      }

      if (!from && row.api_key === undefined) target.api_key = '';
      applySecret(target, row.api_key, `${key}.api_key`);
      providers[key] = target;
      if (row.enabled === true) active.push(key);
    }
    next.providers = providers;
    next.active_providers = active;
  }
  const oldConnections = isObject(config.workflow_connections) ? config.workflow_connections : {};
  if (update.workflow_connections !== undefined) {
    if (!Array.isArray(update.workflow_connections)) throw new ConfigError('workflow_connections must be an array.');
    const seen = new Set();
    const connections = {};
    for (const [index, row] of update.workflow_connections.entries()) {
      if (!isObject(row)) throw new ConfigError(`workflow_connections[${index}] must be an object.`);
      const key = name(row.name, `workflow_connections[${index}].name`, seen);
      const from = typeof row.from === 'string' && Object.hasOwn(oldConnections, row.from) ? row.from : null;
      const target = from && isObject(oldConnections[from]) ? structuredClone(oldConnections[from]) : { api_key: '' };
      const base = text(row.base_url, `${key}.base_url`, { required: true }).replace(/\/+$/, '');
      if (!RUNNINGHUB_ORIGINS.includes(base)) throw new ConfigError(`${key}: base_url must be one of ${RUNNINGHUB_ORIGINS.join(', ')}.`);
      target.base_url = base;
      applySecret(target, row.api_key, `${key}.api_key`);
      connections[key] = target;
    }
    next.workflow_connections = connections;
  }
  const connectionNames = new Set(Object.keys(isObject(next.workflow_connections) ? next.workflow_connections : {}));
  const oldWorkflows = isObject(config.workflows) ? config.workflows : {};
  if (update.workflows !== undefined) {
    if (!Array.isArray(update.workflows)) throw new ConfigError('workflows must be an array.');
    const seen = new Set();
    const workflows = {};
    for (const [index, row] of update.workflows.entries()) {
      if (!isObject(row)) throw new ConfigError(`workflows[${index}] must be an object.`);
      const key = name(row.name, `workflows[${index}].name`, seen);
      const from = typeof row.from === 'string' && Object.hasOwn(oldWorkflows, row.from) ? row.from : null;
      const target = from && isObject(oldWorkflows[from]) ? structuredClone(oldWorkflows[from]) : {};
      const connection = text(row.connection, `${key}.connection`, { required: true, max: 100 });
      if (!connectionNames.has(connection)) throw new ConfigError(`${key}: unknown connection ${connection}.`);
      const workflowId = text(row.workflow_id, `${key}.workflow_id`, { required: true, max: 40 });
      if (!DIGITS.test(workflowId)) throw new ConfigError(`${key}: workflow_id must contain digits only.`);
      const outputs = Array.isArray(row.output_node_ids) ? row.output_node_ids.map(id => String(id).trim()).filter(Boolean) : [];
      if (!outputs.length || outputs.some(id => !DIGITS.test(id))) throw new ConfigError(`${key}: output_node_ids must be digit IDs.`);
      const instance = text(row.instance_type || 'default', `${key}.instance_type`);
      if (!INSTANCE_TYPES.includes(instance)) throw new ConfigError(`${key}: invalid instance_type.`);
      Object.assign(target, {
        connection, workflow_id: workflowId, description: text(row.description, `${key}.description`, { max: 4000 }),
        inputs: validInputs(row.inputs ?? target.inputs, `${key}.inputs`), output_node_ids: outputs, instance_type: instance,
      });
      workflows[key] = target;
    }
    next.workflows = workflows;
  }
  if (update.default_provider !== undefined) {
    if (update.default_provider !== null && typeof update.default_provider !== 'string') {
      throw new ConfigError('default_provider must be a string or null.');
    }
    next.default_provider = update.default_provider === null
      ? ''
      : text(update.default_provider, 'default_provider', { max: 100 });
  }
  if (update.default_model !== undefined) {
    if (update.default_model !== null && typeof update.default_model !== 'string') {
      throw new ConfigError('default_model must be a string or null.');
    }
    const modelVal = update.default_model === null ? '' : text(update.default_model, 'default_model', { max: 200 });
    if (modelVal) next.default_model = modelVal;
    else delete next.default_model;
  }
  if (update.show_provider_pill !== undefined) {
    if (typeof update.show_provider_pill !== 'boolean') throw new ConfigError('show_provider_pill must be a boolean.');
    next.show_provider_pill = update.show_provider_pill;
  }
  if (update.active_workflow !== undefined) {
    const active = update.active_workflow === null ? null : text(update.active_workflow, 'active_workflow', { max: 100 }) || null;
    if (active !== null && !Object.hasOwn(next.workflows ?? {}, active)) throw new ConfigError(`Unknown active_workflow: ${active}.`);
    next.active_workflow = active;
  } else if (typeof next.active_workflow === 'string' && !Object.hasOwn(next.workflows ?? {}, next.active_workflow)) {
    next.active_workflow = null;
  }
  for (const field of ['output_dir', 'cache_dir']) {
    if (update[field] !== undefined) next[field] = text(update[field], field, { max: 1000 });
  }
  if (update.retry_on_failure !== undefined) {
    if (typeof update.retry_on_failure !== 'boolean') throw new ConfigError('retry_on_failure must be a boolean.');
    next.retry_on_failure = update.retry_on_failure;
  }
  if (update.retry_count !== undefined) {
    const count = update.retry_count;
    if (!Number.isInteger(count) || count < 0 || count > MAX_RETRY_COUNT) {
      throw new ConfigError(`retry_count must be an integer from 0 to ${MAX_RETRY_COUNT}.`);
    }
    next.retry_count = count;
  }
  if (update.complexity !== undefined) {
    if (update.complexity !== false && !COMPLEXITY_LEVELS.includes(update.complexity)) {
      throw new ConfigError('complexity must be false, "low", "medium", or "high".');
    }
    next.complexity = update.complexity;
  }
  if (update.google_search !== undefined) {
    if (typeof update.google_search !== 'boolean') {
      throw new ConfigError('google_search must be a boolean.');
    }
    next.google_search = update.google_search;
  }
  // A rename or disable can strand the explicit default; clear it so resolution
  // falls back to the first active provider instead of failing later.
  const activeAfter = Array.isArray(next.active_providers) ? next.active_providers : [];
  if (typeof next.default_provider === 'string' && next.default_provider !== ''
    && !activeAfter.includes(next.default_provider)) {
    next.default_provider = '';
  }
  const effectiveDefaultProvider = (typeof next.default_provider === 'string' && next.default_provider !== ''
    && activeAfter.includes(next.default_provider))
    ? next.default_provider
    : (activeAfter[0] ?? null);
  if (typeof next.default_model === 'string' && next.default_model !== '') {
    const defObj = effectiveDefaultProvider && isObject(next.providers?.[effectiveDefaultProvider])
      ? next.providers[effectiveDefaultProvider]
      : null;
    const enabledModels = normalizeProviderModels(defObj).filter(m => m.enabled && m.model).map(m => m.model);
    if (!enabledModels.includes(next.default_model)) {
      delete next.default_model;
    }
  }
  return next;
}

async function save(path, current, next) {
  await mkdir(dirname(path), { recursive: true });
  if (current.exists) {
    const stamp = new Date().toISOString().replace(/[-:.]/g, '');
    const backups = join(dirname(path), 'backups');
    await mkdir(backups, { recursive: true });
    await copyFile(path, join(backups, `providers-${stamp}.json`));
  }
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  await rename(temporary, path);
}

export const CONFIG_ROUTE = '/api/fmage.config';
export const VERSION_ROUTE = '/api/fmage.version';

// Strict SemVer precedence. Compare digit strings by length so that large
// numeric identifiers and core versions never lose precision. Ignore build IDs.
function versionParts(value) {
  if (typeof value !== 'string' || value.length > 256) return null;
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*))?(?:\+[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?$/.exec(value);
  if (!match || match[0] !== value) return null;
  const prerelease = match[4]?.split('.') ?? [];
  if (prerelease.some(part => /^0\d+$/.test(part))) return null;
  return { core: match.slice(1, 4), prerelease };
}

function compareValues(left, right) {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function compareDigits(left, right) {
  return compareValues(left.length, right.length) || compareValues(left, right);
}

function comparePrereleaseId(left, right) {
  const leftNumeric = /^\d+$/.test(left);
  const rightNumeric = /^\d+$/.test(right);
  if (leftNumeric && rightNumeric) return compareDigits(left, right);
  if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
  return compareValues(left, right);
}

export function compareReleaseVersions(leftVersion, rightVersion) {
  const left = versionParts(leftVersion);
  const right = versionParts(rightVersion);
  if (!left || !right) return null;
  for (let i = 0; i < left.core.length; i++) {
    const order = compareDigits(left.core[i], right.core[i]);
    if (order) return order;
  }
  const leftStable = !left.prerelease.length;
  const rightStable = !right.prerelease.length;
  if (leftStable || rightStable) return compareValues(leftStable, rightStable);
  const sharedLength = Math.min(left.prerelease.length, right.prerelease.length);
  for (let i = 0; i < sharedLength; i++) {
    const order = comparePrereleaseId(left.prerelease[i], right.prerelease[i]);
    if (order) return order;
  }
  return compareValues(left.prerelease.length, right.prerelease.length);
}

async function installedManifest() {
  // Package self-reference works both below adapters/deepseek/ in a Git install
  // and beside the manifest in a standalone Desktop build.
  const path = new URL(import.meta.resolve('dsh-fmage/package.json'));
  return JSON.parse(await readFile(path, 'utf8'));
}

const RELEASE_REPOSITORY = 'lhc1119692022/fmage';
const RELEASE_ENDPOINT = `https://api.github.com/repos/${RELEASE_REPOSITORY}/releases/latest`;
const MAX_RELEASE_BYTES = 256 * 1024;
function latestStableVersion(release) {
  if (!release || release.draft === true || release.prerelease === true) return null;
  const tag = release.tag_name;
  if (typeof tag !== 'string' || !tag.startsWith('fmage-v')) return null;
  const version = tag.slice('fmage-v'.length);
  const parsed = versionParts(version);
  return parsed && parsed.core.join('.') === version ? version : null;
}
const RELEASE_CACHE_MS = 15 * 60_000;
const RELEASE_ERROR_CACHE_MS = 30_000;

export function makeReleaseCheck(options = {}) {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  const manifest = options.manifest ?? installedManifest;
  let cached;
  let expires = 0;
  let pending;
  async function check() {
    let info = {};
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const { name, version } = await manifest();
      if (name !== 'dsh-fmage' || !versionParts(version)) return { status: 'unavailable' };
      info = { repository: RELEASE_REPOSITORY, installSpec: 'dsh-fmage', installed: version };
      const response = await fetchImpl(RELEASE_ENDPOINT, {
        signal: controller.signal,
        redirect: 'error',
        credentials: 'omit',
        headers: { accept: 'application/vnd.github+json' },
      });
      if (response.status === 404) return { ...info, status: 'unpublished' };
      if (!response.ok || !response.body) return { ...info, status: 'unavailable' };
      const chunks = [];
      let bytes = 0;
      for await (const chunk of response.body) {
        bytes += chunk.length;
        if (bytes > MAX_RELEASE_BYTES) return { ...info, status: 'unavailable' };
        chunks.push(chunk);
      }
      const latest = latestStableVersion(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      const order = compareReleaseVersions(latest, version);
      if (order === null) return { ...info, status: 'unavailable' };
      let status = 'current';
      if (order > 0) status = 'update';
      if (order < 0) status = 'ahead';
      return { ...info, latest, status };
    } catch {
      return { ...info, status: 'unavailable' };
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }
  return () => {
    if (cached && now() < expires) return Promise.resolve(cached);
    return pending ??= check().then(result => {
      cached = result;
      expires = now() + (result.status === 'unavailable' ? RELEASE_ERROR_CACHE_MS : RELEASE_CACHE_MS);
      return result;
    }).finally(() => { pending = undefined; });
  };
}
export const REVEAL_ROUTE = '/api/fmage.config.reveal';
export const MODELS_ROUTE = '/api/fmage.models';
export const EXPORT_ROUTE = '/api/fmage.config.export';
export const IMPORT_ROUTE = '/api/fmage.config.import';
const NO_STORE = { 'cache-control': 'no-store' };

function isMaskedSecretPlaceholder(value) {
  return typeof value === 'string' && /\*{3,}/.test(value);
}

function validateImportedConfig(raw) {
  if (!isObject(raw)) throw new ConfigError('Imported configuration must be a JSON object.');
  const providersObj = isObject(raw.providers) ? raw.providers : null;
  if (!providersObj) throw new ConfigError('Imported configuration must contain a "providers" object.');

  const activeSet = new Set(Array.isArray(raw.active_providers) ? raw.active_providers : []);
  const providers = {};
  const seenProviders = new Set();
  for (const [rawKey, entry] of Object.entries(providersObj)) {
    if (!isObject(entry)) throw new ConfigError(`providers.${rawKey} must be an object.`);
    const key = name(rawKey, `providers.${rawKey}`, seenProviders);
    const enabled = activeSet.has(key);
    const base_url = httpUrl(entry.base_url, `${key}.base_url`);
    const cleaned = structuredClone(entry);
    cleaned.base_url = base_url;

    if (Array.isArray(entry.models) && entry.models.length > 0) {
      const seenModels = new Set();
      const cleanedModels = [];
      for (const [mIndex, item] of entry.models.entries()) {
        if (!isObject(item)) throw new ConfigError(`${key}.models[${mIndex}] must be an object.`);
        const mId = text(item.model, `${key}.models[${mIndex}].model`, { required: true, max: 200 });
        if (seenModels.has(mId)) throw new ConfigError(`${key}: duplicate model ${mId}.`);
        seenModels.add(mId);
        const mTransport = text(item.transport, `${key}.${mId}.transport`, { required: true });
        const mEnabled = item.enabled !== false;
        if (!TRANSPORTS.includes(mTransport) && !(!(enabled && mEnabled) && LEGACY_SEEDREAM_TRANSPORTS.includes(mTransport))) {
          throw new ConfigError(`${key}.${mId}: unsupported transport ${mTransport}.`);
        }
        if (mTransport === 'seedream') canonicalSeedreamBase(base_url);
        if (SEEDREAM_TRANSPORTS.includes(mTransport)) seedreamApiBase(mTransport, base_url);
        validateStreamOption(item.stream, {
          transport: mTransport,
          asyncMode: item.async_mode === true,
          label: `${key}.${mId}`,
        });
        const cleanItem = structuredClone(item);
        cleanItem.model = mId;
        cleanItem.transport = mTransport;
        cleanItem.enabled = mEnabled;
        if (mTransport === 'seedream' || LEGACY_SEEDREAM_TRANSPORTS.includes(mTransport)) delete cleanItem.model_family;
        cleanedModels.push(cleanItem);
      }
      const primary = cleanedModels.find(m => m.enabled) || cleanedModels[0];
      cleaned.models = cleanedModels;
      cleaned.transport = primary.transport;
      cleaned.model = primary.model;
    } else {
      const transport = text(entry.transport, `${key}.transport`, { required: true });
      if (!TRANSPORTS.includes(transport) && !(!enabled && LEGACY_SEEDREAM_TRANSPORTS.includes(transport))) {
        throw new ConfigError(`${key}: unsupported transport ${transport}.`);
      }
      if (transport === 'seedream') canonicalSeedreamBase(base_url);
      if (SEEDREAM_TRANSPORTS.includes(transport)) seedreamApiBase(transport, base_url);
      const model = text(entry.model, `${key}.model`, { required: true, max: 200 });
      validateStreamOption(entry.stream, {
        transport,
        asyncMode: entry.async_mode === true,
        label: key,
      });
      cleaned.transport = transport;
      cleaned.model = model;
      if (transport === 'seedream' || LEGACY_SEEDREAM_TRANSPORTS.includes(transport)) delete cleaned.model_family;
    }

    if (cleaned.api_key !== undefined) applySecret(cleaned, cleaned.api_key, `${key}.api_key`);
    else cleaned.api_key = '';
    providers[key] = cleaned;
  }

  const active_providers = Array.isArray(raw.active_providers)
    ? [...new Set(raw.active_providers.filter(item => typeof item === 'string' && Object.hasOwn(providers, item)))]
    : [];

  const workflow_connections = {};
  if (raw.workflow_connections !== undefined) {
    if (!isObject(raw.workflow_connections)) throw new ConfigError('workflow_connections must be an object.');
    const seenConn = new Set();
    for (const [rawKey, entry] of Object.entries(raw.workflow_connections)) {
      if (!isObject(entry)) throw new ConfigError(`workflow_connections.${rawKey} must be an object.`);
      const key = name(rawKey, `workflow_connections.${rawKey}`, seenConn);
      const base = text(entry.base_url, `${key}.base_url`, { required: true }).replace(/\/+$/, '');
      if (!RUNNINGHUB_ORIGINS.includes(base)) throw new ConfigError(`${key}: base_url must be one of ${RUNNINGHUB_ORIGINS.join(', ')}.`);
      const cleaned = structuredClone(entry);
      cleaned.base_url = base;
      if (cleaned.api_key !== undefined) applySecret(cleaned, cleaned.api_key, `${key}.api_key`);
      else cleaned.api_key = '';
      workflow_connections[key] = cleaned;
    }
  }

  const workflows = {};
  if (raw.workflows !== undefined) {
    if (!isObject(raw.workflows)) throw new ConfigError('workflows must be an object.');
    const seenWf = new Set();
    for (const [rawKey, entry] of Object.entries(raw.workflows)) {
      if (!isObject(entry)) throw new ConfigError(`workflows.${rawKey} must be an object.`);
      const key = name(rawKey, `workflows.${rawKey}`, seenWf);
      const connection = text(entry.connection, `${key}.connection`, { required: true, max: 100 });
      const workflowId = text(entry.workflow_id, `${key}.workflow_id`, { required: true, max: 40 });
      if (!DIGITS.test(workflowId)) throw new ConfigError(`${key}: workflow_id must contain digits only.`);
      const outputs = Array.isArray(entry.output_node_ids) ? entry.output_node_ids.map(id => String(id).trim()).filter(Boolean) : [];
      if (!outputs.length || outputs.some(id => !DIGITS.test(id))) throw new ConfigError(`${key}: output_node_ids must be digit IDs.`);
      const instance = text(entry.instance_type || 'default', `${key}.instance_type`);
      if (!INSTANCE_TYPES.includes(instance)) throw new ConfigError(`${key}: invalid instance_type.`);
      const cleaned = structuredClone(entry);
      Object.assign(cleaned, {
        connection,
        workflow_id: workflowId,
        description: text(entry.description, `${key}.description`, { max: 4000 }),
        inputs: validInputs(entry.inputs, `${key}.inputs`),
        output_node_ids: outputs,
        instance_type: instance,
      });
      workflows[key] = cleaned;
    }
  }

  const normalized = structuredClone(raw);
  normalized.providers = providers;
  normalized.active_providers = active_providers;
  if (raw.workflow_connections !== undefined) normalized.workflow_connections = workflow_connections;
  if (raw.workflows !== undefined) normalized.workflows = workflows;
  if (typeof normalized.default_provider === 'string') {
    const def = normalized.default_provider.trim();
    normalized.default_provider = def && active_providers.includes(def) ? def : '';
  }
  return normalized;
}

function buildImportResult(existingConfig, importedRaw, mode) {
  if (mode !== 'merge' && mode !== 'replace') {
    throw new ConfigError('Import mode must be "merge" or "replace".');
  }
  const imported = validateImportedConfig(importedRaw);
  const oldProviders = isObject(existingConfig.providers) ? existingConfig.providers : {};
  const oldActive = Array.isArray(existingConfig.active_providers)
    ? existingConfig.active_providers.filter(n => Object.hasOwn(oldProviders, n))
    : [];
  const oldConnections = isObject(existingConfig.workflow_connections) ? existingConfig.workflow_connections : {};
  const oldWorkflows = isObject(existingConfig.workflows) ? existingConfig.workflows : {};

  if (mode === 'replace') {
    const next = structuredClone(imported);
    const added = Object.keys(next.providers).filter(k => !Object.hasOwn(oldProviders, k));
    const updated = Object.keys(next.providers).filter(k => Object.hasOwn(oldProviders, k));
    const removed = Object.keys(oldProviders).filter(k => !Object.hasOwn(next.providers, k));
    const nextWorkflows = isObject(next.workflows) ? next.workflows : {};
    const addedWorkflows = Object.keys(nextWorkflows).filter(k => !Object.hasOwn(oldWorkflows, k));
    const defaultProvider = typeof next.default_provider === 'string' && next.active_providers.includes(next.default_provider)
      ? next.default_provider
      : (next.active_providers[0] ?? null);
    return {
      next,
      summary: {
        mode,
        added_providers: added,
        updated_providers: updated,
        preserved_providers: [],
        removed_providers: removed,
        added_workflows: addedWorkflows,
        active_providers: next.active_providers,
        default_provider: defaultProvider,
      },
    };
  }

  // Merge mode: preserve existing local providers, secrets, and workflows while adopting imported entries.
  const next = structuredClone(existingConfig);
  const providers = structuredClone(oldProviders);
  const added = [];
  const updated = [];
  for (const [key, entry] of Object.entries(imported.providers)) {
    if (Object.hasOwn(providers, key) && isObject(providers[key])) {
      const merged = { ...providers[key], ...entry };
      const existingKey = typeof providers[key].api_key === 'string' ? providers[key].api_key.trim() : '';
      const importedKey = typeof entry.api_key === 'string' ? entry.api_key.trim() : '';
      if (existingKey && (!importedKey || isMaskedSecretPlaceholder(importedKey))) {
        merged.api_key = providers[key].api_key;
      }
      providers[key] = merged;
      updated.push(key);
    } else {
      const cleanEntry = structuredClone(entry);
      if (isMaskedSecretPlaceholder(cleanEntry.api_key)) cleanEntry.api_key = '';
      providers[key] = cleanEntry;
      added.push(key);
    }
  }
  const preserved = Object.keys(oldProviders).filter(k => !Object.hasOwn(imported.providers, k));
  next.providers = providers;
  next.active_providers = [...new Set([...oldActive, ...imported.active_providers])].filter(k => Object.hasOwn(providers, k));

  const existingDefault = typeof next.default_provider === 'string' ? next.default_provider.trim() : '';
  const importedDefault = typeof imported.default_provider === 'string' ? imported.default_provider.trim() : '';
  if (!existingDefault || !next.active_providers.includes(existingDefault)) {
    next.default_provider = importedDefault && next.active_providers.includes(importedDefault) ? importedDefault : '';
  }

  const connections = structuredClone(oldConnections);
  if (isObject(imported.workflow_connections)) {
    for (const [key, entry] of Object.entries(imported.workflow_connections)) {
      if (Object.hasOwn(connections, key) && isObject(connections[key])) {
        const merged = { ...connections[key], ...entry };
        const existingKey = typeof connections[key].api_key === 'string' ? connections[key].api_key.trim() : '';
        const importedKey = typeof entry.api_key === 'string' ? entry.api_key.trim() : '';
        if (existingKey && (!importedKey || isMaskedSecretPlaceholder(importedKey))) {
          merged.api_key = connections[key].api_key;
        }
        connections[key] = merged;
      } else {
        const cleanEntry = structuredClone(entry);
        if (isMaskedSecretPlaceholder(cleanEntry.api_key)) cleanEntry.api_key = '';
        connections[key] = cleanEntry;
      }
    }
  }
  if (Object.keys(connections).length) next.workflow_connections = connections;

  const workflows = structuredClone(oldWorkflows);
  const addedWorkflows = [];
  if (isObject(imported.workflows)) {
    for (const [key, entry] of Object.entries(imported.workflows)) {
      if (!Object.hasOwn(workflows, key)) addedWorkflows.push(key);
      workflows[key] = structuredClone(entry);
    }
  }
  if (Object.keys(workflows).length) next.workflows = workflows;
  if (!next.active_workflow && typeof imported.active_workflow === 'string' && Object.hasOwn(workflows, imported.active_workflow)) {
    next.active_workflow = imported.active_workflow;
  }

  for (const field of ['output_dir', 'cache_dir', 'retry_on_failure', 'retry_count', 'complexity', 'google_search', 'show_provider_pill']) {
    if (next[field] === undefined && imported[field] !== undefined) next[field] = imported[field];
  }

  const resolvedDefault = typeof next.default_provider === 'string' && next.active_providers.includes(next.default_provider)
    ? next.default_provider
    : (next.active_providers[0] ?? null);
  return {
    next,
    summary: {
      mode,
      added_providers: added,
      updated_providers: updated,
      preserved_providers: preserved,
      removed_providers: [],
      added_workflows: addedWorkflows,
      active_providers: next.active_providers,
      default_provider: resolvedDefault,
    },
  };
}

function buildExportCopy(path, config, includeSecrets) {
  const payload = structuredClone(isObject(config) ? config : { providers: {}, active_providers: [] });
  if (!includeSecrets) {
    if (isObject(payload.providers)) {
      for (const entry of Object.values(payload.providers)) {
        if (isObject(entry) && typeof entry.api_key === 'string') entry.api_key = '';
      }
    }
    if (isObject(payload.workflow_connections)) {
      for (const entry of Object.values(payload.workflow_connections)) {
        if (isObject(entry) && typeof entry.api_key === 'string') entry.api_key = '';
      }
    }
  }
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  return {
    filename: `providers-copy-${stamp}${includeSecrets ? '-full' : '-sanitized'}.json`,
    exported_at: new Date().toISOString(),
    includes_secrets: includeSecrets,
    source_path: path,
    note: 'This is an exported copy of providers.json. Editing this copy does not modify the active local Fmage configuration until applied.',
    payload,
  };
}

async function respond(task) {
  try {
    return Response.json(await task(), { headers: NO_STORE });
  } catch (error) {
    const status = error instanceof ConfigError ? error.status : 500;
    return Response.json({ error: status === 500 ? 'Fmage configuration request failed.' : error.message }, { status, headers: NO_STORE });
  }
}

async function jsonBody(request) {
  try { return await request.json(); } catch { throw new ConfigError('Request body must be JSON.'); }
}

/** Exact owner-only routes inside the Connection authentication fence. */
export function registerConfigRoutes(ctx, api) {
  ctx.connection.fetch.register({
    path: CONFIG_ROUTE, methods: ['GET', 'PUT'], requestBody: 'buffered',
    fetch: request => respond(async () => request.method === 'GET' ? api.read() : api.update(await jsonBody(request))),
  });
  ctx.connection.fetch.register({
    path: REVEAL_ROUTE, methods: ['POST'], requestBody: 'buffered',
    fetch: request => respond(async () => api.reveal(await jsonBody(request))),
  });
  ctx.connection.fetch.register({
    path: MODELS_ROUTE, methods: ['POST'], requestBody: 'buffered',
    fetch: request => respond(async () => api.listModels(await jsonBody(request))),
  });
  ctx.connection.fetch.register({
    path: EXPORT_ROUTE, methods: ['POST'], requestBody: 'buffered',
    fetch: request => respond(async () => api.exportCopy(await jsonBody(request))),
  });
  ctx.connection.fetch.register({
    path: IMPORT_ROUTE, methods: ['POST'], requestBody: 'buffered',
    fetch: request => respond(async () => api.applyImport(await jsonBody(request))),
  });
  ctx.connection.fetch.register({ path: VERSION_ROUTE, methods: ['POST'], fetch: () => respond(api.checkRelease) });
}

/** Config operations used by the Fetch routes; `path` is fixed at construction. */
export function createConfigApi(path, options = {}) {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const meta = { source: options.source || 'host-default' };
  let queue = Promise.resolve();
  const serial = task => { const run = queue.then(task, task); queue = run.catch(() => {}); return run; };
  return {
    path,
    checkRelease: makeReleaseCheck({ fetch: fetchImpl }),
    async read() { return view(path, await load(path), meta); },
    listModels(body) { return listProviderModels(path, body, { fetch: fetchImpl }); },
    update(body) {
      return serial(async () => {
        const current = await load(path);
        if (!isObject(body)) throw new ConfigError('Update must be a JSON object.');
        if (body.revision !== current.revision) throw new ConfigError('providers.json changed on disk; reload before saving.', 409);
        const next = applyUpdate(current.config, body.changes);
        await save(path, current, next);
        return view(path, await load(path), meta);
      });
    },
    async reveal(body) {
      const { config } = await load(path);
      if (!isObject(body) || typeof body.name !== 'string') throw new ConfigError('Reveal needs kind and name.');
      const table = body.kind === 'provider' ? config.providers : body.kind === 'connection' ? config.workflow_connections : undefined;
      if (!isObject(table) || !isObject(table[body.name])) throw new ConfigError('Unknown entry.', 404);
      const value = table[body.name].api_key;
      return { api_key: typeof value === 'string' ? value : '' };
    },
    async exportCopy(body = {}) {
      if (body !== undefined && !isObject(body)) throw new ConfigError('Export request must be a JSON object.');
      const { config } = await load(path);
      return buildExportCopy(path, config, body?.include_secrets === true);
    },
    applyImport(body = {}) {
      return serial(async () => {
        if (!isObject(body)) throw new ConfigError('Import request must be a JSON object.');
        const current = await load(path);
        if (body.revision !== current.revision) {
          throw new ConfigError('providers.json changed on disk; reload before applying imported config.', 409);
        }
        const mode = body.mode === undefined ? 'merge' : body.mode;
        const dryRun = body.dry_run === true;
        const { next, summary } = buildImportResult(current.config, body.config, mode);
        if (dryRun) {
          return {
            dry_run: true,
            target_path: path,
            config_source: meta.source,
            mode,
            summary,
            preview_view: view(path, { exists: true, revision: current.revision, config: next }, meta),
          };
        }
        await save(path, current, next);
        return {
          dry_run: false,
          target_path: path,
          config_source: meta.source,
          mode,
          summary,
          backup_created: current.exists,
          view: view(path, await load(path), meta),
        };
      });
    },
  };
}
