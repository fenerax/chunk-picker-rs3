// Calculator-isolate preload for incremental-unlock-ab.mjs. Records only the
// engine's nonenumerable path diagnostics and counters for each evaluation;
// no state, task identities or result contents leave the worker.
import { registerHooks } from 'node:module';
import { isMainThread, parentPort } from 'node:worker_threads';

const anchor = "  const result = timed(timingMs, 'engineMs', () => cacheSizing ? snapshotBudget.measureResult(evaluate) : evaluate());\n";

export function instrumentWorker(source) {
  if (source.split(anchor).length !== 2) throw new Error('IncrementalAbAnchorError');
  return source.replace(anchor, `${anchor}  globalThis[Symbol.for('rs3.incremental.ab')]?.(memberId, result, playFastPath);\n`);
}

export function diagnosticRow(memberId, result, playFastPath) {
  const metrics = result?.metrics ?? {}, unlock = metrics.unlockCalculation;
  return { memberId, playFastPath: playFastPath === true, cacheHit: metrics.eligibilityCacheHit === true,
    path: unlock?.path ?? null, reason: unlock?.reason ?? null, reusedChecks: unlock?.reusedChecks ?? null, calculatedChecks: unlock?.calculatedChecks ?? null,
    coldSolver: metrics.coldSolver ? { playFastPath: metrics.coldSolver.playFastPath === true, transportBaseline: metrics.coldSolver.transportBaseline === true } : null,
    processingPasses: typeof metrics.processingPasses === 'number' ? metrics.processingPasses : null,
    engineElapsedMs: typeof metrics.elapsedMs === 'number' ? metrics.elapsedMs : null };
}

if (!isMainThread && parentPort) {
  let rows = [];
  globalThis[Symbol.for('rs3.incremental.ab')] = (memberId, result, playFastPath) => { if (rows.length < 64) rows.push(diagnosticRow(memberId, result, playFastPath)); };
  registerHooks({ load(url, context, next) {
    const result = next(url, context);
    return url.endsWith('/app/tasks/worker.mjs') ? { ...result, source: instrumentWorker(String(result.source)) } : result;
  } });
  const send = parentPort.postMessage.bind(parentPort);
  parentPort.postMessage = (message, ...rest) => {
    if (message && typeof message === 'object' && message.id !== undefined && message.type !== 'progress') { message.__abDiagnostics = rows; rows = []; }
    return send(message, ...rest);
  };
}
