// Public package: always run this package's server, never a mutable local
// installation target. Dynamic import follows the interpreter setup below.
import { readFile } from 'node:fs/promises';
const manifestUrl = new URL(import.meta.resolve('dsh-fmage/package.json'));
const manifest = JSON.parse(await readFile(manifestUrl, 'utf8'));
const hostEntry = new URL(manifest.exports['.'], manifestUrl);
const { portablePython } = await import(new URL('./desktop-python.mjs', hostEntry));
const python = portablePython();
if (python) process.env.FMAGE_PYTHON = python;
process.env.PYTHONDONTWRITEBYTECODE = '1';
delete process.env.FMAGE_CODEX_SESSIONS;
await import(new URL('./mcp/server.mjs', manifestUrl));
