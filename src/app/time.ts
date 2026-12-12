/**
 * Dates for recall: the explicit bounds a caller passes (`after`, `before`, `asOf`), and a light reading of
 * dates written in the query ("in March", "last week", "2026-03-14"). Query dates only boost memories from
 * that span; they never filter, because "may" and "March" are also ordinary words and names.
 */
const DAY = 86_400_000;

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const MONTH_ABBR = MONTHS.map((m) => m.slice(0, 3));

export interface Span {
  start: number;
  /** Exclusive. */
  end: number;
}

function monthIndex(word: string): number {
  const w = word.toLowerCase().replace(/\.$/, "");
  const full = MONTHS.indexOf(w);
  if (full >= 0) return full;
  // Abbreviations only when unambiguous as a month ("mar", "sept"), never "may" (handled as the full name).
  if (w === "sept") return 8;
  const abbr = MONTH_ABBR.indexOf(w);
  return abbr >= 0 && w !== "may" ? abbr : -1;
}

/**
 * A caller-supplied date: ISO date or datetime, or epoch ms. Date-only strings are UTC days. `end` true
 * gives the end of a date-only day (for `asOf`: "as of 2026-03-01" includes that day).
 */
export function parseDateArg(value: unknown, end: boolean = false): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") throw new Error(`not a date: ${String(value)}`);
  const s = value.trim();
  if (/^\d{4}-\d{2}$/.test(s)) {
    const [y, m] = s.split("-").map(Number);
    return end ? Date.UTC(y!, m!, 1) - 1 : Date.UTC(y!, m! - 1, 1);
  }
  if (/^\d{4}$/.test(s)) return end ? Date.UTC(Number(s) + 1, 0, 1) - 1 : Date.UTC(Number(s), 0, 1);
  const t = Date.parse(s);
  if (!Number.isFinite(t)) throw new Error(`not a date: ${s} (use YYYY-MM-DD or an ISO datetime)`);
  return end && /^\d{4}-\d{2}-\d{2}$/.test(s) ? t + DAY - 1 : t;
}

/** The most recent occurrence of a month (0-11) that has started by `now`, when the query gives no year. */
function latestMonth(month: number, now: number): Span {
  const d = new Date(now);
  let year = d.getUTCFullYear();
  if (month > d.getUTCMonth()) year -= 1;
  return { start: Date.UTC(year, month, 1), end: Date.UTC(year, month + 1, 1) };
}

/**
 * Spans of time the query names. Recognised: ISO dates and months ("2026-03-14", "2026-03"), a month with a
 * year ("March 2026"), a month after in/during/since/before/after/by/of/until ("in March"), and yesterday,
 * today, last/this week, last/this month, last/this year.
 */
export function querySpans(query: string, now: number): Span[] {
  const spans: Span[] = [];
  const q = query.toLowerCase();
  for (const m of q.matchAll(/\b(\d{4})-(\d{2})(?:-(\d{2}))?\b/g)) {
    const y = Number(m[1]), mo = Number(m[2]) - 1;
    if (mo < 0 || mo > 11) continue;
    if (m[3]) {
      const start = Date.UTC(y, mo, Number(m[3]));
      spans.push({ start, end: start + DAY });
    } else spans.push({ start: Date.UTC(y, mo, 1), end: Date.UTC(y, mo + 1, 1) });
  }
  for (const m of q.matchAll(/\b([a-z]+\.?)\s+(\d{4})\b/g)) {
    const mo = m[1] === "may" ? 4 : monthIndex(m[1]!);
    if (mo >= 0) spans.push({ start: Date.UTC(Number(m[2]), mo, 1), end: Date.UTC(Number(m[2]), mo + 1, 1) });
  }
  for (const m of q.matchAll(/\b(?:in|during|since|before|after|by|of|until|from)\s+(?:early\s+|late\s+|mid\s+)?([a-z]+\.?)(?!\s+\d{4})\b/g)) {
    // "may" without a year is skipped: too often the verb. "May 2026" and "2026-05" still count.
    if (m[1] === "may") continue;
    const mo = monthIndex(m[1]!);
    if (mo >= 0) spans.push(latestMonth(mo, now));
  }
  const today = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate());
  if (/\byesterday\b/.test(q)) spans.push({ start: today - DAY, end: today });
  if (/\btoday\b/.test(q)) spans.push({ start: today, end: today + DAY });
  if (/\blast week\b/.test(q)) spans.push({ start: today - 7 * DAY, end: today + DAY });
  if (/\bthis week\b/.test(q)) spans.push({ start: today - ((new Date(today).getUTCDay() + 6) % 7) * DAY, end: today + DAY });
  const d = new Date(today);
  if (/\blast month\b/.test(q)) spans.push({ start: Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1), end: Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) });
  if (/\bthis month\b/.test(q)) spans.push({ start: Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1), end: today + DAY });
  if (/\blast year\b/.test(q)) spans.push({ start: Date.UTC(d.getUTCFullYear() - 1, 0, 1), end: Date.UTC(d.getUTCFullYear(), 0, 1) });
  if (/\bthis year\b/.test(q)) spans.push({ start: Date.UTC(d.getUTCFullYear(), 0, 1), end: today + DAY });
  return spans;
}

export function inSpans(t: number, spans: Span[]): boolean {
  return spans.some((s) => t >= s.start && t < s.end);
}
