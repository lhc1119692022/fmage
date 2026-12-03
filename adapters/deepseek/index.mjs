// Native desktop Cordis bundle; no shared filesystem skill registration.
import { existsSync, readFileSync, writeFileSync, watchFile, unwatchFile, renameSync, unlinkSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { BUNDLED_SKILL_RANK } from '@deepseek-ai/dsh-skill';
import * as mcpClient from '@deepseek-ai/dsh-mcp-client';

import { portablePython } from './desktop-python.mjs';
import { createConfigApi, registerConfigRoutes } from './config-api.mjs';
import { createAnnotationApi, registerAnnotationRoutes } from './annotation-api.mjs';
import { createOriginalsApi, registerOriginalRoutes } from './originals-api.mjs';

export const name = 'fmage';
export const inject = ['skills', 'tools'];
// The Git package exports adapters/deepseek/index.mjs; built packages export
// index.mjs beside their manifest. Resolve our own package, never walk up from
// a profile or rely on the working directory to find a checkout.
const packageUrl = import.meta.resolve('dsh-fmage/package.json');
const rootUrl = new URL('./', packageUrl);
const root = fileURLToPath(rootUrl);
const sourceLayout = new URL('./', import.meta.url).href !== rootUrl.href;
const sourceLauncher = fileURLToPath(new URL('./npm-launch.mjs', import.meta.url));
const catalogFile = sourceLayout ? join(root, 'adapters', 'deepseek', 'skills.json') : join(root, 'catalog.json');
// This host owns its data directory and tells the MCP server where it is;
// FMAGE_CONFIG is the sole explicit override and must match mcp/server.mjs.
const dataHome = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'fmage');
const explicitConfig = typeof process.env.FMAGE_CONFIG === 'string' && process.env.FMAGE_CONFIG.trim()
  ? process.env.FMAGE_CONFIG.trim()
  : '';
const configPath = explicitConfig || join(dataHome, 'providers.json');
const configSource = explicitConfig ? 'FMAGE_CONFIG' : 'host-default';
// Eleven public tools, including Seedream decomposition; diagnostics stay hidden.
const EXPECTED_TOOL_COUNT = 11;

function fmageLocalRoot() {
  const configured = typeof process.env.FMAGE_LOCAL_ROOT === 'string' ? process.env.FMAGE_LOCAL_ROOT.trim() : '';
  if (configured) return configured;
  if (process.env.LOCALAPPDATA) return join(process.env.LOCALAPPDATA, 'Fmage');
  if (process.platform === 'win32') return join(homedir(), 'AppData', 'Local', 'Fmage');
  if (process.platform === 'darwin') {
    const legacy = join(homedir(), '.local', 'share', 'Fmage');
    const standard = join(homedir(), 'Library', 'Application Support', 'Fmage');
    return existsSync(legacy) && !existsSync(standard) ? legacy : standard;
  }
  return join(homedir(), '.local', 'share', 'Fmage');
}

function readLocalRuntimeTarget() {
  try {
    const file = join(fmageLocalRoot(), 'deepseek', 'runtime-target.json');
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function resolveHostMcpLaunch(buildMeta) {
  const standalone = sourceLayout || buildMeta.distribution === 'npm';
  const target = standalone ? null : readLocalRuntimeTarget();
  const explicitNode = typeof process.env.FMAGE_NODE === 'string' ? process.env.FMAGE_NODE.trim() : '';
  const targetNode = typeof target?.node === 'string' ? target.node.trim() : '';
  const command = (explicitNode && existsSync(explicitNode))
    ? explicitNode
    : (targetNode && existsSync(targetNode))
      ? targetNode
      : ((standalone || !process.versions.electron) && existsSync(process.execPath))
        ? process.execPath
        : 'node';

  const explicitPython = typeof process.env.FMAGE_PYTHON === 'string' ? process.env.FMAGE_PYTHON.trim() : '';
  const targetPython = typeof target?.python === 'string' ? target.python.trim() : '';
  const python = explicitPython || (targetPython && existsSync(targetPython) ? targetPython : portablePython());

  // Only bind to the external immutable runtime store when it matches this exact build
  // (isolated probes or standalone tgz installs always stay self-contained in `root`).
  const targetDir = typeof target?.runtimeDir === 'string' ? target.runtimeDir.trim() : '';
  const runtimeDir = (
    targetDir
    && target?.sha256 === buildMeta.sha256
    && existsSync(join(targetDir, 'mcp', 'server.mjs'))
  ) ? targetDir : '';

  const env = {
    FMAGE_DATA_HOME: dataHome,
    FMAGE_SIDEBAR: '1',
    ...(process.versions.electron && command === process.execPath ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
    ...(explicitConfig ? { FMAGE_CONFIG: explicitConfig } : {}),
    ...(python ? { FMAGE_PYTHON: python } : {}),
    ...(runtimeDir ? { FMAGE_RUNTIME_DIR: runtimeDir } : {}),
  };
  return {
    command,
    args: runtimeDir ? [join(runtimeDir, 'mcp', 'server.mjs')] : [sourceLayout ? sourceLauncher : join(root, 'mcp', 'launch.mjs')],
    cwd: runtimeDir || root,
    env,
  };
}

export async function apply(ctx) {
  const marker = sourceLayout ? fileURLToPath(packageUrl) : join(root, '.fmage-build.json');
  const buildMeta = JSON.parse(readFileSync(marker, 'utf8'));
  const { version, sha256 } = buildMeta;
  ctx.skills.registerProvider(control => {
    const changed = () => control.invalidate();
    watchFile(marker, { interval: 1500, persistent: false }, changed);
    control.signal.addEventListener('abort', () => unwatchFile(marker, changed), { once: true });
    return {
      name: 'fmage-desktop',
      async list() {
        const catalog = JSON.parse(await readFile(catalogFile, 'utf8'));
        return catalog.map(skill => ({
          name: skill.name, description: skill.description,
          invocation: { modelInvocable: skill.modelInvocable, userInvocable: true },
          provider: 'fmage-desktop', source: 'bundled', rank: BUNDLED_SKILL_RANK,
          resourceBase: { kind: 'directory', path: join(root, 'skills', skill.name) },
          locator: join(root, 'skills', skill.name, 'SKILL.md'),
        }));
      },
      async get(candidate, options) {
        const { rank, locator, ...summary } = candidate;
        const text = await readFile(locator, { encoding: 'utf8', signal: options.signal });
        if (sourceLayout) {
          const { sourceContent } = await import('./source-skills.mjs');
          return { ...summary, content: await sourceContent(candidate.name, text, options.signal) };
        }
        return { ...summary, content: text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '') };
      },
    };
  });
  const mcpLaunch = resolveHostMcpLaunch(buildMeta);
  await ctx.plugin(mcpClient, {
    transport: 'stdio', serverName: 'Fmage',
    command: mcpLaunch.command,
    args: mcpLaunch.args,
    cwd: mcpLaunch.cwd,
    env: mcpLaunch.env,
    toolCallTimeoutMs: 1800000, failOnStartupError: true,
    reconnect: { enabled: false },
  });
  // Settings page routes; optional so a Host without the Web/Desktop carrier still loads skills and tools.
  ctx.inject(['connection'], scope => {
    registerConfigRoutes(scope, createConfigApi(configPath, { source: configSource }));
    registerAnnotationRoutes(scope, createAnnotationApi(dataHome));
    registerOriginalRoutes(scope, createOriginalsApi(dataHome));
  });
  // The private updater alone consumes heartbeat receipts. Never write runtime
  // state into a standalone installation (it may be immutable or shared).
  if (sourceLayout || buildMeta.distribution === 'npm') {
    ctx.logger.info(`Fmage ${version}: native skills and MCP tools loaded`);
    return;
  }
  const receipt = join(root, '.fmage-runtime.json');
  const loadedAt = new Date().toISOString();
  const skillCount = JSON.parse(readFileSync(join(root, 'catalog.json'), 'utf8')).length;
  const report = () => {
    const toolCount = [...ctx.tools.view().visible.keys()].filter(n => n.startsWith('mcp__Fmage__')).length;
    writeFileSync(receipt + '.tmp', JSON.stringify({ version, sha256, pid: process.pid, loadedAt,
      heartbeatAt: new Date().toISOString(), skillCount, toolCount, mcpReady: toolCount === EXPECTED_TOOL_COUNT }));
    renameSync(receipt + '.tmp', receipt);
  };
  report();
  ctx.effect(() => {
    const timer = setInterval(() => { try { report(); } catch (error) { ctx.logger.warn(`Fmage runtime receipt: ${error.message}`); } }, 5000);
    timer.unref();
    return () => {
      clearInterval(timer);
      try { if (JSON.parse(readFileSync(receipt, 'utf8')).pid === process.pid) unlinkSync(receipt); }
      catch (error) { if (error.code !== 'ENOENT') ctx.logger.warn(`Fmage runtime receipt cleanup: ${error.message}`); }
    };
  });
  ctx.logger.info(`Fmage ${version}: ${skillCount} native skills and MCP tools loaded`);
}
