// Versioned RS3 clientscript opcode profiles for bounded pure-helper decoding.
// Jagex re-scrambles clientscript opcodes per client build. Every profile below
// is verified 1-to-1 against complete instruction bodies and footer counts;
// unknown encodings fail closed instead of guessing operand widths.

export const CLIENT_OPCODE_PROFILES = Object.freeze({
  '2026-10-08': Object.freeze({
    id: '2026-10-08',
    push: 0x334,
    intOps: new Map([
      [0x5c3, 'iload'], [0x5f0, 'istore'], [0x6ba, 'sload'], [0x3e, 'sstore'], [0x4ed, 'jump'],
      [0x11d, 'ne'], [0x195, 'eq'], [0x76f, 'gt'], [0x7e, 'ge'], [0x379, 'lt'], [0x755, 'le'],
      [0x397, 'switch'], [0x87a, 'call'], [0x1d8, 'join'], [0x61c, 'player_varbit'],
    ]),
    byteOps: new Map([
      [0xce, 'struct_param'], [0xc8, 'item_param'], [0x77b, 'db_get'], [0x36a, 'db_count'],
      [0x1c5, 'db_table'], [0x54, 'strlen'], [0x300, 'item_name'], [0x5e3, 'item_members'],
      [0x36e, 'enum'], [0x3e4, 'return'], [0x611, 'add'], [0x4b8, 'subtract'], [0x80a, 'random'],
      [0x6c2, 'multiply'], [0x291, 'int_string'], [0x5ea, 'format_int'], [0x16f, 'item_unnote'],
      [0x3e8, 'db_find'], [0x5af, 'db_next'],
    ]),
  }),
  '2026-12-03': Object.freeze({
    id: '2026-12-03',
    push: 0x297,
    intOps: new Map([
      [0x3fe, 'iload'], [0x4d, 'istore'], [0x4b, 'sload'], [0x78d, 'sstore'], [0xa2, 'jump'],
      [0x7e7, 'ne'], [0x3a, 'eq'], [0x6a1, 'gt'], [0xa5, 'ge'], [0x475, 'lt'], [0x1d9, 'le'],
      [0xc9, 'switch'], [0x86c, 'call'], [0x6d7, 'join'], [0x55d, 'player_varbit'],
    ]),
    byteOps: new Map([
      [0x4e3, 'struct_param'], [0x5f7, 'item_param'], [0x83c, 'db_get'], [0x56f, 'db_count'],
      [0x881, 'db_table'], [0x62a, 'strlen'], [0x145, 'item_name'], [0x1cc, 'item_members'],
      [0x180, 'enum'], [0x11a, 'return'], [0x21a, 'add'], [0x57f, 'subtract'], [0x839, 'random'],
      [0x5bd, 'multiply'], [0x35a, 'int_string'], [0x710, 'format_int'], [0x666, 'item_unnote'],
      [0x76d, 'db_find'], [0x8d3, 'db_next'],
    ]),
  }),
});

export function resolveOpcodeProfile(profile = '2026-10-08') {
  if (profile && typeof profile === 'object' && profile.intOps && profile.byteOps) return profile;
  const resolved = CLIENT_OPCODE_PROFILES[profile];
  if (!resolved) throw new Error(`Unknown clientscript opcode profile: ${profile}`);
  return resolved;
}

export function decodeGuideScriptWithProfile(definition, profile = '2026-10-08') {
  const spec = resolveOpcodeProfile(profile);
  const b = Buffer.isBuffer(definition.opcodedata) ? definition.opcodedata
    : typeof definition.opcodedata === 'string' ? Buffer.from(definition.opcodedata, 'hex')
    : Buffer.from(definition.opcodedata);
  const ops = [];
  let at = 0;
  while (at < b.length) {
    if (at + 2 > b.length) throw new Error('Truncated guide opcode');
    const offset = at, opcode = b.readUInt16BE(at);
    at += 2;
    let name = spec.intOps.get(opcode) ?? spec.byteOps.get(opcode), arg;
    if (opcode === spec.push) {
      name = 'push';
      if (at >= b.length) throw new Error('Truncated guide immediate');
      const tag = b[at++];
      if (tag === 0) {
        if (at + 4 > b.length) throw new Error('Truncated guide immediate');
        arg = b.readInt32BE(at);
        at += 4;
      } else if (tag === 2) {
        const end = b.indexOf(0, at);
        if (end < 0) throw new Error('Unterminated guide string');
        arg = b.subarray(at, end).toString('latin1');
        at = end + 1;
      } else throw new Error(`Unsupported push type ${tag}`);
    } else if (spec.intOps.has(opcode)) {
      if (at + 4 > b.length) throw new Error('Truncated guide immediate');
      arg = b.readInt32BE(at);
      at += 4;
    } else if (spec.byteOps.has(opcode)) {
      if (at + 1 > b.length) throw new Error('Truncated guide immediate');
      arg = b[at++];
    } else throw new Error(`Unknown guide encoding 0x${opcode.toString(16)} at ${offset}`);
    ops.push({ offset, opcode, name, arg });
  }
  if (ops.length !== definition.instructioncount) {
    throw new Error(`Guide instruction count ${ops.length} != ${definition.instructioncount}`);
  }
  return { ...definition, opcodedata: b.toString('hex'), opcodeProfile: spec.id, ops };
}

/** Decode a single script using an explicit profile or by trying known profiles in order. */
export function decodeGuideScript(definition, { profile = 'auto' } = {}) {
  if (profile !== 'auto') return decodeGuideScriptWithProfile(definition, profile);
  const errors = [];
  for (const id of Object.keys(CLIENT_OPCODE_PROFILES)) {
    try { return decodeGuideScriptWithProfile(definition, id); }
    catch (error) { errors.push(`${id}: ${error.message}`); }
  }
  throw new Error(`Unknown guide encoding across profiles (${errors.join('; ')})`);
}

/** Detect the unique opcode profile that cleanly decodes every supplied anchor script. */
export function detectOpcodeProfile(anchorScripts, { profile = 'auto' } = {}) {
  if (profile !== 'auto') return resolveOpcodeProfile(profile);
  const entries = anchorScripts instanceof Map ? [...anchorScripts.entries()] : Object.entries(anchorScripts);
  const present = entries.filter(([, def]) => def != null);
  if (!present.length) throw new Error('At least one anchor script is required to detect opcode profile');
  const matching = [];
  const failures = [];
  for (const spec of Object.values(CLIENT_OPCODE_PROFILES)) {
    let ok = true, firstError = null;
    for (const [id, def] of present) {
      try { decodeGuideScriptWithProfile(def, spec); }
      catch (error) { ok = false; firstError = `script ${id}: ${error.message}`; break; }
    }
    if (ok) matching.push(spec);
    else failures.push(`${spec.id} (${firstError})`);
  }
  if (matching.length === 1) return matching[0];
  if (matching.length > 1) {
    throw new Error(`Ambiguous opcode profile: ${matching.map(s => s.id).join(', ')} all decoded anchor scripts`);
  }
  throw new Error(`No known opcode profile decoded anchor scripts: ${failures.join('; ')}`);
}

/** Align unchanged scripts (same count, length, and immediate bytes) between two builds
 *  to derive a verified 1-to-1 scrambled opcode profile for a newer client build. */
export function alignOpcodeProfile(oldScripts, newScripts, { baseProfile = '2026-10-08', newProfileId = 'aligned' } = {}) {
  const base = resolveOpcodeProfile(baseProfile);
  const observations = new Map(); // name -> Map(newOpcode -> count)
  let alignedScripts = 0;
  for (const [id, oldDef] of oldScripts) {
    const newDef = newScripts.get(id);
    if (!newDef || oldDef.instructioncount !== newDef.instructioncount) continue;
    const obuf = Buffer.isBuffer(oldDef.opcodedata) ? oldDef.opcodedata : Buffer.from(oldDef.opcodedata, 'hex');
    const nbuf = Buffer.isBuffer(newDef.opcodedata) ? newDef.opcodedata : Buffer.from(newDef.opcodedata, 'hex');
    if (obuf.length !== nbuf.length) continue;
    let decoded;
    try { decoded = decodeGuideScriptWithProfile(oldDef, base); }
    catch { continue; }
    let immMatch = true;
    const pairs = [];
    for (let i = 0; i < decoded.ops.length; i++) {
      const op = decoded.ops[i];
      const nextOff = i + 1 < decoded.ops.length ? decoded.ops[i + 1].offset : obuf.length;
      if (!obuf.subarray(op.offset + 2, nextOff).equals(nbuf.subarray(op.offset + 2, nextOff))) {
        immMatch = false;
        break;
      }
      pairs.push([op.name, nbuf.readUInt16BE(op.offset)]);
    }
    if (!immMatch) continue;
    alignedScripts++;
    for (const [name, newOp] of pairs) {
      if (!observations.has(name)) observations.set(name, new Map());
      const counts = observations.get(name);
      counts.set(newOp, (counts.get(newOp) ?? 0) + 1);
    }
  }
  const intNames = new Set(base.intOps.values()), byteNames = new Set(base.byteOps.values());
  const intOps = new Map(), byteOps = new Map();
  let push = null;
  const reverse = new Map(), missing = [], conflicts = [];
  for (const name of ['push', ...intNames, ...byteNames]) {
    const counts = observations.get(name);
    if (!counts || !counts.size) { missing.push(name); continue; }
    if (counts.size > 1) { conflicts.push({ name, opcodes: [...counts.keys()] }); continue; }
    const [newOp] = counts.keys();
    if (reverse.has(newOp)) { conflicts.push({ name, collisionWith: reverse.get(newOp), opcode: newOp }); continue; }
    reverse.set(newOp, name);
    if (name === 'push') push = newOp;
    else if (intNames.has(name)) intOps.set(newOp, name);
    else byteOps.set(newOp, name);
  }
  return {
    alignedScripts,
    complete: missing.length === 0 && conflicts.length === 0,
    missing,
    conflicts,
    profile: Object.freeze({ id: newProfileId, push, intOps, byteOps }),
  };
}
