import type { Logger } from '@nestjs/common';
import type { Worker } from 'bullmq';

/**
 * BullMQ errors must never take the process down.
 *
 * Every worker here is a plain EventEmitter. When Redis refuses writes — MISCONF
 * "unable to persist to disk", ECONNREFUSED, LOADING, a full disk — BullMQ emits
 * 'error'. An EventEmitter 'error' with no listener makes Node throw "Unhandled
 * 'error' event", and the API exits. That is exactly how a full disk on the VPS
 * became a 503 on the whole site: background sweeps (agent-followup,
 * approval-sweep, task-sweep, correction-analysis) crashed the API over a
 * condition it could have retried through.
 *
 * Register this before worker.run() so a transient Redis failure logs and keeps
 * retrying while HTTP traffic continues to be served.
 */
export function guardWorker(worker: Worker, logger: Logger): void {
  const name = worker?.name ?? 'worker';

  worker.on('error', (err: Error) => {
    logger.error(`[queue:${name}] ${err?.name ?? 'Error'}: ${err?.message ?? String(err)} — worker will retry`);
  });

  // The delayed/blocking connection is a separate ioredis client. Without its own
  // error listener a reconnecting socket surfaces as an uncaught throw too.
  const blockingClient = (
    worker as unknown as {
      blockingConnection?: { client?: { on?: (event: string, handler: (err: Error) => void) => void } };
    }
  ).blockingConnection?.client;
  blockingClient?.on?.('error', (err: Error) => {
    logger.warn(`[queue:${name}] blocking connection: ${err?.message ?? String(err)}`);
  });
}
