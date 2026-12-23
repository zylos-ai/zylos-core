// The form edits base rates; keep model-specific tariffs on a read/save cycle.
export function priceWithEditedBaseRates(original, values) {
  return {
    ...original,
    input: Number(values[0]),
    output: Number(values[1]),
    cacheRead: Number(values[2]),
    cacheCreation: Number(values[3])
  };
}

/** Deep equality of two price rows or tariffs. */
export const samePrice = (a, b) => a === b || (a !== null && b !== null && typeof a === 'object' && typeof b === 'object' &&
  Object.keys(a).length === Object.keys(b).length && Object.keys(a).every(key => Object.hasOwn(b, key) && samePrice(a[key], b[key])));

/** True when a price row equals the built-in row, model-specific tariffs included. */
export function isDefaultPrice(prices, defaults, prefix) {
  return Boolean(defaults) && Object.hasOwn(defaults, prefix) && samePrice(prices, defaults[prefix]);
}

/** The rows of a price table that differ from the built-in rows. Only these are saved, so the rest follow
 * built-in price updates. */
export function priceOverrides(table, defaults) {
  return Object.fromEntries(Object.entries(table).filter(([prefix, prices]) => !isDefaultPrice(prices, defaults, prefix)));
}
