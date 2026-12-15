const { grantReward } = require('../lib/quota.js');

// POST /api/reward  (header X-CartScan-User)  ->  credits 1 bonus scan after a rewarded ad (max 3 / month)
module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-CartScan-User');
    return res.status(200).end();
  }
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const appUserId = req.headers['x-cartscan-user'] || (req.body && req.body.appUserId);
    const result = await grantReward(appUserId);
    return res.status(result.ok ? 200 : 409).json(result);
  } catch (error) {
    console.error('Reward error:', error.message);
    return res.status(500).json({ ok: false, error: 'Reward failed' });
  }
};
