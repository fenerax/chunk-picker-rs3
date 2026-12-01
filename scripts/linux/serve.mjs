import { openApplication, operatorSettings, readRelease, assertOperatorService } from './runtime.mjs';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { noLinks } from './files.mjs';

try {
  const settings = await operatorSettings();
  const release = await readRelease(settings.current, settings.dataDir);
  assertOperatorService(settings, release);
  for (const file of [path.join(settings.dataDir, 'state.json'), ...(!settings.multiPicker ? [path.join(settings.dataDir, 'access-token')] : []), settings.dataDir + '.dataset.json']) {
    await noLinks(file);
    if (!(await readFile(file)).length) throw new Error('Existing complete bound store required.');
  }
  let app, stopping = false;
  const stop = async () => { stopping = true; if (app) await app.close(); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  if (settings.liveSwap && process.env.RS3_DIRECT_SERVE !== '1') {
    const { createLiveSwapSupervisor, supportsLiveSwapCore } = await import('./live-swap-supervisor.mjs');
    if (await supportsLiveSwapCore(release)) {
      const minFreeBytes = typeof settings.liveSwap === 'object' && Number.isSafeInteger(settings.liveSwap.minFreeBytes) ? settings.liveSwap.minFreeBytes : undefined;
      app = await createLiveSwapSupervisor({ settings, initialRelease: release, ...(minFreeBytes ? { minFreeBytes } : {}) });
      if (stopping) await app.close();
      else process.stdout.write('Picker ready.\n');
    } else {
      app = await openApplication(release.config, settings.dataDir);
      if (stopping) await app.close();
      else { await app.ready; process.stdout.write('Picker ready.\n'); }
    }
  } else {
    app = await openApplication(release.config, settings.dataDir);
    if (stopping) await app.close();
    else { await app.ready; process.stdout.write('Picker ready.\n'); }
  }
} catch { process.stderr.write('Picker startup refused.\n'); process.exitCode = 1; }
