import type { Page } from "puppeteer";
import { user_agent } from "../config/puppeteer_conf";
import { detectAntiBotChallenge } from "../pages/extractors";
import { isValidOlxCarUrl } from "../pages/olx-carros";
import { isValidWebmotorsCarUrl } from "../pages/webmotors-carros";

export type ListingAvailabilityStatus = "active" | "inactive" | "unknown";

export interface ListingAvailabilityResult {
  status: ListingAvailabilityStatus;
  reason: string;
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
  /an[uú]ncio\s+n[aã]o\s+encontrado/i,
  /o\s+an[uú]ncio\s+que\s+voc[eê]\s+procura\s+n[aã]o\s+existe/i,
  /que\s+pena[!,.]?\s*esse\s+an[uú]ncio\s+n[aã]o\s+existe/i,
  /este\s+an[uú]ncio\s+(?:foi\s+)?(?:removido|vendido|desativado|expirado|encerrado|finalizado)/i,
  /an[uú]ncio\s+(?:encerrado|expirado|indispon[ií]vel|finalizado)/i,
  /ops[!,.]?\s*(?:este\s+an[uú]ncio\s+)?n[aã]o\s+est[aá]\s+mais\s+dispon[ií]vel/i,
  /ops[!,.]?\s*n[aã]o\s+encontramos/i,
  /este\s+ve[ií]culo\s+(?:j[aá]\s+foi\s+)?vendido/i,
  /ve[ií]culo\s+(?:j[aá]\s+foi\s+)?vendido/i,
  /<title>[^<]*(?:404|p[aá]gina\s+n[aã]o\s+encontrada|an[uú]ncio\s+n[aã]o\s+encontrado)[^<]*<\/title>/i,
  /"(?:listing_?status|ad_?status|status)"\s*:\s*"(?:inactive|deleted|expired|sold|removed)"/i,
  /"(?:isExpired|is_expired|expired)"\s*:\s*true/i,
  /"(?:isActive|is_active|available)"\s*:\s*false/i,
  /"sold"\s*:\s*true/i,
];

const CHALLENGE_HTML_PATTERNS: RegExp[] = [
  /cf-browser-verification/i,
  /cf-challenge/i,
  /just a moment/i,
  /enable cookies/i,
  /attention required!\s*\|\s*cloudflare/i,
  /g-recaptcha/i,
  /hcaptcha/i,
  /px-captcha/i,
  /azion/i,
];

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
    if (!matchesPortalListingUrl(finalUrl)) {
      return { status: "inactive", reason: "redirected_away" };
    }

    const body = await res.text();
    if (!body || body.trim().length < 200) {
      return { status: "unknown", reason: "empty_body" };
    }

    if (CHALLENGE_HTML_PATTERNS.some((re) => re.test(body))) {
      return { status: "unknown", reason: "anti_bot_challenge" };
    }

    if (UNAVAILABLE_HTML_PATTERNS.some((re) => re.test(body))) {
      return { status: "inactive", reason: "unavailable_marker" };
    }

    return { status: "active", reason: "http_200_live" };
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
  timeoutMs = 15000,
): Promise<ListingAvailabilityResult> {
  if (!ref) return { status: "unknown", reason: "empty_ref" };

  try {
    const response = await page.goto(ref, {
      waitUntil: "domcontentloaded",
      timeout: timeoutMs,
    });
    const statusCode = response?.status() ?? 0;

    if (statusCode === 404 || statusCode === 410) {
      return { status: "inactive", reason: `puppeteer_http_${statusCode}` };
    }

    const finalUrl = page.url() || ref;
    if (!matchesPortalListingUrl(finalUrl)) {
      return { status: "inactive", reason: "puppeteer_redirected_away" };
    }

    const challenge = await detectAntiBotChallenge(page);
    if (challenge) {
      return { status: "unknown", reason: "puppeteer_anti_bot_challenge" };
    }

    if (statusCode === 403 || statusCode === 429 || statusCode >= 500) {
      return { status: "unknown", reason: `puppeteer_http_${statusCode}` };
    }

    const html = await page.content();
    if (!html || html.trim().length < 200) {
      return { status: "unknown", reason: "puppeteer_empty_body" };
    }

    if (CHALLENGE_HTML_PATTERNS.some((re) => re.test(html))) {
      return { status: "unknown", reason: "puppeteer_challenge_html" };
    }

    if (UNAVAILABLE_HTML_PATTERNS.some((re) => re.test(html))) {
      return { status: "inactive", reason: "puppeteer_unavailable_marker" };
    }

    return { status: "active", reason: "puppeteer_live" };
  } catch {
    return { status: "unknown", reason: "puppeteer_error" };
  }
}
