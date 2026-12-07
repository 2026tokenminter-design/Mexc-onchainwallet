const express = require('express');
const router = express.Router();

const CACHE_TTL_MS = 15000;
const COINS = [
  'bitcoin', 'ethereum', 'tether', 'usd-coin', 'binancecoin', 'solana',
  'ripple', 'cardano', 'dogecoin', 'avalanche-2', 'tron', 'chainlink',
  'polkadot', 'shiba-inu', 'litecoin', 'uniswap', 'near', 'cosmos',
  'stellar', 'monero', 'aptos'
].join(',');

let cachedPrices = null;
let lastFetchTime = 0;

function getCgKey() {
  return String(process.env.COINGECKO_API_KEY || process.env.CG_API_KEY || '').trim().replace(/^["']|["']$/g, '');
}

function normalizeCoinMarket(coin) {
  return {
    id: coin.id,
    symbol: String(coin.symbol || '').toUpperCase(),
    name: coin.name,
    image: coin.image || '',
    price: typeof coin.current_price === 'number' ? coin.current_price : 0,
    change24h: typeof coin.price_change_percentage_24h === 'number' ? coin.price_change_percentage_24h : 0,
    volume24h: typeof coin.total_volume === 'number' ? coin.total_volume : 0,
    high24h: typeof coin.high_24h === 'number' ? coin.high_24h : 0,
    low24h: typeof coin.low_24h === 'number' ? coin.low_24h : 0
  };
}

async function fetchCoinGeckoPrices() {
  const cgKey = getCgKey();
  const hasKey = Boolean(cgKey && cgKey !== 'your_actual_coingecko_key_here');
  const params = new URLSearchParams({
    vs_currency: 'usd',
    ids: COINS,
    order: 'market_cap_desc',
    per_page: '50',
    page: '1',
    sparkline: 'false',
    price_change_percentage: '24h'
  });
  const url = 'https://api.coingecko.com/api/v3/coins/markets?' + params.toString();
  const headers = { Accept: 'application/json', 'User-Agent': 'MEXC-Onchain/1.0' };
  if (hasKey) {
    if (cgKey.startsWith('CG-')) headers['x-cg-demo-api-key'] = cgKey;
    else headers['x-cg-pro-api-key'] = cgKey;
  }
  let response = await fetch(url, { headers });
  if ((response.status === 400 || response.status === 401 || response.status === 403) && hasKey) {
    response = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': 'MEXC-Onchain/1.0' } });
  }
  const rawText = await response.text();
  if (!response.ok) throw new Error('CoinGecko ' + response.status + ': ' + rawText);
  const rawData = JSON.parse(rawText);
  if (!Array.isArray(rawData)) throw new Error('Unexpected CoinGecko response format');
  return rawData.map(normalizeCoinMarket);
}

router.get('/prices', async (req, res) => {
  try {
    const now = Date.now();
    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
    if (!forceRefresh && cachedPrices && now - lastFetchTime < CACHE_TTL_MS) {
      return res.json({ success: true, cached: true, updatedAt: lastFetchTime, data: cachedPrices });
    }
    const freshPrices = await fetchCoinGeckoPrices();
    cachedPrices = freshPrices;
    lastFetchTime = now;
    return res.json({ success: true, cached: false, updatedAt: lastFetchTime, data: cachedPrices });
  } catch (err) {
    console.error('[routes/market.js /prices Error]:', err.message);
    if (cachedPrices && cachedPrices.length > 0) {
      return res.json({ success: true, stale: true, updatedAt: lastFetchTime, data: cachedPrices });
    }
    return res.status(502).json({ success: false, message: 'Unable to fetch market prices' });
  }
});

module.exports = router;
