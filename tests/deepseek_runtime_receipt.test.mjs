import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startRuntimeHeartbeat } from '../adapters/deepseek/runtime-receipt.mjs';

const definitions = Array.from({ length: 11 }, (_, i) => ({ name: `mcp__Fmage__tool_${i}` }));
const other = { name: 'mcp__Other__tool' };

function fixture(t, tools) {
  const root = mkdtempSync(join(tmpdir(), 'fmage-heartbeat-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'catalog.json'), JSON.stringify(Array(8).fill({})));
  const path = join(root, '.fmage-runtime.json');
  const warnings = [];
  let dispose;
  const ctx = { tools, logger: { warn: message => warnings.push(message) }, effect(create) { dispose = create(); } };
  t.mock.timers.enable({ apis: ['setInterval'] });
  return {
    start: () => startRuntimeHeartbeat(ctx, root, { version: '1.2.3', sha256: 'test' }),
    read: () => JSON.parse(readFileSync(path, 'utf8')),
    stop: () => dispose(), path, warnings,
  };
}

test('native registry counts only Fmage definitions and cleans up its timer and receipt', t => {
  const f = fixture(t, { getAll: () => [other, ...definitions], view: () => assert.fail('legacy lookup') });
  f.start();
  assert.equal(f.read().toolCount, 11);
  assert.equal(f.read().skillCount, 8);
  assert.equal(f.read().mcpReady, true);
  assert.deepEqual(f.warnings, []);
  f.stop();
  t.mock.timers.tick(5000);
  assert.equal(existsSync(f.path), false);
});

test('legacy visible map still reports incomplete registration as not ready', t => {
  const visible = new Map([other, ...definitions.slice(1)].map(tool => [tool.name, tool]));
  const f = fixture(t, { view: () => ({ visible }) });
  f.start();
  assert.equal(f.read().toolCount, 10);
  assert.equal(f.read().mcpReady, false);
  visible.set(definitions[0].name, definitions[0]);
  t.mock.timers.tick(5000);
  assert.equal(f.read().mcpReady, true);
  f.stop();
});

test('registry failure at startup reports liveness, warns once, and recovers', t => {
  let available = false;
  const f = fixture(t, { getAll() {
    if (!available) throw new Error('TOOL_REGISTRY_UNAVAILABLE');
    return definitions;
  } });
  f.start();
  assert.equal(f.read().toolCount, null);
  assert.equal(f.read().mcpReady, false);
  t.mock.timers.tick(5000);
  assert.equal(f.warnings.length, 1);
  assert.match(f.warnings[0], /TOOL_REGISTRY_UNAVAILABLE/);
  available = true;
  t.mock.timers.tick(5000);
  assert.equal(f.read().mcpReady, true);
  f.stop();
});

test('a failed first write does not prevent startup or subsequent reports', t => {
  const f = fixture(t, { getAll: () => definitions });
  mkdirSync(f.path + '.tmp');
  f.start();
  assert.equal(f.warnings.length, 1);
  assert.equal(existsSync(f.path), false);
  rmdirSync(f.path + '.tmp');
  t.mock.timers.tick(5000);
  assert.equal(f.read().mcpReady, true);
  f.stop();
});
