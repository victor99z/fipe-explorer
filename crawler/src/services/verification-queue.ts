import puppeteer from "puppeteer-extra";
import StealthPlugin from "puppeteer-extra-plugin-stealth";
import type { Page } from "puppeteer";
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

export function resolveVerificationStaleDays(): number {
  const raw = parseInt(process.env.VERIFICATION_QUEUE_STALE_DAYS ?? "3", 10);
  return Number.isFinite(raw) && raw >= 1 ? raw : 3;
}

export function resolveVerificationBatchSize(): number {
  const raw = parseInt(process.env.VERIFICATION_BATCH_SIZE ?? "15", 10);
  if (!Number.isFinite(raw)) return 15;
  return Math.max(1, Math.min(100, raw));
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
  const raw = parseInt(process.env.VERIFICATION_NAV_DELAY_MS ?? "1500", 10);
  return Number.isFinite(raw) && raw >= 250 ? raw : 1500;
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

export async function verifyRefsDirectly(
  refs: string[],
  opts?: { navDelayMs?: number; httpConcurrency?: number },
): Promise<Map<string, ListingAvailabilityResult>> {
  const uniqueRefs = [...new Set(refs.map((r) => r.trim()).filter(Boolean))];
  const results = new Map<string, ListingAvailabilityResult>();
  if (uniqueRefs.length === 0) return results;

  const httpConcurrency = opts?.httpConcurrency ?? 4;
  const navDelayMs = opts?.navDelayMs ?? resolveVerificationNavDelayMs();

  const httpChecks = await runHttpChecksWithConcurrency(uniqueRefs, httpConcurrency);
  const unknownRefs: string[] = [];
  for (const entry of httpChecks) {
    results.set(entry.ref, entry.res);
    if (entry.res.status === "unknown") {
      unknownRefs.push(entry.ref);
    }
  }

  if (unknownRefs.length === 0) return results;

  const browser = await puppeteer.launch({ ...init_conf });
  try {
    let page = await browser.newPage();
    await configurePage(page);

    for (let i = 0; i < unknownRefs.length; i++) {
      const ref = unknownRefs[i]!;
      let res: ListingAvailabilityResult;
      try {
        res = await checkListingUrlWithPuppeteerPage(page, ref);
      } catch (err) {
        res = {
          status: "unknown",
          reason: "puppeteer_error",
          pageTitle: err instanceof Error ? err.message.slice(0, 180) : undefined,
          checkedVia: "puppeteer",
        };
      }
      results.set(ref, res);

      if (res.reason === "puppeteer_error" && i + 1 < unknownRefs.length) {
        await page.close().catch(() => undefined);
        page = await browser.newPage();
        await configurePage(page);
      }

      if (i + 1 < unknownRefs.length) {
        await new Promise((r) => setTimeout(r, navDelayMs));
      }
    }
  } catch (err) {
    Logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "Puppeteer verification pass encountered an error",
    );
  } finally {
    await browser.close().catch(() => undefined);
  }

  return results;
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
  const limit = opts?.limit ?? 500;
  const maxAttempts = opts?.maxAttempts ?? resolveVerificationMaxAttempts();
  const cutoff = new Date(now.getTime() - staleDays * 86_400_000);

  const staleCars = await CarrosRepository.getActiveStaleSince(cutoff, limit);
  let created = 0;
  let requeued = 0;
  let skipped = 0;

  for (const car of staleCars) {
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
  }

  return {
    scanned: staleCars.length,
    created,
    requeued,
    skipped,
  };
}

export async function processVerificationQueueBatch(opts?: {
  batchSize?: number;
  navDelayMs?: number;
  retryBaseMinutes?: number;
  lockTimeoutMinutes?: number;
  now?: Date;
  verifyBatchFn?: (
    refs: string[],
  ) => Promise<Map<string, ListingAvailabilityResult>>;
}): Promise<{
  reclaimed: number;
  claimed: number;
  verifiedActive: number;
  deactivated: number;
  retried: number;
  needsReview: number;
  skipped: number;
}> {
  const now = opts?.now ?? new Date();
  const batchSize = opts?.batchSize ?? resolveVerificationBatchSize();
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
      deactivated: 0,
      retried: 0,
      needsReview: 0,
      skipped: 0,
    };
  }

  let verifiedActive = 0;
  let deactivated = 0;
  let retried = 0;
  let needsReview = 0;
  let skipped = 0;

  const toVerify: Array<{ item: (typeof claimed)[number]; car: CarroRow }> = [];

  for (const item of claimed) {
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
      continue;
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
      continue;
    }

    toVerify.push({ item, car });
  }

  if (toVerify.length === 0) {
    return {
      reclaimed,
      claimed: claimed.length,
      verifiedActive,
      deactivated,
      retried,
      needsReview,
      skipped,
    };
  }

  const refs = [...new Set(toVerify.map((entry) => entry.car.ref))];
  const verifyFn =
    opts?.verifyBatchFn ??
    ((targetRefs: string[]) => verifyRefsDirectly(targetRefs, { navDelayMs }));
  const results = await verifyFn(refs);

  for (const { item, car } of toVerify) {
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
      continue;
    }

    if (res.status === "active") {
      await CarrosRepository.touchVerified(car.id, now, false);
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
      });
      verifiedActive++;
      continue;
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
  }

  return {
    reclaimed,
    claimed: claimed.length,
    verifiedActive,
    deactivated,
    retried,
    needsReview,
    skipped,
  };
}
