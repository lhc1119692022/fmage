// Selected source/Electron loader + Cordis lifecycle, with no resolver overrides or mock services.
// Caller supplies an empty temporary directory; never boot the user's full profile.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { cpSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertUnmetDshPeers } from './deepseek_compatibility.mjs';

const [anchor, installedProfile, temp] = process.argv.slice(2);
assert(anchor && installedProfile && temp, 'Pass CLI package.json anchor, installed profile, empty temporary directory');
const require = createRequire(anchor);
const boot = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-app-boot')));
const manifest = JSON.parse(readFileSync(join(installedProfile, 'node_modules/dsh-fmage/package.json'), 'utf8'));
// Older Electron hosts predate the gate. Where present, exercise the host's
// actual check without exemptions, including future prereleases and majors.
if (typeof boot.evaluatePluginCompatibility === 'function') {
  const peers = ['@deepseek-ai/dsh-skill', '@deepseek-ai/dsh-mcp-client', '@deepseek-ai/dsh-attachment-local'];
  for (const version of [
    '0.2.0-rc.2', '0.2.0-rc.3', '0.2.0', '0.2.1-alpha.2', '0.2.1-alpha.3',
    '0.2.1-beta.1', '0.2.1', '0.3.0-alpha.1', '1.0.0-beta.1', '1.0.0', '2.0.0',
  ]) {
    assert.equal(boot.evaluatePluginCompatibility(manifest, {}, version), undefined,
      `Fmage must admit Harness ${version} without an upper version limit`);
  }
  for (const version of ['0.1.9', '0.2.0-alpha.1', '0.2.0-rc.1']) {
    const issue = boot.evaluatePluginCompatibility(manifest, {}, version);
    assertUnmetDshPeers(issue,
      Object.fromEntries(peers.map(name => [name, manifest.peerDependencies[name]])), version);
  }
}
// Settings page: the client module scanner needs dsh.client plus a ./client export on disk.
assert.equal(manifest.dsh?.client?.platform, 'web', 'Fmage settings page must declare dsh.client');
assert.equal(manifest.exports?.['./client'], './client.js');
assert.match(readFileSync(join(installedProfile, 'node_modules/dsh-fmage/client.js'), 'utf8'), /__ModuleLoader__\.load\(\{\s*id: 'dsh-fmage'/);
const installed = boot.loadProfileDirectory('dsh', installedProfile, anchor);
assert(!installed.skippedBundles.some(b => b.packageName === 'dsh-fmage'), 'Installed Fmage bundle cannot resolve');
const layer = installed.layers.find(l => l.packageName === 'dsh-fmage');
assert(layer, 'Installed Fmage bundle is not enabled');
const profile = join(temp, 'profiles/desktop');
const target = join(profile, 'node_modules/dsh-fmage');
mkdirSync(target, { recursive: true });
cpSync(layer.packageDir, target, { recursive: true });
writeFileSync(join(profile, 'package.json'), JSON.stringify({ private: true,
  dependencies: { 'dsh-fmage': 'file:./node_modules/dsh-fmage' },
  dsh: { profile: { bundles: ['dsh-fmage'] } },
}));
const config = join(profile, 'cordis.yml');
writeFileSync(config, '[]\n');
const loaded = boot.loadProfileDirectory('dsh', profile, anchor);
assert.deepEqual(loaded.skippedBundles, []);
const resolution = await boot.createRuntimeResolution({ installAnchor: anchor, profile: loaded, home: temp });
// Resolve only against the selected host. Earlier releases had no separate
// native registry, and their system prompt needed no session projection.
function optionalRow(id) {
  const name = `@deepseek-ai/dsh-${id}`;
  try { require.resolve(name); }
  catch (error) {
    if (error.code === 'MODULE_NOT_FOUND') return [];
    throw error;
  }
  return [{ id, name }];
}
const patches = [{ insert: [
  ...optionalRow('session-data-persisted'),
  ...optionalRow('session-projection'),
  { id: 'system-prompt', name: '@deepseek-ai/dsh-system-prompt' },
  { id: 'skill', name: '@deepseek-ai/dsh-skill' },
  { id: 'tools', name: '@deepseek-ai/dsh-tools' },
  ...optionalRow('tool-registry-native'),
] }, ...loaded.layers.flatMap(layer => layer.patches)];
let ctx;
try {
  ctx = await boot.boot('dsh-fmage-check', config, patches, async host => {
    host.provide('profileContext', { dir: profile, installAnchor: anchor });
    await host.plugin(boot.PluginPackages, { resolution });
  });
  const skills = await ctx.skills.list();
  assert.equal(skills.length, 8);
  for (const name of ['fmage-direct', 'fmage-svg', 'fmage-gif', 'fmage-seedream-layers']) {
    assert.equal(skills.find(s => s.name === name).invocation.modelInvocable, false);
  }
  const entries = typeof ctx.tools.getAll === 'function'
    ? ctx.tools.getAll().map(tool => tool.name)
    : [...ctx.tools.view().visible.keys()];
  const names = entries.filter(n => n.startsWith('mcp__Fmage__'));
  assert.equal(names.length, 11);
  assert(names.includes('mcp__Fmage__generate_image'));
  assert(names.includes('mcp__Fmage__generate_svg'));
  assert(names.includes('mcp__Fmage__generate_gif'));
  assert(!names.includes('mcp__Fmage__probe_image_generation'));
  assert(!names.includes('mcp__Fmage__trace_image_job_plan'));
  assert(names.includes('mcp__Fmage__regress_image'));
  if (optionalRow('attachment-local').length) {
    const { prepareImageFile } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-attachment-local')));
    const { normalizedAttachmentDigest } = await import(pathToFileURL(join(target, 'annotation-api.mjs')));
    const input = { mediaType: 'image/png', data: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAIklEQVR4nGP8v5SBJMBEmnKGUQ1EASbilCHAqAZiAMmhBAA4UgHEVDiKhAAAAABJRU5ErkJggg==', 'base64') };
    const imageLimits = { maxImageBytes: 10000, maxImagePixels: 1024, maxImageDimension: 32 };
    const normalizationPolicy = { maxPixels: 64, maxDimension: 32, maxBytes: 10000 };
    const { ref } = await prepareImageFile(input, imageLimits, normalizationPolicy);
    assert.equal(ref.width, 8);
    assert.equal(`sha256:${await normalizedAttachmentDigest(input, { imageLimits, normalizationPolicy })}`, ref.attachmentId);
  }
  const receipt = JSON.parse(readFileSync(join(target, '.fmage-runtime.json'), 'utf8'));
  assert.equal(receipt.pid, process.pid);
  assert.equal(receipt.version, manifest.version);
  assert.equal(receipt.skillCount, skills.length);
  assert.equal(receipt.toolCount, names.length);
  assert.equal(receipt.mcpReady, true, 'A fully registered MCP must report ready');
  console.log(JSON.stringify({ nativeProfileLoader: true, isolatedProbe: true, skills: skills.length, tools: names.length }));
} finally {
  await ctx?.fiber.dispose();
}
