// @test solo dataset=open-f2p
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTaskEngine, taskId } from '../app/tasks/engine.mjs';
import { createEligibilityBudget } from '../app/tasks/eligibility-cache.mjs';

const definitions = {
  chunks: { 100: { Connect: { 101: true }, Spawn: { Ore: 1 } },
    101: { Connect: { 100: true, 102: true }, Object: { Furnace: 1 } },
    102: { Connect: { 101: true, 103: true }, Spawn: { Bar: 1 } },
    103: { Connect: { 102: true }, Monster: { Rat: 1 } } },
  drops: { Rat: { Gem: { 1: 'Always' } } },
  challenges: {
    Smithing: { 'Smelt fixture bar': { Level: 1, Items: ['Ore'], Objects: ['Furnace'], Output: 'Bar', NoXp: true },
      'Forge fixture token': { Level: 1, Items: ['Bar'], Output: 'Token' } },
    Extra: { 'Use fixture token': { Items: ['Token'] }, 'Use fixture gem': { Items: ['Gem'] },
      'Training fixture': { Skills: { Smithing: 10 }, Items: ['Ore'] } },
  },
};
const input = () => ({ rules: { 'content.f2p': false }, taskRules: {}, members: [
  { id: 'fixture-a', name: 'Fixture A', unlocked: ['100'], completedTasks: [] },
  { id: 'fixture-b', name: 'Fixture B', unlocked: [], completedTasks: [] },
] });
const normalized = result => JSON.parse(JSON.stringify({ ...result, processing: result.processing }, (key, value) => key === 'elapsedMs' ? undefined : value));
function equivalent(engine, state, member) {
  const actual = engine.evaluate(state, member);
  const reference = createTaskEngine(definitions, { incrementalUnlocks: false }).evaluate(state, member);
  assert.deepEqual(normalized(actual), normalized(reference));
  return actual;
}

test('unlock predicates preserve cold results through partner access and negative processing prerequisites', () => {
  const engine = createTaskEngine(definitions, { incrementalUnlocks: true }), state = input();
  for (const member of state.members) equivalent(engine, state, member.id);
  let reused = 0;
  for (const [owner, chunk] of [[1, '103'], [0, '101'], [1, '102'], [0, '102'], [0, '103']]) {
    state.members[owner].unlocked.push(chunk);
    for (const member of state.members) {
      const result = equivalent(engine, state, member.id);
      assert.equal(result.metrics.unlockCalculation.path, 'incremental');
      reused += result.metrics.unlockCalculation.reusedChecks;
    }
  }
  assert(reused > 0);
  const final = engine.evaluate(state, state.members[0].id);
  const recipe = taskId('Smithing', 'Smelt fixture bar');
  assert.equal(final.processing.sourceExclusions[recipe]?.kind, 'no-xp-duplicate-output');
});

test('changed progress, rules, ownership removal and evicted bases use full fallback', () => {
  const budget = createEligibilityBudget();
  const engine = createTaskEngine(definitions, { eligibilityBudget: budget, incrementalUnlocks: true }), state = input(), id = state.members[0].id;
  equivalent(engine, state, id);
  state.members[0].unlocked.push('101');
  assert.equal(equivalent(engine, state, id).metrics.unlockCalculation.path, 'incremental');
  state.taskRules['Multi Step Processing'] = true;
  assert.equal(equivalent(engine, state, id).metrics.unlockCalculation.path, 'full');
  state.members[0].completedTasks.push(taskId('Extra', 'Use fixture gem'));
  assert.equal(equivalent(engine, state, id).metrics.unlockCalculation.path, 'full');
  state.members[0].unlocked = ['100'];
  assert.equal(equivalent(engine, state, id).metrics.unlockCalculation.reason, 'not-an-unlock');
  // Evict every existing byte owner through the ordinary shared ledger.
  const pressure = {};
  assert(budget.admit(pressure, () => {}, { cost: budget.byteLimit }));
  budget.forget(pressure);
  state.members[0].unlocked.push('101');
  assert.equal(equivalent(engine, state, id).metrics.unlockCalculation.reason, 'missing-base');
  assert(budget.retentionLedger().dimensions.every(row => row.used <= row.cap));
});

test('omitted ownership uses the full path accepted by direct engine callers', () => {
  for (const owner of [0, 1]) {
    const engine = createTaskEngine(definitions, { incrementalUnlocks: true }), state = input();
    delete state.members[owner].unlocked;
    for (const member of state.members) {
      const result = equivalent(engine, state, member.id);
      assert.equal(result.metrics.unlockCalculation.path, 'full');
      assert.equal(result.metrics.unlockCalculation.reason, 'unsupported-ownership');
    }
  }
});

test('deferred dependency bases stay uncharged until settled, then reuse and evict exactly as synchronous ones', () => {
  const jobs = [], budget = createEligibilityBudget(), syncBudget = createEligibilityBudget();
  const engine = createTaskEngine(definitions, { eligibilityBudget: budget, incrementalUnlocks: true, deferBookkeeping: job => jobs.push(job) });
  const reference = createTaskEngine(definitions, { eligibilityBudget: syncBudget, incrementalUnlocks: true });
  const state = input(), id = state.members[0].id;
  equivalent(engine, state, id); reference.evaluate(state, id);
  // Serialization waits: only the eligibility proof is charged so far.
  assert.equal(jobs.length, 1);
  assert(budget.bytes < syncBudget.bytes);
  const pending = budget.bytes;
  // The caller mutating its input after the reply cannot alter the queued base.
  state.members[0].unlocked.push('101');
  // The next evaluation settles the queue before it looks for a base.
  const grown = equivalent(engine, state, id);
  assert.equal(grown.metrics.unlockCalculation.path, 'incremental');
  assert.equal(grown.metrics.unlockCalculation.reason, 'ownership-addition');
  assert(budget.bytes > pending);
  reference.evaluate(state, id);
  // Running every queued callback (including already-settled ones) converges
  // on the synchronous ledger: nothing is double-charged or left behind.
  for (const job of jobs.splice(0)) job();
  assert.equal(budget.size, syncBudget.size);
  // Proof wire sizes carry varint-encoded timing metrics; allow that jitter only.
  assert(Math.abs(budget.bytes - syncBudget.bytes) < 64, `${budget.bytes} vs ${syncBudget.bytes}`);
  assert(budget.retentionLedger().dimensions.every(row => row.used <= row.cap));
});

test('releasing a variant discards its queued dependency base without charging it', () => {
  const jobs = [], budget = createEligibilityBudget();
  // A zero variant cap evicts (releases) the compiled variant right after use.
  const engine = createTaskEngine(definitions, { eligibilityBudget: budget, incrementalUnlocks: true, deferBookkeeping: job => jobs.push(job), variantByteLimit: 0 });
  const state = input();
  engine.evaluate(state, state.members[0].id);
  assert.equal(jobs.length, 1);
  const before = { bytes: budget.bytes, size: budget.size };
  for (const job of jobs.splice(0)) job();
  assert.deepEqual({ bytes: budget.bytes, size: budget.size }, before);
  assert.equal(engine.retentionLedger().evictions > 0, true);
});

test('deferred dependency-base admission preserves freshly admitted proofs under a tight cap', () => {
  const state = input(), id = state.members[0].id;
  // Measure the proof-only charge first, then set a tight cap that fits the proof
  // alone (just as synchronous admission retains the proof over the base).
  const probeJobs = [], probeBudget = createEligibilityBudget();
  const probe = createTaskEngine(definitions, { eligibilityBudget: probeBudget, incrementalUnlocks: true, deferBookkeeping: job => probeJobs.push(job) });
  probe.evaluate(state, id);
  const proofOnlyBytes = probeBudget.bytes;
  for (const job of probeJobs.splice(0)) job();
  const bothBytes = probeBudget.bytes;
  assert(bothBytes > proofOnlyBytes, 'base adds measurable bytes beyond the proof');
  const tightLimit = Math.floor((proofOnlyBytes + bothBytes) / 2);

  const syncBudget = createEligibilityBudget({ byteLimit: tightLimit });
  const syncEngine = createTaskEngine(definitions, { eligibilityBudget: syncBudget, incrementalUnlocks: true });
  syncEngine.evaluate(state, id);
  const proofKey = syncEngine.eligibilityProofKey(state, id);
  assert(syncEngine.exportEligibilityProof(proofKey, tightLimit), 'synchronous admission retains the proof');

  const jobs = [], budget = createEligibilityBudget({ byteLimit: tightLimit });
  const engine = createTaskEngine(definitions, { eligibilityBudget: budget, incrementalUnlocks: true, deferBookkeeping: job => jobs.push(job) });
  engine.evaluate(state, id);
  assert.equal(jobs.length, 1);
  for (const job of jobs.splice(0)) job();
  assert(engine.exportEligibilityProof(proofKey, tightLimit), 'deferred dependency base must not evict the freshly admitted proof');
});

test('reuseEligibility: false does not settle pending dependency bases, and read-side failures still report', () => {
  const jobs = [], budget = createEligibilityBudget();
  const engine = createTaskEngine(definitions, { eligibilityBudget: budget, incrementalUnlocks: true, deferBookkeeping: job => jobs.push(job) });
  const state = input(), id = state.members[0].id;
  engine.evaluate(state, id);
  assert.equal(jobs.length, 1);
  const before = { bytes: budget.bytes, size: budget.size };
  // Automatic-travel roll pools disable eligibility reuse and must not run deferred base admission.
  engine.evaluate(state, id, { reuseEligibility: false });
  assert.deepEqual({ bytes: budget.bytes, size: budget.size }, before);
  assert.equal(jobs.length, 1);

  // If settling during a reuse read encounters an admission error, the evaluation
  // succeeds (forfeiting reuse) and the failure still surfaces through bookkeeping,
  // even if the variant is evicted before bookkeeping drains.
  const failingJobs = [];
  const failingBudget = {
    get byteLimit() { return 1024 * 1024; },
    get entryLimit() { return 64; },
    get eligibilityByteLimit() { return 1024 * 1024; },
    get ownerByteLimit() { return 1024 * 1024; },
    get pickerOwners() { return 0; },
    get measuringResult() { return false; },
    admit(_bytes, _onEvict, options) {
      if (options?.cost !== undefined) throw new Error('synthetic base admission error');
      return true;
    },
    forget() { return false; },
    touch() { return true; },
  };
  const sizeProbe = createTaskEngine(definitions, { eligibilityBudget: createEligibilityBudget(), incrementalUnlocks: true });
  sizeProbe.evaluate(state, id);
  const grownProbe = input(); grownProbe.members[0].unlocked.push('101');
  sizeProbe.evaluate(grownProbe, id);
  const oneVariantBytes = sizeProbe.retentionLedger().parsedBytes;
  const failEngine = createTaskEngine(definitions, { eligibilityBudget: failingBudget, incrementalUnlocks: true, deferBookkeeping: job => failingJobs.push(job), variantByteLimit: oneVariantBytes });
  failEngine.evaluate(state, id);
  assert.equal(failingJobs.length, 1);
  const grown = input(); grown.members[0].unlocked.push('101');
  const next = failEngine.evaluate(grown, id);
  assert.equal(next.metrics.unlockCalculation.path, 'full');
  assert.equal(failEngine.retentionLedger().evictions, 0, 'first variant stayed resident through the read-side failure');
  // Evict the first variant by evaluating another variant under a 1-variant byte cap.
  const otherVariant = input(); otherVariant.rules['tasks.skillGuides'] = true;
  failEngine.evaluate(otherVariant, id);
  assert(failEngine.retentionLedger().evictions > 0, 'first variant was evicted before draining');
  let reported;
  for (const job of failingJobs.splice(0)) {
    try { job(); } catch (error) { reported ??= error; }
  }
  assert.equal(reported?.message, 'synthetic base admission error');
});

test('deferred dependency-base admission preserves inline snapshots and multi-variant order at the entry limit', () => {
  const state = input(), id = state.members[0].id;
  // Cap entries to 2: room for the proof and one inline snapshot, matching a
  // full 512-entry ledger where synchronous admission retains the newer snapshot.
  const syncBudget = createEligibilityBudget({ entryLimit: 2 });
  const syncEngine = createTaskEngine(definitions, { eligibilityBudget: syncBudget, incrementalUnlocks: true });
  syncEngine.evaluate(state, id);
  let syncSnapshotEvicted = false;
  const syncSnap = Buffer.alloc(64);
  assert.equal(syncBudget.admit(syncSnap, () => { syncSnapshotEvicted = true; }, { owner: 'picker:one', cost: 64 }), true);
  assert.equal(syncSnapshotEvicted, false);

  const jobs = [], budget = createEligibilityBudget({ entryLimit: 2 });
  const engine = createTaskEngine(definitions, { eligibilityBudget: budget, incrementalUnlocks: true, deferBookkeeping: job => jobs.push(job) });
  engine.evaluate(state, id);
  let deferredSnapshotEvicted = false;
  const snap = Buffer.alloc(64);
  assert.equal(budget.admit(snap, () => { deferredSnapshotEvicted = true; }, { owner: 'picker:one', cost: 64 }), true);
  for (const job of jobs.splice(0)) job();
  assert.equal(deferredSnapshotEvicted, false, 'deferred dependency base must not evict an inline snapshot admitted after finish()');
  assert.equal(budget.size, syncBudget.size);

  // Two distinct variants queue bases, then inline snapshots fill the 512-entry
  // ledger: draining must evict the older variant's base and retain the newer one,
  // matching synchronous admission exactly.
  const v1 = input(), v2 = input(); v2.rules['tasks.skillGuides'] = true;
  const syncMultiBudget = createEligibilityBudget({ entryLimit: 512 });
  const syncMulti = createTaskEngine(definitions, { eligibilityBudget: syncMultiBudget, incrementalUnlocks: true });
  syncMulti.evaluate(v1, id);
  syncMulti.evaluate(v2, id);
  for (let i = 0; i < 509; i++) syncMultiBudget.admit(Buffer.alloc(32), () => {}, { owner: 'picker:one', cost: 32 });
  const v2GrownSync = input(); v2GrownSync.rules['tasks.skillGuides'] = true; v2GrownSync.members[0].unlocked.push('101');
  const syncNext = syncMulti.evaluate(v2GrownSync, id);
  assert.equal(syncNext.metrics.unlockCalculation.path, 'incremental');

  const multiJobs = [], defMultiBudget = createEligibilityBudget({ entryLimit: 512 });
  const defMulti = createTaskEngine(definitions, { eligibilityBudget: defMultiBudget, incrementalUnlocks: true, deferBookkeeping: job => multiJobs.push(job) });
  defMulti.evaluate(v1, id);
  defMulti.evaluate(v2, id);
  for (let i = 0; i < 509; i++) defMultiBudget.admit(Buffer.alloc(32), () => {}, { owner: 'picker:one', cost: 32 });
  for (const job of multiJobs.splice(0)) job();
  const v2GrownDef = input(); v2GrownDef.rules['tasks.skillGuides'] = true; v2GrownDef.members[0].unlocked.push('101');
  const defNext = defMulti.evaluate(v2GrownDef, id);
  assert.equal(defNext.metrics.unlockCalculation.path, 'incremental');
  assert.equal(defNext.metrics.unlockCalculation.reason, 'ownership-addition');
});
