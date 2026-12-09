import { getAdapter } from "./clients/db";
import { Logger } from "./config/logger";
import { CrawlerRunsRepository } from "./repository/crawler-runs-repository";
import {
  enqueueStaleCarrosForVerification,
  processVerificationQueueBatch,
  resolveVerificationBatchSize,
  resolveVerificationPollIntervalMs,
  resolveVerificationScanIntervalMs,
  resolveVerificationStaleDays,
} from "./services/verification-queue";

interface WorkerCliOptions {
  daemon: boolean;
  once: boolean;
  drain: boolean;
  enqueueOnly: boolean;
  limit: number | null;
  staleDays: number | null;
}

function parsePositiveIntArg(argv: string[], prefix: string): number | null {
  const arg = argv.find((a) => a.startsWith(prefix));
  if (!arg) return null;
  const parsed = parseInt(arg.slice(prefix.length) || "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function parseArgs(argv: string[]): WorkerCliOptions {
  const daemon = argv.includes("--daemon");
  const drain = argv.includes("--drain");
  const enqueueOnly = argv.includes("--enqueue-only");
  const once = argv.includes("--once") || (!daemon && !drain && !enqueueOnly);
  const limit = parsePositiveIntArg(argv, "--limit=");
  const staleDays = parsePositiveIntArg(argv, "--stale-days=");
  return { daemon, once, drain, enqueueOnly, limit, staleDays };
}

function hasPocketBaseCredentials(): boolean {
  const dbType = (process.env.DB_TYPE ?? "pocketbase").toLowerCase();
  if (dbType !== "pocketbase") return true;
  return Boolean(
    process.env.POCKETBASE_TOKEN?.trim() ||
      (process.env.POCKETBASE_EMAIL?.trim() &&
        process.env.POCKETBASE_PASSWORD?.trim()),
  );
}

async function interruptibleSleep(
  ms: number,
  isShuttingDown: () => boolean,
): Promise<void> {
  const stepMs = 1000;
  let remaining = ms;
  while (remaining > 0 && !isShuttingDown()) {
    const slice = Math.min(remaining, stepMs);
    await new Promise((r) => setTimeout(r, slice));
    remaining -= slice;
  }
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const staleDays = opts.staleDays ?? resolveVerificationStaleDays();
  const batchSize = opts.limit ?? resolveVerificationBatchSize();

  if (!opts.daemon) {
    await getAdapter().ensureSchema();
    await CrawlerRunsRepository.init();

    const enqueued = await enqueueStaleCarrosForVerification({
      staleDays,
      limit: opts.limit ?? 500,
    });
    Logger.info(enqueued, "Stale ads verification enqueue scan completed");

    if (opts.enqueueOnly) {
      await CrawlerRunsRepository.flushLogs();
      return;
    }

    if (opts.once) {
      const res = await processVerificationQueueBatch({ batchSize });
      Logger.info(res, "Verification queue single batch completed");
      await CrawlerRunsRepository.flushLogs();
      return;
    }

    if (opts.drain) {
      let batchNum = 0;
      while (true) {
        batchNum++;
        const res = await processVerificationQueueBatch({ batchSize });
        Logger.info({ batchNum, ...res }, "Verification queue drain batch finished");
        if (res.claimed === 0) break;
        await new Promise((r) => setTimeout(r, 2000));
      }
      await CrawlerRunsRepository.flushLogs();
      return;
    }
  }

  let shuttingDown = false;
  const handleSignal = (sig: string) => {
    shuttingDown = true;
    Logger.info({ signal: sig }, "Verification worker shutting down after current batch...");
  };
  process.on("SIGINT", () => handleSignal("SIGINT"));
  process.on("SIGTERM", () => handleSignal("SIGTERM"));

  const pollIntervalMs = resolveVerificationPollIntervalMs();
  const scanIntervalMs = resolveVerificationScanIntervalMs();
  let schemaReady = false;
  let lastScanAt = 0;

  Logger.info(
    {
      staleDays,
      batchSize,
      pollSeconds: Math.round(pollIntervalMs / 1000),
      scanMinutes: Math.round(scanIntervalMs / 60_000),
    },
    "Background verification worker daemon started",
  );

  while (!shuttingDown) {
    if (!hasPocketBaseCredentials()) {
      Logger.warn(
        "Verification worker waiting: configure POCKETBASE_EMAIL/POCKETBASE_PASSWORD or POCKETBASE_TOKEN",
      );
      await interruptibleSleep(30_000, () => shuttingDown);
      continue;
    }

    try {
      if (!schemaReady) {
        await getAdapter().ensureSchema();
        await CrawlerRunsRepository.init();
        schemaReady = true;
      }

      const nowMs = Date.now();
      if (lastScanAt === 0 || nowMs - lastScanAt >= scanIntervalMs) {
        const enq = await enqueueStaleCarrosForVerification({
          staleDays,
          limit: 500,
        });
        lastScanAt = nowMs;
        if (enq.created > 0 || enq.requeued > 0) {
          Logger.info(enq, "Verification worker enqueued stale ads");
        }
      }

      const batchRes = await processVerificationQueueBatch({ batchSize });
      if (batchRes.claimed > 0 || batchRes.reclaimed > 0) {
        Logger.info(batchRes, "Verification worker processed queue batch");
      }
      await CrawlerRunsRepository.flushLogs();

      if (shuttingDown) break;
      const sleepMs = batchRes.claimed >= batchSize ? 10_000 : pollIntervalMs;
      await interruptibleSleep(sleepMs, () => shuttingDown);
    } catch (err) {
      Logger.error(
        { err: err instanceof Error ? err.message : String(err) },
        "Verification worker iteration failed",
      );
      await CrawlerRunsRepository.flushLogs().catch(() => undefined);
      await interruptibleSleep(30_000, () => shuttingDown);
    }
  }

  await CrawlerRunsRepository.flushLogs().catch(() => undefined);
  Logger.info("Verification worker exited cleanly");
}

main();
