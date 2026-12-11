import { getAdapter } from "./clients/db";
import { Logger } from "./config/logger";
import { CrawlerRunsRepository } from "./repository/crawler-runs-repository";
import {
  createAdaptiveThrottleState,
  enqueueStaleCarrosForVerification,
  enqueueUnseenCarrosForPriceResync,
  evaluateBatchThrottle,
  processVerificationQueueBatch,
  resolveEffectiveVerificationProfile,
  resolveVerificationBacklogSleepMs,
  resolveVerificationPollIntervalMs,
  resolveVerificationScanIntervalMs,
  resolveVerificationScanLimit,
  resolveVerificationStaleDays,
  VerificationBrowserSession,
} from "./services/verification-queue";

interface WorkerCliOptions {
  daemon: boolean;
  once: boolean;
  drain: boolean;
  enqueueOnly: boolean;
  resyncPrices: boolean;
  limit: number | null;
  staleDays: number | null;
  seenDays: number | null;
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
  const resyncPrices = argv.includes("--resync-prices");
  const once =
    argv.includes("--once") ||
    (!daemon && !drain && !enqueueOnly && !resyncPrices);
  const limit = parsePositiveIntArg(argv, "--limit=");
  const staleDays = parsePositiveIntArg(argv, "--stale-days=");
  const seenDays = parsePositiveIntArg(argv, "--seen-days=");
  return {
    daemon,
    once,
    drain,
    enqueueOnly,
    resyncPrices,
    limit,
    staleDays,
    seenDays,
  };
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
  const scanLimit = resolveVerificationScanLimit();

  if (!opts.daemon) {
    await getAdapter().ensureSchema();
    await CrawlerRunsRepository.init();

    if (opts.resyncPrices) {
      const resynced = await enqueueUnseenCarrosForPriceResync({
        seenDays: opts.seenDays ?? staleDays,
        limit: opts.limit ?? 15_000,
      });
      Logger.info(
        { seenDays: opts.seenDays ?? staleDays, ...resynced },
        "Unseen ads verification price-resync enqueue scan completed",
      );
      if (!opts.once && !opts.drain && !opts.enqueueOnly) {
        await CrawlerRunsRepository.flushLogs();
        return;
      }
    }

    const enqueued = await enqueueStaleCarrosForVerification({
      staleDays,
      limit: opts.limit ?? scanLimit,
    });
    Logger.info(enqueued, "Stale ads verification enqueue scan completed");

    if (opts.enqueueOnly) {
      await CrawlerRunsRepository.flushLogs();
      return;
    }

    const profile = resolveEffectiveVerificationProfile({
      batchSizeOverride: opts.limit,
    });

    if (opts.once) {
      const res = await processVerificationQueueBatch({
        batchSize: profile.batchSize,
        concurrency: profile.concurrency,
        navDelayMs: profile.navDelayMs,
      });
      Logger.info(
        { mode: profile.mode, concurrency: profile.concurrency, ...res },
        "Verification queue single batch completed",
      );
      await CrawlerRunsRepository.flushLogs();
      return;
    }

    if (opts.drain) {
      const session = new VerificationBrowserSession();
      let batchNum = 0;
      try {
        while (true) {
          batchNum++;
          const drainProfile = resolveEffectiveVerificationProfile({
            batchSizeOverride: opts.limit,
          });
          const res = await processVerificationQueueBatch({
            batchSize: drainProfile.batchSize,
            concurrency: drainProfile.concurrency,
            navDelayMs: drainProfile.navDelayMs,
            browserSession: session,
          });
          Logger.info(
            {
              batchNum,
              mode: drainProfile.mode,
              concurrency: drainProfile.concurrency,
              ...res,
            },
            "Verification queue drain batch finished",
          );
          if (res.claimed === 0) {
            const refill = await enqueueStaleCarrosForVerification({
              staleDays,
              limit: scanLimit,
            });
            if (refill.created + refill.requeued === 0) break;
            Logger.info(refill, "Verification queue drain refilled");
          }
          await new Promise((r) => setTimeout(r, 1000));
        }
      } finally {
        await session.close();
      }
      await CrawlerRunsRepository.flushLogs();
      return;
    }
  }

  let shuttingDown = false;
  const handleSignal = (sig: string) => {
    shuttingDown = true;
    Logger.info(
      { signal: sig },
      "Verification worker shutting down after current batch...",
    );
  };
  process.on("SIGINT", () => handleSignal("SIGINT"));
  process.on("SIGTERM", () => handleSignal("SIGTERM"));

  const pollIntervalMs = resolveVerificationPollIntervalMs();
  const scanIntervalMs = resolveVerificationScanIntervalMs();
  const backlogSleepMs = resolveVerificationBacklogSleepMs();
  const browserSession = new VerificationBrowserSession();
  let throttleState = createAdaptiveThrottleState();
  let schemaReady = false;
  let lastScanAt = 0;
  let lastScanHadItems = false;
  let lastMode: "day" | "night" | null = null;

  Logger.info(
    {
      staleDays,
      scanLimit,
      pollSeconds: Math.round(pollIntervalMs / 1000),
      scanMinutes: Math.round(scanIntervalMs / 60_000),
      backlogSleepMs,
    },
    "Background verification worker daemon started",
  );

  try {
    while (!shuttingDown) {
      if (!hasPocketBaseCredentials()) {
        await browserSession.close();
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

        const profile = resolveEffectiveVerificationProfile({
          now: new Date(),
          throttle: throttleState,
          batchSizeOverride: opts.limit,
        });

        if (profile.cooldownMs > 0) {
          await browserSession.close();
          Logger.warn(
            {
              cooldownSeconds: Math.round(profile.cooldownMs / 1000),
              throttleLevel: profile.throttleLevel,
            },
            "Verification worker cooling down after anti-bot throttle",
          );
          await interruptibleSleep(profile.cooldownMs, () => shuttingDown);
          continue;
        }

        if (lastMode !== profile.mode) {
          Logger.info(
            {
              mode: profile.mode,
              batchSize: profile.batchSize,
              concurrency: profile.concurrency,
              navDelayMs: profile.navDelayMs,
              throttleLevel: profile.throttleLevel,
            },
            "Verification worker active runtime profile",
          );
          lastMode = profile.mode;
        }

        const nowMs = Date.now();
        if (lastScanAt === 0 || nowMs - lastScanAt >= scanIntervalMs) {
          const enq = await enqueueStaleCarrosForVerification({
            staleDays,
            limit: scanLimit,
          });
          lastScanAt = Date.now();
          lastScanHadItems = enq.created + enq.requeued > 0;
          if (lastScanHadItems) {
            Logger.info(enq, "Verification worker enqueued stale ads");
          }
        }

        const batchRes = await processVerificationQueueBatch({
          batchSize: profile.batchSize,
          concurrency: profile.concurrency,
          navDelayMs: profile.navDelayMs,
          browserSession,
        });

        const evalRes = evaluateBatchThrottle(throttleState, batchRes);
        throttleState = evalRes.nextState;

        if (evalRes.tripped) {
          await browserSession.close();
          Logger.warn(
            {
              throttleLevel: throttleState.throttleLevel,
              cooldownSeconds: Math.round(evalRes.cooldownMs / 1000),
              unknownRatio: Math.round(evalRes.unknownRatio * 100) / 100,
              retried: batchRes.retried,
              needsReview: batchRes.needsReview,
            },
            "Verification worker tripped anti-bot circuit breaker; slowing down",
          );
        } else if (evalRes.recovered) {
          Logger.info(
            { throttleLevel: throttleState.throttleLevel },
            "Verification worker recovered throttle level after clean batches",
          );
        }

        if (batchRes.claimed > 0 || batchRes.reclaimed > 0) {
          Logger.info(
            {
              mode: profile.mode,
              concurrency: profile.concurrency,
              throttleLevel: throttleState.throttleLevel,
              ...batchRes,
            },
            "Verification worker processed queue batch",
          );
        }
        await CrawlerRunsRepository.flushLogs();

        if (shuttingDown) break;

        if (batchRes.claimed < profile.batchSize) {
          if (
            Date.now() - lastScanAt >= 60_000 ||
            (batchRes.claimed === 0 && lastScanHadItems)
          ) {
            const refill = await enqueueStaleCarrosForVerification({
              staleDays,
              limit: scanLimit,
            });
            lastScanAt = Date.now();
            lastScanHadItems = refill.created + refill.requeued > 0;
            if (lastScanHadItems) {
              Logger.info(
                refill,
                "Verification worker refilled queue immediately",
              );
              await interruptibleSleep(
                evalRes.cooldownMs > 0 ? evalRes.cooldownMs : backlogSleepMs,
                () => shuttingDown,
              );
              continue;
            }
          }

          await browserSession.close();
          await interruptibleSleep(
            evalRes.cooldownMs > 0 ? evalRes.cooldownMs : pollIntervalMs,
            () => shuttingDown,
          );
        } else {
          await interruptibleSleep(
            evalRes.cooldownMs > 0 ? evalRes.cooldownMs : backlogSleepMs,
            () => shuttingDown,
          );
        }
      } catch (err) {
        await browserSession.close();
        Logger.error(
          { err: err instanceof Error ? err.message : String(err) },
          "Verification worker iteration failed",
        );
        await CrawlerRunsRepository.flushLogs().catch(() => undefined);
        await interruptibleSleep(30_000, () => shuttingDown);
      }
    }
  } finally {
    await browserSession.close();
    await CrawlerRunsRepository.flushLogs().catch(() => undefined);
    Logger.info("Verification worker exited cleanly");
  }
}

main();
