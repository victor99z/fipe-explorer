import type { Page } from "puppeteer";
import { user_agent } from "../config/puppeteer_conf";
import { detectAntiBotChallenge, flattenJsonLdBlocks } from "../pages/extractors";
import { isValidOlxCarUrl } from "../pages/olx-carros";
import { isValidWebmotorsCarUrl } from "../pages/webmotors-carros";
import { parsePublishedDate } from "../utils/date";
import { parseCurrencyToNumber, parseMileageToKm } from "../utils/number";

export type ListingAvailabilityStatus = "active" | "inactive" | "unknown";

export interface ListingLiveSnapshot {
  price?: number;
  mileageKm?: number;
  publishedAt?: string;
  priceSource?: string;
}

export interface ListingAvailabilityResult {
  status: ListingAvailabilityStatus;
  reason: string;
  httpStatus?: number;
  pageTitle?: string;
  finalUrl?: string;
  checkedVia?: "http" | "puppeteer";
  snapshot?: ListingLiveSnapshot;
}

export interface ListingPageClassificationInput {
  url: string;
  finalUrl?: string;
  httpStatus?: number;
  title?: string;
  headings?: string;
  bodyText?: string;
  html?: string;
  nextData?: Record<string, unknown> | null;
  adViewState?: Record<string, unknown> | null;
  jsonLdBlocks?: unknown[];
  domPriceText?: string | null;
  antiBotReason?: string | null;
  checkedVia: "http" | "puppeteer";
}

export type FetchLike = (
  input: string,
  init?: RequestInit,
) => Promise<{
  status: number;
  url: string;
  text(): Promise<string>;
}>;

const UNAVAILABLE_HTML_PATTERNS: RegExp[] = [
  /a\s+p[aá]gina\s+n[aã]o\s+foi\s+encontrada/i,
  /p[aá]gina\s+n[aã]o\s+foi\s+encontrada/i,
  /n[aã]o\s+conseguimos\s+localizar\s+a\s+p[aá]gina/i,
  /n[aã]o\s+encontramos\s+o\s+an[uú]ncio/i,
  /an[uú]ncio\s+n[aã]o\s+encontrado/i,
  /o\s+an[uú]ncio\s+que\s+voc[eê]\s+procura\s+n[aã]o\s+existe/i,
  /o\s+an[uú]ncio\s+que\s+voc[eê]\s+procura\s+n[aã]o\s+est[aá]\s+mais\s+dispon[ií]vel/i,
  /que\s+pena[!,.]?\s*esse\s+an[uú]ncio\s+n[aã]o\s+existe/i,
  /este\s+an[uú]ncio\s+n[aã]o\s+est[aá]\s+mais\s+dispon[ií]vel/i,
  /este\s+an[uú]ncio\s+(?:foi\s+)?(?:removido|vendido|desativado|expirado|encerrado|finalizado)/i,
  /an[uú]ncio\s+(?:encerrado|expirado|indispon[ií]vel|finalizado|pausado|inativo|removido|desativado)/i,
  /ops[!,.]?\s*(?:este\s+an[uú]ncio\s+)?n[aã]o\s+est[aá]\s+mais\s+dispon[ií]vel/i,
  /ops[!,.]?\s*n[aã]o\s+encontramos/i,
  /ve[ií]culo\s+n[aã]o\s+encontrado/i,
  /este\s+ve[ií]culo\s+(?:j[aá]\s+foi\s+)?vendido/i,
  /ve[ií]culo\s+(?:j[aá]\s+foi\s+)?vendido/i,
  /<title>[^<]*(?:404|p[aá]gina\s+n[aã]o\s+(?:foi\s+)?encontrada|an[uú]ncio\s+n[aã]o\s+encontrado)[^<]*<\/title>/i,
  /"(?:listing_?status|ad_?status|status)"\s*:\s*"(?:inactive|deleted|expired|sold|removed)"/i,
  /"(?:isExpired|is_expired|expired)"\s*:\s*true/i,
  /"(?:isActive|is_active|available)"\s*:\s*false/i,
  /"sold"\s*:\s*true/i,
];

const CHALLENGE_HTML_PATTERNS: RegExp[] = [
  /cf-browser-verification/i,
  /cf-challenge/i,
  /challenges\.cloudflare\.com/i,
  /just a moment/i,
  /verifying\s+you\s+are\s+human/i,
  /sorry,\s*you\s+have\s+been\s+blocked/i,
  /access\s+to\s+this\s+page\s+has\s+been\s+denied/i,
  /enable cookies/i,
  /attention required!\s*\|\s*cloudflare/i,
  /g-recaptcha/i,
  /hcaptcha/i,
  /px-captcha/i,
  /azion\s+waf|request\s+blocked\s+by\s+azion|azion.*challenge/i,
];

const INACTIVE_NEXT_STATUSES = new Set([
  "inactive",
  "deleted",
  "expired",
  "sold",
  "removed",
]);

function matchesPortalListingUrl(url: string): boolean {
  if (!url) return false;
  if (/olx\.com\.br/i.test(url)) {
    if (!isValidOlxCarUrl(url)) return false;
    try {
      const path = new URL(url).pathname.replace(/\/+$/, "");
      return /\/d\/|-\d{5,}$/i.test(path);
    } catch {
      return false;
    }
  }
  if (/webmotors\.com\.br/i.test(url)) {
    if (/\/(?:veiculo-)?nao-encontrado/i.test(url)) return false;
    return isValidWebmotorsCarUrl(url);
  }
  return true;
}

function extractHtmlTitle(html: string): string | undefined {
  const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const cleaned = match?.[1]?.replace(/\s+/g, " ").trim();
  return cleaned || undefined;
}

function inspectNextData(
  nextData: Record<string, unknown> | null | undefined,
): "next_404" | "next_inactive" | null {
  if (!nextData || typeof nextData !== "object") return null;

  const pagePath = typeof nextData.page === "string" ? nextData.page.trim() : "";
  if (pagePath === "/404" || pagePath === "/_error") {
    return "next_404";
  }

  const props =
    nextData.props && typeof nextData.props === "object"
      ? (nextData.props as Record<string, unknown>)
      : null;
  const pageProps =
    props?.pageProps && typeof props.pageProps === "object"
      ? (props.pageProps as Record<string, unknown>)
      : null;
  if (!pageProps) return null;

  const statusCode = pageProps.statusCode;
  if (statusCode === 404 || statusCode === 410) {
    return "next_404";
  }

  const adObj =
    pageProps.ad && typeof pageProps.ad === "object"
      ? (pageProps.ad as Record<string, unknown>)
      : null;
  const listingObj =
    pageProps.listing && typeof pageProps.listing === "object"
      ? (pageProps.listing as Record<string, unknown>)
      : null;

  const rawStatus =
    (typeof adObj?.status === "string" ? adObj.status : undefined) ??
    (typeof listingObj?.Status === "string" ? listingObj.Status : undefined) ??
    (typeof listingObj?.status === "string" ? listingObj.status : undefined);
  if (rawStatus && INACTIVE_NEXT_STATUSES.has(rawStatus.trim().toLowerCase())) {
    return "next_inactive";
  }

  return null;
}

const MIN_SYNCED_CAR_PRICE = 3000;
const MAX_SYNCED_CAR_PRICE = 5_000_000;
const MAX_SYNCED_MILEAGE_KM = 1_500_000;
const JSON_LD_VEHICLE_TYPES = new Set(["Car", "Vehicle", "Product", "Offer"]);

function isRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function sanitizeSyncedPrice(raw: unknown): number | undefined {
  if (typeof raw !== "number" && typeof raw !== "string") return undefined;
  const parsed = parseCurrencyToNumber(raw);
  if (!Number.isFinite(parsed)) return undefined;
  const rounded = Math.round(parsed);
  if (rounded < MIN_SYNCED_CAR_PRICE || rounded > MAX_SYNCED_CAR_PRICE) {
    return undefined;
  }
  return rounded;
}

function sanitizeSyncedMileage(raw: unknown): number | undefined {
  if (typeof raw !== "number" && typeof raw !== "string") return undefined;
  const parsed = parseMileageToKm(raw);
  if (parsed === undefined || !Number.isFinite(parsed)) return undefined;
  if (parsed <= 0 || parsed > MAX_SYNCED_MILEAGE_KM) return undefined;
  return parsed;
}

function sanitizeSyncedPublishedAt(raw: unknown): string | undefined {
  const iso = parsePublishedDate(raw);
  if (!iso) return undefined;
  const year = new Date(iso).getUTCFullYear();
  if (!Number.isFinite(year) || year < 2010 || year > 2040) return undefined;
  return iso;
}

function readPropertyFromArray(
  props: unknown,
  names: string[],
): string | number | undefined {
  if (!Array.isArray(props)) return undefined;
  const targets = new Set(names.map((n) => n.toLowerCase()));
  for (const prop of props) {
    if (!isRecord(prop)) continue;
    const key = String(prop.name ?? "").toLowerCase();
    if (!targets.has(key)) continue;
    const val = prop.value;
    if (typeof val === "number" || typeof val === "string") {
      return val;
    }
  }
  return undefined;
}

function extractScriptJsonByIdFromHtml(
  html: string | undefined,
  scriptId: string,
): Record<string, unknown> | null {
  if (!html) return null;
  const escapedId = scriptId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(
    `<script[^>]*\\bid\\s*=\\s*["']${escapedId}["'][^>]*>([\\s\\S]*?)<\\/script>`,
    "i",
  );
  const match = html.match(re);
  if (!match?.[1]) return null;
  try {
    const parsed = JSON.parse(match[1].trim());
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function extractJsonLdBlocksFromHtml(html: string | undefined): unknown[] {
  if (!html) return [];
  const re =
    /<script[^>]*\btype\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  const blocks: unknown[] = [];
  for (const match of html.matchAll(re)) {
    const raw = match[1]?.trim();
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        blocks.push(parsed);
      }
    } catch {
      // Ignore malformed JSON-LD script blocks
    }
  }
  return blocks;
}

function extractAdFromAdViewState(
  state: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (!isRecord(state)) return null;

  if (Array.isArray(state.queries)) {
    let fallbackData: Record<string, unknown> | null = null;
    for (const q of state.queries) {
      if (!isRecord(q)) continue;
      const queryKey = q.queryKey;
      const qState = isRecord(q.state) ? q.state : null;
      const rawData = qState?.data;
      if (!isRecord(rawData)) continue;
      const candidate = isRecord(rawData.ad) ? rawData.ad : rawData;

      const isPrimaryAdQuery =
        (Array.isArray(queryKey) && String(queryKey[0] ?? "").toLowerCase() === "ad") ||
        (typeof queryKey === "string" && queryKey.toLowerCase().includes("ad"));

      if (isPrimaryAdQuery) {
        return candidate;
      }

      if (
        !fallbackData &&
        (candidate.priceValue !== undefined ||
          candidate.price !== undefined ||
          candidate.listId !== undefined ||
          candidate.adId !== undefined)
      ) {
        fallbackData = candidate;
      }
    }
    if (fallbackData) return fallbackData;
  }

  if (isRecord(state.ad)) return state.ad;
  if (
    state.priceValue !== undefined ||
    state.price !== undefined ||
    state.listId !== undefined ||
    state.adId !== undefined ||
    typeof state.status === "string"
  ) {
    return state;
  }
  return null;
}

function inspectAdViewState(
  adViewState: Record<string, unknown> | null | undefined,
): "adview_inactive" | null {
  const adObj = extractAdFromAdViewState(adViewState);
  if (!adObj) return null;
  const rawStatus = typeof adObj.status === "string" ? adObj.status : undefined;
  if (rawStatus && INACTIVE_NEXT_STATUSES.has(rawStatus.trim().toLowerCase())) {
    return "adview_inactive";
  }
  return null;
}

function extractNextDataCandidates(
  nextData: Record<string, unknown> | null | undefined,
): Record<string, unknown>[] {
  if (!isRecord(nextData)) return [];
  const props = isRecord(nextData.props) ? nextData.props : null;
  const pageProps = isRecord(props?.pageProps) ? props.pageProps : null;
  if (!pageProps) return [];

  const keys = ["ad", "listing", "info", "vehicle", "advertisement", "car"];
  const candidates: Record<string, unknown>[] = [];
  for (const k of keys) {
    const val = pageProps[k];
    if (isRecord(val)) candidates.push(val);
  }
  return candidates;
}

function readOfferPrice(offer: Record<string, unknown>): number | undefined {
  const priceSpec = isRecord(offer.priceSpecification) ? offer.priceSpecification : null;
  return sanitizeSyncedPrice(priceSpec?.price ?? offer.price);
}

function extractDetailFromJsonLd(blocks: unknown[]): {
  price?: number;
  mileageKm?: number;
  publishedAt?: string;
} {
  let price: number | undefined;
  let mileageKm: number | undefined;
  let publishedAt: string | undefined;

  for (const node of flattenJsonLdBlocks(blocks)) {
    const rawType = node["@type"];
    const types = (Array.isArray(rawType) ? rawType : [rawType]).filter(
      (t): t is string => typeof t === "string",
    );
    if (types.includes("ItemList")) {
      continue;
    }

    if (node.makesOffer) {
      const offerList = Array.isArray(node.makesOffer)
        ? node.makesOffer
        : [node.makesOffer];
      for (const rawOffer of offerList) {
        if (!isRecord(rawOffer)) continue;
        if (price === undefined) {
          price = readOfferPrice(rawOffer);
        }
        const itemOffered = isRecord(rawOffer.itemOffered)
          ? rawOffer.itemOffered
          : null;
        if (mileageKm === undefined && itemOffered) {
          const odo = isRecord(itemOffered.mileageFromOdometer)
            ? itemOffered.mileageFromOdometer.value
            : itemOffered.mileageFromOdometer;
          mileageKm = sanitizeSyncedMileage(odo);
        }
        if (publishedAt === undefined) {
          publishedAt = sanitizeSyncedPublishedAt(
            itemOffered?.datePosted ??
              itemOffered?.datePublished ??
              itemOffered?.dateCreated ??
              rawOffer.availabilityStarts ??
              rawOffer.validFrom ??
              node.datePosted,
          );
        }
      }
    }

    if (!types.some((t) => JSON_LD_VEHICLE_TYPES.has(t))) {
      continue;
    }

    const offerEntries = Array.isArray(node.offers)
      ? node.offers
      : isRecord(node.offers)
        ? [node.offers]
        : [];
    const firstOffer = offerEntries.find(isRecord);

    if (price === undefined) {
      price =
        (firstOffer ? readOfferPrice(firstOffer) : undefined) ??
        (isRecord(node.priceSpecification)
          ? sanitizeSyncedPrice(node.priceSpecification.price)
          : undefined) ??
        sanitizeSyncedPrice(node.price);
    }

    if (mileageKm === undefined) {
      const odo = isRecord(node.mileageFromOdometer)
        ? node.mileageFromOdometer.value
        : node.mileageFromOdometer;
      mileageKm = sanitizeSyncedMileage(odo);
    }

    if (publishedAt === undefined) {
      publishedAt = sanitizeSyncedPublishedAt(
        node.datePosted ??
          node.datePublished ??
          node.dateCreated ??
          firstOffer?.availabilityStarts ??
          firstOffer?.validFrom,
      );
    }
  }

  return { price, mileageKm, publishedAt };
}

export function extractListingLiveSnapshot(
  input: Pick<
    ListingPageClassificationInput,
    "html" | "nextData" | "adViewState" | "jsonLdBlocks" | "domPriceText"
  >,
): ListingLiveSnapshot | undefined {
  let price: number | undefined;
  let mileageKm: number | undefined;
  let publishedAt: string | undefined;
  let priceSource: string | undefined;

  // 1. OLX __ADVIEW_STATE__
  const adViewState =
    input.adViewState !== undefined
      ? input.adViewState
      : extractScriptJsonByIdFromHtml(input.html, "__ADVIEW_STATE__");
  const adViewObj = extractAdFromAdViewState(adViewState);
  if (adViewObj) {
    const p = sanitizeSyncedPrice(adViewObj.priceValue ?? adViewObj.price);
    if (p !== undefined) {
      price = p;
      priceSource = "adview_state";
    }
    const km = sanitizeSyncedMileage(
      readPropertyFromArray(adViewObj.properties, ["mileage"]) ?? adViewObj.mileage,
    );
    if (km !== undefined) mileageKm = km;

    const pub = sanitizeSyncedPublishedAt(
      adViewObj.origListTime ??
        adViewObj.originalDate ??
        adViewObj.listTime ??
        adViewObj.date ??
        readPropertyFromArray(adViewObj.properties, ["date", "list_time"]),
    );
    if (pub !== undefined) publishedAt = pub;
  }

  // 2. __NEXT_DATA__ (Webmotors info/vehicle/listing or legacy OLX)
  const nextData =
    input.nextData !== undefined
      ? input.nextData
      : extractScriptJsonByIdFromHtml(input.html, "__NEXT_DATA__");
  for (const candidate of extractNextDataCandidates(nextData)) {
    if (price === undefined) {
      const pricesObj = isRecord(candidate.Prices)
        ? candidate.Prices
        : isRecord(candidate.prices)
          ? candidate.prices
          : null;
      const p = sanitizeSyncedPrice(
        candidate.priceValue ??
          pricesObj?.Price ??
          pricesObj?.price ??
          candidate.Price ??
          candidate.price,
      );
      if (p !== undefined) {
        price = p;
        priceSource = "next_data";
      }
    }

    if (mileageKm === undefined) {
      const specObj = isRecord(candidate.Specification)
        ? candidate.Specification
        : isRecord(candidate.specification)
          ? candidate.specification
          : null;
      const km = sanitizeSyncedMileage(
        readPropertyFromArray(candidate.properties, ["mileage"]) ??
          specObj?.Odometer ??
          specObj?.odometer ??
          candidate.Odometer ??
          candidate.odometer ??
          candidate.mileage,
      );
      if (km !== undefined) mileageKm = km;
    }

    if (publishedAt === undefined) {
      const pub = sanitizeSyncedPublishedAt(
        candidate.origListTime ??
          candidate.originalDate ??
          candidate.listTime ??
          candidate.PublicationDate ??
          candidate.publicationDate ??
          candidate.datePosted ??
          candidate.createdAt ??
          readPropertyFromArray(candidate.properties, ["date", "list_time"]),
      );
      if (pub !== undefined) publishedAt = pub;
    }
  }

  // 3. JSON-LD (excluding ItemList recommendation widgets)
  const jsonLdBlocks =
    input.jsonLdBlocks !== undefined
      ? input.jsonLdBlocks
      : extractJsonLdBlocksFromHtml(input.html);
  if (jsonLdBlocks.length > 0 && (price === undefined || mileageKm === undefined || publishedAt === undefined)) {
    const ld = extractDetailFromJsonLd(jsonLdBlocks);
    if (price === undefined && ld.price !== undefined) {
      price = ld.price;
      priceSource = "json_ld";
    }
    if (mileageKm === undefined && ld.mileageKm !== undefined) {
      mileageKm = ld.mileageKm;
    }
    if (publishedAt === undefined && ld.publishedAt !== undefined) {
      publishedAt = ld.publishedAt;
    }
  }

  // 4. Scoped DOM price box fallback (never accept installments or old/strike prices)
  if (
    price === undefined &&
    input.domPriceText &&
    !/\d+\s*x\b|parcela|entrada|m[eê]s/i.test(input.domPriceText)
  ) {
    const p = sanitizeSyncedPrice(input.domPriceText);
    if (p !== undefined) {
      price = p;
      priceSource = "dom_price_box";
    }
  }

  if (price === undefined && mileageKm === undefined && publishedAt === undefined) {
    return undefined;
  }

  return {
    ...(price !== undefined ? { price } : {}),
    ...(mileageKm !== undefined ? { mileageKm } : {}),
    ...(publishedAt !== undefined ? { publishedAt } : {}),
    ...(priceSource ? { priceSource } : {}),
  };
}

function matchesAnyPattern(patterns: RegExp[], candidates: Array<string | undefined>): boolean {
  for (const text of candidates) {
    if (!text) continue;
    if (patterns.some((re) => re.test(text))) {
      return true;
    }
  }
  return false;
}

/**
 * Classifies a fetched or rendered portal listing page using strict precedence:
 * HTTP 404/410 -> anti-bot challenges -> temporary HTTP errors -> off-listing redirect
 * -> Next.js / AdView error/inactive state -> unavailable markers -> empty body -> active.
 */
export function classifyListingPageContent(
  input: ListingPageClassificationInput,
): ListingAvailabilityResult {
  const prefix = input.checkedVia === "puppeteer" ? "puppeteer_" : "";
  const finalUrl = input.finalUrl || input.url;
  const baseMeta: Omit<ListingAvailabilityResult, "status" | "reason"> = {
    ...(input.httpStatus !== undefined ? { httpStatus: input.httpStatus } : {}),
    ...(input.title ? { pageTitle: input.title } : {}),
    ...(finalUrl ? { finalUrl } : {}),
    checkedVia: input.checkedVia,
  };

  if (input.httpStatus === 404 || input.httpStatus === 410) {
    return {
      status: "inactive",
      reason: `${prefix}http_${input.httpStatus}`,
      ...baseMeta,
    };
  }

  if (input.antiBotReason) {
    return {
      status: "unknown",
      reason: `${prefix}anti_bot_challenge`,
      ...baseMeta,
    };
  }

  if (finalUrl && /cdn-cgi\/|challenge|captcha/i.test(finalUrl)) {
    return {
      status: "unknown",
      reason: `${prefix}challenge_redirect`,
      ...baseMeta,
    };
  }

  if (
    input.httpStatus === 403 ||
    input.httpStatus === 429 ||
    (typeof input.httpStatus === "number" &&
      input.httpStatus > 0 &&
      (input.httpStatus >= 500 || input.httpStatus < 200))
  ) {
    return {
      status: "unknown",
      reason: `${prefix}http_${input.httpStatus}`,
      ...baseMeta,
    };
  }

  if (
    matchesAnyPattern(CHALLENGE_HTML_PATTERNS, [
      input.title,
      input.bodyText,
      input.html,
    ])
  ) {
    return {
      status: "unknown",
      reason: `${prefix}${input.checkedVia === "puppeteer" ? "challenge_html" : "anti_bot_challenge"}`,
      ...baseMeta,
    };
  }

  if (finalUrl && !matchesPortalListingUrl(finalUrl)) {
    return {
      status: "inactive",
      reason: `${prefix}redirected_away`,
      ...baseMeta,
    };
  }

  const nextData =
    input.nextData !== undefined
      ? input.nextData
      : extractScriptJsonByIdFromHtml(input.html, "__NEXT_DATA__");
  const nextReason = inspectNextData(nextData);
  if (nextReason) {
    return {
      status: "inactive",
      reason: `${prefix}${nextReason}`,
      ...baseMeta,
    };
  }

  const adViewState =
    input.adViewState !== undefined
      ? input.adViewState
      : extractScriptJsonByIdFromHtml(input.html, "__ADVIEW_STATE__");
  const adViewReason = inspectAdViewState(adViewState);
  if (adViewReason) {
    return {
      status: "inactive",
      reason: `${prefix}${adViewReason}`,
      ...baseMeta,
    };
  }

  if (
    matchesAnyPattern(UNAVAILABLE_HTML_PATTERNS, [
      input.headings,
      input.title,
      input.bodyText,
      input.html,
    ])
  ) {
    return {
      status: "inactive",
      reason: `${prefix}unavailable_marker`,
      ...baseMeta,
    };
  }

  const bodyLen = input.bodyText?.trim().length ?? 0;
  const htmlLen = input.html?.trim().length ?? 0;
  if (bodyLen < 80 && htmlLen < 200) {
    return {
      status: "unknown",
      reason: `${prefix}empty_body`,
      ...baseMeta,
    };
  }

  const snapshot = extractListingLiveSnapshot({
    html: input.html,
    nextData,
    adViewState,
    jsonLdBlocks: input.jsonLdBlocks,
    domPriceText: input.domPriceText,
  });

  return {
    status: "active",
    reason: input.checkedVia === "puppeteer" ? "puppeteer_live" : "http_200_live",
    ...baseMeta,
    ...(snapshot ? { snapshot } : {}),
  };
}

export async function checkListingUrlAvailabilityDetailed(
  ref: string,
  fetchImpl: FetchLike = fetch as unknown as FetchLike,
  timeoutMs = 10000,
): Promise<ListingAvailabilityResult> {
  if (!ref) return { status: "unknown", reason: "empty_ref" };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetchImpl(ref, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: {
        "User-Agent": user_agent,
        Accept:
          "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "pt-BR,pt;q=0.9,en;q=0.8",
      },
    });

    if (res.status === 404 || res.status === 410) {
      return { status: "inactive", reason: `http_${res.status}` };
    }

    if (
      res.status === 403 ||
      res.status === 429 ||
      res.status >= 500 ||
      res.status < 200
    ) {
      return { status: "unknown", reason: `http_${res.status}` };
    }

    const finalUrl = res.url || ref;
    const body = await res.text();
    const classified = classifyListingPageContent({
      url: ref,
      finalUrl,
      httpStatus: res.status,
      title: extractHtmlTitle(body),
      html: body,
      checkedVia: "http",
    });

    return {
      status: classified.status,
      reason: classified.reason,
      ...(classified.snapshot ? { snapshot: classified.snapshot } : {}),
    };
  } catch {
    return { status: "unknown", reason: "network_error" };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Checks whether an existing scraped car URL (`ref`) is still live.
 * Conservative on HTTP 403/429/5xx or anti-bot challenges (returns `"unknown"`
 * so temporary blocks never deactivate valid ads).
 */
export async function checkListingUrlAvailability(
  ref: string,
  fetchImpl: FetchLike = fetch as unknown as FetchLike,
  timeoutMs = 10000,
): Promise<ListingAvailabilityStatus> {
  const res = await checkListingUrlAvailabilityDetailed(ref, fetchImpl, timeoutMs);
  return res.status;
}

/**
 * Verifies a listing URL in a Puppeteer Stealth browser page when plain HTTP
 * gets blocked by Cloudflare/Azion/PerimeterX challenges.
 */
export async function checkListingUrlWithPuppeteerPage(
  page: Page,
  ref: string,
  timeoutMs = 20000,
  settleMs = 300,
): Promise<ListingAvailabilityResult> {
  if (!ref) return { status: "unknown", reason: "empty_ref", checkedVia: "puppeteer" };

  try {
    const response = await page.goto(ref, {
      waitUntil: "domcontentloaded",
      timeout: timeoutMs,
    });
    const statusCode = response?.status() ?? 0;

    if (statusCode === 404 || statusCode === 410) {
      return {
        status: "inactive",
        reason: `puppeteer_http_${statusCode}`,
        httpStatus: statusCode,
        finalUrl: page.url() || ref,
        checkedVia: "puppeteer",
      };
    }

    const initialFinalUrl = page.url() || ref;
    if (
      initialFinalUrl &&
      !/cdn-cgi\/|challenge|captcha/i.test(initialFinalUrl) &&
      !matchesPortalListingUrl(initialFinalUrl)
    ) {
      return {
        status: "inactive",
        reason: "puppeteer_redirected_away",
        httpStatus: statusCode,
        finalUrl: initialFinalUrl,
        checkedVia: "puppeteer",
      };
    }

    await page
      .waitForFunction(
        () => (document.body?.innerText || "").trim().length > 80,
        { timeout: 5000 },
      )
      .catch(() => undefined);
    if (settleMs > 0) {
      await new Promise((r) => setTimeout(r, settleMs));
    }

    const challenge = await detectAntiBotChallenge(page);
    const pageSnapshot = await page.evaluate(() => {
      const title = (document.title || "").trim();
      const headings = Array.from(document.querySelectorAll("h1, h2"))
        .map((el) => el.textContent?.trim() ?? "")
        .filter(Boolean)
        .join(" | ");
      const bodyText = (document.body?.innerText || "").slice(0, 16000);

      const parseJsonScript = (selector: string): Record<string, unknown> | null => {
        const el = document.querySelector(selector);
        if (!el?.textContent) return null;
        try {
          const parsed = JSON.parse(el.textContent);
          return parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : null;
        } catch {
          return null;
        }
      };

      const nextData = parseJsonScript("#__NEXT_DATA__");
      const adViewState = parseJsonScript("#__ADVIEW_STATE__");
      const jsonLdBlocks = Array.from(
        document.querySelectorAll('script[type="application/ld+json"]'),
      )
        .map((el) => {
          try {
            return JSON.parse(el.textContent || "");
          } catch {
            return null;
          }
        })
        .filter((item): item is Record<string, unknown> =>
          Boolean(item && typeof item === "object"),
        );

      const isStrikeOrOldPrice = (el: Element): boolean => {
        if (el.closest('del, s, [class*="old-price"], [class*="old_price"]')) {
          return true;
        }
        try {
          const deco = window.getComputedStyle(el).textDecorationLine || "";
          if (deco.includes("line-through")) return true;
        } catch {
          // Ignore style inspection errors
        }
        return false;
      };

      let domPriceText: string | null = null;
      const olxBox = document.querySelector(
        '#price-box-container, [class*="advc-price-box"]',
      );
      if (olxBox) {
        const primaryEls = Array.from(
          olxBox.querySelectorAll('.typo-title-large, [data-testid="ad-price"]'),
        );
        for (const el of primaryEls) {
          if (isStrikeOrOldPrice(el)) continue;
          const txt = (el.textContent || "").replace(/\u00a0/g, " ").trim();
          if (/^R\$\s*[\d.]+(?:,\d{2})?$/.test(txt)) {
            domPriceText = txt;
            break;
          }
        }
        if (!domPriceText) {
          const leafEls = Array.from(olxBox.querySelectorAll("h2, h3, span"));
          for (const el of leafEls) {
            if (el.children.length > 0 || isStrikeOrOldPrice(el)) continue;
            const txt = (el.textContent || "").replace(/\u00a0/g, " ").trim();
            if (/^R\$\s*[\d.]+(?:,\d{2})?$/.test(txt)) {
              domPriceText = txt;
              break;
            }
          }
        }
      }

      if (!domPriceText) {
        const wmSelectors = [
          "#vehicleSendProposalPrice",
          '[data-testid="vehicle-price"]',
          '[data-testid="price-value"]',
          '[class*="VehicleDetails__price"]',
          '[class*="Price__value"]',
        ];
        for (const sel of wmSelectors) {
          const els = Array.from(document.querySelectorAll(sel));
          for (const el of els) {
            if (isStrikeOrOldPrice(el)) continue;
            const txt = (el.textContent || "").replace(/\u00a0/g, " ").trim();
            if (/R\$\s*[\d.]+(?:,\d{2})?/.test(txt) && !/\d+\s*x\b/i.test(txt)) {
              domPriceText = txt;
              break;
            }
          }
          if (domPriceText) break;
        }
      }

      return {
        title,
        headings,
        bodyText,
        nextData,
        adViewState,
        jsonLdBlocks,
        domPriceText,
      };
    });
    const html = await page.content();

    return classifyListingPageContent({
      url: ref,
      finalUrl: page.url() || ref,
      httpStatus: statusCode,
      title: pageSnapshot.title,
      headings: pageSnapshot.headings,
      bodyText: pageSnapshot.bodyText,
      html,
      nextData: pageSnapshot.nextData,
      adViewState: pageSnapshot.adViewState,
      jsonLdBlocks: pageSnapshot.jsonLdBlocks,
      domPriceText: pageSnapshot.domPriceText,
      antiBotReason: challenge,
      checkedVia: "puppeteer",
    });
  } catch (err) {
    return {
      status: "unknown",
      reason: "puppeteer_error",
      pageTitle: err instanceof Error ? err.message.slice(0, 180) : undefined,
      checkedVia: "puppeteer",
    };
  }
}
