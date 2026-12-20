// @test quick
import test from 'node:test';
import assert from 'node:assert/strict';
import { createUnlockChunks } from '../app/web/unlock-chunks.mjs';

class Element {
  constructor(tagName) {
    Object.assign(this, { tagName: tagName.toUpperCase(), children: [], parentElement: null, attributes: new Map(), listeners: new Map(),
      textContent: '', className: '', id: '', hidden: false, disabled: false, value: '' });
  }
  remove() { if (this.parentElement) { this.parentElement.children.splice(this.parentElement.children.indexOf(this), 1); this.parentElement = null; } }
  append(...nodes) { for (const node of nodes) { node.remove(); this.children.push(node); node.parentElement = this; } }
  replaceChildren(...nodes) { for (const child of [...this.children]) child.remove(); this.append(...nodes); }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  addEventListener(name, listener) { this.listeners.set(name, listener); }
  focus() {}
  get text() { return [this.textContent, ...this.children.map(child => child.text)].join(' ').trim(); }
}
const walk = root => root.children.flatMap(child => [child, ...walk(child)]);
const byTag = (root, tag) => walk(root).find(node => node.tagName === tag);
const byText = (root, text) => walk(root).find(node => node.tagName === 'BUTTON' && node.textContent.startsWith(text));
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

function harness({ readOnly = false, sandbox = false, f2p = false } = {}) {
  const dialogs = [], commands = [], notices = [];
  let generation = 0, failure;
  const world = { chunks: new Map(['100', '101', '102', '103', '900'].map(id => [id, { name: `Synthetic ${id}` }])), surface: new Set(['100', '101', '102', '103']),
    walkable: new Set(['100', '101', '102']), f2p: new Set(['100', '101']) };
  const c = {
    world, state: { revision: 7, rules: {}, members: [{ id: 'ash', name: 'Ash', unlocked: ['100'], selected: [], blacklisted: [], pendingRoll: ['103'] }] },
    memberId: 'ash', sandbox: { active: sandbox }, canWrite: () => !readOnly, plain: value => String(value ?? ''),
    registry: { resolve: () => ({ 'content.f2p': f2p }) },
    el: (tag, text, cls) => { const node = new Element(tag); if (text !== undefined) node.textContent = text; if (cls) node.className = cls; return node; },
    button: (text, action, cls) => { const node = c.el('button', text, cls); node.addEventListener('click', () => Promise.resolve().then(action)); return node; },
    field: (text, control) => { const wrap = c.el('div', undefined, 'form-field'); wrap.append(c.el('label', text), control); return wrap; },
    list: values => { const node = c.el('ul'); values.forEach(value => node.append(c.el('li', value))); return node; },
    details: (title, ...children) => { const node = c.el('details'); node.append(c.el('summary', title), ...children); return node; },
    openDialog: (title, ...nodes) => { dialogs.push({ title, nodes, open: true }); return ++generation; },
    closeDialog: value => { if (value === generation) dialogs.at(-1).open = false; },
    dialogCurrent: value => value === generation && dialogs.at(-1)?.open,
    command: async (payload, reviewed) => { commands.push({ payload, reviewed }); if (failure) { const error = failure; failure = undefined; throw error; } },
    notice: text => notices.push(text), showError: error => notices.push(error.message),
  };
  const view = createUnlockChunks(c);
  const root = () => dialogs.at(-1).nodes[0];
  const click = async text => { byText(root(), text).listeners.get('click')(); await flush(); };
  return { c, view, dialogs, commands, notices, root, click, fail: error => { failure = error; } };
}

test('viewers get no form and Sandbox explains that nothing is saved', () => {
  const viewer = harness({ readOnly: true });
  assert.equal(viewer.view.open(), undefined); assert.equal(viewer.dialogs.length, 0);
  const sandbox = harness({ sandbox: true });
  sandbox.view.open();
  assert.match(sandbox.root().text, /Exit Sandbox before unlocking chunks from a list/);
  assert.equal(walk(sandbox.root()).some(node => node.tagName === 'TEXTAREA'), false);
});

test('the review sorts the list before anything is saved and sends one revision-checked command', async () => {
  const h = harness();
  h.view.open();
  assert.equal(h.dialogs[0].title, 'Unlock chunks from a list');
  const box = byTag(h.root(), 'TEXTAREA');
  box.value = '101, #102 102 100 103 900 abc';
  await h.click('Review chunks');
  const text = h.root().text;
  assert.match(text, /2 chunks will be unlocked for Ash\./);
  assert.match(text, /Synthetic 101 \(101\)/);
  assert.match(text, /Not recognised \(2\): 900, abc/);
  assert.match(text, /Already unlocked \(1\): Synthetic 100 \(100\)/);
  assert.match(text, /Waiting in a roll \(1\): Synthetic 103 \(103\)/);
  assert.match(text, /1 repeated number counted once/);
  assert.match(text, /Undo reverses it in one step/);
  assert.equal(h.commands.length, 0, 'reviewing saves nothing');
  const confirm = byText(h.root(), 'Unlock 2 chunks');
  assert.equal(confirm.hidden, false);
  await h.click('Unlock 2 chunks');
  assert.deepEqual(h.commands, [{ payload: { type: 'unlock-chunks', memberId: 'ash', chunkIds: ['101', '102'] }, reviewed: 7 }]);
  assert.equal(h.dialogs[0].open, false);
  assert.deepEqual(h.notices, ['Unlocked 2 chunks for Ash. Undo reverses this.']);
});

test('an edited list or a newer map needs a fresh review; a conflicting save re-reviews and keeps the dialog', async () => {
  const h = harness();
  h.view.open({ text: '101' });
  assert.match(h.root().text, /1 chunk will be unlocked/);
  h.c.state.revision = 8;
  await h.click('Unlock 1 chunk');
  assert.equal(h.commands.length, 0);
  assert.match(h.root().text, /The map changed\. Check this review before unlocking\./);

  const box = byTag(h.root(), 'TEXTAREA');
  box.value = '101 102'; box.listeners.get('input')();
  assert.equal(byText(h.root(), 'Unlock').hidden, true, 'editing hides the confirm button');
  await h.click('Review chunks');
  h.fail(Object.assign(new Error('Another save arrived first.'), { status: 409, stateRevision: 9 }));
  h.c.state.members[0].unlocked.push('102');
  await h.click('Unlock 2 chunks');
  assert.equal(h.commands.length, 1);
  assert.equal(h.dialogs[0].open, true);
  const text = h.root().text;
  assert.match(text, /Another save arrived first\. Nothing was unlocked\./);
  assert.match(text, /1 chunk will be unlocked/);
  assert.match(text, /Already unlocked \(1\): Synthetic 102 \(102\)/);
  assert.equal(box.disabled, false);
});

test('lists over the cap and empty lists cannot be confirmed; F2P games note members chunks', async () => {
  const h = harness({ f2p: true });
  h.view.open({ text: '   ' });
  h.view.open();
  await h.click('Review chunks');
  assert.match(h.root().text, /Paste or type at least one chunk number/);
  assert.equal(byText(h.root(), 'Unlock').hidden, true);
  byTag(h.root(), 'TEXTAREA').value = '101 102';
  await h.click('Review chunks');
  assert.match(h.root().text, /1 chunk is members-only\. This game is F2P/);

  const many = harness();
  many.c.world.chunks = new Map(Array.from({ length: 1002 }, (_, i) => [String(1000 + i), {}]));
  many.c.world.surface = new Set(many.c.world.chunks.keys());
  many.view.open({ text: [...many.c.world.chunks.keys()].join(' ') });
  assert.match(many.root().text, /That is 1\D?002 new chunks\. Unlock at most 1\D?000 at once/);
  assert.equal(byText(many.root(), 'Unlock').hidden, true);
});

test('a guest save changed in another tab keeps the list through the reload but offers no unlock until then', async t => {
  const values = new Map(), previous = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, String(value)), removeItem: key => values.delete(key) } });
  t.after(() => { if (previous) Object.defineProperty(globalThis, 'sessionStorage', previous); else delete globalThis.sessionStorage; });
  const h = harness();
  h.view.open({ text: '101 102' });
  h.fail(Object.assign(new Error('This save changed in another tab. Reload before making another change.'), { status: 409 }));
  await h.click('Unlock 2 chunks');
  assert.equal(h.commands.length, 1);
  assert.equal(h.dialogs[0].open, true);
  assert.match(h.root().text, /Nothing was unlocked\. This save changed in another tab\. Reload before making another change\. After the reload, Unlock chunks from a list shows your list again\./);
  assert.equal(byText(h.root(), 'Unlock').hidden, true);
  assert.equal(byTag(h.root(), 'TEXTAREA').value, '101 102');
  await h.click('Review chunks');
  assert.equal(byText(h.root(), 'Unlock').hidden, true, 'reviewing again still needs a reload');
  assert.doesNotMatch(h.root().text, /will be unlocked/);
  // Reopening before the reload still refuses, and keeps the stored list for the reload.
  h.c.closeDialog(h.dialogs.length);
  h.view.open();
  assert.equal(byTag(h.root(), 'TEXTAREA').value, '101 102');
  assert.match(h.root().text, /Reload before making another change/);
  assert.equal(byText(h.root(), 'Unlock').hidden, true);
  assert.equal(values.size, 1, 'reopening before the reload keeps the list stored');
  // Edits made while waiting for the reload are what comes back.
  byTag(h.root(), 'TEXTAREA').value = '101 102 103'; byTag(h.root(), 'TEXTAREA').listeners.get('input')();
  byTag(h.root(), 'TEXTAREA').value = '101 102'; byTag(h.root(), 'TEXTAREA').listeners.get('input')();

  // After the reload the list is back, but nothing is offered until it is reviewed against the new save.
  const reloaded = harness();
  reloaded.view.open();
  assert.equal(byTag(reloaded.root(), 'TEXTAREA').value, '101 102');
  assert.match(reloaded.root().text, /Your list from before the reload is back\. Review it against this save before unlocking\./);
  assert.equal(byText(reloaded.root(), 'Unlock').hidden, true);
  assert.equal(values.size, 0, 'the kept list is used once');
  await reloaded.click('Review chunks');
  await reloaded.click('Unlock 2 chunks');
  assert.deepEqual(reloaded.commands.map(entry => entry.payload.chunkIds), [['101', '102']]);
  reloaded.view.open();
  assert.equal(byTag(reloaded.root(), 'TEXTAREA').value, '', 'a later open starts empty');
});

test('a cross-tab refusal after the dialog was closed still keeps the list for the reload', async t => {
  const values = new Map(), previous = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, String(value)), removeItem: key => values.delete(key) } });
  t.after(() => { if (previous) Object.defineProperty(globalThis, 'sessionStorage', previous); else delete globalThis.sessionStorage; });
  const h = harness();
  h.view.open({ text: '101 102' });
  h.c.command = async () => {
    h.c.closeDialog(h.dialogs.length);
    throw Object.assign(new Error('This save changed in another tab. Reload before making another change.'), { status: 409 });
  };
  await h.click('Unlock 2 chunks');
  assert.equal(h.dialogs[0].open, false);
  assert.match(h.notices.at(-1), /Nothing was unlocked\. .*After the reload, Unlock chunks from a list shows your list again\./);
  assert.deepEqual([...values.values()], ['101 102']);
  h.view.open();
  assert.match(h.root().text, /Reload before making another change/, 'the page still needs a reload');
  assert.equal(byText(h.root(), 'Unlock').hidden, true);
});

test('a paste over the text limit is refused whole instead of being cut short', async () => {
  const h = harness();
  const text = `${' '.repeat(20_000)}101`;
  h.view.open({ text });
  assert.equal(byTag(h.root(), 'TEXTAREA').value, text, 'nothing is cut from the paste');
  assert.match(h.root().text, /That list is too long to check at once \(20\D?003 characters; at most 20\D?000\)\. Split it/);
  assert.equal(byText(h.root(), 'Unlock').hidden, true);
  assert.equal(h.commands.length, 0);
});
