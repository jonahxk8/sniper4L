// Registry of actions the bot itself is about to take, so the guard never
// reverts the bot (icon cycler, personal/rep roles, guard restores) even if
// audit-log attribution is slow or unavailable.
const recent = new Map(); // key -> expiresAt
const TTL = 60_000;

function key(guildId, kind, targetId) {
  return `${guildId}:${kind}:${targetId ?? '*'}`;
}

export function markBotAction(guildId, kind, targetId = null, ttlMs = TTL) {
  recent.set(key(guildId, kind, targetId), Date.now() + ttlMs);
  if (recent.size > 2000) {
    const now = Date.now();
    for (const [k, exp] of recent) if (exp <= now) recent.delete(k);
  }
}

export function isBotAction(guildId, kind, targetId = null) {
  const now = Date.now();
  for (const k of [key(guildId, kind, targetId), key(guildId, kind, null)]) {
    const exp = recent.get(k);
    if (exp && exp > now) return true;
    if (exp) recent.delete(k);
  }
  return false;
}
