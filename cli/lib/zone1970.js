import { readFileSync } from 'node:fs';

/** Return the host's selectable zone names and country codes, or null if unreadable. */
export function readZone1970Table(file = '/usr/share/zoneinfo/zone1970.tab') {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const zones = new Map([['UTC', []]]);
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const [countries, , name] = line.trimEnd().split('\t');
    if (name && /^(?:[A-Z][A-Za-z0-9_+.-]*\/)+[A-Z][A-Za-z0-9_+.-]*$/.test(name)) {
      zones.set(name, countries.split(','));
    }
  }
  return zones;
}
