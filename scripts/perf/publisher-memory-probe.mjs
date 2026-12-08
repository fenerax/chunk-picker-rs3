// File-backed diagnostic preload for publisher-memory-ceilings.mjs only. It
// attaches a numeric memory sample to the owned publisher's result message.
import { getHeapStatistics } from 'node:v8';

if (typeof process.send === 'function' && /prepared-collection-publisher-host\.mjs$/.test(process.argv[1] ?? '')) {
  const send = process.send.bind(process);
  process.send = (value, ...rest) => send(value?.kind === 'result' && value.result ? { ...value, result: { ...value.result, memorySample: {
    heapMiB: process.memoryUsage().heapUsed / 1048576,
    heapLimitMiB: getHeapStatistics().heap_size_limit / 1048576,
    peakRssMiB: process.resourceUsage().maxRSS / 1024,
  } } } : value, ...rest);
}
