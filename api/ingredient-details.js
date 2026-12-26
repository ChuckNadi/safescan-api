// Ingredient details for the CartScan detail sheet.
// GET  /api/ingredient-details?name=Red%2040   (preferred: Vercel's CDN caches it, so
//      the same ingredient is instant for every user and doesn't call the AI again)
// POST /api/ingredient-details { ingredientName }  (older app versions; not cached)

const MODEL = 'anthropic/claude-haiku-4.5';
const CACHE_OK = 'public, s-maxage=2592000, stale-while-revalidate=604800'; // 30 days at the CDN
const AI_TIMEOUT_MS = 15000;

function cleanName(raw) {
  return String(raw || '')
    .replace(/\s+/g, ' ')
    .replace(/[^\p{L}\p{N} ,.'()\-/%&+]/gu, '')
    .trim()
    .slice(0, 80);
}

// Pull the JSON object out of the AI reply even if it added words or code fences around it.
function extractJson(text) {
  if (!text) return null;
  const t = String(text).replace(/```json|```/gi, '');
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(t.slice(start, end + 1));
  } catch (e) {
    // Common slip: trailing commas before } or ]
    try {
      return JSON.parse(t.slice(start, end + 1).replace(/,\s*([}\]])/g, '$1'));
    } catch (e2) {
      return null;
    }
  }
}

const str = (v, max = 400) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const list = (v, n = 4, max = 160) =>
  Array.isArray(v) ? v.map((x) => str(x, max)).filter(Boolean).slice(0, n) : [];

function normalize(d, name) {
  const levels = ['SAFE', 'CAUTION', 'DANGER', 'TOXIC'];
  const level = String(d.safety_level || '').toUpperCase();
  const dosage = d.dosage && typeof d.dosage === 'object' ? d.dosage : {};
  const okHost = /(^|\.)(fda\.gov|who\.int|nih\.gov|efsa\.europa\.eu|cdc\.gov|canada\.ca|fsanz\.gov\.au)$/i;
  const sources = Array.isArray(d.sources)
    ? d.sources
        .filter((s) => {
          try { return s && okHost.test(new URL(s.url).hostname); } catch (e) { return false; }
        })
        .slice(0, 3)
        .map((s) => ({ title: str(s.title, 120) || 'Source', url: s.url }))
    : [];

  return {
    name: str(d.name, 80) || name,
    is_edible: d.is_edible !== false,
    category: str(d.category, 40) || 'Ingredient',
    safety_level: levels.includes(level) ? level : 'CAUTION',
    bottom_line: str(d.bottom_line, 110),
    why_added: str(d.why_added, 90),
    adi: str(d.adi, 90),
    common_in: list(d.common_in, 4, 40),
    description: str(d.description, 600) || '',
    concerns: list(d.concerns),
    benefits: list(d.benefits),
    dosage: {
      child_6_12: str(dosage.child_6_12, 160) || 'Not available',
      adult_male: str(dosage.adult_male, 160) || 'Not available',
      adult_female: str(dosage.adult_female, 160) || 'Not available',
      toxic_dose: str(dosage.toxic_dose, 400) || 'Not available',
    },
    sources,
  };
}

function buildPrompt(name) {
  return `Give safety information about this food label ingredient: ${name}

Return ONLY one JSON object, no markdown, no other text:
{
  "name": "Ingredient name",
  "is_edible": true,
  "category": "Preservative|Sweetener|Coloring|Flavoring|Emulsifier|Thickener|Acidulant|Vitamin/Mineral|Fat/Oil|Base|Sodium|Allergen|Ingredient|Chemical|Toxic",
  "safety_level": "SAFE|CAUTION|DANGER|TOXIC",
  "bottom_line": "One plain sentence a shopper can act on, max 12 words (e.g. 'Fine in normal amounts.' or 'Best avoided, especially for kids.')",
  "why_added": "Why manufacturers add it, max 10 words",
  "adi": "Acceptable Daily Intake from FDA/EFSA/JECFA with the agency, e.g. '0-7 mg/kg body weight (JECFA)', or null if none set",
  "common_in": ["up to 4 typical product types, 1-3 words each"],
  "description": "2-3 sentences: what it is, how it's made, why it's used, key safety point",
  "concerns": ["specific concern, max 4, empty if none"],
  "benefits": ["specific benefit, max 4, empty if none"],
  "dosage": {
    "child_6_12": "specific mg/day or mg/kg/day, or 'No set limit' / 'Not recommended for children'",
    "adult_male": "specific amount for a 70 kg man, or 'No set limit'",
    "adult_female": "specific amount for a 60 kg woman, or 'No set limit'",
    "toxic_dose": "specific amounts and the effects at each, include LD50 (label animal data) if known"
  },
  "sources": [{"title": "exact page title", "url": "exact real URL"}]
}

SAFETY LEVELS: TOXIC = not for eating (chemicals, poisons). DANGER = known harmful additives (artificial dyes, nitrites, BHA/BHT, etc.). CAUTION = processed additives with some concerns (HFCS, artificial flavors, etc.). SAFE = whole foods, vitamins, minerals.

RULES:
- Use numbers for limits and toxic doses; never vague words like "excessive amounts".
- For ordinary foods with no limits (water, salt in food amounts, flour), say 'No set limit' instead of inventing numbers.
- Sources only from fda.gov, who.int, nih.gov, ncbi.nlm.nih.gov, efsa.europa.eu or cdc.gov, and only if you know the exact page exists. Otherwise "sources": [].
- If it is not a food (chemical, cleaning agent), set is_edible false and safety_level TOXIC.`;
}

async function askAI(name) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), AI_TIMEOUT_MS);
  try {
    const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 1600,
        temperature: 0.2,
        messages: [{ role: 'user', content: buildPrompt(name) }],
      }),
    });
    const data = await response.json().catch(() => null);
    const text = data?.choices?.[0]?.message?.content;
    return extractJson(text);
  } finally {
    clearTimeout(timer);
  }
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-CartScan-User');
  if (req.method === 'OPTIONS') return res.status(200).end();

  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const raw = req.method === 'GET' ? req.query?.name : req.body?.ingredientName;
  const name = cleanName(raw);
  if (!name) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(400).json({ error: 'No ingredient name provided' });
  }

  try {
    // Two tries: a second attempt fixes most one-off AI hiccups.
    let parsed = null;
    for (let attempt = 0; attempt < 2 && !parsed; attempt++) {
      try {
        parsed = await askAI(name);
      } catch (e) {
        parsed = null;
      }
    }

    if (!parsed) {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(502).json({ success: false, error: 'No response from AI' });
    }

    res.setHeader('Cache-Control', req.method === 'GET' ? CACHE_OK : 'no-store');
    return res.status(200).json({ success: true, data: normalize(parsed, name) });
  } catch (error) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(500).json({ success: false, error: 'Analysis failed', details: error.message });
  }
};
