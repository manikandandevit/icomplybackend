/**
 * Small helpers that keep agent replies short: summaries instead of long item lists.
 */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const fmtDate = (iso) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ""));
  return m ? `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]} ${m[1]}` : String(iso || "");
};

/** Show item lines up to this many; above it, summarise. */
export const LIST_LIMIT = 10;

/** "4 Nov 2026" · "4 Nov 2026, 6 Nov 2026" · "2 Nov – 26 Nov 2026 (22 days)" */
export const datesSummary = (dates) => {
  const d = [...new Set((dates || []).map((x) => String(x || "").slice(0, 10)).filter(Boolean))].sort();
  if (!d.length) return "";
  if (d.length <= 3) return d.map(fmtDate).join(", ");
  const first = d[0].slice(0, 4) === d[d.length - 1].slice(0, 4) ? fmtDate(d[0]).replace(/ \d{4}$/, "") : fmtDate(d[0]);
  return `${first} – ${fmtDate(d[d.length - 1])} (${d.length} days)`;
};

/** Rows grouped by a key, in first-seen order: [[key, rows]]. */
export const groupBy = (rows, keyFn) => {
  const map = new Map();
  for (const r of rows || []) {
    const k = keyFn(r);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(r);
  }
  return [...map.entries()];
};

/** The one value every row shares, or null when they differ. */
export const shared = (rows, fn) => {
  const set = new Set((rows || []).map(fn));
  return set.size === 1 ? [...set][0] : null;
};

export const count = (n, word, plural = `${word}s`) => `${n} ${Number(n) === 1 ? word : plural}`;

/** "Manikandan (EMP-INDO-007)" or "5 employees" for a set of rows with employeeName / employeeCode. */
export const whoOf = (rows) => {
  const people = groupBy(rows, (r) => `${r.employeeName} (${r.employeeCode})`);
  return people.length === 1 ? people[0][0] : count(people.length, "employee");
};

/** Failures: a count and at most a few reasons. */
export const failedLines = (failed) =>
  failed.length ? `\nNot done (${failed.length}):\n${failed.slice(0, 5).map((f) => `• ${f}`).join("\n")}${failed.length > 5 ? `\n…and ${failed.length - 5} more` : ""}` : "";
