// Exercise the shipped app and calculator in a disposable game. Never use
// an existing profile, external origin or save, including for a failed run.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createGroupState } from '../../app/core/state.mjs';
import { createRuleRegistry } from '../../app/core/rules.mjs';
import { resolveDataset } from '../../app/datasets.mjs';
import { startServer } from '../../app/server.mjs';
import { openChrome, until } from '../perf/cdp.mjs';
import { findChrome } from './gallery-support.mjs';

function game() {
  const initialState = createGroupState([
    { id: 'player1', name: 'South', unlocked: ['12590'] },
    { id: 'player2', name: 'North', unlocked: ['12592'] },
  ]);
  initialState.rules['roll.neighborMode'] = createRuleRegistry().get('roll.neighborMode').options.find(v => ['frontier', 'geometric'].includes(v));
  initialState.rules['content.f2p'] = false;
  initialState.rules['access.shared'] = false;
  initialState.members[0].pendingRoll = ['12591', '12592'];
  const chunks = {
    '12590': { Nickname: 'South Camp', Connect: { 12591: true } },
    '12591': { Nickname: 'Middle Camp', Connect: { 12590: true, 12592: true } },
    '12592': { Nickname: 'North Camp', Connect: { 12591: true } },
    // Reached only from a pasted list: no neighbours, so it never enters a roll.
    '12593': { Nickname: 'Island Camp' },
  };
  const challenges = {
    // A location task absent from the compact Group sidebar, even after unlock.
    Nonskill: { 'Monkey colony clue': { PickerId: 'rs3:task:004e50', Chunks: ['12591'], ClueTier: 'easy', NeverShow: true } },
    Extra: { 'South goal': { Chunks: ['12590'] }, 'Middle goal': { PickerId: 'rs3:task:middle-goal', Chunks: ['12591'] }, 'North goal': { Chunks: ['12592'] } },
  };
  return { initialState, definitions: { chunks, walkableChunks: Object.keys(chunks), walkableChunksF2P: Object.keys(chunks), challenges } };
}

async function exercise(browser, app) {
  const { evaluate, send, listeners } = browser;
  const origin = new URL(app.inviteUrl).origin;
  assert.equal(new URL(origin).hostname, '127.0.0.1');
  let exceptions = 0, blocked = 0;
  listeners.add(({ method, params }) => {
    if (method === 'Runtime.exceptionThrown') exceptions++;
    if (method !== 'Fetch.requestPaused') return;
    const local = new URL(params.request.url).origin === origin;
    if (!local) blocked++;
    void send(local ? 'Fetch.continueRequest' : 'Fetch.failRequest', {
      requestId: params.requestId, ...(!local && { errorReason: 'BlockedByClient' }),
    }).catch(() => {});
  });
  await send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
  await send('Page.navigate', { url: app.inviteUrl });
  const wait = (label, expression) => until(async () => {
    assert.equal(exceptions, 0, 'Uncaught browser error during ' + label);
    const result = await evaluate(`(() => {
      const one = s => document.querySelector(s);
      const text = s => one(s)?.innerText ?? '';
      if (/Unknown task|Retry chunk tasks/.test(text('body'))) return 'broken';
      return Boolean(${expression});
    })()`);
    assert.notEqual(result, 'broken', 'Chunk planning failed during ' + label);
    return result;
  }, 30000, 75, label);
  async function click(selector, contains = '') {
    const target = `[...document.querySelectorAll(${JSON.stringify(selector)})].find(e =>
      e.getClientRects().length && !e.disabled && e.innerText.includes(${JSON.stringify(contains)}))`;
    await wait(selector + ' ' + contains, target);
    await evaluate(`${target}.click()`);
  }
  const escape = async () => {
    for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  };
  const tasks = async () => {
    await click('#chunk-info [data-tab=tasks]');
    for (const label of ['Highest level', 'Doable', 'Blocked', 'All']) {
      await click('#chunk-info .filter-chip', label + ' ');
      await wait(label, `text('#chunk-info .filter-chip[aria-pressed=true]').startsWith('${label} ')`);
    }
    await wait('planning-only task', "text('#chunk-info').includes('Monkey colony clue')");
  };
  const clues = async () => {
    await click('#chunk-info [data-tab=clues]');
    await wait('clue steps', "text('#chunk-info').includes('Clue steps') && text('#chunk-info').includes('Monkey colony clue')");
  };
  await wait('Group sidebar', "one('#group-view')?.checked && text('#task-count').includes('Duo tasks')");
  await evaluate(`[...document.querySelectorAll('dialog[open] button')].find(b => b.innerText === 'Skip setup')?.click()`);
  if (await evaluate("!!document.querySelector('dialog[open]')")) await escape();
  assert.equal(await evaluate("document.querySelector('#active-tasks').innerText.includes('Monkey colony clue')"), false);
  await click('#pending-panel .choice-view');
  await click('#chunk-info [data-tab=tasks]');
  await wait('If unlocked', "one('#chunk-info .filter-chip-unlock[aria-pressed=true]') && text('#chunk-info .is-predicted').includes('Middle goal')");
  await tasks();
  await clues();
  await click('#chunk-info .linked-task', 'Monkey colony clue');
  await wait('clue details', "text('dialog[open]').includes('Monkey colony clue')");
  await escape();
  await click('#chunk-close');
  console.log('Group planning, filters, clues and details passed.');

  await click('#group-view');
  await wait('personal tasks', "!one('#group-view').checked && text('#active-tasks').includes('South goal')");
  await click('#pending-panel button', 'Compare tasks');
  await wait('both choices', "text('.roll-comparison').includes('Middle goal') && text('.roll-comparison').includes('North goal')");
  await escape();
  await click('#pending-panel .choice-view');
  await tasks();
  await clues();
  await click('#chunk-info [data-tab=unlock]');
  await wait('personal preview', "text('#chunk-info').includes('Middle goal') && one('#chunk-info .unlock-count')");
  await click('#chunk-close');
  await click('#pending-panel .pending-choice button.primary-action');
  await wait('chosen task', "text('#active-tasks').includes('Middle goal') && !text('#active-tasks').includes('North goal')");
  assert.ok(app.store.getState().members[0].unlocked.includes('12591'));
  console.log('Personal planning, choice comparison, preview and unlock passed.');

  await click('#group-view');
  await wait('Group after unlock', "one('#group-view').checked && text('#task-count').includes('Duo tasks')");
  await click('#recent-panel summary');
  await click('#recent-content button', 'Middle Camp');
  await tasks();
  await clues();
  await click('#chunk-close');
  console.log('Reopened the unlocked chunk from Recent Chunks in Group view.');
  await click('#group-view');
  await wait('completion control', `[...document.querySelectorAll('#active-tasks .task-row')].some(row =>
    row.innerText.includes('Middle goal') && row.querySelector('[data-task-control=complete]:enabled'))`);
  await evaluate(`[...document.querySelectorAll('#active-tasks .task-row')].find(row =>
    row.innerText.includes('Middle goal')).querySelector('[data-task-control=complete]').click()`);
  const completed = member => member.taskStatus?.['rs3:task:middle-goal']?.challengeCompleted === true;
  await until(() => completed(app.store.getState().members[0]), 30000, 75, 'saved completion');
  assert.equal(completed(app.store.getState().members[1]), false);
  await wait('completed task', "!text('#active-tasks').includes('Middle goal') && text('#active-tasks').includes('South goal')");
  const start = await evaluate('performance.timeOrigin');
  await send('Page.reload', { ignoreCache: true });
  await wait('new document', `performance.timeOrigin !== ${start}`);
  await wait('reloaded save', "text('#active-tasks').includes('South goal') && !text('#active-tasks').includes('Middle goal') && !one('#pending-panel .choice-view')");
  assert.equal(exceptions, 0);
  assert.equal(blocked, 0);
  console.log('Unlocked Group chunk, task completion and reload passed.');

  // Rebuild part of a map from a pasted list: review, one saved change, one Undo.
  await evaluate("document.getElementById('backup-open').click()");
  await click('dialog[open] button', 'Unlock chunks from a list');
  await wait('chunk list form', "one('dialog[open] .unlock-chunks textarea')");
  await evaluate(`(() => { const box = document.querySelector('dialog[open] .unlock-chunks textarea');
    box.value = '12592, 12593 12590 99999'; box.dispatchEvent(new Event('input')); })()`);
  await click('dialog[open] button', 'Review chunks');
  await wait('list review', `text('dialog[open]').includes('2 chunks will be unlocked for South')
    && text('dialog[open]').includes('Already unlocked (1)') && text('dialog[open]').includes('Not recognised (1)')`);
  const listRevision = app.store.getState().revision;
  await click('dialog[open] button.primary-action', 'Unlock 2 chunks');
  await until(() => ['12592', '12593'].every(id => app.store.getState().members[0].unlocked.includes(id)), 30000, 75, 'saved list unlock');
  assert.equal(app.store.getState().revision, listRevision + 1);
  assert.deepEqual(app.store.getState().history.at(-1).command.chunkIds, ['12592', '12593']);
  await wait('list dialog closed', "!one('dialog[open] .unlock-chunks')");
  await wait('listed chunk task', "text('#active-tasks').includes('North goal') && text('#active-tasks').includes('South goal')");
  await wait('list Undo ready', "!one('#undo').disabled && one('#undo').title.includes('Unlocked 2 chunks from a list')");
  await evaluate("document.getElementById('undo').click()");
  await until(() => !['12592', '12593'].some(id => app.store.getState().members[0].unlocked.includes(id)), 30000, 75, 'list unlock undone');
  assert.equal(app.store.getState().revision, listRevision + 2, 'one Undo reverses the whole list');
  assert.ok(app.store.getState().members[0].unlocked.includes('12591'), 'Undo keeps the chunk unlocked before the list');
  await wait('listed chunk task undone', "!text('#active-tasks').includes('North goal') && text('#active-tasks').includes('South goal')");
  assert.equal(exceptions, 0);
  assert.equal(blocked, 0);
  console.log('Chunk list review, unlock and single Undo passed.');
}

const scratch = await mkdtemp(path.join(tmpdir(), 'picker-journey-'));
let server, browser;
try {
  const dataset = await resolveDataset({ mapAssetsDir: path.join(scratch, 'no-map'), gameDataDir: path.join(scratch, 'no-game') });
  server = await startServer({ ...game(), dataset, taskMap: {}, dataDir: path.join(scratch, 'game'), host: '127.0.0.1', port: 0 });
  const app = await server.ready;
  browser = await openChrome(await findChrome(), path.join(scratch, 'chrome'), {
    signal: AbortSignal.timeout(180000),
    extraArgs: ['--disable-gpu', ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : [])],
  });
  await exercise(browser, app);
} finally {
  try { await browser?.close(); }
  finally {
    await server?.close();
    await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
}
