import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compareReleaseVersions as cmp, makeReleaseCheck } from '../adapters/deepseek/config-api.mjs';

const manifest = () => ({ name: 'dsh-fmage', version: '2.0.0+codex.187' });
const repository = 'lhc1119692022/fmage';
const installSpec = `github:${repository}`;
test('SemVer is strict and compares prerelease, not build metadata', () => {
  const ascending = ['1.9.99', '1.10.0-alpha', '1.10.0-alpha.1', '1.10.0-alpha.beta', '1.10.0-beta', '1.10.0-rc.2', '1.10.0-rc.10', '1.10.0'];
  for (let i = 1; i < ascending.length; i++) {
    assert.equal(cmp(ascending[i - 1], ascending[i]), -1);
    assert.equal(cmp(ascending[i], ascending[i - 1]), 1);
  }
  assert.equal(cmp('1.2.3+codex.1', '1.2.3'), 0);
  assert.equal(cmp('1.0.0-9007199254740993', '1.0.0-9007199254740992'), 1);
  for (const invalid of ['latest', 'v2.0.0', '2.00.0', '2.0.0-01', '1.0.0\n', null]) assert.equal(cmp(invalid, '2.0.0'), null);
});

test('lookup uses the fixed GitHub Releases API and coalesces/caches queries', async () => {
  let n = 0, time = 100;
  const check = makeReleaseCheck({ manifest, now: () => time, fetch: async (url, options) => {
    assert.equal(url, `https://api.github.com/repos/${repository}/releases/latest`);
    assert.deepEqual(options.headers, { accept: 'application/vnd.github+json' });
    assert.equal(options.credentials, 'omit'); assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal); assert.equal(options.body, undefined);
    n++; return Response.json({ tag_name: n === 1 ? 'fmage-v2.0.0' : 'fmage-v2.1.0' });
  } });
  const [one, two] = await Promise.all([check(), check()]);
  assert.deepEqual(one, { status: 'current', installed: '2.0.0+codex.187', latest: '2.0.0', repository, installSpec });
  assert.deepEqual(two, one); assert.deepEqual(await check(), one); assert.equal(n, 1);
  time += 900_001; assert.equal((await check()).status, 'update'); assert.equal(n, 2);
});

test('offline, invalid, oversized, unpublished, unsafe manifests are not updates', async () => {
  for (const [fetch, status] of [
    [() => new Response('missing', { status: 404 }), 'unpublished'],
    [() => { throw Error('secret network details'); }, 'unavailable'],
    [() => Response.json({ tag_name: 'fmage-v1.0.0' }), 'ahead'],
    [() => new Response('{'), 'unavailable'],
    [() => new Response('', { status: 403 }), 'unavailable'],
    [() => Response.json({ latest: '3.0.0' }), 'unavailable'],
    [() => Response.json({ tag_name: 'fmage-v3.0.0', draft: true }), 'unavailable'],
    [() => Response.json({ tag_name: 'fmage-v3.0.0', prerelease: true }), 'unavailable'],
    [() => Response.json({ tag_name: 'fmage-v3.0.0', body: 'a'.repeat(256 * 1024) }), 'unavailable'],
    ...['oops', 'v3.0.0', 'FMAGE-v3.0.0', 'fmage-v03.0.0', 'fmage-v3.0.0-rc.1', 'fmage-v3.0.0+meta', 'fmage-v3.0.0\n'].map(tag_name => [() => Response.json({ tag_name }), 'unavailable']),
  ]) assert.equal((await makeReleaseCheck({ fetch, manifest })()).status, status);
  let attempted = false;
  assert.equal((await makeReleaseCheck({ manifest: () => ({ name: 'https://evil.invalid', version: '2.0.0' }), fetch: () => { attempted = true; } })()).status, 'unavailable');
  assert.equal(attempted, false);
});

test('failed checks retry after the shorter error TTL', async () => {
  let time = 0, calls = 0;
  const check = makeReleaseCheck({ manifest, now: () => time, fetch: () => ++calls === 1
    ? new Response('', { status: 429 }) : Response.json({ tag_name: 'fmage-v3.0.0' }) });
  assert.equal((await check()).status, 'unavailable');
  time += 29_999;
  assert.equal((await check()).status, 'unavailable');
  assert.equal(calls, 1);
  time++;
  assert.equal((await check()).status, 'update');
  assert.equal(calls, 2);
});

test('reads the installed manifest in Git and standalone layouts', async t => {
  const unpublished = () => new Response('', { status: 404 });
  const sourceManifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const fromGit = await makeReleaseCheck({ fetch: unpublished })();
  assert.equal(fromGit.installed, sourceManifest.version);
  assert.equal(fromGit.status, 'unpublished');

  const dir = await mkdtemp(join(tmpdir(), 'fmage-built-release-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const copy = join(dir, 'config-api.mjs');
  await copyFile(new URL('../adapters/deepseek/config-api.mjs', import.meta.url), copy);
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'dsh-fmage', version: '9.1.0', exports: { './package.json': './package.json' } }));
  const { makeReleaseCheck: builtCheck } = await import(pathToFileURL(copy).href);
  assert.equal((await builtCheck({ fetch: unpublished })()).installed, '9.1.0');
});
