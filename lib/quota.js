// Server-side scan limits for CartScan.
//
// The app sends a stable device ID (`appUserId`) with every scan. That ID is also the
// RevenueCat App User ID, so one RevenueCat lookup tells us:
//   - which plan is active (entitlements: basic / pro / ultra), and
//   - how many scans were used this month (subscriber attributes we write here).
// Reinstalling the app keeps the same device ID, so the count and plan survive.
//
// Environment variables (Vercel → Settings → Environment Variables):
//   REVENUECAT_SECRET_KEY  RevenueCat secret API key (v1, starts with "sk_"). Required to enforce.
//   REQUIRE_DEVICE_ID      "true" to reject scans that don't send a device ID (old app versions).
//
// If the secret key is missing or RevenueCat is unreachable, scans are allowed (fail open)
// so a RevenueCat outage never breaks the app for paying users.

const RC_BASE = 'https://api.revenuecat.com/v1';

const LIMITS = { FREE: 3, BASIC: 100, PRO: 500, ULTRA: Infinity };
const BONUS_PER_REWARD = 1;   // scans per rewarded ad
const MAX_REWARDS_PER_MONTH = 3;

const ATTR = { month: 'cs_month', scans: 'cs_scans', rewards: 'cs_rewards' };

const monthKey = () => {
  const d = new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
};

const isValidId = (id) => typeof id === 'string' && /^[A-Za-z0-9_\-:.$]{6,120}$/.test(id);

const rcHeaders = () => ({
  Authorization: `Bearer ${process.env.REVENUECAT_SECRET_KEY}`,
  'Content-Type': 'application/json',
});

async function rcGetSubscriber(appUserId) {
  const r = await fetch(`${RC_BASE}/subscribers/${encodeURIComponent(appUserId)}`, { headers: rcHeaders() });
  if (!r.ok) throw new Error(`RevenueCat GET ${r.status}`);
  const json = await r.json();
  return json.subscriber || {};
}

async function rcSetAttributes(appUserId, attrs) {
  const attributes = {};
  for (const [k, v] of Object.entries(attrs)) attributes[k] = { value: String(v) };
  const r = await fetch(`${RC_BASE}/subscribers/${encodeURIComponent(appUserId)}/attributes`, {
    method: 'POST',
    headers: rcHeaders(),
    body: JSON.stringify({ attributes }),
  });
  if (!r.ok) throw new Error(`RevenueCat POST attributes ${r.status}`);
}

function activeTier(subscriber) {
  const ents = subscriber.entitlements || {};
  const now = Date.now();
  const isActive = (e) => e && (!e.expires_date || new Date(e.expires_date).getTime() > now);
  if (isActive(ents.ultra)) return 'ULTRA';
  if (isActive(ents.pro)) return 'PRO';
  if (isActive(ents.basic)) return 'BASIC';
  return 'FREE';
}

function buildQuota(subscriber) {
  const attrs = subscriber.subscriber_attributes || {};
  const val = (k) => (attrs[k] ? attrs[k].value : undefined);
  const month = monthKey();
  const sameMonth = val(ATTR.month) === month;
  const used = sameMonth ? parseInt(val(ATTR.scans) || '0', 10) || 0 : 0;
  const rewardsUsed = sameMonth ? parseInt(val(ATTR.rewards) || '0', 10) || 0 : 0;
  const tier = activeTier(subscriber);
  const bonus = tier === 'FREE' ? rewardsUsed * BONUS_PER_REWARD : 0;
  const limit = LIMITS[tier] === Infinity ? null : LIMITS[tier] + bonus;
  return {
    tier,
    month,
    used,
    limit,                                    // null = unlimited
    remaining: limit === null ? null : Math.max(0, limit - used),
    rewardsUsed,
    maxRewards: MAX_REWARDS_PER_MONTH,
    bonusScans: bonus,
    enforced: true,
  };
}

const UNENFORCED = { enforced: false };

// Read the current quota (used by /api/usage and before every scan).
async function getQuota(appUserId) {
  if (!process.env.REVENUECAT_SECRET_KEY || !isValidId(appUserId)) return UNENFORCED;
  try {
    return buildQuota(await rcGetSubscriber(appUserId));
  } catch (e) {
    console.error('Quota lookup failed (allowing scan):', e.message);
    return UNENFORCED;
  }
}

// Gate a paid AI call. Returns { allowed, status, body } when blocked, or
// { allowed: true, commit } where commit() records the scan after the AI succeeds.
async function gateScan(appUserId) {
  if (!isValidId(appUserId)) {
    if (process.env.REQUIRE_DEVICE_ID === 'true') {
      return { allowed: false, status: 400, body: { error: 'UPDATE_REQUIRED', message: 'Please update CartScan to keep scanning.' } };
    }
    return { allowed: true, commit: async () => UNENFORCED };
  }

  const quota = await getQuota(appUserId);
  if (!quota.enforced) return { allowed: true, commit: async () => UNENFORCED };

  if (quota.limit !== null && quota.used >= quota.limit) {
    return { allowed: false, status: 429, body: { error: 'LIMIT_REACHED', quota } };
  }

  return {
    allowed: true,
    commit: async () => {
      try {
        await rcSetAttributes(appUserId, {
          [ATTR.month]: quota.month,
          [ATTR.scans]: quota.used + 1,
          [ATTR.rewards]: quota.rewardsUsed,
        });
        const used = quota.used + 1;
        return { ...quota, used, remaining: quota.limit === null ? null : Math.max(0, quota.limit - used) };
      } catch (e) {
        console.error('Recording scan failed:', e.message);
        return quota;
      }
    },
  };
}

// Credit one rewarded-ad bonus scan (free tier, capped per month).
async function grantReward(appUserId) {
  const quota = await getQuota(appUserId);
  if (!quota.enforced) return { ok: true, quota };
  if (quota.tier !== 'FREE') return { ok: false, reason: 'NOT_FREE_TIER', quota };
  if (quota.rewardsUsed >= MAX_REWARDS_PER_MONTH) return { ok: false, reason: 'REWARD_LIMIT', quota };

  const rewardsUsed = quota.rewardsUsed + 1;
  await rcSetAttributes(appUserId, {
    [ATTR.month]: quota.month,
    [ATTR.scans]: quota.used,
    [ATTR.rewards]: rewardsUsed,
  });
  const bonusScans = rewardsUsed * BONUS_PER_REWARD;
  const limit = LIMITS.FREE + bonusScans;
  return {
    ok: true,
    quota: { ...quota, rewardsUsed, bonusScans, limit, remaining: Math.max(0, limit - quota.used) },
  };
}

// AI answered with an error (not a food label, blurry, ...): don't charge a scan for it
const isAiRejection = (content) =>
  typeof content !== 'string' ||
  /^\s*(```(json)?)?\s*\{\s*"error"/.test(content) ||
  /NOT_A_FOOD_LABEL|IMAGE_TOO_BLURRY|NO_INGREDIENTS_FOUND/.test(content);

module.exports = { getQuota, gateScan, grantReward, isAiRejection, isValidId };
