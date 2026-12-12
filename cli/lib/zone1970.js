import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function readRows(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const [countries, , name] = line.trimEnd().split('\t');
    if (name && /^(?:[A-Z][A-Za-z0-9_+.-]*\/)+[A-Z][A-Za-z0-9_+.-]*$/.test(name)) {
      rows.push([name, countries.split(',')]);
    }
  }
  return rows;
}

/** Return the host's selectable zones, optionally enriched with legacy city names. */
export function readZone1970Table(file = '/usr/share/zoneinfo/zone1970.tab', { includeSearchTerms = false } = {}) {
  const rows = readRows(file);
  if (!rows) return null;
  const zones = new Map([['UTC', { countries: [], searchTerms: [] }]]);
  for (const [name, countries] of rows) zones.set(name, { countries, searchTerms: [] });
  if (!includeSearchTerms) return zones;

  const directory = path.dirname(file instanceof URL ? fileURLToPath(file) : file);
  const legacyRows = readRows(path.join(directory, 'zone.tab')) ?? [];
  const citiesByCountry = new Map();
  for (const [name, countries] of legacyRows) {
    if (zones.has(name)) continue;
    const city = name.split('/').at(-1).replaceAll('_', ' ');
    for (const country of countries) {
      if (!citiesByCountry.has(country)) citiesByCountry.set(country, []);
      citiesByCountry.get(country).push(city);
    }
  }
  for (const entry of zones.values()) {
    entry.searchTerms = [...new Set(entry.countries.flatMap(country => citiesByCountry.get(country) ?? []))].sort();
  }
  return zones;
}
