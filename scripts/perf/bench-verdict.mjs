// Goal verdicts that cannot give false hope.
//
// A receipt may say "meets the ≤500 ms goal" only when every required scenario
// ran, every attempt succeeded (first attempts included), the progressed fixture
// was measured (not only a zero-level control), and the cache and calculator
// state of every sample is known. Otherwise the verdict is 'incomplete' or
// 'misses-goal', with the reasons listed. Even a met goal on a synthetic fixture
// does not prove the live goal: only the owner's real save on the live site can.

export const GOAL_MS = 500;
export const CACHE_STATES = Object.freeze(['cold', 'warm', 'server-cache', 'computed', 'coalesced', 'browser-memory']);
// 'retired': no calculator ran during the step, confirmed by its lifecycle events.
export const WORKER_STATES = Object.freeze(['ready', 'woken', 'cold-start', 'restarted', 'retired']);
const FIXTURES = new Set(['progressed', 'zero-level']);

/** Nearest-rank percentile. Failed samples count as +Infinity: a failed click is not fast. */
export function percentile(values, p) {
  const sorted = values.filter(value => typeof value === 'number' && !Number.isNaN(value)).sort((a, b) => a - b);
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p / 100) - 1))];
}
const finite = value => Number.isFinite(value) ? Math.round(value * 10) / 10 : null;

/**
 * Pure. Classifies a save's progress from member counts, so a zero-level save
 * cannot be passed off as a progressed one.
 */
export function fixtureShape(state) {
  const members = Array.isArray(state?.members) ? state.members : null;
  if (!members?.length) return { fixture: 'unknown', reason: 'no members in state' };
  const known = members.some(member => Array.isArray(member.completedTasks) || member.skillProgress || member.questProgress);
  const sum = fn => members.reduce((total, member) => total + fn(member), 0);
  const shape = {
    members: members.length,
    unlocked: sum(member => Array.isArray(member.unlocked) ? member.unlocked.length : 0),
    completedTasks: sum(member => Array.isArray(member.completedTasks) ? member.completedTasks.length : 0),
    skillsAboveOne: sum(member => Object.values(member.skillProgress ?? {}).filter(skill => Number(skill?.level) > 1).length),
    quests: sum(member => Object.keys(member.questProgress ?? {}).length),
  };
  if (!known) return { ...shape, fixture: 'unknown', reason: 'state view omits progress fields' };
  return { ...shape, fixture: shape.completedTasks || shape.skillsAboveOne || shape.quests ? 'progressed' : 'zero-level' };
}

/**
 * evidence: { scope, scenarios: [{ id, fixture, required, skipped?, samples: [{ ms, attempt, ok, missing?, failure?, cacheState, workerState }] }] }
 * A sample with missing: true is a required attempt that produced no
 * measurement (skipped, not run, legacy predicate). It is kept, so it blocks
 * 'meets-goal', but it is not counted as a slow click.
 * options: { goalMs, statistic ('p50'|'p90'), minSamples, required: [scenario ids], requireProgressed }
 * Returns { verdict: 'meets-goal'|'misses-goal'|'incomplete', reasons, rows, provesLiveGoal, ... }.
 */
export function evaluateGoal(evidence, { goalMs = GOAL_MS, statistic = 'p90', minSamples = 3, required = [], requireProgressed = true } = {}) {
  const reasons = [];
  const scenarios = Array.isArray(evidence?.scenarios) ? evidence.scenarios : [];
  const p = Number(/^p(\d+)$/.exec(statistic)?.[1] ?? 90);
  if (!scenarios.length) reasons.push('no scenarios were measured');
  for (const id of required) if (!scenarios.some(scenario => scenario.id === id)) reasons.push(`required scenario ${id} is missing`);
  const rows = scenarios.map(scenario => {
    const samples = Array.isArray(scenario.samples) ? scenario.samples : [];
    const isRequired = scenario.required !== false;
    const missing = samples.filter(sample => sample.missing === true);
    const measured = samples.filter(sample => sample.missing !== true);
    const failures = measured.filter(sample => sample.ok === false || !Number.isFinite(sample.ms));
    const firstAttemptFailures = failures.filter(sample => (sample.attempt ?? 1) === 1);
    const values = measured.map(sample => sample.ok === false || !Number.isFinite(sample.ms) ? Infinity : sample.ms);
    const unknownCache = measured.filter(sample => !CACHE_STATES.includes(sample.cacheState)).length;
    const unknownWorker = measured.filter(sample => !WORKER_STATES.includes(sample.workerState)).length;
    const stat = percentile(values, p);
    const row = { id: scenario.id, fixture: FIXTURES.has(scenario.fixture) ? scenario.fixture : 'unknown', required: isRequired, n: samples.length,
      p50: finite(percentile(values, 50)), p90: finite(percentile(values, 90)), max: finite(Math.max(...values.filter(Number.isFinite), -Infinity)),
      measured: measured.length, missing: missing.length,
      failures: failures.length, firstAttemptFailures: firstAttemptFailures.length, unknownCache, unknownWorker,
      cacheStates: [...new Set(measured.map(sample => sample.cacheState ?? 'unknown'))], workerStates: [...new Set(measured.map(sample => sample.workerState ?? 'unknown'))],
      skipped: scenario.skipped ?? null, statistic, statisticMs: stat === Infinity ? null : finite(stat),
      meetsGoal: !scenario.skipped && measured.length > 0 && stat !== null && stat <= goalMs };
    if (!isRequired) return row;
    if (scenario.skipped) reasons.push(`${scenario.id} was skipped (${scenario.skipped})`);
    else if (!measured.length) reasons.push(`${scenario.id} has no samples`);
    else if (measured.length < minSamples) reasons.push(`${scenario.id} has ${measured.length} sample(s); ${minSamples} required`);
    if (missing.length) reasons.push(`${scenario.id}: ${missing.length} attempt(s) missing (${[...new Set(missing.map(sample => sample.failure ?? 'missing'))].join(', ')})`);
    if (firstAttemptFailures.length) reasons.push(`${scenario.id}: ${firstAttemptFailures.length} first attempt(s) failed (${[...new Set(firstAttemptFailures.map(sample => sample.failure ?? 'failed'))].join(', ')})`);
    if (failures.length > firstAttemptFailures.length) reasons.push(`${scenario.id}: ${failures.length - firstAttemptFailures.length} retry attempt(s) failed`);
    if (unknownCache) reasons.push(`${scenario.id}: cache state unknown for ${unknownCache} sample(s)`);
    if (unknownWorker) reasons.push(`${scenario.id}: calculator state unknown for ${unknownWorker} sample(s)`);
    if (row.fixture === 'unknown') reasons.push(`${scenario.id}: fixture identity unknown`);
    return row;
  });
  const requiredRows = rows.filter(row => row.required && !row.skipped && row.measured > 0);
  const progressed = requiredRows.filter(row => row.fixture === 'progressed');
  const control = requiredRows.filter(row => row.fixture === 'zero-level');
  if (requireProgressed && !progressed.length) reasons.push(control.length ? 'only the zero-level control was measured; a progressed fixture is required' : 'no progressed fixture was measured');
  const misses = requiredRows.filter(row => !row.meetsGoal);
  if (control.length && control.every(row => row.meetsGoal) && progressed.some(row => !row.meetsGoal)) reasons.unshift('the zero-level control met the goal but the progressed fixture missed it');
  const verdict = misses.length ? 'misses-goal' : reasons.length ? 'incomplete' : 'meets-goal';
  const scope = typeof evidence?.scope === 'string' ? evidence.scope : 'unknown';
  return {
    verdict, goalMs, statistic, minSamples, scope, reasons,
    misses: misses.map(row => `${row.id} ${statistic} ${row.statisticMs ?? 'failed'} ms`),
    rows,
    // Only the owner's real save on the live site can prove the live goal.
    provesLiveGoal: false,
    note: scope === 'live' ? 'Live receipt: proves the live goal only if the measured save is the owner\'s real save.' : 'Synthetic evidence: cannot prove the live goal.',
  };
}

/**
 * Pure. Cache state of one tab click, from the cache label of the exact reply
 * the page applied (step.applied, bound by settleTimeline). Other replies in
 * the same step, even a later 2xx for the same route and chunk, never decide
 * it. A step without an identified applied reply is unknown.
 */
export function stepCacheState(step) {
  if (!step || typeof step !== 'object') return 'unknown';
  if (step.source === 'browser-memory') return step.applied ? 'browser-memory' : 'unknown';
  if (step.source !== 'server' || !step.route || !step.applied) return 'unknown';
  const desc = step.applied.cache;
  if (desc === 'computed' || desc === 'wasm') return 'computed';
  if (desc === 'coalesced') return 'coalesced';
  return desc === 'cache' ? 'server-cache' : 'unknown';
}

/**
 * Pure. Calculator state across one bench step from the SSE worker summary
 * (summarizeWorkerTransitions). A wake from sleep and a first start both count
 * as cold-start there, but only once the step ends 'ready'. Only a last status of 'ready' is ready; sleeping,
 * starting or no status frame at all is unknown.
 */
export function stepWorkerState(worker) {
  if (!worker || typeof worker !== 'object' || !('coldStart' in worker)) return 'unknown';
  if (worker.restartsDelta > 0) return 'restarted';
  // A cold start counts only once the calculator was seen ready; a lone
  // 'starting' frame proves nothing about readiness.
  if (worker.coldStart) return worker.lastStatus === 'ready' ? 'cold-start' : 'unknown';
  return worker.lastStatus === 'ready' ? 'ready' : 'unknown';
}

/**
 * Pure. Builds verdict evidence from live-site-bench runs: one attempt per run
 * for every required scenario. Skipped, not-run and legacy-predicate attempts
 * are kept as missing; a step that threw (null result) is a failed attempt.
 * expectedRuns pads runs that never produced a result.
 */
export function liveBenchEvidence(runs, { scenarios = ['chunkTasks', 'previewFirst'], expectedRuns = 0 } = {}) {
  const list = Array.isArray(runs) ? runs : [];
  const count = Math.max(list.length, Number.isSafeInteger(expectedRuns) ? expectedRuns : 0);
  const missing = failure => ({ ms: null, attempt: 1, ok: false, missing: true, failure, cacheState: 'unknown', workerState: 'unknown' });
  return {
    scope: 'live',
    scenarios: scenarios.map(id => {
      const samples = [];
      for (let index = 0; index < count; index++) {
        const run = list[index];
        const step = run?.[id];
        if (!run) { samples.push(missing('run-missing')); continue; }
        if (step == null) {
          const threw = Array.isArray(run.errors) && run.errors.some(error => error?.step === id);
          samples.push(threw ? { ms: null, attempt: 1, ok: false, failure: 'step-error', cacheState: 'unknown', workerState: 'unknown' } : missing('not-run'));
          continue;
        }
        if (step.skipped) { samples.push(missing(`skipped: ${step.skipped}`)); continue; }
        if (step.predicate !== 'settled-v2') { samples.push(missing('legacy predicate (stopped before rows rendered)')); continue; }
        const ok = step.outcome === 'settled' && Number.isFinite(step.clickToPaintMs);
        samples.push({ ms: ok ? step.clickToPaintMs : null, attempt: 1, ok, failure: ok ? undefined : step.failed ?? step.timeout ?? step.outcome ?? 'failed',
          cacheState: stepCacheState(step), workerState: stepWorkerState(step.worker) });
      }
      const fixtures = [...new Set(list.map(run => run?.fixture?.fixture ?? 'unknown'))];
      return { id, fixture: fixtures.length === 1 ? fixtures[0] : 'unknown', required: true, ...(samples.length ? {} : { skipped: 'not run' }), samples };
    }),
  };
}
