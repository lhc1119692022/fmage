// Run using the installed Desktop Electron in Node mode, against a TEMPORARY payload.
// Verifies the real desktop MCP bridge and adapter without booting a second profile.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { readFileSync, unlinkSync } from 'node:fs';

const [runtime, target] = process.argv.slice(2);
assert(runtime && target, 'Pass installed app.asar/dsh and a temporary built plugin directory');
const anchor = pathToFileURL(join(runtime, 'package.json')).href;
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('@deepseek-ai/')) return next(specifier, { ...context, parentURL: anchor });
    return next(specifier, context);
  },
});
// Use Cordis for root identity, generator effects and their cleanup. Keep the
// legacy tools.view() surface here; the full profile exercises the native root.
const { Context } = await import('@deepseek-ai/cordis');
const ctx = new Context();
const tools = new Map();
let provider;
const lifecycle = new AbortController();
ctx.provide('skills', {
  registerProvider(create) { provider = create({ signal: lifecycle.signal, invalidate() {} }); },
});
ctx.provide('tools', {
  view() { return { visible: tools }; },
  register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name); },
});
try {
  const manifest = JSON.parse(readFileSync(join(target, 'package.json'), 'utf8'));
  const plugin = await import(pathToFileURL(join(target, manifest.exports['.'])).href);
  await plugin.apply(ctx);
  const catalog = await provider.list();
  assert.equal(catalog.length, 8);
  for (const name of ['fmage-direct', 'fmage-svg', 'fmage-gif', 'fmage-seedream-layers']) {
    assert.equal(catalog.find(s => s.name === name).invocation.modelInvocable, false);
  }
  for (const candidate of catalog) {
    const skill = await provider.get(candidate, { signal: lifecycle.signal });
    assert(skill.content.includes('DeepSeek Harness 桌面版适配'));
    assert(!skill.content.includes('$fmage'));
  }
  assert.equal(tools.size, 11);
  assert(tools.has('mcp__Fmage__decompose_image'));
  assert(tools.has('mcp__Fmage__generate_image'));
  assert(tools.has('mcp__Fmage__generate_svg'));
  assert(tools.has('mcp__Fmage__generate_gif'));
  assert(!tools.has('mcp__Fmage__probe_image_generation'));
  assert(!tools.has('mcp__Fmage__trace_image_job_plan'));
  assert(tools.has('mcp__Fmage__regress_image'));
  if (manifest.exports['.'] === './index.mjs' && JSON.parse(readFileSync(join(target, '.fmage-build.json'), 'utf8')).distribution !== 'npm') {
    const receipt = JSON.parse(readFileSync(join(target, '.fmage-runtime.json'), 'utf8'));
    assert.equal(receipt.toolCount, tools.size);
    assert.equal(receipt.mcpReady, true);
  }
  console.log(JSON.stringify({ nativeDesktopBridge: true, skillCount: catalog.length, tools: [...tools.keys()] }));
} finally {
  lifecycle.abort();
  await ctx.fiber.dispose();
  try { unlinkSync(join(target, '.fmage-runtime.json')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  hooks.deregister();
}
