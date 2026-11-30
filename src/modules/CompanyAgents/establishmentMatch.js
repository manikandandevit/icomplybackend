/**
 * Finds the establishments a user means: by name, by country, or both
 * ("Malaysia" → every establishment in Malaysia; "Nexora Singapore" → Nexora's Singapore establishment).
 */

const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const STOP = new Set(["establishment", "establishments", "est", "company", "companies", "branch", "entity", "office", "the", "in", "of", "for", "all", "at"]);

/** → { hits, found, label } or null when no establishment was named. */
export const matchEstablishments = (list, text) => {
  const t = norm(text);
  if (!t) return null;
  const ests = Array.isArray(list) ? list : [];
  const done = (hits, byCountry) => ({
    hits,
    found: hits.length > 0,
    label: !hits.length ? String(text) : byCountry ? `${hits[0].countryName} (${hits.map((e) => e.name).join(", ")})` : hits.map((e) => e.name).join(", "),
  });

  const exact = ests.filter((e) => norm(e.name) === t);
  if (exact.length) return done(exact, false);

  const words = t.split(" ").filter((w) => w && !STOP.has(w));
  const countries = [...new Set(ests.map((e) => norm(e.countryName)).filter(Boolean))];
  const padded = ` ${words.join(" ")} `;
  const countryHits = countries.filter((c) => padded.includes(` ${c} `));
  const countryWords = new Set(countryHits.flatMap((c) => c.split(" ")));
  const rest = words.filter((w) => !countryWords.has(w));

  const inCountry = (e) => !countryHits.length || countryHits.includes(norm(e.countryName));
  const nameHas = (e) => {
    const parts = norm(e.name).split(" ");
    return rest.every((w) => parts.some((p) => p.startsWith(w)));
  };

  if (countryHits.length && !rest.length) return done(ests.filter(inCountry), true);
  const both = ests.filter((e) => inCountry(e) && nameHas(e));
  if (both.length) return done(both, false);

  // Fallback: the whole text inside the name (or the name inside the text).
  const loose = ests.filter((e) => {
    const name = norm(e.name);
    return name.includes(t) || (name && t.includes(name));
  });
  return done(loose, false);
};
