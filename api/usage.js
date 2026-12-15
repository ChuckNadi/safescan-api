const { getQuota } = require('../lib/quota.js');

// GET /api/usage?u=<deviceId>  ->  { quota: { tier, used, limit, remaining, bonusScans, rewardsUsed, ... } }
module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-CartScan-User');
    return res.status(200).end();
  }
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const appUserId = req.headers['x-cartscan-user'] || (req.query && req.query.u);
  const quota = await getQuota(appUserId);
  res.setHeader('Cache-Control', 'no-store');
  return res.status(200).json({ quota });
};
