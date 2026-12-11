import puppeteer from "puppeteer-extra";
import StealthPlugin from "puppeteer-extra-plugin-stealth";
import { getAdapter } from "./clients/db";
import type { AvailabilityReportRow, CarroRow } from "./clients/db-adapter";
import { Logger } from "./config/logger";
import { init_conf, user_agent } from "./config/puppeteer_conf";
import { resolveScraperForListing } from "./pages";
import type { ExtractedCarListing } from "./pages/base-scraper";
import { CarrosRepository } from "./repository/carros-repository";
import { CrawlerRunsRepository } from "./repository/crawler-runs-repository";
import { inferPortalName } from "./services/alert-matcher";
import { backfillUnmatchedCarros, rematchAllCarrosFipe } from "./services/fipe-enricher";
import {
  checkListingUrlAvailabilityDetailed,
  checkListingUrlWithPuppeteerPage,
  type ListingAvailabilityResult,
} from "./services/listing-availability";
import {
  computeStaleDays,
  enqueueStaleCarrosForVerification,
  processVerificationQueueBatch,
  resolveVerificationBatchSize,
  resolveVerificationMaxAttempts,
  resolveVerificationStaleDays,
} from "./services/verification-queue";

puppeteer.use(StealthPlugin());

interface CliOptions {
  pageStartOverride: number | null;
  maxPagesOverride: number | null;
  shouldDelete: boolean;
  cleanOlx: boolean;
  seedOnly: boolean;
  backfillFipe: boolean;
  rematchFipe: boolean;
  backfillHistory: boolean;
  verifyStale: boolean;
  verifyReports: boolean;
  verifyQueue: boolean;
  sampleLimit: number | null;
  allSites: boolean;
  siteFilter: string | null;
  daemon: boolean;
}

function parsePositiveIntArg(argv: string[], prefix: string): number | null {
  const arg = argv.find((a) => a.startsWith(prefix));
  if (!arg) return null;
  const parsed = parseInt(arg.slice(prefix.length) || "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function parseCliArgs(argv: string[]): CliOptions {
  const pageStartOverride = parsePositiveIntArg(argv, "--page-start=");
  const maxPagesOverride = parsePositiveIntArg(argv, "--max-pages=");
  const sampleLimit =
    parsePositiveIntArg(argv, "--sample=") ??
    parsePositiveIntArg(argv, "--limit=");

  const deleteArg = argv.find((arg) => arg.startsWith("--delete="));
  const shouldDelete = deleteArg ? deleteArg.split("=")[1] === "true" : false;
  const cleanOlx = argv.includes("--clean-olx");
  const seedOnly = argv.includes("--seed-only");
  const backfillFipe = argv.includes("--backfill-fipe");
  const rematchFipe = argv.includes("--rematch-fipe");
  const backfillHistory = argv.includes("--backfill-history");
  const verifyStale = argv.includes("--verify-stale");
  const verifyReports = argv.includes("--verify-reports");
  const verifyQueue = argv.includes("--verify-queue");
  const allSites = argv.includes("--all-sites");
  const daemon = argv.includes("--daemon");
  const siteArg = argv.find((arg) => arg.startsWith("--site="));
  const siteFilter = siteArg ? siteArg.slice("--site=".length).trim() : null;

  return {
    pageStartOverride,
    maxPagesOverride,
    shouldDelete,
    cleanOlx,
    seedOnly,
    backfillFipe,
    rematchFipe,
    backfillHistory,
    verifyStale,
    verifyReports,
    verifyQueue,
    sampleLimit,
    allSites,
    siteFilter,
    daemon,
  };
}

function resolveTtlExpireHours(): number {
  const raw = parseFloat(process.env.STALE_AD_TTL_HOURS ?? "96");
  return Number.isFinite(raw) && raw >= 12 ? raw : 96;
}

function resolveHardTtlHours(): number {
  const raw = parseFloat(process.env.STALE_HARD_TTL_HOURS ?? "168");
  return Number.isFinite(raw) && raw >= 24 ? raw : 168;
}

function resolveStaleVerifyLimit(): number {
  const raw = parseInt(process.env.STALE_VERIFY_LIMIT ?? "250", 10);
  if (!Number.isFinite(raw)) return 250;
  return Math.max(10, Math.min(1000, raw));
}

function resolveStalePuppeteerLimit(): number {
  const raw = parseInt(process.env.STALE_PUPPETEER_LIMIT ?? "25", 10);
  if (!Number.isFinite(raw)) return 25;
  return Math.max(0, Math.min(100, raw));
}

function resolveReportThreshold(): number {
  const raw = parseInt(process.env.UNAVAILABLE_REPORT_THRESHOLD ?? "2", 10);
  return Number.isFinite(raw) && raw >= 1 ? raw : 2;
}

function resolveReportPollMs(): number {
  const raw = parseFloat(process.env.REPORT_POLL_INTERVAL_MINUTES ?? "15");
  const mins = Number.isFinite(raw) && raw >= 1 ? raw : 15;
  return Math.round(mins * 60_000);
}

async function verifyUnknownUrlsWithPuppeteer(
  refs: string[],
  maxChecks: number,
): Promise<Map<string, ListingAvailabilityResult>> {
  const results = new Map<string, ListingAvailabilityResult>();
  const targets = refs.slice(0, maxChecks);
  if (targets.length === 0) return results;

  const browser = await puppeteer.launch({ ...init_conf });
  try {
    const page = await browser.newPage();
    await page.setUserAgent(user_agent);
    await page.setExtraHTTPHeaders({
      "Accept-Language": "pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7",
    });

    for (let i = 0; i < targets.length; i++) {
      const ref = targets[i]!;
      results.set(ref, await checkListingUrlWithPuppeteerPage(page, ref));
      if (i + 1 < targets.length) {
        await new Promise((r) => setTimeout(r, 400));
      }
    }
  } catch (err) {
    Logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "Puppeteer availability fallback encountered an error",
    );
  } finally {
    await browser.close().catch(() => undefined);
  }
  return results;
}

async function runWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let nextIdx = 0;

  async function runNext(): Promise<void> {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      out[idx] = await worker(items[idx]!, idx);
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  const runners = Array.from(
    { length: Math.min(concurrency, Math.max(1, items.length)) },
    () => runNext(),
  );
  await Promise.all(runners);
  return out;
}

async function runVerifyReportsPass(limit = 100): Promise<{
  checked: number;
  deactivated: number;
  activeConfirmed: number;
  stillPending: number;
}> {
  const pending = await CarrosRepository.getPendingReports(limit);
  if (pending.length === 0) {
    return { checked: 0, deactivated: 0, activeConfirmed: 0, stillPending: 0 };
  }

  const byRef = new Map<string, AvailabilityReportRow[]>();
  for (const r of pending) {
    const ref = r.carRef.trim();
    if (!ref) continue;
    const arr = byRef.get(ref) ?? [];
    arr.push(r);
    byRef.set(ref, arr);
  }

  const uniqueRefs = [...byRef.keys()];
  const httpResults = await runWithConcurrency(uniqueRefs, 4, async (ref) => ({
    ref,
    res: await checkListingUrlAvailabilityDetailed(ref),
  }));

  const checkMap = new Map<string, ListingAvailabilityResult>();
  const unknownRefs: string[] = [];
  for (const entry of httpResults) {
    checkMap.set(entry.ref, entry.res);
    if (entry.res.status === "unknown") {
      unknownRefs.push(entry.ref);
    }
  }

  const puppeteerLimit = resolveStalePuppeteerLimit();
  if (unknownRefs.length > 0 && puppeteerLimit > 0) {
    const pupResults = await verifyUnknownUrlsWithPuppeteer(
      unknownRefs,
      puppeteerLimit,
    );
    for (const [ref, res] of pupResults.entries()) {
      checkMap.set(ref, res);
    }
  }

  const now = new Date();
  const ttlCutoffMs = now.getTime() - resolveTtlExpireHours() * 3_600_000;
  const threshold = resolveReportThreshold();

  let deactivated = 0;
  let activeConfirmed = 0;
  let stillPending = 0;

  for (const [ref, reports] of byRef.entries()) {
    const check = checkMap.get(ref) ?? {
      status: "unknown" as const,
      reason: "unchecked",
    };
    const matches = await CarrosRepository.getByRef(ref).catch(() => []);
    const row: CarroRow | undefined = matches[0];

    if (check.status === "inactive") {
      if (row) {
        await CarrosRepository.markListingUnavailable(row, check.reason, now);
      } else {
        await CarrosRepository.blockRef(ref, check.reason, reports[0]?.carroId, "report_verify");
      }
      await CarrosRepository.resolveReportsByRef(
        ref,
        "confirmed_unavailable",
        check.reason,
        now,
      );
      deactivated++;
      continue;
    }

    if (check.status === "active") {
      if (row) {
        await CarrosRepository.syncVerifiedListing(row, check.snapshot, now, true);
      }
      await CarrosRepository.resolveReportsByRef(
        ref,
        "confirmed_active",
        check.reason,
        now,
      );
      activeConfirmed++;
      continue;
    }

    const totalReportsForCar = row
      ? Math.max(
          reports.length,
          await CarrosRepository.countReportsForCarro(row.id).catch(() => reports.length),
        )
      : reports.length;
    const lastSeen = row ? (row.lastSeenAt ?? row.updated ?? row.created) : null;
    const isStaleByAge = lastSeen ? lastSeen.getTime() < ttlCutoffMs : false;

    if (totalReportsForCar >= threshold || isStaleByAge) {
      const reason =
        totalReportsForCar >= threshold ? "community_reported" : "reported_and_stale";
      if (row) {
        await CarrosRepository.markListingUnavailable(row, reason, now);
      } else {
        await CarrosRepository.blockRef(ref, reason, reports[0]?.carroId, "report_threshold");
      }
      await CarrosRepository.resolveReportsByRef(
        ref,
        "confirmed_unavailable",
        reason,
        now,
      );
      deactivated++;
    } else {
      stillPending++;
    }
  }

  return {
    checked: uniqueRefs.length,
    deactivated,
    activeConfirmed,
    stillPending,
  };
}

async function runVerifyStalePass(params: {
  limit: number;
  minAgeHours: number;
  ttlExpireHours?: number;
  hardTtlHours?: number;
}): Promise<{
  checked: number;
  deactivated: number;
  renewed: number;
  queued: number;
  hardExpired: number;
}> {
  const now = new Date();
  const staleCutoff = new Date(now.getTime() - params.minAgeHours * 3_600_000);
  const hardTtlCutoff = new Date(
    now.getTime() - (params.hardTtlHours ?? resolveHardTtlHours()) * 3_600_000,
  );
  const candidates = await CarrosRepository.getActiveStaleSince(
    staleCutoff,
    params.limit,
  );

  let checked = 0;
  let deactivated = 0;
  let renewed = 0;
  let queued = 0;

  const httpChecks = await runWithConcurrency(candidates, 4, async (row) => ({
    row,
    res: await checkListingUrlAvailabilityDetailed(row.ref),
  }));

  const unknownEntries: Array<{ row: CarroRow; res: ListingAvailabilityResult }> = [];

  for (const entry of httpChecks) {
    checked++;
    if (entry.res.status === "inactive") {
      await CarrosRepository.markListingUnavailable(entry.row, entry.res.reason, now);
      deactivated++;
    } else if (entry.res.status === "active") {
      await CarrosRepository.syncVerifiedListing(
        entry.row,
        entry.res.snapshot,
        now,
        true,
      );
      renewed++;
    } else {
      unknownEntries.push(entry);
    }
  }

  const puppeteerLimit = resolveStalePuppeteerLimit();
  const pupResults =
    unknownEntries.length > 0 && puppeteerLimit > 0
      ? await verifyUnknownUrlsWithPuppeteer(
          unknownEntries.map((u) => u.row.ref),
          puppeteerLimit,
        )
      : new Map<string, ListingAvailabilityResult>();

  const maxAttempts = resolveVerificationMaxAttempts();
  for (const entry of unknownEntries) {
    const finalRes = pupResults.get(entry.row.ref) ?? entry.res;
    if (finalRes.status === "inactive") {
      await CarrosRepository.markListingUnavailable(entry.row, finalRes.reason, now);
      deactivated++;
    } else if (finalRes.status === "active") {
      await CarrosRepository.syncVerifiedListing(
        entry.row,
        finalRes.snapshot,
        now,
        true,
      );
      renewed++;
    } else {
      const title =
        entry.row.textDescription?.trim() ||
        [
          entry.row.brand,
          entry.row.model,
          entry.row.version,
          entry.row.year ? String(entry.row.year) : "",
        ]
          .filter(Boolean)
          .join(" ") ||
        entry.row.ref;
      const enq = await CarrosRepository.enqueueVerificationItem(
        {
          carroId: entry.row.id,
          carRef: entry.row.ref,
          carTitle: title,
          portal: inferPortalName(entry.row.ref),
          city: entry.row.city ?? "",
          price: entry.row.price ?? 0,
          staleDays: computeStaleDays(entry.row, now),
          source: "stale_auto",
          priority: 0,
          maxAttempts,
          now,
        },
        { forceResetNeedsReview: false },
      );
      if (enq.action !== "skipped") queued++;
    }
  }

  let hardExpired = 0;
  if (process.env.STALE_HARD_TTL_ENABLED === "true") {
    const hardTtlRows = await CarrosRepository.getActivePastHardTtl(
      hardTtlCutoff,
      500,
    ).catch(() => []);
    for (const row of hardTtlRows) {
      await CarrosRepository.markListingInactive(row, "hard_ttl_expired", now);
      hardExpired++;
    }
  }

  return { checked, deactivated, renewed, queued, hardExpired };
}

function resolveIntervalMs(): number {
  const raw = parseFloat(process.env.CRAWLER_INTERVAL_HOURS ?? "6");
  const hours = Number.isFinite(raw) && raw >= 0.1 ? raw : 6;
  return Math.round(hours * 3_600_000);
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

async function runSingleCrawlCycle(options: CliOptions): Promise<void> {
  const {
    pageStartOverride,
    maxPagesOverride,
    shouldDelete,
    cleanOlx,
    seedOnly,
    backfillFipe,
    rematchFipe,
    backfillHistory,
    verifyStale,
    verifyReports,
    verifyQueue,
    sampleLimit,
    allSites,
    siteFilter,
  } = options;

  await getAdapter().ensureSchema();
  await CrawlerRunsRepository.init();

  Logger.info(
    {
      pageStartOverride,
      maxPagesOverride,
      shouldDelete,
      cleanOlx,
      seedOnly,
      sampleLimit,
      allSites,
      siteFilter,
      daemon: options.daemon,
    },
    "Car crawler initialized",
  );

  if (seedOnly) {
    const listings = await CarrosRepository.getAllListings();
    Logger.info(
      { count: listings.length, sites: listings.map((l) => l.name) },
      "Schema & seed ensured",
    );
    await CrawlerRunsRepository.flushLogs();
    return;
  }

  if (shouldDelete) {
    const res = await CarrosRepository.deleteAllInBatch();
    Logger.info(res, "Deleted all listings from carros_temp");
    await CrawlerRunsRepository.flushLogs();
    return;
  }

  if (cleanOlx) {
    const res = await CarrosRepository.deleteInvalidOlxInBatch();
    Logger.info(res, "Deleted invalid/non-car OLX listings from carros_temp");
    await CrawlerRunsRepository.flushLogs();
    return;
  }

  if (backfillFipe) {
    const res = await backfillUnmatchedCarros();
    Logger.info(res, "Completed FIPE backfill");
    await CrawlerRunsRepository.flushLogs();
    return;
  }

  if (rematchFipe) {
    const res = await rematchAllCarrosFipe();
    Logger.info(res, "Completed FIPE full rematch");
    await CrawlerRunsRepository.flushLogs();
    return;
  }

  if (backfillHistory) {
    const created = await CarrosRepository.backfillHistory(2000);
    Logger.info({ created }, "Completed carros_history baseline backfill");
    await CrawlerRunsRepository.flushLogs();
    return;
  }

  if (verifyStale) {
    const res = await runVerifyStalePass({
      limit: sampleLimit ?? resolveStaleVerifyLimit(),
      minAgeHours: 12,
      ttlExpireHours: resolveTtlExpireHours(),
      hardTtlHours: resolveHardTtlHours(),
    });
    Logger.info(res, "Completed stale ad availability verification");
    await CrawlerRunsRepository.flushLogs();
    return;
  }

  if (verifyReports) {
    const res = await runVerifyReportsPass(sampleLimit ?? 100);
    Logger.info(res, "Completed community availability reports verification");
    await CrawlerRunsRepository.flushLogs();
    return;
  }

  if (verifyQueue) {
    const enqueued = await enqueueStaleCarrosForVerification({
      staleDays: resolveVerificationStaleDays(),
      limit: sampleLimit ?? 500,
    });
    const processed = await processVerificationQueueBatch({
      batchSize: sampleLimit ?? resolveVerificationBatchSize(),
    });
    Logger.info(
      { enqueued, processed },
      "Completed manual/stale verification queue batch",
    );
    await CrawlerRunsRepository.flushLogs();
    return;
  }

  if (sampleLimit === null) {
    try {
      const preReports = await runVerifyReportsPass(100);
      if (preReports.checked > 0) {
        Logger.info(preReports, "Pre-crawl availability reports verification finished");
      }
    } catch (err) {
      Logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        "Pre-crawl availability reports pass skipped",
      );
    }
  }

  try {
    const cleaned = await CarrosRepository.deleteInvalidOlxInBatch();
    if (cleaned.deleted > 0) {
      Logger.info(cleaned, "Cleaned invalid/non-car listings from carros_temp");
    }
  } catch (err) {
    Logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "Failed to clean invalid/non-car listings before crawl",
    );
  }

  if (sampleLimit === null) {
    try {
      await backfillUnmatchedCarros();
    } catch (err) {
      Logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        "Failed to backfill FIPE matches before crawl",
      );
    }

    try {
      const historySeeded = await CarrosRepository.backfillHistory(300);
      if (historySeeded > 0) {
        Logger.info({ historySeeded }, "Backfilled baseline carros_history snapshots");
      }
    } catch (err) {
      Logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        "Failed to backfill carros_history snapshots before crawl",
      );
    }
  }

  const listings = await CarrosRepository.getAllListings();
  const sampleResults: Record<string, ExtractedCarListing[]> = {};

  for (const item of listings) {
    if (siteFilter && item.name !== siteFilter) continue;
    if (!siteFilter && !allSites && !item.active) continue;

    const runner = resolveScraperForListing(item.name, item.url);
    if (!runner) {
      Logger.warn(
        { site: item.name, url: item.url },
        `No scraper registered for ${item.name}`,
      );
      continue;
    }

    const configuredMaxPages = item.maxPages ?? 50;
    const resumedPage =
      item.lastPage >= 1 && item.lastPage < configuredMaxPages ? item.lastPage : 1;
    const startPage = pageStartOverride ?? resumedPage;
    const effectiveMaxPages = maxPagesOverride
      ? Math.min(startPage + maxPagesOverride - 1, configuredMaxPages)
      : configuredMaxPages;
    const cycleStartedAt = new Date();
    let runId: { id: number } | null = null;

    try {
      runId = await CrawlerRunsRepository.create(item.name);
      Logger.info(
        { site: item.name, runId: runId.id, startPage, url: item.url },
        `[${item.name}] Starting car crawler (run #${runId.id})...`,
      );

      const stats = await runner(item.id, runId.id, startPage, {
        maxPages: sampleLimit ? startPage : effectiveMaxPages,
        maxListings: sampleLimit ?? undefined,
        delayMs: item.delayMs,
        siteUrl: item.url ?? undefined,
        siteLabel: item.name,
      });

      if (sampleLimit !== null && stats.samples) {
        sampleResults[item.name] = stats.samples;
      }

      if (
        sampleLimit === null &&
        maxPagesOverride === null &&
        startPage === 1 &&
        stats.reachedNaturalEnd &&
        stats.errors === 0
      ) {
        const deactivated = await CarrosRepository.deactivateUnseenForListing(
          item.id,
          cycleStartedAt,
        );
        if (deactivated > 0) {
          Logger.info(
            { site: item.name, deactivated },
            `[${item.name}] Marked ${deactivated} missing ad(s) as inactive after complete crawl`,
          );
        }
      }

      await CrawlerRunsRepository.finish(runId.id, {
        finishedAt: new Date().toISOString(),
        status: "completed",
        pagesCrawled: stats.pagesCrawled,
        listingsScraped: stats.listingsScraped,
        errors: stats.errors,
      });
    } catch (err) {
      const errStr = err instanceof Error ? err.message : String(err);
      Logger.error({ site: item.name, err: errStr }, `[${item.name}] Failed`);

      if (runId) {
        await CrawlerRunsRepository.finish(runId.id, {
          finishedAt: new Date().toISOString(),
          status: "error",
          errorMsg: errStr,
        });
      }
    }
  }

  if (sampleLimit !== null) {
    console.log("\n=== SAMPLE RESULTS ===");
    console.log(JSON.stringify(sampleResults, null, 2));
    await CrawlerRunsRepository.flushLogs();
    process.exit(0);
  }

  try {
    const staleEnqueue = await enqueueStaleCarrosForVerification({
      staleDays: resolveVerificationStaleDays(),
      limit: resolveStaleVerifyLimit(),
    });
    if (staleEnqueue.created > 0 || staleEnqueue.requeued > 0) {
      Logger.info(
        staleEnqueue,
        "Post-crawl enqueued stale ads for background verification",
      );
    }
  } catch (err) {
    Logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "Post-crawl verification queue enqueue skipped",
    );
  }

  try {
    const postReports = await runVerifyReportsPass(100);
    if (postReports.checked > 0) {
      Logger.info(postReports, "Post-crawl availability reports verification finished");
    }
  } catch (err) {
    Logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "Post-crawl availability reports pass skipped",
    );
  }

  Logger.info("Car crawl complete.");
  await CrawlerRunsRepository.flushLogs();
}

async function main(): Promise<void> {
  const options = parseCliArgs(process.argv.slice(2));

  if (!options.daemon) {
    await runSingleCrawlCycle(options);
    return;
  }

  let shuttingDown = false;
  const handleSignal = () => {
    shuttingDown = true;
    Logger.info("Crawler daemon shutting down...");
    process.exit(0);
  };
  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);

  const intervalMs = resolveIntervalMs();
  const intervalHours = (intervalMs / 3_600_000).toFixed(1);
  Logger.info({ intervalHours }, "Car crawler daemon started");

  let bootRematchDone = process.env.FIPE_REMATCH_ON_START === "false";

  while (!shuttingDown) {
    if (!hasPocketBaseCredentials()) {
      Logger.warn(
        "Crawler daemon waiting: configure POCKETBASE_EMAIL/POCKETBASE_PASSWORD or POCKETBASE_TOKEN",
      );
    } else {
      if (!bootRematchDone) {
        try {
          await getAdapter().ensureSchema();
          const rematch = await rematchAllCarrosFipe();
          if (rematch.datasetAvailable) {
            bootRematchDone = true;
          }
        } catch (err) {
          Logger.warn(
            { err: err instanceof Error ? err.message : String(err) },
            "Boot FIPE rematch skipped",
          );
        }
      }
      try {
        await runSingleCrawlCycle(options);
      } catch (err) {
        Logger.error(
          { err: err instanceof Error ? err.message : String(err) },
          "Crawler daemon cycle failed",
        );
      }
    }

    if (shuttingDown) break;
    Logger.info({ intervalHours }, `Sleeping ${intervalHours}h until next crawl`);
    const reportPollMs = resolveReportPollMs();
    let remainingMs = intervalMs;
    while (remainingMs > 0 && !shuttingDown) {
      const sliceMs = Math.min(remainingMs, reportPollMs);
      await new Promise((resolve) => setTimeout(resolve, sliceMs));
      remainingMs -= sliceMs;
      if (remainingMs > 0 && !shuttingDown && hasPocketBaseCredentials()) {
        try {
          const pollRes = await runVerifyReportsPass(50);
          if (pollRes.checked > 0) {
            Logger.info(pollRes, "Daemon sleep poll verified pending availability reports");
          }
        } catch (err) {
          Logger.warn(
            { err: err instanceof Error ? err.message : String(err) },
            "Daemon report poll failed",
          );
        }
      }
    }
  }
}

main();
