const MIN_VALID_TIMESTAMP_MS = Date.UTC(2015, 0, 1, 0, 0, 0);
const MAX_FUTURE_SKEW_MS = 36 * 3_600_000;
const BRT_OFFSET_MS = -3 * 3_600_000;

const PT_BR_MONTHS: Record<string, number> = {
  jan: 0,
  janeiro: 0,
  fev: 1,
  fevereiro: 1,
  mar: 2,
  marco: 2,
  abr: 3,
  abril: 3,
  mai: 4,
  maio: 4,
  jun: 5,
  junho: 5,
  jul: 6,
  julho: 6,
  ago: 7,
  agosto: 7,
  set: 8,
  setembro: 8,
  out: 9,
  outubro: 9,
  nov: 10,
  novembro: 10,
  dez: 11,
  dezembro: 11,
};

function stripAccents(raw: string): string {
  return raw
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

function isReasonableDate(d: Date, now: Date): boolean {
  const ms = d.getTime();
  if (!Number.isFinite(ms)) return false;
  if (ms < MIN_VALID_TIMESTAMP_MS) return false;
  if (ms > now.getTime() + MAX_FUTURE_SKEW_MS) return false;
  return true;
}

function toValidIso(d: Date, now: Date): string | null {
  return isReasonableDate(d, now) ? d.toISOString() : null;
}

/**
 * Builds a UTC Date corresponding to wall-clock time in America/Sao_Paulo (UTC-3).
 */
function buildBrtDate(
  year: number,
  monthZeroBased: number,
  day: number,
  hour = 12,
  minute = 0,
  second = 0,
): Date | null {
  if (
    year < 2015 ||
    year > 2100 ||
    monthZeroBased < 0 ||
    monthZeroBased > 11 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return null;
  }
  const utcMs = Date.UTC(year, monthZeroBased, day, hour, minute, second) - BRT_OFFSET_MS;
  const candidate = new Date(utcMs);
  // Check calendar rollover (e.g., Feb 30 -> Mar 2 in BRT)
  const brtCheck = new Date(candidate.getTime() + BRT_OFFSET_MS);
  if (
    brtCheck.getUTCFullYear() !== year ||
    brtCheck.getUTCMonth() !== monthZeroBased ||
    brtCheck.getUTCDate() !== day
  ) {
    return null;
  }
  return candidate;
}

function getBrtParts(d: Date): { year: number; month: number; day: number } {
  const shifted = new Date(d.getTime() + BRT_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth(),
    day: shifted.getUTCDate(),
  };
}

function parseTimeTail(text: string): { hour: number; minute: number; second: number } | null {
  const m = text.match(/\b(\d{1,2})[:h](\d{2})(?::(\d{2}))?\b/);
  if (!m) return null;
  const hour = parseInt(m[1]!, 10);
  const minute = parseInt(m[2]!, 10);
  const second = m[3] ? parseInt(m[3], 10) : 0;
  if (hour > 23 || minute > 59 || second > 59) return null;
  return { hour, minute, second };
}

function parseNumericEpoch(num: number, now: Date): string | null {
  if (!Number.isFinite(num) || num <= 0) return null;
  // Seconds (1e9..9.99e9) vs milliseconds (>= 1e12)
  const ms = num >= 1_000_000_000_000 ? num : num >= 1_000_000_000 ? num * 1000 : NaN;
  if (!Number.isFinite(ms)) return null;
  return toValidIso(new Date(ms), now);
}

/**
 * Parses ad publication timestamps from OLX/Webmotors JSON payloads, JSON-LD,
 * and Brazilian Portuguese DOM card labels (Hoje, Ontem, "25 nov, 14:10", "25/11/2026", etc.)
 * into a canonical UTC ISO-8601 string, or `null` if missing/unparseable.
 */
export function parsePublishedDate(
  raw: unknown,
  now: Date = new Date(),
): string | null {
  if (raw === null || raw === undefined) return null;

  if (raw instanceof Date) {
    return toValidIso(raw, now);
  }

  if (typeof raw === "number") {
    return parseNumericEpoch(raw, now);
  }

  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Pure numeric epoch string
  if (/^\d{10,13}$/.test(trimmed)) {
    return parseNumericEpoch(Number(trimmed), now);
  }

  // ISO-8601 or YYYY-MM-DD[ HH:mm[:ss]]
  if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
    const normalizedIso =
      /^\d{4}-\d{2}-\d{2}$/.test(trimmed)
        ? `${trimmed}T12:00:00-03:00`
        : /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?$/.test(trimmed)
          ? `${trimmed.replace(/\s+/, "T")}-03:00`
          : trimmed;
    const parsed = new Date(normalizedIso);
    if (!Number.isNaN(parsed.getTime())) {
      return toValidIso(parsed, now);
    }
  }

  const norm = stripAccents(trimmed);

  // "Agora" / "Hoje" / "Ontem"
  if (norm === "agora" || norm === "agora mesmo") {
    return toValidIso(now, now);
  }

  if (/^hoje\b/.test(norm)) {
    const brt = getBrtParts(now);
    const t = parseTimeTail(norm);
    const d = buildBrtDate(
      brt.year,
      brt.month,
      brt.day,
      t?.hour ?? 12,
      t?.minute ?? 0,
      t?.second ?? 0,
    );
    if (!d) return null;
    // Clamp slightly if "Hoje, HH:MM" happens to be a few hours ahead due to server clock drift
    if (d.getTime() > now.getTime() + MAX_FUTURE_SKEW_MS) return null;
    return isReasonableDate(d, now) ? d.toISOString() : null;
  }

  if (/^ontem\b/.test(norm)) {
    const yesterdayRef = new Date(now.getTime() - 24 * 3_600_000);
    const brt = getBrtParts(yesterdayRef);
    const t = parseTimeTail(norm);
    const d = buildBrtDate(
      brt.year,
      brt.month,
      brt.day,
      t?.hour ?? 12,
      t?.minute ?? 0,
      t?.second ?? 0,
    );
    return d ? toValidIso(d, now) : null;
  }

  // Relative PT-BR: "ha X minutos/horas/dias/semanas/meses"
  const relMatch = norm.match(
    /\b(?:ha|a)\s+(\d+)\s+(minuto|minutos|min|hora|horas|h|dia|dias|semana|semanas|mes|meses)\b/,
  );
  if (relMatch) {
    const amount = parseInt(relMatch[1]!, 10);
    const unit = relMatch[2]!;
    if (Number.isFinite(amount) && amount >= 0) {
      let deltaMs = 0;
      if (unit.startsWith("min")) deltaMs = amount * 60_000;
      else if (unit === "h" || unit.startsWith("hora")) deltaMs = amount * 3_600_000;
      else if (unit.startsWith("dia")) deltaMs = amount * 24 * 3_600_000;
      else if (unit.startsWith("semana")) deltaMs = amount * 7 * 24 * 3_600_000;
      else if (unit.startsWith("mes")) deltaMs = amount * 30 * 24 * 3_600_000;
      return toValidIso(new Date(now.getTime() - deltaMs), now);
    }
  }

  // Numeric BR date: "25/11/2026", "25/11/26", "25/11/2026, 14:10", "25/11 14:10"
  const brNumMatch = norm.match(
    /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?(?:[\s,]+(?:as\s+)?(\d{1,2})[:h](\d{2})(?::(\d{2}))?)?\b/,
  );
  if (brNumMatch) {
    const day = parseInt(brNumMatch[1]!, 10);
    const month = parseInt(brNumMatch[2]!, 10) - 1;
    const rawYear = brNumMatch[3];
    const hour = brNumMatch[4] ? parseInt(brNumMatch[4], 10) : 12;
    const minute = brNumMatch[5] ? parseInt(brNumMatch[5], 10) : 0;
    const second = brNumMatch[6] ? parseInt(brNumMatch[6], 10) : 0;
    const brtNow = getBrtParts(now);

    let year: number;
    if (rawYear) {
      const yrNum = parseInt(rawYear, 10);
      year = rawYear.length === 2 ? 2000 + yrNum : yrNum;
    } else {
      year = brtNow.year;
    }

    let d = buildBrtDate(year, month, day, hour, minute, second);
    if (!rawYear && d && d.getTime() - now.getTime() > 2 * 24 * 3_600_000) {
      d = buildBrtDate(year - 1, month, day, hour, minute, second);
    }
    return d ? toValidIso(d, now) : null;
  }

  // PT-BR month name: "25 nov, 14:10", "25 de nov. as 14:10", "25 de novembro de 2026"
  const ptMonthMatch = norm.match(
    /\b(\d{1,2})\s*(?:de\s+)?([a-z]{3,9})\.?(?:\s*(?:de\s+)?(\d{4}))?(?:[\s,]+(?:as\s+)?(\d{1,2})[:h](\d{2})(?::(\d{2}))?)?\b/,
  );
  if (ptMonthMatch) {
    const day = parseInt(ptMonthMatch[1]!, 10);
    const monthToken = ptMonthMatch[2]!;
    const month = PT_BR_MONTHS[monthToken];
    if (month !== undefined) {
      const explicitYear = ptMonthMatch[3] ? parseInt(ptMonthMatch[3], 10) : null;
      const hour = ptMonthMatch[4] ? parseInt(ptMonthMatch[4], 10) : 12;
      const minute = ptMonthMatch[5] ? parseInt(ptMonthMatch[5], 10) : 0;
      const second = ptMonthMatch[6] ? parseInt(ptMonthMatch[6], 10) : 0;
      const brtNow = getBrtParts(now);
      let year = explicitYear ?? brtNow.year;

      let d = buildBrtDate(year, month, day, hour, minute, second);
      if (
        !explicitYear &&
        d &&
        d.getTime() - now.getTime() > 2 * 24 * 3_600_000
      ) {
        d = buildBrtDate(year - 1, month, day, hour, minute, second);
      }
      return d ? toValidIso(d, now) : null;
    }
  }

  // Fallback RFC2822 / JS Date parse (only for explicit date formats with year)
  if (/\d{4}/.test(trimmed)) {
    const fallback = new Date(trimmed);
    if (!Number.isNaN(fallback.getTime())) {
      return toValidIso(fallback, now);
    }
  }

  return null;
}
