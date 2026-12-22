const prefix = 'zylos-dashboard-chart-series:';
const limit = 200;

function storageKey(scope) {
  if (!scope) return null;
  const { authRoot, instance, conversationId, messageId, blockId } = scope;
  const parts = [authRoot, instance, conversationId, messageId, blockId];
  if (parts.some(part => (typeof part !== 'string' || !part) && !Number.isSafeInteger(part))) return null;
  return prefix + JSON.stringify(parts.map(String));
}

function readRecord(raw) {
  try {
    const record = JSON.parse(raw);
    if (Array.isArray(record?.hidden) && Number.isSafeInteger(record.at) && record.at >= 0) return record;
  } catch {
    // Ignore malformed local preferences.
  }
  return null;
}

export function createChartSeriesStore(getStorage = () => globalThis.localStorage) {
  return {
    load(scope, seriesKeys) {
      const key = storageKey(scope);
      if (!key) return new Set();
      try {
        const record = readRecord(getStorage().getItem(key));
        if (!record || record.hidden.some(seriesKey => !seriesKeys.includes(seriesKey))) return new Set();
        const hidden = new Set(record.hidden);
        return seriesKeys.every(seriesKey => hidden.has(seriesKey)) ? new Set() : hidden;
      } catch {
        return new Set();
      }
    },
    save(scope, hidden) {
      const key = storageKey(scope);
      if (!key) return;
      try {
        const storage = getStorage();
        if (!hidden.size) {
          storage.removeItem(key);
          return;
        }

        storage.setItem(key, JSON.stringify({ hidden: [...hidden], at: Date.now() }));
        const records = [];
        for (let index = 0; index < storage.length; index++) {
          const storedKey = storage.key(index);
          if (storedKey?.startsWith(prefix)) records.push(storedKey);
        }
        if (records.length <= limit) return;

        const oldest = records.map(storedKey => ({
          key: storedKey,
          at: readRecord(storage.getItem(storedKey))?.at ?? -1
        })).sort((a, b) => a.at - b.at || Number(a.key === key) - Number(b.key === key));
        for (const record of oldest.slice(0, records.length - limit)) storage.removeItem(record.key);
      } catch {
        // The chart owns the current selection even if storage is unavailable.
      }
    }
  };
}
