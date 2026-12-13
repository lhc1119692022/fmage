import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const EXPECTED_TOOL_COUNT = 11;

function countFmageTools(tools) {
  // New native registries expose definitions; older hosts expose a map of names.
  const names = typeof tools.getAll === 'function'
    ? tools.getAll().map(tool => tool.name)
    : [...tools.view().visible.keys()];
  return names.filter(name => name.startsWith('mcp__Fmage__')).length;
}

export function startRuntimeHeartbeat(ctx, root, { version, sha256 }) {
  const receipt = join(root, '.fmage-runtime.json');
  const loadedAt = new Date().toISOString();
  let skillCount;
  let lastWarning;
  function warn(error) {
    const message = error?.message ?? String(error);
    if (message !== lastWarning) ctx.logger.warn(`Fmage runtime receipt: ${message}`);
    lastWarning = message;
  }

  function report() {
    // An unavailable registry is not the same as an unloaded plugin. Keep the
    // updater informed that the host is alive, but never claim readiness.
    let toolCount = null;
    try { toolCount = countFmageTools(ctx.tools); }
    catch (error) { warn(error); }
    try {
      skillCount ??= JSON.parse(readFileSync(join(root, 'catalog.json'), 'utf8')).length;
      writeFileSync(receipt + '.tmp', JSON.stringify({ version, sha256, pid: process.pid, loadedAt,
        heartbeatAt: new Date().toISOString(), skillCount, toolCount, mcpReady: toolCount === EXPECTED_TOOL_COUNT }));
      renameSync(receipt + '.tmp', receipt);
      if (toolCount !== null) lastWarning = undefined;
    } catch (error) { warn(error); }
  }

  ctx.effect(() => {
    report();
    const timer = setInterval(report, 5000);
    timer.unref();
    return () => {
      clearInterval(timer);
      try { if (JSON.parse(readFileSync(receipt, 'utf8')).pid === process.pid) unlinkSync(receipt); }
      catch (error) { if (error.code !== 'ENOENT') ctx.logger.warn(`Fmage runtime receipt cleanup: ${error.message}`); }
    };
  });
}
