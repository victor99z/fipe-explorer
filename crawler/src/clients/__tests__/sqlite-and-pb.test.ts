import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { setAdapter } from "../db";
import { SqliteAdapter } from "../sqlite-adapter";
import { PocketBaseAdapter, PB_CAR_COLLECTIONS } from "../pocketbase-adapter";
import { CarrosRepository } from "../../repository/carros-repository";
import { CrawlerRunsRepository } from "../../repository/crawler-runs-repository";
import { doesCarMatchAlert } from "../../services/alert-matcher";
import {
  createAdaptiveThrottleState,
  enqueueStaleCarrosForVerification,
  enqueueUnseenCarrosForPriceResync,
  evaluateBatchThrottle,
  isNightWindow,
  processVerificationQueueBatch,
  resolveEffectiveVerificationProfile,
  shouldSkipHttpPrecheck,
} from "../../services/verification-queue";
import type { CarAlertRow } from "../db-adapter";

describe("SqliteAdapter & Repositories integration", () => {
  let adapter: SqliteAdapter;

  beforeEach(async () => {
    adapter = new SqliteAdapter(":memory:");
    setAdapter(adapter);
    await adapter.ensureSchema();
    await CrawlerRunsRepository.init();
  });

  afterEach(() => {
    setAdapter(null);
    adapter.close();
  });

  test("seeds regional olx and webmotors listings including Joinville and Curitiba", async () => {
    const listings = await CarrosRepository.getAllListings();
    expect(listings.map((l) => l.name)).toEqual([
      "olx-blumenau",
      "olx-carros",
      "olx-curitiba",
      "olx-florianopolis",
      "olx-jaragua-do-sul",
      "webmotors-blumenau",
      "webmotors-carros",
      "webmotors-curitiba",
      "webmotors-florianopolis",
      "webmotors-jaragua-do-sul",
    ]);
    expect(listings.every((l) => l.active)).toBe(true);
  });

  test("deactivates unseen active listings and records status_change snapshot", async () => {
    const oldCar = await CarrosRepository.create({
      ref: "https://pr.olx.com.br/regiao-de-curitiba/autos-e-pecas/carros-vans-e-utilitarios/onix-123",
      text_description: "Chevrolet Onix LT 2021",
      id_listing: "listing-olx-curitiba",
      features: {
        price: 68900,
        year: 2021,
        mileage_km: 41000,
        brand: "Chevrolet",
        model: "Onix",
        city: "Curitiba",
        state: "PR",
      },
    });

    const staleCutoff = new Date(Date.now() + 60_000);
    const deactivated = await CarrosRepository.deactivateUnseenForListing(
      "listing-olx-curitiba",
      staleCutoff,
    );
    expect(deactivated).toBe(1);

    const updatedRow = await CarrosRepository.getById(oldCar.id);
    expect(updatedRow?.listingStatus).toBe("inactive");

    const history = await CarrosRepository.getHistoryByRef(oldCar.ref);
    expect(history.some((h) => h.eventType === "status_change")).toBe(true);
  });

  test("upserts car by ref, preserves curation flags, and tracks price/km history", async () => {
    const ref =
      "https://sc.olx.com.br/norte-de-santa-catarina/autos-e-pecas/hb20-diamond-plus-2021";
    const created = await CarrosRepository.create({
      ref,
      text_description: "Hyundai HB20 1.0 TGDI Diamond Plus 2021",
      id_listing: "listing-olx-carros",
      images: ["https://img.olx.com.br/a.jpg"],
      features: {
        price: 86900,
        year: 2021,
        mileage_km: 42000,
        brand: "Hyundai",
        model: "HB20",
        version: "Diamond Plus 1.0 TGDI",
        transmission: "Automático",
        fuel: "Flex",
        city: "Joinville",
        fipe_price: 85000,
        fipe_code: "015187-4",
        fipe_diff_pct: 2.2,
      },
    });

    await CarrosRepository.update(created.id, {
      is_favorite: true,
      notes: "Visitar sábado",
    });

    // Second scrape with price drop & km update
    await CarrosRepository.create({
      ref,
      text_description: "Hyundai HB20 1.0 TGDI Diamond Plus 2021",
      id_listing: "listing-olx-carros",
      images: ["https://img.olx.com.br/a.jpg"],
      features: {
        price: 81900,
        year: 2021,
        mileage_km: 42500,
        brand: "Hyundai",
        model: "HB20",
        version: "Diamond Plus 1.0 TGDI",
        fipe_price: 85000,
        fipe_code: "015187-4",
        fipe_diff_pct: -3.6,
      },
    });

    const row = await CarrosRepository.getById(created.id);
    expect(row?.price).toBe(81900);
    expect(row?.initialPrice).toBe(86900);
    expect(row?.lowestPrice).toBe(81900);
    expect(row?.highestPrice).toBe(86900);
    expect(row?.priceChangesCount).toBe(1);
    expect(row?.isFavorite).toBe(true);
    expect(row?.notes).toBe("Visitar sábado");

    const history = await CarrosRepository.getHistoryByRef(ref, 10);
    expect(history).toHaveLength(2);
    expect(history.map((h) => h.eventType)).toContain("first_seen");
    expect(history.map((h) => h.eventType)).toContain("price_change");
    const dropEntry = history.find((h) => h.eventType === "price_change");
    expect(dropEntry?.previousPrice).toBe(86900);
    expect(dropEntry?.priceDelta).toBe(-5000);
    expect(dropEntry?.mileageKm).toBe(42500);
  });

  test("evaluates car alerts on new listing and price drop with deduplication", async () => {
    adapter
      .getDatabase()
      .prepare(
        `INSERT INTO car_alerts (
          id, user_id, name, active, search_query, min_year, max_year, max_price, max_km,
          only_below_fipe, notify_on_new, notify_on_price_drop
        ) VALUES (?, ?, ?, 1, ?, 2021, 2021, 85000, 60000, 1, 1, 1)`,
      )
      .run("alert-hb20", "user-1", "HB20 2021 Diamond Plus", "hb20 diamond plus");

    const ref = "https://www.webmotors.com.br/comprar/hyundai/hb20/2021/12345";

    // First seen above max_price and above FIPE -> no match
    await CarrosRepository.create({
      ref,
      text_description: "Hyundai HB20 1.0 TGDI Diamond Plus 2021",
      id_listing: "listing-webmotors-carros",
      images: [],
      features: {
        price: 87900,
        year: 2021,
        mileage_km: 48000,
        brand: "Hyundai",
        model: "HB20",
        version: "Diamond Plus",
        fipe_price: 85000,
        fipe_diff_pct: 3.4,
      },
    });

    const countBefore = adapter
      .getDatabase()
      .prepare("SELECT COUNT(*) as cnt FROM car_alert_notifications")
      .get() as { cnt: number };
    expect(countBefore.cnt).toBe(0);

    // Price drops into alert budget and below FIPE -> triggers price_drop notification
    await CarrosRepository.create({
      ref,
      text_description: "Hyundai HB20 1.0 TGDI Diamond Plus 2021",
      id_listing: "listing-webmotors-carros",
      images: [],
      features: {
        price: 82500,
        year: 2021,
        mileage_km: 48000,
        brand: "Hyundai",
        model: "HB20",
        version: "Diamond Plus",
        fipe_price: 85000,
        fipe_diff_pct: -2.9,
      },
    });

    const notifs = adapter
      .getDatabase()
      .prepare("SELECT * FROM car_alert_notifications")
      .all() as Array<{ trigger_type: string; price: number; previous_price: number }>;
    expect(notifs).toHaveLength(1);
    expect(notifs[0]?.trigger_type).toBe("price_drop");
    expect(notifs[0]?.price).toBe(82500);
    expect(notifs[0]?.previous_price).toBe(87900);
  });

  test("records crawler runs and logs", async () => {
    const run = await CrawlerRunsRepository.create("olx-carros");
    await CrawlerRunsRepository.log({
      level: "info",
      message: "Scraped page 1",
      context: { count: 12 },
    });
    await CrawlerRunsRepository.finish(run.id, {
      status: "completed",
      pagesCrawled: 1,
      listingsScraped: 12,
      errors: 0,
    });

    const runs = await CrawlerRunsRepository.getLatest(5);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.status).toBe("completed");
    expect(runs[0]?.listingsScraped).toBe(12);

    const logs = await CrawlerRunsRepository.getLatestLogs(10);
    expect(logs.length).toBeGreaterThanOrEqual(1);
  });

  test("blocks hidden, unavailable, and tombstoned refs from crawler re-insertion or reactivation", async () => {
    const refHidden = "https://sc.olx.com.br/d/carros/civic-hidden-111";
    const created = await CarrosRepository.create({
      ref: refHidden,
      text_description: "Honda Civic EXL 2020",
      id_listing: "listing-olx-carros",
      features: {
        price: 105000,
        year: 2020,
        mileage_km: 52000,
        published_at: "2026-11-20T12:00:00.000Z",
      },
    });
    expect(created.skipped).toBe(false);

    // Mark hidden via repository update (simulating admin hide)
    await CarrosRepository.update(created.id, { is_hidden: true });
    expect(await adapter.isRefBlocked(refHidden)).toBe(true);

    // Re-scraping the same ref must skip without changing price or unhiding
    const rescrapeHidden = await CarrosRepository.create({
      ref: refHidden,
      text_description: "Honda Civic EXL 2020 alterado",
      id_listing: "listing-olx-carros",
      features: { price: 99000, year: 2020, mileage_km: 53000 },
    });
    expect(rescrapeHidden.skipped).toBe(true);
    const afterHidden = await CarrosRepository.getById(created.id);
    expect(afterHidden?.isHidden).toBe(true);
    expect(afterHidden?.price).toBe(105000);

    // Tombstone ref directly in car_blocked_refs (e.g. deleted from carros_temp + blocked)
    const deletedRef = "https://sc.olx.com.br/d/carros/polo-deleted-222";
    await CarrosRepository.blockRef(deletedRef, "admin_deleted", "old-id", "admin");
    const rescrapeBlocked = await CarrosRepository.create({
      ref: deletedRef,
      text_description: "VW Polo 2022",
      id_listing: "listing-olx-carros",
      features: { price: 78000, year: 2022, mileage_km: 30000 },
    });
    expect(rescrapeBlocked.skipped).toBe(true);
    expect(await adapter.findCarroByRef(deletedRef)).toBeNull();
  });

  test("preserves earliest published_at across rescrapes and handles unavailable report flow", async () => {
    const ref = "https://www.webmotors.com.br/comprar/hyundai/creta/2022/777888";
    const first = await CarrosRepository.create({
      ref,
      text_description: "Hyundai Creta Platinum 2022",
      id_listing: "listing-webmotors-carros",
      features: {
        price: 118000,
        year: 2022,
        mileage_km: 31000,
        published_at: "2026-11-15T15:00:00.000Z",
      },
    });

    // Later scrape sees a newer date -> earliest published_at stays intact
    await CarrosRepository.create({
      ref,
      text_description: "Hyundai Creta Platinum 2022",
      id_listing: "listing-webmotors-carros",
      features: {
        price: 116500,
        year: 2022,
        mileage_km: 31000,
        published_at: "2026-11-29T10:00:00.000Z",
      },
    });

    const row = await CarrosRepository.getById(first.id);
    expect(row?.publishedAt?.toISOString()).toBe("2026-11-15T15:00:00.000Z");

    // Simulate pending user availability report in SQLite
    const now = new Date();
    adapter
      .getDatabase()
      .prepare(
        `INSERT INTO car_availability_reports (
          carro_id, car_ref, car_title, reason, reporter_user, reporter_fingerprint,
          dedup_key, status, created, updated
        ) VALUES (?, ?, ?, 'sold', 'u1', 'fp1', ?, 'pending', ?, ?)`,
      )
      .run(first.id, ref, "Hyundai Creta", `${first.id}::u1`, now.toISOString(), now.toISOString());

    const pending = await CarrosRepository.getPendingReports(10);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.carRef).toBe(ref);

    if (row) {
      await CarrosRepository.markListingUnavailable(row, "http_404", now);
    }
    const resolved = await CarrosRepository.resolveReportsByRef(
      ref,
      "confirmed_unavailable",
      "http_404",
      now,
    );
    expect(resolved).toBe(1);
    expect(await CarrosRepository.getPendingReports(10)).toHaveLength(0);
    expect(await adapter.isRefBlocked(ref)).toBe(true);

    // Crawler must NOT reactivate confirmed unavailable listing
    const retryCrawl = await CarrosRepository.create({
      ref,
      text_description: "Hyundai Creta Platinum 2022",
      id_listing: "listing-webmotors-carros",
      features: { price: 116500, year: 2022, mileage_km: 31000 },
    });
    expect(retryCrawl.skipped).toBe(true);
  });

  test("verification queue enqueues >=3d stale active cars, deactivates inactive, retries unknown to needs_review without touching last_verified_at, and handles crawler refresh", async () => {
    const now = new Date("2026-12-08T12:00:00.000Z");
    const fourDaysAgo = new Date(now.getTime() - 4 * 86_400_000).toISOString();
    const oneDayAgo = new Date(now.getTime() - 1 * 86_400_000).toISOString();

    const deadCar = await CarrosRepository.create({
      ref: "https://sc.olx.com.br/norte-de-santa-catarina/autos-e-pecas/carros-vans-e-utilitarios/hb20-dead-1555919180",
      text_description: "Hyundai HB20 Vision 2022",
      id_listing: "listing-olx-carros",
      features: { price: 69900, year: 2022, mileage_km: 32000, city: "Joinville" },
    });
    const liveCar = await CarrosRepository.create({
      ref: "https://sc.olx.com.br/norte-de-santa-catarina/autos-e-pecas/carros-vans-e-utilitarios/onix-live-998877",
      text_description: "Chevrolet Onix LT 2022",
      id_listing: "listing-olx-carros",
      features: { price: 72000, year: 2022, mileage_km: 28000, city: "Joinville" },
    });
    const blockedCar = await CarrosRepository.create({
      ref: "https://sc.olx.com.br/norte-de-santa-catarina/autos-e-pecas/carros-vans-e-utilitarios/polo-blocked-112233",
      text_description: "VW Polo TSI 2023",
      id_listing: "listing-olx-carros",
      features: { price: 89000, year: 2023, mileage_km: 19000, city: "Joinville" },
    });
    const freshCar = await CarrosRepository.create({
      ref: "https://sc.olx.com.br/norte-de-santa-catarina/autos-e-pecas/carros-vans-e-utilitarios/argo-fresh-445566",
      text_description: "Fiat Argo 2023",
      id_listing: "listing-olx-carros",
      features: { price: 66000, year: 2023, mileage_km: 15000, city: "Joinville" },
    });
    const hiddenCar = await CarrosRepository.create({
      ref: "https://sc.olx.com.br/norte-de-santa-catarina/autos-e-pecas/carros-vans-e-utilitarios/kwid-hidden-778899",
      text_description: "Renault Kwid 2021",
      id_listing: "listing-olx-carros",
      features: { price: 45000, year: 2021, mileage_km: 50000, city: "Joinville" },
    });
    await CarrosRepository.update(hiddenCar.id, { is_hidden: true });

    const db = adapter.getDatabase();
    for (const id of [deadCar.id, liveCar.id, blockedCar.id, hiddenCar.id]) {
      db.prepare("UPDATE carros_temp SET last_seen_at = ?, last_verified_at = ? WHERE id = ?").run(
        fourDaysAgo,
        fourDaysAgo,
        id,
      );
    }
    db.prepare("UPDATE carros_temp SET last_seen_at = ?, last_verified_at = ? WHERE id = ?").run(
      oneDayAgo,
      oneDayAgo,
      freshCar.id,
    );

    // Pending community report on deadCar must be resolved when queue deactivates it
    db.prepare(
      `INSERT INTO car_availability_reports (
        carro_id, car_ref, car_title, reason, reporter_user, reporter_fingerprint,
        dedup_key, status, created, updated
      ) VALUES (?, ?, ?, 'unavailable', 'u1', 'fp1', ?, 'pending', ?, ?)`,
    ).run(deadCar.id, deadCar.ref, "HB20", `${deadCar.id}::u1`, fourDaysAgo, fourDaysAgo);

    const enq = await enqueueStaleCarrosForVerification({
      staleDays: 3,
      maxAttempts: 3,
      now,
    });
    expect(enq).toEqual({ scanned: 3, created: 3, requeued: 0, skipped: 0 });
    expect(await CarrosRepository.getVerificationQueueItemByRef(freshCar.ref)).toBeNull();
    expect(await CarrosRepository.getVerificationQueueItemByRef(hiddenCar.ref)).toBeNull();

    // First batch: dead -> inactive, live -> active, blocked -> unknown (attempt 1/3)
    const batch1 = await processVerificationQueueBatch({
      batchSize: 10,
      now,
      retryBaseMinutes: 15,
      verifyBatchFn: async () =>
        new Map([
          [deadCar.ref, { status: "inactive", reason: "puppeteer_unavailable_marker" }],
          [liveCar.ref, { status: "active", reason: "puppeteer_live" }],
          [
            blockedCar.ref,
            {
              status: "unknown",
              reason: "puppeteer_http_403",
              httpStatus: 403,
              pageTitle: "Attention Required! | Cloudflare",
              checkedVia: "puppeteer",
            },
          ],
        ]),
    });

    expect(batch1).toEqual({
      reclaimed: 0,
      claimed: 3,
      verifiedActive: 1,
      pricesUpdated: 0,
      deactivated: 1,
      retried: 1,
      needsReview: 0,
      skipped: 0,
    });

    const deadAfter = await CarrosRepository.getById(deadCar.id);
    expect(deadAfter?.listingStatus).toBe("unavailable");
    expect(await adapter.isRefBlocked(deadCar.ref)).toBe(true);
    expect((await CarrosRepository.getHistoryByRef(deadCar.ref)).some((h) => h.eventType === "status_change")).toBe(true);
    expect(await CarrosRepository.getPendingReports(10)).toHaveLength(0);
    expect((await CarrosRepository.getVerificationQueueItemByRef(deadCar.ref))?.status).toBe("deactivated");

    const liveAfter = await CarrosRepository.getById(liveCar.id);
    expect(liveAfter?.listingStatus).toBe("active");
    expect(liveAfter?.lastVerifiedAt?.toISOString()).toBe(now.toISOString());
    expect((await CarrosRepository.getVerificationQueueItemByRef(liveCar.ref))?.status).toBe("verified_active");

    const blockedAfter1 = await CarrosRepository.getById(blockedCar.id);
    expect(blockedAfter1?.listingStatus).toBe("active");
    expect(blockedAfter1?.lastVerifiedAt?.toISOString()).toBe(fourDaysAgo);
    const blockedQueue1 = await CarrosRepository.getVerificationQueueItemByRef(blockedCar.ref);
    expect(blockedQueue1?.status).toBe("pending");
    expect(blockedQueue1?.attempts).toBe(1);
    expect(blockedQueue1?.lastError).toContain("HTTP 403");
    expect(blockedQueue1?.nextAttemptAt?.getTime()).toBe(now.getTime() + 15 * 60_000);

    // Attempt 2 at +15m -> still unknown, next retry in +60m
    const t2 = new Date(now.getTime() + 16 * 60_000);
    const batch2 = await processVerificationQueueBatch({
      batchSize: 10,
      now: t2,
      retryBaseMinutes: 15,
      verifyBatchFn: async () =>
        new Map([
          [blockedCar.ref, { status: "unknown", reason: "puppeteer_http_403", httpStatus: 403, checkedVia: "puppeteer" }],
        ]),
    });
    expect(batch2.retried).toBe(1);
    const blockedQueue2 = await CarrosRepository.getVerificationQueueItemByRef(blockedCar.ref);
    expect(blockedQueue2?.attempts).toBe(2);
    expect(blockedQueue2?.nextAttemptAt?.getTime()).toBe(t2.getTime() + 60 * 60_000);

    // Attempt 3 at +76m -> transitions to needs_review; car stays active with untouched last_verified_at
    const t3 = new Date(t2.getTime() + 61 * 60_000);
    const batch3 = await processVerificationQueueBatch({
      batchSize: 10,
      now: t3,
      retryBaseMinutes: 15,
      verifyBatchFn: async () =>
        new Map([
          [blockedCar.ref, { status: "unknown", reason: "puppeteer_anti_bot_challenge", checkedVia: "puppeteer" }],
        ]),
    });
    expect(batch3.needsReview).toBe(1);
    expect((await CarrosRepository.getVerificationQueueItemByRef(blockedCar.ref))?.status).toBe("needs_review");
    expect((await CarrosRepository.getById(blockedCar.id))?.lastVerifiedAt?.toISOString()).toBe(fourDaysAgo);

    // Auto enqueue must NOT overwrite needs_review, whereas manual enqueue resets it with priority 10
    const autoAgain = await enqueueStaleCarrosForVerification({ staleDays: 3, now: t3 });
    expect(autoAgain.skipped).toBeGreaterThanOrEqual(1);
    expect((await CarrosRepository.getVerificationQueueItemByRef(blockedCar.ref))?.status).toBe("needs_review");

    const manualReset = await CarrosRepository.enqueueVerificationItem(
      {
        carroId: blockedCar.id,
        carRef: blockedCar.ref,
        carTitle: "VW Polo TSI 2023",
        portal: "OLX Carros",
        city: "Joinville",
        price: 89000,
        staleDays: 4,
        source: "admin_manual",
        priority: 10,
        maxAttempts: 3,
        now: t3,
      },
      { forceResetNeedsReview: true },
    );
    expect(manualReset.action).toBe("requeued");
    const resetQueue = await CarrosRepository.getVerificationQueueItemByRef(blockedCar.ref);
    expect(resetQueue?.status).toBe("pending");
    expect(resetQueue?.priority).toBe(10);

    // Simulate stale processing lock reclamation
    db.prepare("UPDATE car_verification_queue SET status = 'processing', locked_at = ? WHERE car_ref = ?").run(
      new Date(t3.getTime() - 20 * 60_000).toISOString(),
      blockedCar.ref,
    );
    let verifyCalledForManual = false;
    const batchManual = await processVerificationQueueBatch({
      batchSize: 10,
      now: t3,
      lockTimeoutMinutes: 15,
      verifyBatchFn: async (refs) => {
        verifyCalledForManual = refs.includes(blockedCar.ref);
        return new Map([[blockedCar.ref, { status: "active", reason: "puppeteer_live" }]]);
      },
    });
    expect(batchManual.reclaimed).toBe(1);
    expect(batchManual.verifiedActive).toBe(1);
    expect(verifyCalledForManual).toBe(true);

    // Stale_auto item refreshed by crawler after enqueuedAt skips verifyBatchFn
    const refreshedCar = await CarrosRepository.create({
      ref: "https://sc.olx.com.br/norte-de-santa-catarina/autos-e-pecas/carros-vans-e-utilitarios/tcross-refresh-555",
      text_description: "VW T-Cross 2022",
      id_listing: "listing-olx-carros",
      features: { price: 102000, year: 2022, mileage_km: 30000, city: "Joinville" },
    });
    const tEnq = new Date(t3.getTime() + 1000);
    await CarrosRepository.enqueueVerificationItem({
      carroId: refreshedCar.id,
      carRef: refreshedCar.ref,
      carTitle: "VW T-Cross 2022",
      portal: "OLX Carros",
      city: "Joinville",
      price: 102000,
      staleDays: 4,
      source: "stale_auto",
      priority: 0,
      maxAttempts: 3,
      now: tEnq,
    });
    await CarrosRepository.touchVerified(
      refreshedCar.id,
      new Date(tEnq.getTime() + 5000),
      true,
    );
    let verifyCalledForRefreshed = false;
    const batchRefreshed = await processVerificationQueueBatch({
      batchSize: 10,
      now: new Date(tEnq.getTime() + 10_000),
      verifyBatchFn: async () => {
        verifyCalledForRefreshed = true;
        return new Map();
      },
    });
    expect(batchRefreshed.skipped).toBe(1);
    expect(verifyCalledForRefreshed).toBe(false);
    expect((await CarrosRepository.getVerificationQueueItemByRef(refreshedCar.ref))?.lastReason).toBe(
      "refreshed_by_crawler",
    );
  });

  test("syncs price drop, FIPE diff, history, alerts, and resyncs unseen cars during queue verification", async () => {
    const db = adapter.getDatabase();
    const now = new Date("2026-12-10T22:00:00.000Z");
    const tenDaysAgo = new Date(now.getTime() - 10 * 86_400_000).toISOString();

    const polo = await CarrosRepository.create({
      ref: "https://sc.olx.com.br/norte-de-santa-catarina/autos-e-pecas/carros-vans-e-utilitarios/vw-polo-comfortline-998811",
      text_description: "Volkswagen Polo Comfortline TSI 1.0 Flex 12V Aut. 2024",
      id_listing: "listing-olx-carros",
      features: {
        price: 86990,
        year: 2024,
        mileage_km: 55000,
        brand: "VW - VolksWagen",
        model: "Polo",
        version: "Comfortline 1.0 TSI Aut.",
        fipe_price: 85661,
        fipe_diff_pct: 1.6,
        city: "Joinville",
      },
    });
    expect(polo.skipped).toBe(false);

    // Simulate an unseen car that was already verified today without updating its price
    db.prepare(
      "UPDATE carros_temp SET first_seen_at = ?, last_seen_at = ?, last_verified_at = ? WHERE id = ?",
    ).run(tenDaysAgo, tenDaysAgo, now.toISOString(), polo.id);

    // Add a matching price-drop alert
    db.prepare(
      `INSERT INTO car_alerts (
        id, user_id, name, active, search_query, brand, model, version, fipe_code,
        city, portal, motorizacao, transmission, fuel, min_year, max_year, min_price,
        max_price, max_km, only_below_fipe, min_fipe_discount_pct,
        notify_on_new, notify_on_price_drop
      ) VALUES (?, ?, ?, 1, '', '', 'Polo', '', '', 'Joinville', '', '', '', '', 2020, 2026, 0, 85000, 80000, 1, 2, 0, 1)`,
    ).run("alert-polo-drop", "user-1", "Polo abaixo FIPE");

    const resync = await enqueueUnseenCarrosForPriceResync({
      seenDays: 3,
      limit: 50,
      now,
    });
    expect(resync.created).toBe(1);

    const resyncedItem = await CarrosRepository.getVerificationQueueItemByRef(polo.ref);
    expect(resyncedItem?.status).toBe("pending");

    const batch = await processVerificationQueueBatch({
      batchSize: 10,
      now: new Date(now.getTime() + 1000),
      verifyBatchFn: async () =>
        new Map([
          [
            polo.ref,
            {
              status: "active",
              reason: "puppeteer_live",
              snapshot: {
                price: 81500,
                mileageKm: 55526,
                publishedAt: "2026-11-24T13:15:00.000Z",
                priceSource: "adview_state",
              },
            },
          ],
        ]),
    });

    expect(batch.verifiedActive).toBe(1);
    expect(batch.pricesUpdated).toBe(1);
    expect(batch.skipped).toBe(0);

    const updatedPolo = await CarrosRepository.getById(polo.id);
    expect(updatedPolo?.price).toBe(81500);
    expect(updatedPolo?.mileageKm).toBe(55526);
    expect(updatedPolo?.fipeDiffPct).toBe(-4.9);
    expect(updatedPolo?.initialPrice).toBe(86990);
    expect(updatedPolo?.lowestPrice).toBe(81500);
    expect(updatedPolo?.highestPrice).toBe(86990);
    expect(updatedPolo?.priceChangesCount).toBe(1);
    expect(updatedPolo?.lastPriceChangeAt?.toISOString()).toBe(
      new Date(now.getTime() + 1000).toISOString(),
    );
    expect(updatedPolo?.publishedAt?.toISOString()).toBe(
      "2026-11-24T13:15:00.000Z",
    );

    const updatedFeatures = JSON.parse(updatedPolo?.features || "{}") as Record<
      string,
      unknown
    >;
    expect(updatedFeatures.price).toBe(81500);
    expect(updatedFeatures.fipe_diff_pct).toBe(-4.9);
    expect(updatedFeatures.mileage_km).toBe(55526);

    const history = await CarrosRepository.getHistoryByRef(polo.ref);
    const priceEvent = history.find((h) => h.eventType === "price_change");
    expect(priceEvent?.price).toBe(81500);
    expect(priceEvent?.previousPrice).toBe(86990);
    expect(priceEvent?.priceDelta).toBe(-5490);
    expect(priceEvent?.fipeDiffPct).toBe(-4.9);

    const notifs = db
      .prepare("SELECT * FROM car_alert_notifications WHERE carro_id = ?")
      .all(polo.id) as Array<Record<string, unknown>>;
    expect(notifs).toHaveLength(1);
    expect(notifs[0]?.trigger_type).toBe("price_drop");
    expect(notifs[0]?.price).toBe(81500);
    expect(notifs[0]?.previous_price).toBe(86990);

    const queueAfter = await CarrosRepository.getVerificationQueueItemByRef(polo.ref);
    expect(queueAfter?.status).toBe("verified_active");
    expect(queueAfter?.price).toBe(81500);
  });
});

describe("alert-matcher unit tests", () => {
  test("matches tokenized model query like hb20 2021 diamond plus", () => {
    const alert: CarAlertRow = {
      id: "a1",
      userId: "u1",
      name: "HB20",
      active: true,
      searchQuery: "hb20 2021 diamond plus",
      brand: "",
      model: "",
      version: "",
      fipeCode: "",
      city: "Joinville",
      portal: "",
      motorizacao: "turbo",
      transmission: "automatico",
      fuel: "Flex",
      minYear: 2021,
      maxYear: 2021,
      minPrice: 0,
      maxPrice: 86000,
      maxKm: 70000,
      onlyBelowFipe: true,
      minFipeDiscountPct: 2,
      notifyOnNew: true,
      notifyOnPriceDrop: true,
      lastCheckedAt: null,
      lastMatchedAt: null,
      matchesCount: 0,
    };

    expect(
      doesCarMatchAlert(
        {
          id: "c1",
          ref: "https://sc.olx.com.br/d/hb20-123",
          title: "Hyundai HB20 Diamond Plus 1.0 Turbo Automático 2021",
          brand: "Hyundai",
          model: "HB20",
          version: "Diamond Plus 1.0 TGDI",
          year: 2021,
          price: 82000,
          mileageKm: 52000,
          transmission: "Automático",
          fuel: "Flex",
          isTurbo: true,
          city: "Joinville",
          fipePrice: 85000,
          fipeDiffPct: -3.5,
        },
        alert,
      ),
    ).toBe(true);

    // Fails when minFipeDiscountPct is not met (-1% < -2%)
    expect(
      doesCarMatchAlert(
        {
          id: "c2",
          ref: "https://sc.olx.com.br/d/hb20-456",
          title: "Hyundai HB20 Diamond Plus 1.0 Turbo Automático 2021",
          brand: "Hyundai",
          model: "HB20",
          year: 2021,
          price: 84150,
          mileageKm: 52000,
          transmission: "Automático",
          fuel: "Flex",
          isTurbo: true,
          city: "Joinville",
          fipePrice: 85000,
          fipeDiffPct: -1.0,
        },
        alert,
      ),
    ).toBe(false);
  });

  test("matches combined automatico_cvt transmission alerts against both Automático and CVT cars", () => {
    const combinedAlert: CarAlertRow = {
      id: "alert-auto-cvt",
      userId: "user-1",
      name: "Automático ou CVT",
      active: true,
      searchQuery: "corolla",
      brand: "Toyota",
      model: "",
      version: "",
      fipeCode: "",
      city: "",
      portal: "",
      motorizacao: "",
      transmission: "automatico_cvt",
      fuel: "",
      minYear: 0,
      maxYear: 0,
      minPrice: 0,
      maxPrice: 0,
      maxKm: 0,
      onlyBelowFipe: false,
      minFipeDiscountPct: 0,
      notifyOnNew: true,
      notifyOnPriceDrop: true,
      lastCheckedAt: null,
      lastMatchedAt: null,
      matchesCount: 0,
    };

    expect(
      doesCarMatchAlert(
        {
          id: "a1",
          ref: "https://sc.olx.com.br/d/corolla-1",
          title: "Toyota Corolla XEi 2.0 Aut. 2020",
          brand: "Toyota",
          model: "Corolla",
          price: 110000,
          transmission: "Automático",
        },
        combinedAlert,
      ),
    ).toBe(true);

    expect(
      doesCarMatchAlert(
        {
          id: "a2",
          ref: "https://sc.olx.com.br/d/corolla-2",
          title: "Toyota Corolla Altis 2.0 CVT 2021",
          brand: "Toyota",
          model: "Corolla",
          price: 120000,
          transmission: "CVT",
        },
        combinedAlert,
      ),
    ).toBe(true);

    expect(
      doesCarMatchAlert(
        {
          id: "a3",
          ref: "https://sc.olx.com.br/d/corolla-3",
          title: "Toyota Corolla GLi 1.8 Manual 2018",
          brand: "Toyota",
          model: "Corolla",
          price: 85000,
          transmission: "Manual",
        },
        combinedAlert,
      ),
    ).toBe(false);
  });
});

describe("PocketBaseAdapter unit tests (mocked client)", () => {
  test("creates missing collections and seeds car_listings", async () => {
    const createdCollections: Array<{ name: string; indexes?: string[] }> = [];
    const createdListings: Array<Record<string, unknown>> = [];

    const mockClient = {
      autoCancellation: () => {},
      authStore: { isValid: true, token: "tok", clear: () => {}, save: () => {} },
      filter: (expr: string) => expr,
      collections: {
        create: async (payload: { name: string; indexes?: string[] }) => {
          createdCollections.push({ name: payload.name, indexes: payload.indexes });
          return { id: `col_${payload.name}`, ...payload };
        },
      },
      collection: (name: string) => ({
        getList: async () => {
          if (createdCollections.some((c) => c.name === name)) {
            return { items: [], totalItems: 0 };
          }
          throw { status: 404 };
        },
        getFullList: async () => [],
        create: async (data: Record<string, unknown>) => {
          if (name === PB_CAR_COLLECTIONS.LISTINGS) {
            createdListings.push(data);
          }
          return { id: "pb-id-1", ...data };
        },
      }),
    };

    const pbAdapter = new PocketBaseAdapter({
      url: "http://127.0.0.1:8090",
      client: mockClient as never,
      uploadImages: false,
    });

    await pbAdapter.ensureSchema();

    expect(createdCollections.map((c) => c.name)).toEqual([
      "car_listings",
      "carros_temp",
      "carros_history",
      "user_car_curation",
      "car_alerts",
      "car_alert_notifications",
      "car_crawler_runs",
      "car_crawler_logs",
      "car_blocked_refs",
      "car_availability_reports",
      "car_verification_queue",
    ]);
    const carrosCol = createdCollections.find((c) => c.name === "carros_temp");
    expect(carrosCol?.indexes?.length).toBeGreaterThanOrEqual(5);
    expect(createdListings.map((l) => l.name)).toEqual([
      "olx-carros",
      "webmotors-carros",
      "olx-curitiba",
      "webmotors-curitiba",
      "olx-blumenau",
      "webmotors-blumenau",
      "olx-jaragua-do-sul",
      "webmotors-jaragua-do-sul",
      "olx-florianopolis",
      "webmotors-florianopolis",
    ]);
  });

  test("patchCarro sends price/FIPE sync fields and getActiveCarrosPastHardTtl paginates across pages", async () => {
    const patchCalls: Array<{ id: string; body: Record<string, unknown> }> = [];
    const seenIso = "2026-11-24T12:00:00.000Z";

    const mockClient = {
      autoCancellation: () => {},
      authStore: { isValid: true, token: "tok", clear: () => {}, save: () => {} },
      filter: (expr: string) => expr,
      collection: () => ({
        update: async (id: string, body: Record<string, unknown>) => {
          patchCalls.push({ id, body });
          return { id, ...body };
        },
        getList: async (page: number) => {
          if (page === 1) {
            return {
              totalPages: 2,
              items: [
                {
                  id: "c1",
                  ref: "https://sc.olx.com.br/d/carros/p1",
                  last_seen_at: seenIso,
                  listing_status: "active",
                  is_hidden: false,
                },
              ],
            };
          }
          if (page === 2) {
            return {
              totalPages: 2,
              items: [
                {
                  id: "c2",
                  ref: "https://sc.olx.com.br/d/carros/p2",
                  last_seen_at: seenIso,
                  listing_status: "active",
                  is_hidden: false,
                },
              ],
            };
          }
          return { totalPages: 2, items: [] };
        },
      }),
    };

    const pbAdapter = new PocketBaseAdapter({
      url: "http://127.0.0.1:8090",
      client: mockClient as never,
      uploadImages: false,
    });

    const now = new Date("2026-12-10T22:00:00.000Z");
    const pub = new Date("2026-11-24T13:15:00.000Z");
    await pbAdapter.patchCarro("c1", {
      price: 81500,
      mileageKm: 55526,
      fipeDiffPct: -4.9,
      initialPrice: 86990,
      lowestPrice: 81500,
      highestPrice: 86990,
      priceChangesCount: 1,
      lastPriceChangeAt: now,
      publishedAt: pub,
      lastVerifiedAt: now,
      updated: now,
    });

    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0]?.body).toEqual({
      price: 81500,
      mileage_km: 55526,
      fipe_diff_pct: -4.9,
      initial_price: 86990,
      lowest_price: 81500,
      highest_price: 86990,
      price_changes_count: 1,
      last_price_change_at: now.toISOString(),
      published_at: pub.toISOString(),
      last_verified_at: now.toISOString(),
    });

    const rows = await pbAdapter.getActiveCarrosPastHardTtl(
      new Date("2026-12-07T00:00:00.000Z"),
      600,
    );
    expect(rows.map((r) => r.id)).toEqual(["c1", "c2"]);
  });
});

describe("verification-queue throughput profile, night schedule & adaptive throttle", () => {
  test("isNightWindow evaluates midnight-wrapping and same-day windows at timezone offset", () => {
    // 22:30 BRT = 01:30Z next day
    expect(isNightWindow(new Date("2026-12-10T01:30:00.000Z"), 23, 7, -3)).toBe(false);
    // 23:15 BRT = 02:15Z next day
    expect(isNightWindow(new Date("2026-12-10T02:15:00.000Z"), 23, 7, -3)).toBe(true);
    // 03:00 BRT = 06:00Z
    expect(isNightWindow(new Date("2026-12-10T06:00:00.000Z"), 23, 7, -3)).toBe(true);
    // 07:00 BRT = 10:00Z (exclusive end)
    expect(isNightWindow(new Date("2026-12-10T10:00:00.000Z"), 23, 7, -3)).toBe(false);

    // Same-day window 01:00..05:00 BRT
    expect(isNightWindow(new Date("2026-12-10T03:30:00.000Z"), 1, 5, -3)).toBe(false); // 00:30 BRT
    expect(isNightWindow(new Date("2026-12-10T05:30:00.000Z"), 1, 5, -3)).toBe(true); // 02:30 BRT
    expect(isNightWindow(new Date("2026-12-10T08:00:00.000Z"), 1, 5, -3)).toBe(false); // 05:00 BRT

    // Disabled when start === end
    expect(isNightWindow(new Date("2026-12-10T06:00:00.000Z"), 23, 23, -3)).toBe(false);
  });

  test("resolveEffectiveVerificationProfile picks day/night defaults and applies throttle reductions", () => {
    const dayDate = new Date("2026-12-09T18:00:00.000Z"); // 15:00 BRT
    const nightDate = new Date("2026-12-10T03:00:00.000Z"); // 00:00 BRT

    const dayProfile = resolveEffectiveVerificationProfile({ now: dayDate });
    expect(dayProfile.mode).toBe("day");
    expect(dayProfile.batchSize).toBe(30);
    expect(dayProfile.concurrency).toBe(2);
    expect(dayProfile.navDelayMs).toBe(900);
    expect(dayProfile.throttled).toBe(false);

    const nightProfile = resolveEffectiveVerificationProfile({ now: nightDate });
    expect(nightProfile.mode).toBe("night");
    expect(nightProfile.batchSize).toBe(60);
    expect(nightProfile.concurrency).toBe(4);
    expect(nightProfile.navDelayMs).toBe(450);

    const level1 = resolveEffectiveVerificationProfile({
      now: nightDate,
      throttle: {
        throttleLevel: 1,
        cleanBatches: 0,
        cooldownUntilMs: nightDate.getTime() + 45_000,
      },
    });
    expect(level1.throttled).toBe(true);
    expect(level1.concurrency).toBe(2);
    expect(level1.navDelayMs).toBe(1500);
    expect(level1.batchSize).toBe(20);
    expect(level1.cooldownMs).toBe(45_000);

    const level2 = resolveEffectiveVerificationProfile({
      now: nightDate,
      throttle: {
        throttleLevel: 2,
        cleanBatches: 0,
        cooldownUntilMs: nightDate.getTime() + 120_000,
      },
    });
    expect(level2.concurrency).toBe(1);
    expect(level2.navDelayMs).toBe(2500);
    expect(level2.batchSize).toBe(15);
    expect(level2.cooldownMs).toBe(120_000);
  });

  test("evaluateBatchThrottle trips on >=20% unknown, escalates, and recovers after 3 clean batches", () => {
    const t0 = 1_700_000_000_000;
    let state = createAdaptiveThrottleState();

    // Trip level 1 (2/10 unknown = 20%)
    const trip1 = evaluateBatchThrottle(
      state,
      { verifiedActive: 5, deactivated: 3, retried: 2, needsReview: 0 },
      t0,
    );
    expect(trip1.tripped).toBe(true);
    expect(trip1.cooldownMs).toBe(60_000);
    expect(trip1.nextState.throttleLevel).toBe(1);
    expect(trip1.nextState.cooldownUntilMs).toBe(t0 + 60_000);
    state = trip1.nextState;

    // Escalate to level 2
    const trip2 = evaluateBatchThrottle(
      state,
      { verifiedActive: 4, deactivated: 2, retried: 3, needsReview: 1 },
      t0 + 65_000,
    );
    expect(trip2.tripped).toBe(true);
    expect(trip2.cooldownMs).toBe(300_000);
    expect(trip2.nextState.throttleLevel).toBe(2);
    state = trip2.nextState;

    // 3 consecutive clean batches (<5% unknown) step down 1 level
    const c1 = evaluateBatchThrottle(
      state,
      { verifiedActive: 10, deactivated: 5, retried: 0, needsReview: 0 },
      t0 + 370_000,
    );
    expect(c1.recovered).toBe(false);
    expect(c1.nextState.throttleLevel).toBe(2);
    expect(c1.nextState.cleanBatches).toBe(1);

    const c2 = evaluateBatchThrottle(
      c1.nextState,
      { verifiedActive: 12, deactivated: 3, retried: 0, needsReview: 0 },
      t0 + 380_000,
    );
    expect(c2.recovered).toBe(false);
    expect(c2.nextState.cleanBatches).toBe(2);

    const c3 = evaluateBatchThrottle(
      c2.nextState,
      { verifiedActive: 11, deactivated: 4, retried: 0, needsReview: 0 },
      t0 + 390_000,
    );
    expect(c3.recovered).toBe(true);
    expect(c3.nextState.throttleLevel).toBe(1);
    expect(c3.nextState.cleanBatches).toBe(0);
  });

  test("shouldSkipHttpPrecheck matches olx.com.br subdomains and respects empty allowlist", () => {
    expect(
      shouldSkipHttpPrecheck(
        "https://sc.olx.com.br/norte-de-santa-catarina/autos-e-pecas/carros-vans-e-utilitarios/hb20-123",
      ),
    ).toBe(true);
    expect(
      shouldSkipHttpPrecheck(
        "https://www.webmotors.com.br/comprar/hyundai/hb20/2022/12345",
      ),
    ).toBe(false);
    expect(
      shouldSkipHttpPrecheck(
        "https://sc.olx.com.br/d/carros/hb20-123",
        [],
      ),
    ).toBe(false);
  });
});
