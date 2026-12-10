import type { Page } from "puppeteer";
import { user_agent } from "../config/puppeteer_conf";
import { detectAntiBotChallenge } from "../pages/extractors";
import { isValidOlxCarUrl } from "../pages/olx-carros";
import { isValidWebmotorsCarUrl } from "../pages/webmotors-carros";

export type ListingAvailabilityStatus = "active" | "inactive" | "unknown";

export interface ListingAvailabilityResult {
  status: ListingAvailabilityStatus;
  reason: string;
  httpStatus?: number;
  pageTitle?: string;
  finalUrl?: string;
  checkedVia?: "http" | "puppeteer";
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
 * -> Next.js error/inactive state -> unavailable markers -> empty body -> active.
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

  const nextReason = inspectNextData(input.nextData);
  if (nextReason) {
    return {
      status: "inactive",
      reason: `${prefix}${nextReason}`,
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

  return {
    status: "active",
    reason: input.checkedVia === "puppeteer" ? "puppeteer_live" : "http_200_live",
    ...baseMeta,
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
    const snapshot = await page.evaluate(() => {
      const title = (document.title || "").trim();
      const headings = Array.from(document.querySelectorAll("h1, h2"))
        .map((el) => el.textContent?.trim() ?? "")
        .filter(Boolean)
        .join(" | ");
      const bodyText = (document.body?.innerText || "").slice(0, 16000);
      let nextData: Record<string, unknown> | null = null;
      const nextEl = document.querySelector("#__NEXT_DATA__");
      if (nextEl?.textContent) {
        try {
          const parsed = JSON.parse(nextEl.textContent);
          if (parsed && typeof parsed === "object") {
            nextData = parsed as Record<string, unknown>;
          }
        } catch {
          nextData = null;
        }
      }
      return { title, headings, bodyText, nextData };
    });
    const html = await page.content();

    return classifyListingPageContent({
      url: ref,
      finalUrl: page.url() || ref,
      httpStatus: statusCode,
      title: snapshot.title,
      headings: snapshot.headings,
      bodyText: snapshot.bodyText,
      html,
      nextData: snapshot.nextData,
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
