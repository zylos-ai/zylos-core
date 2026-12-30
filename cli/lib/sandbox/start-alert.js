const keyPrefix = 'sandbox_start:';
const cooldownSeconds = 24 * 60 * 60;

async function withCooldownDatabase(operation) {
  const database = await import('../../../skills/comm-bridge/scripts/c4-db.js');
  try {
    return operation(database);
  } finally {
    database.close();
  }
}

export function reported(name, message, now = Math.floor(Date.now() / 1000)) {
  const key = keyPrefix + JSON.stringify([name, message]);
  return withCooldownDatabase(db => db.getStatusNoticeCooldowns().some(
    row => row.cooldown_key === key && row.expires_at > now,
  ));
}

export function record(name, message, reason) {
  return withCooldownDatabase(db => db.reserveStatusNoticeCooldown({
    cooldownKey: keyPrefix + JSON.stringify([name, message]),
    channel: 'dashboard',
    endpoint: 'origin',
    statusType: 'unavailable',
    reason,
    ttl: cooldownSeconds,
  }));
}

export function clear(name) {
  const prefix = keyPrefix + JSON.stringify([name]).slice(0, -1) + ',';
  return withCooldownDatabase(db => db.clearStatusNoticeCooldownsByPrefix(prefix));
}
