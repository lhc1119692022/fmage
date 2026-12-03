import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

// Only use an already-present interpreter. Do not download or bootstrap one,
// scan another host's installations, or embed build-machine paths in the bundle.
export function portablePython(env = process.env, resources = process.resourcesPath) {
  const explicit = env.FMAGE_PYTHON?.trim() || env.PYTHON?.trim();
  if (explicit) return explicit;
  const home = env.DSH_HOME || join(homedir(), '.dsh');
  const roots = [join(home, 'dsh-runtimes', 'dsh-primary-runtime')];
  if (resources) roots.push(join(resources, 'runtime', 'primary-runtime'));
  // Electron run-as-node can omit resourcesPath. Only derive from its own
  // executable, not from an arbitrary Node binary in PATH.
  if (!resources && process.versions.electron) {
    const bin = dirname(process.execPath);
    roots.push(join(bin, ...(process.platform === 'darwin' ? ['..', 'Resources'] : ['resources']), 'runtime', 'primary-runtime'));
  }
  const tail = process.platform === 'win32' ? ['python.exe'] : ['bin', 'python3'];
  return roots.map(root => join(root, 'dependencies', 'python', ...tail)).find(existsSync);
  // Undefined leaves PATH resolution and actionable missing-Python errors to MCP.
}
