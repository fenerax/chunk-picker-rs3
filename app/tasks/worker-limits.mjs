import { getHeapStatistics } from 'node:v8';

// Shared by every calculator lane, the process relay and both import stages.
// Measurement, headroom and the distinction between V8 heap and RSS are in
// docs/operator-guide.md. Keep the relay's CLI ceiling equal to the isolate's:
// V8 process flags override Worker.resourceLimits, even with execArgv: [].
export const WORKER_OLD_GENERATION_MB = 2048;
export const TASK_WORKER_RESOURCE_LIMITS = Object.freeze({ maxOldGenerationSizeMb: WORKER_OLD_GENERATION_MB, maxYoungGenerationSizeMb: 32 });
export const IMPORT_WORKER_RESOURCE_LIMITS = TASK_WORKER_RESOURCE_LIMITS;
export const PUBLISHER_WORKER_RESOURCE_LIMITS = Object.freeze({ maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16 });
// The collection publisher is an owned process. Later V8 flags win, including
// over NODE_OPTIONS, so a server started with a larger --max-old-space-size
// cannot widen it. Node's young setting spans two semispaces.
export const PUBLISHER_PROCESS_HEAP_FLAGS = Object.freeze([
  `--max-old-space-size=${PUBLISHER_WORKER_RESOURCE_LIMITS.maxOldGenerationSizeMb}`,
  `--max-semi-space-size=${PUBLISHER_WORKER_RESOURCE_LIMITS.maxYoungGenerationSizeMb / 2}`]);
export const CALCULATOR_PROCESS_RSS_BYTES = 3 * 1024 ** 3;
export const workerMemoryError = () => Object.assign(new Error('Task calculator exceeded its memory ceiling. Retry shortly; saves remain available.'), { code: 'ERR_WORKER_OUT_OF_MEMORY' });

// Node's young-generation setting spans two semispaces; V8's heap_size_limit
// includes three (old + 1.5 * the young setting).
export const workerHeapLimitBytes = limits => (limits.maxOldGenerationSizeMb + 1.5 * limits.maxYoungGenerationSizeMb) * 1048576;
export const withinWorkerHeapLimit = (limits = TASK_WORKER_RESOURCE_LIMITS) => getHeapStatistics().heap_size_limit <= workerHeapLimitBytes(limits);

// An inherited --max-old-space-size (including NODE_OPTIONS) can silently
// override resourceLimits. Refuse that configuration instead of running an
// unbounded isolate. The refusal keeps the established memory code for existing
// callers; reason 'heap-policy' marks a startup configuration refusal, which is
// never an allocation that reached the ceiling.
export function assertWorkerHeapLimit(limits = TASK_WORKER_RESOURCE_LIMITS) {
  if (!withinWorkerHeapLimit(limits)) {
    throw Object.assign(workerMemoryError(), { reason: 'heap-policy', heapSizeLimit: getHeapStatistics().heap_size_limit });
  }
}
