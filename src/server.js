import { startChannelsCacheInvalidation } from './services/cacheService.js';
import { invalidateEpgLogosCache } from './services/logoResolver.js';
import { startMaintenanceQueue } from './services/maintenanceQueueService.js';
import './utils/logger.js';
import cluster from 'cluster';
import os from 'os';
import { spawnSync } from 'node:child_process';
import legacyFfmpegPath from 'ffmpeg-static';
import { createClient } from 'redis';
import dotenv from 'dotenv';

import app from './app.js';
import { startClusterRateLimits } from './middleware/security.js';
import db, { initDb, openLatencyDbConnection } from './database/db.js';
import epgDb, { initEpgDb } from './database/epgDb.js';
import { dropOrphanedStagingTables, resetAbandonedEpgImports, startEpgStageMaintenance } from './services/epgImportService.js';
import streamManager from './services/streamManager.js';
import { sweepConversions } from './controllers/liveCompatibilityController.js';
import { startSyncScheduler, startEpgScheduler, startCleanupScheduler, startGeoIpUpdater } from './services/schedulerService.js';
import { startWalMaintenance } from './services/walMaintenanceService.js';
import { resolveBudget } from './utils/env.js';
import { startSSDP } from './services/ssdpService.js';
import { createDefaultAdmin } from './services/authService.js';
import { FFMPEG_PATH, PORT } from './config/constants.js';

dotenv.config();

if (cluster.isPrimary) {
  const ffmpegCheck = spawnSync(FFMPEG_PATH, ['-version'], { stdio: 'ignore', timeout: 5000 });
  if (ffmpegCheck.error || ffmpegCheck.status !== 0) {
    // An older updater can start this release before provisioning system FFmpeg.
    const legacyCheck = !process.env.FFMPEG_BIN && legacyFfmpegPath &&
      spawnSync(legacyFfmpegPath, ['-version'], { stdio: 'ignore', timeout: 5000 });
    if (legacyCheck?.status === 0) {
      process.env.FFMPEG_BIN = legacyFfmpegPath;
      console.warn('Using the bundled FFmpeg fallback. Install system FFmpeg to receive package updates.');
    } else {
      console.error('FFmpeg is unavailable. Install it on PATH or set FFMPEG_BIN to an executable.');
    }
  }
}

// Initialize Stream Manager (Redis or SQLite)
let redisClient = null;

(async () => {
  if (process.env.REDIS_URL) {
      try {
        redisClient = createClient({ url: process.env.REDIS_URL });
        redisClient.on('error', (err) => console.error('Redis Client Error', err));
        await redisClient.connect();
      } catch (e) {
        console.error('Failed to connect to Redis, falling back to SQLite:', e);
        redisClient = null;
      }
  }

  if (cluster.isPrimary) {
    // Init DB and Run Migrations
    initDb(true);
    initEpgDb();

    // Staging tables an abandoned EPG import left behind. Having no workers here
    // does not mean no import is running: during an overlapping restart another
    // process may share DATA_DIR. Only tables older than EPG_STAGE_STALE_MS are
    // dropped, so a live import is never touched.
    const orphanedStages = dropOrphanedStagingTables(epgDb);
    if (orphanedStages > 0) console.info(`Removed ${orphanedStages} orphaned EPG staging table(s)`);

    // The same crash strands epg_sources.is_updating at 1, and the scheduler
    // selects on `is_updating = 0` — so without this the source silently drops
    // out of every update path for good.
    const revivedSources = resetAbandonedEpgImports(epgDb);
    if (revivedSources > 0) console.info(`Re-enabled ${revivedSources} EPG source(s) whose import had died`);

    // Keep synchronous WAL checkpoint work off the workers that serve streams.
    startWalMaintenance();

    // Imports run in a worker and the stale threshold is hours, so a worker
    // killed mid-import is restarted long before the next cold start could
    // reclaim anything. Sweeping only at startup meant, in practice, never.
    startEpgStageMaintenance(epgDb);
  }

  // Heartbeats use a separate SQLite connection with a short lock wait to
  // limit event-loop stalls while this worker pumps streams.
  streamManager.init(db, redisClient, redisClient ? null : openLatencyDbConnection());
  await streamManager.redisControlReady;

  startChannelsCacheInvalidation(invalidateEpgLogosCache);

  if (cluster.isPrimary) {
    process.env.IPTV_STREAM_INSTANCE_ID = streamManager.instanceId;
    const sweep = pid => sweepConversions(pid).catch(() => console.warn('Live compatibility cleanup failed'));
    await sweep();
    setInterval(sweep, 15000).unref();
    // Create default admin
    await createDefaultAdmin();

    // Personal ChatGPT runtimes: remove directories left behind by deleted
    // accounts, connections or interrupted sign-ins before workers start.
    try {
      const {resetInterruptedRuntimes, sweepOrphans} = await import('./services/ai/codex/credentials.js');
      const {clearAbandonedTeardowns} = await import('./services/ai/connections.js');
      // Stop orphaned runtimes before recovering removals and ordinary teardown
      // counts. Pending removals with remaining credentials stay blocked until
      // retried; the sweep cleans directories whose records are already gone.
      await resetInterruptedRuntimes();
      clearAbandonedTeardowns();
      sweepOrphans();
    } catch { /* An unavailable optional runtime never blocks startup. */ }

    // Workers share SQLite's single writer lock. Allow an explicit worker count
    // when the runtime's parallelism estimate exceeds the deployment's budget.
    const numCPUs = resolveBudget(process.env.CLUSTER_WORKERS, os.availableParallelism(), 1, 64, 'CLUSTER_WORKERS');
    console.info(`Primary ${process.pid} is running ${numCPUs} worker(s)`);

    let schedulerPid = null;
    let shuttingDown = false;

    startClusterRateLimits();
    cluster.on('fork', worker => {
      worker.on('error', error => console.error('Worker IPC error:', error.message));
    });
    for (let i = 0; i < numCPUs; i++) {
      const env = (i === 0) ? { IS_SCHEDULER: 'true' } : {};
      const worker = cluster.fork(env);
      if (i === 0) schedulerPid = worker.process.pid;
    }

    cluster.on('exit', async (worker, _code, _signal) => {
      // Not "restarting" during a stop: the guard below does not replace it, and
      // a dozen console.error lines saying otherwise make an orderly shutdown
      // read as a crash cascade in the one log an operator checks afterwards.
      if (shuttingDown) console.info(`Worker ${worker.process.pid} stopped`);
      else console.error(`Worker ${worker.process.pid} died. Restarting...`);

      // Cleanup streams for this worker
      try {
        await streamManager.cleanupWorkerStreams(worker.process.pid);
        await sweep(worker.process.pid);
      } catch(e) { console.error('Cleanup error:', e); }

      // A dead worker keeps neither a runtime lease nor a hydrated credential.
      // The primary survives a worker restart, so this cannot wait for the next
      // full startup sweep.
      try {
        const {releaseWorkerRuntimes} = await import('./services/ai/codex/credentials.js');
        await releaseWorkerRuntimes(worker.process.pid);
      } catch(e) { console.error('AI runtime cleanup error:', e.message); }

      // A worker that exited because the container is stopping is not replaced.
      if (shuttingDown) return;

      const isScheduler = (worker.process.pid === schedulerPid);
      const env = isScheduler ? { IS_SCHEDULER: 'true' } : {};

      const newWorker = cluster.fork(env);
      if (isScheduler) schedulerPid = newWorker.process.pid;
    });

    // In a container the primary is PID 1 and receives the stop signal, while the
    // runtimes and their cleanup live in the workers. Terminating right away
    // would kill them before they reap their Codex children and remove the
    // credential files those children hydrated, so the signal is forwarded, the
    // workers are drained, and only then does the primary exit.
    const drainWorkers = async (signal) => {
      shuttingDown = true;
      for (const worker of Object.values(cluster.workers)) {
        try { worker?.process?.kill(signal); } catch { /* already gone */ }
      }
      const deadline = Date.now() + 8000;
      while (Object.values(cluster.workers).some(Boolean) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      try {
        const {resetInterruptedRuntimes, sweepOrphans} = await import('./services/ai/codex/credentials.js');
        await resetInterruptedRuntimes();
        sweepOrphans();
      } catch { /* An unavailable optional runtime never blocks shutdown. */ }
    };
    for (const signal of ['SIGINT', 'SIGTERM']) {
      const handler = async () => {
        try { await drainWorkers(signal); } catch { /* shutdown proceeds regardless */ }
        process.removeListener(signal, handler);
        process.kill(process.pid, signal);
      };
      process.on(signal, handler);
    }

    // Forward requests and acknowledgements; accounting stays owned until termination.
    const forwardTermination = message => {
      if (!message || !['terminate_stream', 'stream_terminated'].includes(message.type) || !message.targetPid) return;
      if (message.targetPid === process.pid && message.type === 'stream_terminated') {
        streamManager.handleTerminationReply(message);
        return;
      }
      const targetWorker = Object.values(cluster.workers).find(w => w && w.process && w.process.pid === message.targetPid);
      if (!targetWorker) return;
      targetWorker.send(message);
    };
    streamManager.forwardTermination = forwardTermination;
    cluster.on('message', (_worker, message) => forwardTermination(message));
  } else {
    // Worker Process

    process.on('message', async (message) => {
      if (message?.type === 'stream_terminated') {
        streamManager.handleTerminationReply(message);
        return;
      }
      if (!message || message.type !== 'terminate_stream' || !message.streamId) return;
      try {
        const success = await streamManager.remove(message.streamId, { localOnly: true });
        if (message.requestId && typeof process.send === 'function') process.send({
          type: 'stream_terminated', requestId: message.requestId, targetPid: message.replyPid, success
        });
      } catch (e) {
        console.error('Failed to terminate forwarded stream:', e.message);
      }
    });

    // Resolve the optional Codex isolation backend once per worker, in the
    // background. Until it resolves, the adapter reads as unavailable.
    import('./services/ai/codex/readiness.js')
      .then(module => module.refreshCodexReadiness())
      .catch(() => null);

    // Start Schedulers if flagged
    if (process.env.IS_SCHEDULER === 'true') {
      startMaintenanceQueue();
      startSyncScheduler();
      startEpgScheduler();
      startCleanupScheduler();
      startSSDP();
      startGeoIpUpdater();
    }

    app.listen(PORT, () => {
      console.info(`IPTV-Manager: http://localhost:${PORT} (Worker ${process.pid})`);
    });
  }
})();
