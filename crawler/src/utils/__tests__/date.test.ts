import { describe, expect, test } from "bun:test";
import { parsePublishedDate } from "../date";

describe("parsePublishedDate", () => {
  // Reference "now": 2026-12-05T15:30:00Z -> 2026-12-05 12:30 BRT (-03:00)
  const now = new Date("2026-12-05T15:30:00.000Z");

  test("parses Unix epoch seconds and milliseconds", () => {
    const secIso = parsePublishedDate(1796400000, now);
    expect(secIso).toBe(new Date(1796400000 * 1000).toISOString());

    const msIso = parsePublishedDate("1796400000000", now);
    expect(msIso).toBe(new Date(1796400000000).toISOString());
  });

  test("parses ISO-8601 dates and date-only strings", () => {
    expect(parsePublishedDate("2026-11-28T18:15:00Z", now)).toBe(
      "2026-11-28T18:15:00.000Z",
    );
    expect(parsePublishedDate("2026-11-28", now)).toBe(
      "2026-11-28T15:00:00.000Z",
    );
  });

  test("parses PT-BR Hoje, Ontem, and relative durations", () => {
    expect(parsePublishedDate("Hoje, 10:15", now)).toBe(
      "2026-12-05T13:15:00.000Z",
    );
    expect(parsePublishedDate("Hoje às 09:00", now)).toBe(
      "2026-12-05T12:00:00.000Z",
    );
    expect(parsePublishedDate("Ontem, 18:45", now)).toBe(
      "2026-12-04T21:45:00.000Z",
    );
    expect(parsePublishedDate("há 3 horas", now)).toBe(
      "2026-12-05T12:30:00.000Z",
    );
    expect(parsePublishedDate("há 2 dias", now)).toBe(
      "2026-12-03T15:30:00.000Z",
    );
  });

  test("parses PT-BR short months and rolls back future month without year", () => {
    expect(parsePublishedDate("25 nov, 14:10", now)).toBe(
      "2026-11-25T17:10:00.000Z",
    );
    expect(parsePublishedDate("2 de dez. às 08:30", now)).toBe(
      "2026-12-02T11:30:00.000Z",
    );
    // Reference is Dec 2026, so "28 dez" (future by > 2 days) rolls back to Dec 2025
    expect(parsePublishedDate("28 dez", now)).toBe(
      "2025-12-28T15:00:00.000Z",
    );
    expect(parsePublishedDate("15/11/2026, 09:20", now)).toBe(
      "2026-11-15T12:20:00.000Z",
    );
  });

  test("rejects unreasonable past or future dates", () => {
    expect(parsePublishedDate("2010-01-01T00:00:00Z", now)).toBeNull();
    expect(parsePublishedDate("2030-01-01T00:00:00Z", now)).toBeNull();
    expect(parsePublishedDate("", now)).toBeNull();
    expect(parsePublishedDate("texto sem data", now)).toBeNull();
  });
});
