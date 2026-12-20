import { platformResponse } from './helpers/platform-api-fixtures.mjs';
import { fixtureDataset as selectedDataset } from './helpers/server-dataset.mjs';
import test, { beforeEach } from 'node:test';
import { blockUnmockedFetch } from './helpers/block-unmocked-fetch.mjs';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from '../app/server.mjs';
import { createGroupState } from '../app/core/state.mjs';
import { taskId } from '../app/tasks/engine.mjs';

let allowedOrigins;
beforeEach(t => { allowedOrigins = new Set(); blockUnmockedFetch(t, allowedOrigins); });
const fixtureDataset = { ...selectedDataset, capabilities: { ...selectedDataset.capabilities,
  features: { ...selectedDataset.capabilities.features, runeMetrics: true, externalNames: true } } };
const privateError = JSON.parse(await readFile(new URL('./fixtures/runemetrics/errors.json', import.meta.url), 'utf8')).private;
const brokenId = taskId('Quest', '~|Broken Home|~ Complete the quest');
const stepId = taskId('Quest', '~|Broken Home|~ 1');
const definitions = { chunks: { '12341': {} }, walkableChunks: ['12341'], walkableChunksF2P: ['12341'], challenges: { Quest: {
  '~|Broken Home|~ 1': {BaseQuest:'Broken Home'}, '~|Broken Home|~ Complete the quest': {BaseQuest:'Broken Home',QuestPoints:1}, 'Necromancy!': {QuestPoints:1},
} } };
const response = platformResponse;
async function fixture(t, {fetchImpl = async url => response(url), timeoutMs, initialState, progressSources = {}, pluginLiveWorlds = false} = {}) {
  initialState ??= createGroupState([{ id: 'player1', name: 'Player 1' }, { id: 'player2', name: 'Player 2' }]);
  for (const [index, member] of initialState.members.entries()) member.runescapeName ??= ['exampleGIMab', 'twosamplegim'][index];
  const directory = await mkdtemp(path.join(tmpdir(),'runemetrics-test-'));
  const options = { dataDir:path.join(directory,'data'), definitions, taskMap:{}, port:0, predictionPrewarm:false, pluginLiveWorlds, shutdownDeadlineMs:500, progressSources: { hiscores: { async snapshot() { throw new Error('Synthetic hiscores unavailable'); } }, ...progressSources }, runeMetrics:{clock:()=>Date.parse('2026-10-27T12:00:00Z'),fetchImpl,...(timeoutMs?{timeoutMs}:{})} };
  const applications=[];
  let app;
  t.after(async()=>{
    try {
      for(const application of applications) await application.close();
    } finally {
      applications.length=0;
      app=undefined;
      try { assert.equal(path.dirname(directory), tmpdir()); }
      finally { await rm(directory,{recursive:true,force:true}); }
    }
  });
  app=await createServer({ dataset: fixtureDataset,...options,initialState}); applications.push(app); await app.listen();
  const origin=`http://localhost:${app.address().port}`;
  allowedOrigins.add(origin);
  const headers={Authorization:`Bearer ${app.store.getAccessToken()}`};
  const api=(route,body,extra={})=>fetch(`${origin}${route}`,{headers:{...headers,...(body===undefined?{}:{'Content-Type':'application/json',Origin:origin}),...extra},...(body===undefined?{}:{method:'POST',body:JSON.stringify(body)})});
  return {app,api,origin,async reopen(){await app.close();app=undefined;app=await createServer({ dataset: fixtureDataset, ...options });applications.push(app);return app;}};
}

test('RuneMetrics preview/apply is authenticated, server-bound, personal, durable and one undoable command',async t=>{
  const initialState=createGroupState([{id:'player1',name:'Player 1'},{id:'player2',name:'Player 2'}]);
  initialState.tasks=[{id:brokenId,label:'Broken Home Complete the quest',category:'Quest'}];
  initialState.members[0].taskStatus={[brokenId]:{challengeCompleted:false,favorite:true}};
  initialState.members[0].passiveLevels={Mining:5}; initialState.members[0].maxLevels={Mining:30};
  let calls=0;
  const {api,origin,reopen}=await fixture(t,{initialState,fetchImpl:async url=>{calls++;return response(url);}});
  assert.equal((await fetch(`${origin}/api/runemetrics/preview`,{method:'POST',headers:{'Content-Type':'application/json'},body:'{"memberId":"player1"}'})).status,401);
  assert.equal((await api('/api/runemetrics/preview',{memberId:'player1'},{Origin:'https://foreign.example'})).status,403);
  assert.equal((await api('/api/runemetrics/preview',{memberId:'player1',user:'Someone'})).status,400);
  assert.equal((await api('/api/runemetrics/preview',{memberId:'missing'})).status,400); assert.equal(calls,0);
  const before=(await (await api('/api/state')).json()).state;
  const forged=await api('/api/command',{expectedRevision:before.revision,command:{type:'apply-runemetrics',memberId:'player1',runescapeName:'exampleGIMab',fetchedAt:'2026-10-07T12:00:00Z',skills:[],quests:[{taskId:stepId,title:'Broken Home'}]}});
  assert.equal(forged.status,400); assert.match((await forged.json()).message,/progress sync preview/);
  const previewResponse=await api('/api/runemetrics/preview',{memberId:'player1'}); assert.equal(previewResponse.status,200);
  const preview=await previewResponse.json();
  assert.equal(preview.skills.length,4); assert.equal(preview.quests.length,2); assert.equal(preview.stateRevision,before.revision);
  assert.equal(preview.unmatched.quests.length,1); assert.equal(preview.runescapeName,'exampleGIMab');
  assert.deepEqual((await (await api('/api/state')).json()).state,before);
  assert.equal((await api('/api/runemetrics/apply',{previewId:preview.previewId,expectedRevision:preview.stateRevision,skills:[]})).status,400);
  const appliedResponse=await api('/api/runemetrics/apply',{previewId:preview.previewId,expectedRevision:preview.stateRevision}); assert.equal(appliedResponse.status,200);
  const applied=(await appliedResponse.json()).state, owner=applied.members[0];
  assert.equal(applied.revision,before.revision+1); assert.equal(applied.history.length,before.history.length+1);
  assert.equal(owner.skillProgress.Necromancy.level,11); assert.equal(owner.skillProgress.Necromancy.xp,1400);
  assert.equal(owner.skillProgress.Necromancy.source,'official-api'); assert.equal(owner.skillProgress.Necromancy.fetchedAt,preview.fetchedAt);
  assert.equal(owner.questProgress[brokenId].fetchedAt,preview.fetchedAt);
  assert.deepEqual(preview.questPoints,{before:null,after:{current:17,max:450}});
  assert.ok(owner.completedTasks.includes(brokenId)); assert.ok(!owner.completedTasks.includes(stepId));
  assert.deepEqual(owner.taskStatus,before.members[0].taskStatus); assert.deepEqual(owner.passiveLevels,before.members[0].passiveLevels); assert.deepEqual(owner.maxLevels,before.members[0].maxLevels);
  assert.deepEqual(applied.members[1],before.members[1]); assert.deepEqual(applied.rules,before.rules);
  assert.equal((await api('/api/runemetrics/apply',{previewId:preview.previewId,expectedRevision:applied.revision})).status,410);
  assert.deepEqual((await (await api('/api/backup')).json()).state.members,applied.members);
  const undone=(await (await api('/api/command',{expectedRevision:applied.revision,command:{type:'undo'}})).json()).state;
  assert.deepEqual(undone.members,before.members);
  const secondPreview=await (await api('/api/runemetrics/preview',{memberId:'player1'})).json(); assert.equal(secondPreview.cached,true); assert.equal(secondPreview.quests.length,2); assert.equal(calls,2);
  const reapplied=(await (await api('/api/runemetrics/apply',{previewId:secondPreview.previewId,expectedRevision:secondPreview.stateRevision})).json()).state;
  const restarted=await reopen(); assert.deepEqual(restarted.store.getState().members,reapplied.members);
});

test('stale reviews reject changed shared revisions, even with a substituted current revision',async t=>{
  const {api}=await fixture(t);
  const preview=await (await api('/api/runemetrics/preview',{memberId:'player1'})).json();
  const edited=(await (await api('/api/command',{expectedRevision:preview.stateRevision,command:{type:'set-note',memberId:'player2',chunkId:'12341',note:'A concurrent save'}})).json()).state;
  for(const expectedRevision of [preview.stateRevision,edited.revision]) {
    const rejected=await api('/api/runemetrics/apply',{previewId:preview.previewId,expectedRevision}); assert.equal(rejected.status,409);
    assert.equal((await rejected.json()).state.revision,edited.revision);
    assert.deepEqual((await (await api('/api/state')).json()).state.members,edited.members);
  }
  const refreshed=await (await api('/api/runemetrics/preview',{memberId:'player1'})).json();
  assert.equal(refreshed.cached,true); assert.equal(refreshed.stateRevision,edited.revision);
  assert.equal((await api('/api/runemetrics/apply',{previewId:refreshed.previewId,expectedRevision:refreshed.stateRevision})).status,200);
});

test('a pending upstream fetch leaves health and saves responsive and previews the latest state',async t=>{
  let release,started; const gate=new Promise(resolve=>{release=resolve;}), fetching=new Promise(resolve=>{started=resolve;});
  const {api}=await fixture(t,{fetchImpl:async url=>{started();await gate;return response(url);}});
  const request=api('/api/runemetrics/preview',{memberId:'player1'}); await fetching;
  const before=(await (await api('/api/state')).json()).state;
  const health=await api('/api/health'); assert.equal(health.status,200);
  const edited=(await (await api('/api/command',{expectedRevision:before.revision,command:{type:'set-note',memberId:'player2',chunkId:'12341',note:'Server stays responsive'}})).json()).state;
  release(); const preview=await (await request).json(); assert.equal(preview.stateRevision,edited.revision);
  assert.deepEqual((await (await api('/api/state')).json()).state.members,edited.members);
});

test('rename away and back during fetching invalidates the old account result',async t=>{
  let release,started; const gate=new Promise(resolve=>{release=resolve;}), fetching=new Promise(resolve=>{started=resolve;});
  const {api,origin}=await fixture(t,{fetchImpl:async url=>{started();await gate;return response(url);}});
  const invite = await (await api('/api/invites', { label: 'Player 1', memberId: 'player1' })).json();
  const joined = await fetch(invite.link, { redirect: 'manual' });
  const cookie = joined.headers.get('set-cookie').split(';')[0];
  const before=(await (await api('/api/state')).json()).state;
  const request=api('/api/runemetrics/preview',{memberId:'player1'}); await fetching;
  const renamed = await fetch(origin + '/api/command', { method: 'POST', headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({expectedRevision:before.revision,command:{type:'set-runescape-name',memberId:'player1',name:'Someone'}}) });
  assert.equal(renamed.status, 200);
  const undone = await fetch(origin + '/api/command', { method: 'POST', headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ expectedRevision: before.revision + 1, command: { type: 'undo' } }) });
  assert.equal(undone.status, 200);
  assert.equal((await undone.json()).state.members[0].runescapeName, before.members[0].runescapeName);
  release(); const result=await request; assert.equal(result.status,409); assert.match((await result.json()).message,/name changed/);
  assert.equal((await (await api('/api/state')).json()).state.members[0].skillProgress,undefined);
});

test('private profile and timeout return neutral unavailable status without changing state',async t=>{
  for(const scenario of ['private','timeout']) {
    const {api}=await fixture(t,{timeoutMs:20,fetchImpl:scenario==='private'?async()=>new Response(JSON.stringify(privateError.body),{status:privateError.status}):async()=>new Promise(()=>{})});
    const before=(await (await api('/api/state')).json()).state;
    const error=await api('/api/runemetrics/preview',{memberId:'player1'}); assert.equal(error.status,200);
    const body=await error.json(); assert.equal(body.available,false); assert.equal(body.previewId,undefined); assert.match(body.message,/temporarily unavailable.*saved progress is unchanged/);
    assert.deepEqual((await (await api('/api/state')).json()).state,before);
  }
});

test('new browser modules are authenticated static assets',async t=>{
  const {api,origin}=await fixture(t);
  for(const route of ['/runemetrics.mjs','/core/game-progress.mjs']){
    assert.equal((await fetch(`${origin}${route}`)).status,401);
    assert.equal((await api(route)).status,200);
  }
});

test('web outages return HTTP 200 without a review token; ordinary saves continue', async t => {
  for (const failure of ['404', 'HTML', 'timeout', 'DNS']) {
    const urls = [];
    const { api } = await fixture(t, { timeoutMs: 20, progressSources: { webSource: 'runemetrics' },
      fetchImpl: async url => {
        urls.push(String(url)); assert.equal(url.origin, 'https://secure.runescape.com');
        if (failure === 'timeout') return new Promise(() => {});
        if (failure === 'DNS') throw new Error('Synthetic DNS failure');
        return new Response('<html>Unavailable</html>', { status: failure === '404' ? 404 : 200 });
      } });
    const before = (await (await api('/api/state')).json()).state;
    const response = await api('/api/runemetrics/preview', { memberId: 'player1' });
    assert.equal(response.status, 200);
    const value = await response.json();
    assert.equal(value.available, false); assert.equal(value.memberId, 'player1');
    assert.match(value.message, /temporarily unavailable.*saved progress is unchanged/);
    assert.equal(value.previewId, undefined); assert.equal(urls.length, 2);
    assert.deepEqual((await (await api('/api/state')).json()).state, before);
    assert.equal((await api('/api/command', { expectedRevision: before.revision,
      command: { type: 'set-note', memberId: 'player1', chunkId: '12341', note: 'Still playing' } })).status, 200);
  }
});

test('plugin progress held as beta-world data never joins the shared preview', async t => {
  const now = Date.parse('2026-10-27T12:00:00Z');
  const { app, api, origin } = await fixture(t, { progressSources: { clock: () => now } });
  const { key } = await (await api('/api/game-plugin/keys', { memberId: 'player1', label: 'Held progress test' })).json();
  const report = await fetch(`${origin}/api/plugin/v1/report`, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ v: 1, seq: 0, sentAt: new Date(now).toISOString(), world: { id: 1, beta: false }, position: { x: 46, z: 49, floor: 0 },
      skills: { ATTACK: { level: 5, xp: 400 } }, quests: { finished: ['Broken_Home'], started: [] } }) });
  assert.equal(report.status, 200);
  const review = await (await api('/api/runemetrics/preview', { memberId: 'player1' })).json();
  assert.equal(review.source, 'platform-api'); assert.equal(review.sourceLabel, 'Platform API');
  // A held level the player applies by hand stays saved but never overrides web progress.
  const held = await (await api('/api/game-plugin/review?memberId=player1')).json();
  const applied = await api('/api/game-plugin/apply', { previewId: held.previewId, expectedRevision: held.stateRevision, quests: false });
  assert.equal(applied.status, 200, await applied.clone().text());
  assert.equal(app.store.getState().members[0].skillProgress.Attack.source, 'game-plugin');
  const after = await (await api('/api/runemetrics/preview', { memberId: 'player1' })).json();
  assert.equal(after.sourceLabel, 'Platform API');
});

test('accepted live plugin progress wins the shared preview and applies with plugin provenance, then falls back when stale', async t => {
  let now = Date.parse('2026-10-27T12:00:00Z'), calls = 0;
  const { api, origin } = await fixture(t, { pluginLiveWorlds: true, progressSources: { clock: () => now }, fetchImpl: async url => { calls++; return response(url); } });
  const created = await api('/api/game-plugin/keys', { memberId: 'player1', label: 'Progress test' });
  assert.equal(created.status, 201);
  const { key } = await created.json();
  const report = await fetch(`${origin}/api/plugin/v1/report`, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ v: 1, seq: 0, sentAt: new Date(now).toISOString(), world: { id: 1, beta: false }, position: { x: 46, z: 49, floor: 0 },
      skills: { ATTACK: { level: 5, xp: 400 } }, quests: { finished: ['Broken_Home'], started: [] } }) });
  assert.equal(report.status, 200);
  const review = await (await api('/api/runemetrics/preview', { memberId: 'player1' })).json();
  assert.equal(review.source, 'platform-api'); assert.equal(review.sourceLabel, 'Platform API + game plugin'); assert.equal(calls, 2);
  assert.equal(review.quests.length, 2);
  assert.ok(review.quests.some(row => row.taskId === brokenId));
  const applied = await api('/api/runemetrics/apply', { previewId: review.previewId, expectedRevision: review.stateRevision });
  assert.equal(applied.status, 200);
  const state = (await applied.json()).state;
  assert.equal(state.members[0].skillProgress.Attack.source, 'game-plugin');
  assert.equal(state.members[0].questProgress[brokenId].source, 'game-plugin');
  const undone = await api('/api/command', { expectedRevision: state.revision, command: { type: 'undo' } });
  assert.equal(undone.status, 200);
  assert.equal((await (await api('/api/runemetrics/preview', { memberId: 'player1' })).json()).sourceLabel, 'Platform API + game plugin');
  now += 10 * 60 * 1000;
  assert.equal((await (await api('/api/runemetrics/preview', { memberId: 'player1' })).json()).source, 'platform-api');
  assert.equal(calls, 4);
});

test('a synthetic hiscores fallback uses the same reviewed durable apply path and preserves quests', async t => {
  const initialState = createGroupState([{ id: 'player-x', name: 'Player x' }]);
  initialState.members[0].runescapeName = 'Player x';
  initialState.tasks = [{ id: brokenId, label: 'Broken Home Complete the quest', category: 'Quest' }];
  initialState.members[0].completedTasks = [brokenId];
  let calls = 0;
  const { api, reopen } = await fixture(t, { initialState,
    fetchImpl: async () => { calls++; return new Response('', { status: 404 }); },
    progressSources: { webSource: 'runemetrics', hiscores: { async snapshot() { return { source: 'hiscores', sourceLabel: 'RS3 hiscores',
      fetchedAt: '2026-10-31T00:00:00.000Z', cached: false, skills: [{ skill: 'Attack', level: 5, xp: 450 }], quests: [] }; } } } });
  const review = await (await api('/api/runemetrics/preview', { memberId: 'player-x' })).json();
  assert.equal(review.source, 'hiscores'); assert.equal(review.message, undefined);
  assert.equal(calls, 2); assert.equal(review.quests.length, 0);
  const response = await api('/api/runemetrics/apply', { previewId: review.previewId, expectedRevision: review.stateRevision });
  assert.equal(response.status, 200);
  const state = (await response.json()).state;
  assert.equal(state.members[0].skillProgress.Attack.source, 'hiscores');
  assert.equal(state.members[0].skillProgress.Attack.xp, 450);
  assert.deepEqual(state.members[0].completedTasks, [brokenId]);
  assert.deepEqual((await reopen()).store.getState().members, state.members);
});
