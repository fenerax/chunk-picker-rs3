// @test quick
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CLIENT_OPCODE_PROFILES,
  decodeGuideScript,
  decodeGuideScriptWithProfile,
  detectOpcodeProfile,
  alignOpcodeProfile,
} from '../scripts/cache/clientscript-opcodes.mjs';
import { extractSkillGuidesV2 } from '../scripts/cache/game-data-skill-guides-v2.mjs';
import { deriveRuneParameters } from '../scripts/cache/game-data-combat.mjs';

const pushOp = (pushCode, value) => {
  if (typeof value === 'string') {
    const str = Buffer.from(value, 'latin1');
    const b = Buffer.alloc(4 + str.length);
    b.writeUInt16BE(pushCode, 0);
    b[2] = 2;
    str.copy(b, 3);
    b[3 + str.length] = 0;
    return b;
  }
  const b = Buffer.alloc(7);
  b.writeUInt16BE(pushCode, 0);
  b[2] = 0;
  b.writeInt32BE(value, 3);
  return b;
};

const intOp = (code, arg = 0) => {
  const b = Buffer.alloc(6);
  b.writeUInt16BE(code, 0);
  b.writeInt32BE(arg, 2);
  return b;
};

const byteOp = (code, arg = 0) => {
  const b = Buffer.alloc(3);
  b.writeUInt16BE(code, 0);
  b[2] = arg;
  return b;
};

const buildScript = (ops, extra = {}) => ({
  opcodedata: Buffer.concat(ops),
  instructioncount: ops.length,
  intargcount: 1,
  stringargcount: 0,
  switches: [],
  ...extra,
});

test('both 2026-10-08 and 2026-12-03 opcode profiles decode int/string pushes and fail closed on bad data', () => {
  for (const [id, spec] of Object.entries(CLIENT_OPCODE_PROFILES)) {
    const ret = [...spec.byteOps.entries()].find(([, name]) => name === 'return')[0];
    const s = buildScript([pushOp(spec.push, 42), pushOp(spec.push, 'ok'), byteOp(ret)]);
    const decoded = decodeGuideScriptWithProfile(s, id);
    assert.equal(decoded.opcodeProfile, id);
    assert.deepEqual(decoded.ops.map(o => [o.name, o.arg]), [['push', 42], ['push', 'ok'], ['return', 0]]);
    assert.throws(() => decodeGuideScriptWithProfile({ ...s, instructioncount: 99 }, id), /instruction count/);
    assert.throws(() => decodeGuideScriptWithProfile({ opcodedata: Buffer.from([0xff, 0xfe, 0]), instructioncount: 1 }, id), /Unknown guide encoding/);
    assert.throws(() => decodeGuideScriptWithProfile({ opcodedata: Buffer.from([spec.push >> 8, spec.push & 0xff, 0, 0]), instructioncount: 1 }, id), /Truncated/);
  }
  assert.throws(() => decodeGuideScript({ opcodedata: Buffer.from([0xff, 0xfe, 0]), instructioncount: 1 }), /Unknown guide encoding/);
});

test('detectOpcodeProfile uniquely selects the matching build across anchor scripts', () => {
  const dec = CLIENT_OPCODE_PROFILES['2026-12-03'];
  const iload = [...dec.intOps.entries()].find(([, n]) => n === 'iload')[0];
  const sparam = [...dec.byteOps.entries()].find(([, n]) => n === 'struct_param')[0];
  const ret = [...dec.byteOps.entries()].find(([, n]) => n === 'return')[0];
  const anchor = buildScript([intOp(iload, 0), pushOp(dec.push, 2212), byteOp(sparam), byteOp(ret)]);
  assert.equal(detectOpcodeProfile(new Map([[12098, anchor]])).id, '2026-12-03');
  assert.throws(() => detectOpcodeProfile(new Map()), /At least one anchor script/);
  assert.throws(() => detectOpcodeProfile(new Map([[1, { opcodedata: Buffer.from([0xff, 0xff, 0]), instructioncount: 1 }]])), /No known opcode profile/);
});

test('alignOpcodeProfile recovers a scrambled 1-to-1 opcode map from identical scripts and flags collisions', () => {
  const base = CLIENT_OPCODE_PROFILES['2026-10-08'];
  const target = CLIENT_OPCODE_PROFILES['2026-12-03'];
  const findCode = (spec, name) => {
    if (name === 'push') return spec.push;
    for (const [k, v] of spec.intOps) if (v === name) return k;
    for (const [k, v] of spec.byteOps) if (v === name) return k;
    throw new Error(`missing ${name}`);
  };
  const encodeFor = spec => {
    const ops = [pushOp(spec.push, 7), pushOp(spec.push, 'hi')];
    for (const name of base.intOps.values()) ops.push(intOp(findCode(spec, name), 3));
    for (const name of base.byteOps.values()) ops.push(byteOp(findCode(spec, name), 0));
    return buildScript(ops);
  };
  const oldScripts = new Map([[100, encodeFor(base)]]);
  const newScripts = new Map([[100, encodeFor(target)]]);
  const aligned = alignOpcodeProfile(oldScripts, newScripts, { baseProfile: '2026-10-08', newProfileId: 'recovered' });
  assert.equal(aligned.complete, true);
  assert.equal(aligned.alignedScripts, 1);
  assert.equal(aligned.profile.push, target.push);
  assert.deepEqual([...aligned.profile.intOps], [...target.intOps]);
  assert.deepEqual([...aligned.profile.byteOps], [...target.byteOps]);

  // Introduce a conflicting opcode for 'push' on a second script
  const badNew = new Map(newScripts);
  const badScript = buildScript([pushOp(0x999, 7)]);
  badNew.set(101, badScript);
  oldScripts.set(101, buildScript([pushOp(base.push, 7)]));
  const conflicted = alignOpcodeProfile(oldScripts, badNew);
  assert.equal(conflicted.complete, false);
  assert.ok(conflicted.conflicts.some(c => c.name === 'push'));
});

test('deriveRuneParameters decodes 2026-12-03 scrambled rune helper switch', () => {
  const dec = CLIENT_OPCODE_PROFILES['2026-12-03'];
  const iload = [...dec.intOps.entries()].find(([, n]) => n === 'iload')[0];
  const sw = [...dec.intOps.entries()].find(([, n]) => n === 'switch')[0];
  const jmp = [...dec.intOps.entries()].find(([, n]) => n === 'jump')[0];
  const istore = [...dec.intOps.entries()].find(([, n]) => n === 'istore')[0];
  const sparam = [...dec.byteOps.entries()].find(([, n]) => n === 'struct_param')[0];
  const script = buildScript(
    [intOp(iload, 1), intOp(sw, 0), intOp(jmp, 5), intOp(iload, 0), pushOp(dec.push, 2898), byteOp(sparam, 0), intOp(istore, 2), intOp(jmp, 0)],
    { switches: [[{ value: 556, jump: 1 }]] },
  );
  assert.deepEqual(deriveRuneParameters(script), [{ itemId: 556, param: 2898, script: 18436, switchKey: 556 }]);
});

test('extractSkillGuidesV2 handles retired 12096 helper and expands grouped item enums (param 2564)', () => {
  const dec = CLIENT_OPCODE_PROFILES['2026-12-03'];
  const iload = [...dec.intOps.entries()].find(([, n]) => n === 'iload')[0];
  const sparam = [...dec.byteOps.entries()].find(([, n]) => n === 'struct_param')[0];
  const ret = [...dec.byteOps.entries()].find(([, n]) => n === 'return')[0];
  const readStructParam = prop => buildScript([intOp(iload, 0), pushOp(dec.push, prop), byteOp(sparam, 0), byteOp(ret, 0)]);

  const enums = new Map([
    [108, { stringArrayValue1: [[3, 'Ranged']] }],
    [5420, { value_type2: 26, intArrayValue2: { values: [[3, 5460]] } }],
    [5421, { value_type2: 26, intArrayValue2: { values: [[3, 5436]] } }],
    [5460, { value_type2: 73, intArrayValue2: { values: [[0, 53916]] } }],
    [5436, { value_type2: 36, stringArrayValue2: { values: [[5, 'Weapons']] } }],
    [9461, { key_type2: 0, value_type2: 33, intArrayValue2: { values: [[0, 857], [1, 855]] } }],
  ]);
  const structs = new Map([[53916, {
    extra: [
      { prop: 2210, intvalue: null, stringvalue: 'Yew weaponry' },
      { prop: 2212, intvalue: 70, stringvalue: null },
      { prop: 2213, intvalue: 857, stringvalue: null },
      { prop: 2215, intvalue: 3, stringvalue: null },
      { prop: 2217, intvalue: 1, stringvalue: null },
      { prop: 2220, intvalue: 5, stringvalue: null },
      { prop: 2564, intvalue: 9461, stringvalue: null },
      { prop: 2566, intvalue: null, stringvalue: 'Fletching' },
      { prop: 2574, intvalue: null, stringvalue: 'Shortbow: Arrows up to necronium<br>Longbow: Arrows up to necronium' },
    ],
  }]]);
  const items = new Map([
    [857, { name: 'Yew shortbow', members: true }],
    [855, { name: 'Yew longbow', members: true }],
  ]);
  const params = new Map([
    [2210, { type: { vartype: 36, defaultstring: '' } }],
    [2211, { type: { vartype: 36, defaultstring: '' } }],
    [2212, { type: { vartype: 0, defaultint: 0 } }],
    [2213, { type: { vartype: 33, defaultint: -1 } }],
    [2217, { type: { vartype: 0, defaultint: 0 } }],
    [2220, { type: { vartype: 0, defaultint: 0 } }],
    [2564, { type: { vartype: 26, defaultint: -1 } }],
    [2566, { type: { vartype: 36, defaultstring: '' } }],
    [2574, { type: { vartype: 36, defaultstring: '' } }],
    [2640, { type: { vartype: 0, defaultint: 0 } }],
  ]);
  // Note: script 12096 is intentionally absent (retired in Dec 2026)
  const scripts = new Map([
    [12095, readStructParam(2210)],
    [12098, readStructParam(2212)],
    [12100, readStructParam(2220)],
    [2553, readStructParam(2217)],
    [14715, readStructParam(2213)],
  ]);
  const interfaces = new Map([[1218 * 65536 + 1, { scripts: { triggerop: [5682, 3] } }]]);

  const result = extractSkillGuidesV2({
    enums, structs, items, params, dbrows: new Map(), dbtables: new Map(), scripts, interfaces,
  });
  assert.equal(result.coverage.opcodeProfile, '2026-12-03');
  assert.equal(result.coverage.requirementTextHelperPresent, false);
  assert.equal(result.coverage.unresolvedEntries, 0);
  assert.equal(result.coverage.groupedEntries, 1);
  assert.equal(result.coverage.expandedGroupedItems, 2);

  const entry = result.entries[0];
  assert.equal(entry.name, 'Yew weaponry');
  assert.equal(entry.level, 70);
  assert.equal(entry.members, true);
  assert.equal(entry.category.name, 'Weapons');
  assert.equal(entry.requirementTextSource, 'struct-params-2211-2574');
  assert.equal(entry.requirementText, 'Shortbow: Arrows up to necronium<br>Longbow: Arrows up to necronium');
  assert.equal(entry.locationText, 'Fletching');
  assert.equal(entry.groupedItemsEnumId, 9461);
  assert.deepEqual(entry.groupedItems.map(i => [i.id, i.name]), [[857, 'Yew shortbow'], [855, 'Yew longbow']]);
});
