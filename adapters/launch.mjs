// Keys remain in the external configuration, outside every distributable.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

function readRuntimeTarget() {
  try {
    const raw = readFileSync(join(root, '.fmage-runtime-target.json'), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function resolveRuntimeDir(target) {
  const fromEnv = typeof process.env.FMAGE_RUNTIME_DIR === 'string' ? process.env.FMAGE_RUNTIME_DIR.trim() : '';
  if (fromEnv && existsSync(join(fromEnv, 'mcp', 'server.mjs'))) return fromEnv;
  const fromTarget = typeof target?.runtimeDir === 'string' ? target.runtimeDir.trim() : '';
  if (fromTarget && existsSync(join(fromTarget, 'mcp', 'server.mjs'))) return fromTarget;
  return root;
}

function resolveFallbackPython(target) {
  const candidates = [];
  if (typeof target?.python === 'string' && target.python.trim()) {
    candidates.push(target.python.trim());
  }
  const home = homedir();
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local');
    candidates.push(
      join(localAppData, 'Fmage', 'venv', 'Scripts', 'python.exe'),
      join(home, '.codex', 'runtimes', 'fmage-3.14', 'Scripts', 'python.exe'),
    );
  } else {
    candidates.push(
      join(home, 'Library', 'Application Support', 'Fmage', 'venv', 'bin', 'python3'),
      join(home, '.local', 'share', 'Fmage', 'venv', 'bin', 'python3'),
      join(home, '.codex', 'runtimes', 'fmage-3.14', 'bin', 'python3'),
    );
  }
  return candidates.find(candidate => existsSync(candidate)) || null;
}

const target = readRuntimeTarget();
const runtimeDir = resolveRuntimeDir(target);
const serverEntry = join(runtimeDir, 'mcp', 'server.mjs');
if (!existsSync(serverEntry)) {
  console.error(`Fmage runtime entry is missing: ${serverEntry}`);
  process.exit(1);
}

const env = { ...process.env };
if (!env.FMAGE_PYTHON) {
  const python = resolveFallbackPython(target);
  if (python) env.FMAGE_PYTHON = python;
}
if (!process.versions.electron) delete env.ELECTRON_RUN_AS_NODE;

const child = spawn(process.execPath, [serverEntry], { cwd: runtimeDir, env, stdio: 'inherit', windowsHide: true });
child.on('error', error => { console.error(error.message); process.exitCode = 1; });
child.on('exit', code => { process.exitCode = code ?? 1; });
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
