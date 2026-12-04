// Isolate-only diagnostic timings. Collect no state/result contents.
export function instrumentProjection(source) {
  const replace = (from, to) => {
    if (source.split(from).length !== 2) throw Error('ProjectionProfileAnchorError');
    source = source.replace(from, to);
  };
  replace('    let disconnectedDetail;', "    const __fp = globalThis[Symbol.for('rs3.final.projection')].start();\n    let disconnectedDetail;");
  replace('    const rows = (proofSubject ? [proofSubject] : compiled).map(task => {', "    const rows = (proofSubject ? [proofSubject] : compiled).map(task => {\n      __fp.mark('checksMs');");
  for (const [anchor,phase] of [
    ['\n      const taskSources = projectTaskSources(task);','sourcesMs'], ['      let sourcePolicyRejections;','sourcePoliciesMs'],
    ['      const filters = [];\n      const own = obligation(task);','obligationsMs'], ['      let partnerTraining, partnerSupplies, partnerItemNeeds;','partnersMs'],
    ['      let explanation = blockers.length', 'rowMs'], ['      if (sourcePolicyRejections) {','rewardsAndEvidenceMs'],
    ["      Object.defineProperty(row, 'processingPrimary', { value: procPrimary });\n      return row;\n    });",'primaryMs'],
    ['    const equipment = [];','equipmentAndStorageMs'], ['    const diagnostics = [...compileDiagnostics,','processingAndSerializationMs'],
    ['    if (!fastPlay) addUnknownDropWarnings(rows,','unknownDropsMs'],
  ]) {
    const leading = anchor.startsWith('\n') ? '\n' : '', body = anchor.slice(leading.length);
    replace(anchor, `${leading}${body.startsWith('      ') ? '      ' : '    '}__fp.mark('${phase}');\n${body}`);
  }
  replace('    if (proofSubject) return { howProof:', "    if (proofSubject) { __fp.finish(); return { howProof:");
  replace('proof.finish(howRequest.taskId, { tasks: rows }, howRequest.context) };', 'proof.finish(howRequest.taskId, { tasks: rows }, howRequest.context) }; }');
  // Close the same final-pass window without depending on which declarations
  // follow evaluatePass (dependency bases now precede computeEligibility).
  const end = '      processingRawAccessEvaluations: { value: replay.rawAccessEvaluations } });';
  replace(end, `${end}\n    __fp.finish();`);
  return source;
}
export function createProjectionRecorder(now = () => Number(process.hrtime.bigint()) / 1000) {
  let records = [];
  return {
    start() {
      const row = { start: now(), builders: {} }; let start = row.start, phase = 'setupMs';
      const mark = next => { const end = now(); if(phase) row.builders[phase] = (row.builders[phase] ?? 0) + (end-start)/1000; phase=next;start=end; };
      return { mark, finish() { mark(null); row.end=now(); if(records.length<64) records.push(row); } };
    },
    drain() { const out=records; records=[];return out; },
  };
}
