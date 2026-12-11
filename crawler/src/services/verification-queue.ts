import puppeteer from "puppeteer-extra";
import StealthPlugin from "puppeteer-extra-plugin-stealth";
import type { Browser, Page } from "puppeteer";
import { Logger } from "../config/logger";
import { init_conf, user_agent } from "../config/puppeteer_conf";
import { CarrosRepository, type CarroRow } from "../repository/carros-repository";
import { inferPortalName } from "./alert-matcher";
import {
  checkListingUrlAvailabilityDetailed,
  checkListingUrlWithPuppeteerPage,
  type ListingAvailabilityResult,
} from "./listing-availability";

puppeteer.use(StealthPlugin());

export interface AdaptiveThrottleState {
  throttleLevel: number;
  cleanBatches: number;
  cooldownUntilMs: number;
}

export interface VerificationRuntimeProfile {
  mode: "day" | "night";
  batchSize: number;
  concurrency: number;
  navDelayMs: number;
  throttled: boolean;
  throttleLevel: number;
  cooldownMs: number;
}

export function resolveVerificationStaleDays(): number {
  const raw = parseInt(process.env.VERIFICATION_QUEUE_STALE_DAYS ?? "3", 10);
  return Number.isFinite(raw) && raw >= 1 ? raw : 3;
}

export function resolveVerificationBatchSize(): number {
  const raw = parseInt(process.env.VERIFICATION_BATCH_SIZE ?? "30", 10);
  if (!Number.isFinite(raw)) return 30;
  return Math.max(1, Math.min(150, raw));
}

export function resolveVerificationConcurrency(): number {
  const raw = parseInt(process.env.VERIFICATION_CONCURRENCY ?? "2", 10);
  if (!Number.isFinite(raw)) return 2;
  return Math.max(1, Math.min(8, raw));
}

export function resolveVerificationMaxAttempts(): number {
  const raw = parseInt(process.env.VERIFICATION_QUEUE_MAX_ATTEMPTS ?? "3", 10);
  if (!Number.isFinite(raw)) return 3;
  return Math.max(1, Math.min(10, raw));
}

export function resolveVerificationRetryBaseMinutes(): number {
  const raw = parseInt(process.env.VERIFICATION_RETRY_BASE_MINUTES ?? "15", 10);
  return Number.isFinite(raw) && raw >= 1 ? raw : 15;
}

export function resolveVerificationNavDelayMs(): number {
  const raw = parseInt(process.env.VERIFICATION_NAV_DELAY_MS ?? "900", 10);
  return Number.isFinite(raw) && raw >= 200 ? raw : 900;
}

export function resolveVerificationNightBoostEnabled(): boolean {
  const raw = (process.env.VERIFICATION_NIGHT_BOOST_ENABLED ?? "true")
    .trim()
    .toLowerCase();
  return raw !== "false" && raw !== "0" && raw !== "no";
}

export function resolveVerificationNightStartHour(): number {
  const raw = parseInt(process.env.VERIFICATION_NIGHT_START_HOUR ?? "23", 10);
  if (!Number.isFinite(raw)) return 23;
  return Math.max(0, Math.min(23, raw));
}

export function resolveVerificationNightEndHour(): number {
  const raw = parseInt(process.env.VERIFICATION_NIGHT_END_HOUR ?? "7", 10);
  if (!Number.isFinite(raw)) return 7;
  return Math.max(0, Math.min(23, raw));
}

export function resolveVerificationTimezoneOffsetHours(): number {
  const raw = parseFloat(process.env.VERIFICATION_TIMEZONE_OFFSET_HOURS ?? "-3");
  if (!Number.isFinite(raw)) return -3;
  return Math.max(-12, Math.min(14, raw));
}

export function resolveVerificationNightBatchSize(): number {
  const raw = parseInt(process.env.VERIFICATION_NIGHT_BATCH_SIZE ?? "60", 10);
  if (!Number.isFinite(raw)) return 60;
  return Math.max(1, Math.min(200, raw));
}

export function resolveVerificationNightConcurrency(): number {
  const raw = parseInt(process.env.VERIFICATION_NIGHT_CONCURRENCY ?? "4", 10);
  if (!Number.isFinite(raw)) return 4;
  return Math.max(1, Math.min(8, raw));
}

export function resolveVerificationNightNavDelayMs(): number {
  const raw = parseInt(process.env.VERIFICATION_NIGHT_NAV_DELAY_MS ?? "450", 10);
  return Number.isFinite(raw) && raw >= 150 ? raw : 450;
}

export function resolveVerificationBrowserRecycleAfter(): number {
  const raw = parseInt(
    process.env.VERIFICATION_BROWSER_RECYCLE_AFTER ?? "200",
    10,
  );
  if (!Number.isFinite(raw)) return 200;
  return Math.max(20, Math.min(1000, raw));
}

export function resolveVerificationScanLimit(): number {
  const raw = parseInt(process.env.VERIFICATION_SCAN_LIMIT ?? "1000", 10);
  if (!Number.isFinite(raw)) return 1000;
  return Math.max(50, Math.min(2000, raw));
}

export function resolveVerificationBacklogSleepMs(): number {
  const raw = parseInt(process.env.VERIFICATION_BACKLOG_SLEEP_MS ?? "2000", 10);
  if (!Number.isFinite(raw)) return 2000;
  return Math.max(500, Math.min(60_000, raw));
}

export function resolveVerificationSkipHttpPrecheckDomains(): string[] {
  const raw = process.env.VERIFICATION_SKIP_HTTP_PRECHECK_DOMAINS ?? "olx.com.br";
  return raw
    .split(",")
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);
}

export function resolveVerificationLockTimeoutMinutes(): number {
  const raw = parseInt(process.env.VERIFICATION_LOCK_TIMEOUT_MINUTES ?? "15", 10);
  return Number.isFinite(raw) && raw >= 5 ? raw : 15;
}

export function resolveVerificationPollIntervalMs(): number {
  const raw = parseInt(process.env.VERIFICATION_POLL_INTERVAL_SECONDS ?? "180", 10);
  const secs = Number.isFinite(raw) && raw >= 15 ? raw : 180;
  return secs * 1000;
}

export function resolveVerificationScanIntervalMs(): number {
  const raw = parseInt(process.env.VERIFICATION_SCAN_INTERVAL_MINUTES ?? "30", 10);
  const mins = Number.isFinite(raw) && raw >= 5 ? raw : 30;
  return mins * 60_000;
}

export function getLocalHourAtOffset(now: Date, offsetHours: number): number {
  return new Date(now.getTime() + offsetHours * 3_600_000).getUTCHours();
}

export function isNightWindow(
  now = new Date(),
  startHour = resolveVerificationNightStartHour(),
  endHour = resolveVerificationNightEndHour(),
  offsetHours = resolveVerificationTimezoneOffsetHours(),
): boolean {
  if (startHour === endHour) return false;
  const hour = getLocalHourAtOffset(now, offsetHours);
  if (startHour < endHour) {
    return hour >= startHour && hour < endHour;
  }
  return hour >= startHour || hour < endHour;
}

export function shouldSkipHttpPrecheck(
  ref: string,
  skipDomains = resolveVerificationSkipHttpPrecheckDomains(),
): boolean {
  if (skipDomains.length === 0) return false;
  let host = "";
  try {
    host = new URL(ref).hostname.toLowerCase();
  } catch {
    host = ref.trim().toLowerCase();
  }
  if (!host) return false;
  return skipDomains.some((d) => host === d || host.endsWith(`.${d}`));
}

export function createAdaptiveThrottleState(): AdaptiveThrottleState {
  return { throttleLevel: 0, cleanBatches: 0, cooldownUntilMs: 0 };
}

export function resolveEffectiveVerificationProfile(opts?: {
  now?: Date;
  throttle?: AdaptiveThrottleState;
  batchSizeOverride?: number | null;
}): VerificationRuntimeProfile {
  const now = opts?.now ?? new Date();
  const night =
    resolveVerificationNightBoostEnabled() && isNightWindow(now);
  const mode: "day" | "night" = night ? "night" : "day";

  const baseBatchSize =
    opts?.batchSizeOverride && opts.batchSizeOverride > 0
      ? opts.batchSizeOverride
      : night
        ? resolveVerificationNightBatchSize()
        : resolveVerificationBatchSize();
  const baseConcurrency = night
    ? resolveVerificationNightConcurrency()
    : resolveVerificationConcurrency();
  const baseNavDelayMs = night
    ? resolveVerificationNightNavDelayMs()
    : resolveVerificationNavDelayMs();

  const throttleLevel = opts?.throttle?.throttleLevel ?? 0;
  let batchSize = baseBatchSize;
  let concurrency = baseConcurrency;
  let navDelayMs = baseNavDelayMs;

  if (throttleLevel === 1) {
    concurrency = Math.max(1, Math.floor(baseConcurrency / 2));
    navDelayMs = Math.max(1500, baseNavDelayMs * 2);
    batchSize = Math.min(baseBatchSize, 20);
  } else if (throttleLevel >= 2) {
    concurrency = 1;
    navDelayMs = Math.max(2500, baseNavDelayMs * 3);
    batchSize = Math.min(baseBatchSize, 15);
  }

  const cooldownMs = Math.max(
    0,
    (opts?.throttle?.cooldownUntilMs ?? 0) - now.getTime(),
  );

  return {
    mode,
    batchSize,
    concurrency,
    navDelayMs,
    throttled: throttleLevel >= 1,
    throttleLevel,
    cooldownMs,
  };
}

export function evaluateBatchThrottle(
  state: AdaptiveThrottleState,
  stats: {
    verifiedActive: number;
    deactivated: number;
    retried: number;
    needsReview: number;
  },
  nowMs = Date.now(),
): {
  nextState: AdaptiveThrottleState;
  tripped: boolean;
  recovered: boolean;
  unknownRatio: number;
  cooldownMs: number;
} {
  const attempted =
    stats.verifiedActive +
    stats.deactivated +
    stats.retried +
    stats.needsReview;
  const unknownCount = stats.retried + stats.needsReview;
  const unknownRatio = attempted > 0 ? unknownCount / attempted : 0;

  if ((attempted >= 5 && unknownRatio >= 0.2) || unknownCount >= 6) {
    const nextLevel = Math.min(2, state.throttleLevel + 1);
    const cooldownMs = nextLevel >= 2 ? 300_000 : 60_000;
    return {
      nextState: {
        throttleLevel: nextLevel,
        cleanBatches: 0,
        cooldownUntilMs: nowMs + cooldownMs,
      },
      tripped: true,
      recovered: false,
      unknownRatio,
      cooldownMs,
    };
  }

  if (attempted > 0 && unknownRatio < 0.05) {
    if (state.throttleLevel > 0) {
      const nextClean = state.cleanBatches + 1;
      if (nextClean >= 3) {
        return {
          nextState: {
            throttleLevel: state.throttleLevel - 1,
            cleanBatches: 0,
            cooldownUntilMs: 0,
          },
          tripped: false,
          recovered: true,
          unknownRatio,
          cooldownMs: 0,
        };
      }
      return {
        nextState: {
          throttleLevel: state.throttleLevel,
          cleanBatches: nextClean,
          cooldownUntilMs: 0,
        },
        tripped: false,
        recovered: false,
        unknownRatio,
        cooldownMs: 0,
      };
    }
    return {
      nextState: { throttleLevel: 0, cleanBatches: 0, cooldownUntilMs: 0 },
      tripped: false,
      recovered: false,
      unknownRatio,
      cooldownMs: 0,
    };
  }

  return {
    nextState: {
      throttleLevel: state.throttleLevel,
      cleanBatches: state.cleanBatches,
      cooldownUntilMs: 0,
    },
    tripped: false,
    recovered: false,
    unknownRatio,
    cooldownMs: 0,
  };
}

export function computeRetryDelayMs(
  attemptNumber: number,
  baseMinutes = resolveVerificationRetryBaseMinutes(),
): number {
  const exp = Math.max(0, attemptNumber - 1);
  return baseMinutes * Math.pow(4, exp) * 60_000;
}

export function computeStaleDays(row: CarroRow, now = new Date()): number {
  const refTime = row.lastVerifiedAt ?? row.lastSeenAt ?? row.updated ?? row.created;
  if (!refTime) return 0;
  const diffMs = now.getTime() - refTime.getTime();
  return diffMs > 0 ? Math.floor(diffMs / 86_400_000) : 0;
}

export function buildDiagnosticError(res: ListingAvailabilityResult): string {
  const parts: string[] = [];
  if (typeof res.httpStatus === "number" && res.httpStatus > 0) {
    parts.push(`HTTP ${res.httpStatus}`);
  }
  if (res.checkedVia) {
    parts.push(res.checkedVia);
  }
  if (res.reason) {
    parts.push(res.reason);
  }
  if (res.pageTitle) {
    parts.push(res.pageTitle.replace(/\s+/g, " ").trim());
  }
  const joined = parts.join(" • ").trim();
  return joined.length > 240 ? `${joined.slice(0, 237)}...` : joined;
}

async function runBounded<T>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let nextIdx = 0;

  async function worker(): Promise<void> {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      await fn(items[idx]!);
    }
  }

  const runners = Array.from(
    { length: Math.min(Math.max(1, concurrency), items.length) },
    () => worker(),
  );
  await Promise.all(runners);
}

async function runHttpChecksWithConcurrency(
  refs: string[],
  concurrency: number,
): Promise<Array<{ ref: string; res: ListingAvailabilityResult }>> {
  const out: Array<{ ref: string; res: ListingAvailabilityResult }> = new Array(
    refs.length,
  );
  let nextIdx = 0;

  async function worker(): Promise<void> {
    while (nextIdx < refs.length) {
      const idx = nextIdx++;
      const ref = refs[idx]!;
      out[idx] = {
        ref,
        res: await checkListingUrlAvailabilityDetailed(ref),
      };
      if (nextIdx < refs.length) {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
  }

  const runners = Array.from(
    { length: Math.min(Math.max(1, concurrency), Math.max(1, refs.length)) },
    () => worker(),
  );
  await Promise.all(runners);
  return out;
}

async function configurePage(page: Page): Promise<void> {
  await page.setUserAgent(user_agent);
  await page.setExtraHTTPHeaders({
    "Accept-Language": "pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7",
  });
}

export class VerificationBrowserSession {
  private browser: Browser | null = null;
  private processedCount = 0;
  private recycleAfter: number;

  constructor(recycleAfter = resolveVerificationBrowserRecycleAfter()) {
    this.recycleAfter = Math.max(20, recycleAfter);
  }

  private async ensureBrowser(): Promise<Browser> {
    if (
      this.browser &&
      this.browser.connected &&
      this.processedCount < this.recycleAfter
    ) {
      return this.browser;
    }
    await this.close();
    this.browser = await puppeteer.launch({ ...init_conf });
    this.processedCount = 0;
    return this.browser;
  }

  async verifyRefs(
    refs: string[],
    opts: { concurrency: number; navDelayMs: number },
  ): Promise<Map<string, ListingAvailabilityResult>> {
    const uniqueRefs = [...new Set(refs.map((r) => r.trim()).filter(Boolean))];
    const results = new Map<string, ListingAvailabilityResult>();
    if (uniqueRefs.length === 0) return results;

    try {
      const browser = await this.ensureBrowser();
      const tabCount = Math.min(
        Math.max(1, opts.concurrency),
        uniqueRefs.length,
      );
      let nextIdx = 0;

      const runWorker = async (workerIndex: number): Promise<void> => {
        if (workerIndex > 0) {
          await new Promise((r) => setTimeout(r, workerIndex * 250));
        }

        let page = await browser.newPage();
        await configurePage(page);

        try {
          while (nextIdx < uniqueRefs.length) {
            const idx = nextIdx++;
            const ref = uniqueRefs[idx]!;
            let res: ListingAvailabilityResult;
            try {
              res = await checkListingUrlWithPuppeteerPage(page, ref);
            } catch (err) {
              res = {
                status: "unknown",
                reason: "puppeteer_error",
                pageTitle:
                  err instanceof Error ? err.message.slice(0, 180) : undefined,
                checkedVia: "puppeteer",
              };
            }
            results.set(ref, res);

            if (res.reason === "puppeteer_error" && nextIdx < uniqueRefs.length) {
              await page.close().catch(() => undefined);
              page = await browser.newPage();
              await configurePage(page);
            }

            if (nextIdx < uniqueRefs.length && opts.navDelayMs > 0) {
              const jitterMs = Math.round(
                opts.navDelayMs * (0.8 + Math.random() * 0.4),
              );
              await new Promise((r) => setTimeout(r, jitterMs));
            }
          }
        } finally {
          await page.close().catch(() => undefined);
        }
      };

      await Promise.all(
        Array.from({ length: tabCount }, (_, idx) => runWorker(idx)),
      );

      this.processedCount += uniqueRefs.length;
      if (this.processedCount >= this.recycleAfter) {
        await this.close();
      }
    } catch (err) {
      Logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        "Puppeteer verification pass encountered an error",
      );
      await this.close();
    }

    return results;
  }

  async close(): Promise<void> {
    const active = this.browser;
    this.browser = null;
    this.processedCount = 0;
    if (active) {
      await active.close().catch(() => undefined);
    }
  }
}

export async function verifyRefsDirectly(
  refs: string[],
  opts?: {
    navDelayMs?: number;
    concurrency?: number;
    httpConcurrency?: number;
    skipHttpPrecheckDomains?: string[];
    browserSession?: VerificationBrowserSession;
  },
): Promise<Map<string, ListingAvailabilityResult>> {
  const uniqueRefs = [...new Set(refs.map((r) => r.trim()).filter(Boolean))];
  const results = new Map<string, ListingAvailabilityResult>();
  if (uniqueRefs.length === 0) return results;

  const httpConcurrency = opts?.httpConcurrency ?? 4;
  const navDelayMs = opts?.navDelayMs ?? resolveVerificationNavDelayMs();
  const concurrency = opts?.concurrency ?? resolveVerificationConcurrency();
  const skipDomains =
    opts?.skipHttpPrecheckDomains ?? resolveVerificationSkipHttpPrecheckDomains();

  const httpCandidateRefs: string[] = [];
  const directBrowserRefs: string[] = [];
  for (const ref of uniqueRefs) {
    if (shouldSkipHttpPrecheck(ref, skipDomains)) {
      directBrowserRefs.push(ref);
    } else {
      httpCandidateRefs.push(ref);
    }
  }

  const httpUnknownRefs: string[] = [];
  if (httpCandidateRefs.length > 0) {
    const httpChecks = await runHttpChecksWithConcurrency(
      httpCandidateRefs,
      httpConcurrency,
    );
    for (const entry of httpChecks) {
      results.set(entry.ref, entry.res);
      if (entry.res.status === "unknown") {
        httpUnknownRefs.push(entry.ref);
      }
    }
  }

  const browserRefs = [...directBrowserRefs, ...httpUnknownRefs];
  if (browserRefs.length === 0) return results;

  const ownsSession = !opts?.browserSession;
  const session = opts?.browserSession ?? new VerificationBrowserSession();
  try {
    const browserResults = await session.verifyRefs(browserRefs, {
      concurrency,
      navDelayMs,
    });
    for (const [ref, res] of browserResults.entries()) {
      results.set(ref, res);
    }
  } finally {
    if (ownsSession) {
      await session.close();
    }
  }

  return results;
}

async function enqueueCarroRowsForVerification(
  rows: CarroRow[],
  maxAttempts: number,
  now: Date,
): Promise<{
  scanned: number;
  created: number;
  requeued: number;
  skipped: number;
}> {
  let created = 0;
  let requeued = 0;
  let skipped = 0;

  await runBounded(rows, 6, async (car) => {
    const title =
      car.textDescription?.trim() ||
      [car.brand, car.model, car.version, car.year ? String(car.year) : ""]
        .filter(Boolean)
        .join(" ") ||
      car.ref;

    const outcome = await CarrosRepository.enqueueVerificationItem(
      {
        carroId: car.id,
        carRef: car.ref,
        carTitle: title,
        portal: inferPortalName(car.ref),
        city: car.city ?? "",
        price: car.price ?? 0,
        staleDays: computeStaleDays(car, now),
        source: "stale_auto",
        priority: 0,
        maxAttempts,
        now,
      },
      { forceResetNeedsReview: false },
    );

    if (outcome.action === "created") created++;
    else if (outcome.action === "requeued") requeued++;
    else skipped++;
  });

  return {
    scanned: rows.length,
    created,
    requeued,
    skipped,
  };
}

export async function enqueueStaleCarrosForVerification(opts?: {
  staleDays?: number;
  limit?: number;
  maxAttempts?: number;
  now?: Date;
}): Promise<{
  scanned: number;
  created: number;
  requeued: number;
  skipped: number;
}> {
  const now = opts?.now ?? new Date();
  const staleDays = opts?.staleDays ?? resolveVerificationStaleDays();
  const limit = opts?.limit ?? resolveVerificationScanLimit();
  const maxAttempts = opts?.maxAttempts ?? resolveVerificationMaxAttempts();
  const cutoff = new Date(now.getTime() - staleDays * 86_400_000);

  const staleCars = await CarrosRepository.getActiveStaleSince(cutoff, limit);
  return enqueueCarroRowsForVerification(staleCars, maxAttempts, now);
}

/**
 * Re-enqueues active ads whose `last_seen_at` has fallen behind (e.g. off main crawler pages)
 * so the verifier can re-check availability and sync current prices.
 */
export async function enqueueUnseenCarrosForPriceResync(opts?: {
  seenDays?: number;
  limit?: number;
  maxAttempts?: number;
  now?: Date;
}): Promise<{
  scanned: number;
  created: number;
  requeued: number;
  skipped: number;
}> {
  const now = opts?.now ?? new Date();
  const seenDays = opts?.seenDays ?? resolveVerificationStaleDays();
  const limit = opts?.limit ?? 10_000;
  const maxAttempts = opts?.maxAttempts ?? resolveVerificationMaxAttempts();
  const cutoff = new Date(now.getTime() - seenDays * 86_400_000);

  const unseenCars = await CarrosRepository.getActivePastHardTtl(cutoff, limit);
  return enqueueCarroRowsForVerification(unseenCars, maxAttempts, now);
}

export async function processVerificationQueueBatch(opts?: {
  batchSize?: number;
  concurrency?: number;
  navDelayMs?: number;
  retryBaseMinutes?: number;
  lockTimeoutMinutes?: number;
  now?: Date;
  browserSession?: VerificationBrowserSession;
  verifyBatchFn?: (
    refs: string[],
  ) => Promise<Map<string, ListingAvailabilityResult>>;
}): Promise<{
  reclaimed: number;
  claimed: number;
  verifiedActive: number;
  pricesUpdated: number;
  deactivated: number;
  retried: number;
  needsReview: number;
  skipped: number;
}> {
  const now = opts?.now ?? new Date();
  const batchSize = opts?.batchSize ?? resolveVerificationBatchSize();
  const concurrency = opts?.concurrency ?? resolveVerificationConcurrency();
  const navDelayMs = opts?.navDelayMs ?? resolveVerificationNavDelayMs();
  const retryBaseMinutes =
    opts?.retryBaseMinutes ?? resolveVerificationRetryBaseMinutes();
  const lockTimeoutMinutes =
    opts?.lockTimeoutMinutes ?? resolveVerificationLockTimeoutMinutes();

  const lockedBefore = new Date(now.getTime() - lockTimeoutMinutes * 60_000);
  const reclaimed = await CarrosRepository.reclaimStaleVerificationLocks(
    lockedBefore,
    now,
  );

  const claimed = await CarrosRepository.claimPendingVerificationItems(
    batchSize,
    now,
  );
  if (claimed.length === 0) {
    return {
      reclaimed,
      claimed: 0,
      verifiedActive: 0,
      pricesUpdated: 0,
      deactivated: 0,
      retried: 0,
      needsReview: 0,
      skipped: 0,
    };
  }

  let verifiedActive = 0;
  let pricesUpdated = 0;
  let deactivated = 0;
  let retried = 0;
  let needsReview = 0;
  let skipped = 0;

  const toVerify: Array<{ item: (typeof claimed)[number]; car: CarroRow }> = [];

  await runBounded(claimed, 6, async (item) => {
    let car = item.carroId
      ? await CarrosRepository.getById(item.carroId).catch(() => null)
      : null;
    if (!car && item.carRef) {
      const byRef = await CarrosRepository.getByRef(item.carRef).catch(() => []);
      car = byRef[0] ?? null;
    }

    if (
      !car ||
      car.isHidden ||
      (Boolean(car.listingStatus) && car.listingStatus !== "active")
    ) {
      await CarrosRepository.updateVerificationQueueItem(item.id, {
        status: "deactivated",
        lastResult: "already_inactive",
        lastReason: "car_not_active",
        lastError: "",
        lockedAt: null,
        nextAttemptAt: null,
        completedAt: now,
      });
      skipped++;
      return;
    }

    if (
      item.source === "stale_auto" &&
      car.lastVerifiedAt &&
      item.enqueuedAt &&
      car.lastVerifiedAt.getTime() > item.enqueuedAt.getTime()
    ) {
      await CarrosRepository.updateVerificationQueueItem(item.id, {
        status: "verified_active",
        lastResult: "active",
        lastReason: "refreshed_by_crawler",
        lastError: "",
        lockedAt: null,
        nextAttemptAt: null,
        completedAt: now,
      });
      skipped++;
      return;
    }

    toVerify.push({ item, car });
  });

  if (toVerify.length === 0) {
    return {
      reclaimed,
      claimed: claimed.length,
      verifiedActive,
      pricesUpdated,
      deactivated,
      retried,
      needsReview,
      skipped,
    };
  }

  const refs = [...new Set(toVerify.map((entry) => entry.car.ref))];
  const verifyFn =
    opts?.verifyBatchFn ??
    ((targetRefs: string[]) =>
      verifyRefsDirectly(targetRefs, {
        concurrency,
        navDelayMs,
        browserSession: opts?.browserSession,
      }));
  const results = await verifyFn(refs);

  await runBounded(toVerify, 6, async ({ item, car }) => {
    const res = results.get(item.carRef) ??
      results.get(car.ref) ?? {
        status: "unknown" as const,
        reason: "unchecked",
      };
    const nextAttempts = item.attempts + 1;

    if (res.status === "inactive") {
      await CarrosRepository.markListingUnavailable(car, res.reason, now);
      await CarrosRepository.resolveReportsByRef(
        car.ref,
        "confirmed_unavailable",
        res.reason,
        now,
      );
      await CarrosRepository.updateVerificationQueueItem(item.id, {
        status: "deactivated",
        attempts: nextAttempts,
        lastResult: "inactive",
        lastReason: res.reason,
        lastError: "",
        lastAttemptAt: now,
        completedAt: now,
        lockedAt: null,
        nextAttemptAt: null,
      });
      deactivated++;
      return;
    }

    if (res.status === "active") {
      const syncRes = await CarrosRepository.syncVerifiedListing(
        car,
        res.snapshot,
        now,
        false,
      );
      if (syncRes.priceChanged) {
        pricesUpdated++;
        Logger.info(
          {
            carroId: car.id,
            ref: car.ref,
            previousPrice: syncRes.previousPrice,
            newPrice: syncRes.newPrice,
            priceSource: res.snapshot?.priceSource,
          },
          "Updated listing price during verification",
        );
      }
      await CarrosRepository.resolveReportsByRef(
        car.ref,
        "confirmed_active",
        res.reason,
        now,
      );
      await CarrosRepository.updateVerificationQueueItem(item.id, {
        status: "verified_active",
        attempts: nextAttempts,
        lastResult: "active",
        lastReason: res.reason,
        lastError: "",
        lastAttemptAt: now,
        completedAt: now,
        lockedAt: null,
        nextAttemptAt: null,
        ...(syncRes.priceChanged ? { price: syncRes.newPrice } : {}),
      });
      verifiedActive++;
      return;
    }

    // Never touch carros_temp.last_verified_at and never deactivate on unknown
    const maxAttempts = Math.max(
      1,
      item.maxAttempts || resolveVerificationMaxAttempts(),
    );
    const diagnostic = buildDiagnosticError(res);

    if (nextAttempts < maxAttempts) {
      const nextAttemptAt = new Date(
        now.getTime() + computeRetryDelayMs(nextAttempts, retryBaseMinutes),
      );
      await CarrosRepository.updateVerificationQueueItem(item.id, {
        status: "pending",
        attempts: nextAttempts,
        lastResult: "unknown",
        lastReason: res.reason,
        lastError: diagnostic,
        lastAttemptAt: now,
        nextAttemptAt,
        lockedAt: null,
      });
      retried++;
    } else {
      await CarrosRepository.updateVerificationQueueItem(item.id, {
        status: "needs_review",
        attempts: nextAttempts,
        lastResult: "unknown",
        lastReason: res.reason,
        lastError: diagnostic,
        lastAttemptAt: now,
        completedAt: now,
        lockedAt: null,
        nextAttemptAt: null,
      });
      Logger.warn(
        {
          carroId: car.id,
          ref: car.ref,
          attempts: nextAttempts,
          reason: res.reason,
          diagnostic,
        },
        "Listing verification exhausted retries; marked for manual review",
      );
      needsReview++;
    }
  });

  return {
    reclaimed,
    claimed: claimed.length,
    verifiedActive,
    pricesUpdated,
    deactivated,
    retried,
    needsReview,
    skipped,
  };
}
