const crypto = require('crypto');
const path = require('path');
const express = require('express');
require('dotenv').config();

const app = express();

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const PRIMARY_HOST = (process.env.PRIMARY_HOST || 'mexc-onchainwallet.com').toLowerCase();
const ENFORCE_DOMAIN = process.env.ENFORCE_DOMAIN === 'true';

const config = {
  textbeeApiKey: process.env.TEXTBEE_API_KEY || '',
  coingeckoApiKey: process.env.COINGECKO_API_KEY || '',
  alphaVantageKey: process.env.ALPHA_VANTAGE_KEY || '',
  resendApiKey: process.env.RESEND_API_KEY || '',
  resendFromEmail: process.env.RESEND_FROM_EMAIL || 'MEXC Onchain Wallet <otp@mexc-onchainwallet.com>'
};

const emailOtpStore = new Map();
const OTP_TTL_MS = 10 * 60 * 1000;

// Account holdings store (defaults to empty => 0 balance when no assets exist)
const accountHoldingsStore = new Map();

app.set('trust proxy', 1);
app.use(express.json());

function getClientIp(req) {
  const cfIp = req.headers['cf-connecting-ip'];
  if (typeof cfIp === 'string' && cfIp.trim()) {
    return cfIp.trim();
  }
  return req.ip;
}

function getAccountIdFromRequest(req) {
  const headerAccountId = String(req.headers['x-account-id'] || req.query.accountId || '').trim();
  return headerAccountId || 'default';
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timeoutId);
  }
}

// Enforce HTTPS and primary domain when ENFORCE_DOMAIN=true
app.use((req, res, next) => {
  req.clientIp = getClientIp(req);

  if (!ENFORCE_DOMAIN) {
    return next();
  }

  const host = (req.headers.host || '').split(':')[0].toLowerCase();
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || '').toLowerCase();
  const isLocal = host === 'localhost' || host === '127.0.0.1';

  if (host && !isLocal && host !== PRIMARY_HOST) {
    return res.redirect(301, `https://${PRIMARY_HOST}${req.originalUrl}`);
  }

  if (!isLocal && proto === 'http') {
    return res.redirect(301, `https://${PRIMARY_HOST}${req.originalUrl}`);
  }

  next();
});

// Health & integration readiness check (boolean flags only, never raw keys)
app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    domain: PRIMARY_HOST,
    enforceDomain: ENFORCE_DOMAIN,
    cfRay: req.headers['cf-ray'] || null,
    integrations: {
      textbeeConfigured: Boolean(config.textbeeApiKey),
      coingeckoConfigured: Boolean(config.coingeckoApiKey),
      alphaVantageConfigured: Boolean(config.alphaVantageKey),
      resendConfigured: Boolean(config.resendApiKey),
      resendFromEmail: config.resendFromEmail
    },
    timestamp: new Date().toISOString()
  });
});

// Live crypto market prices via CoinGecko (top 25 in order + official logos, no hardcoded fallback)
app.get('/api/market/prices', async (req, res) => {
  const defaultCoinGeckoUrl =
    'https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=25&page=1&sparkline=false&price_change_percentage=24h';
  const upstreamUrl = process.env.MARKET_PRICES_URL || defaultCoinGeckoUrl;

  try {
    const headers = { Accept: 'application/json' };
    if (config.coingeckoApiKey) {
      headers['x-cg-demo-api-key'] = config.coingeckoApiKey;
    }

    const response = await fetchWithTimeout(upstreamUrl, { headers }, 8000);
    if (!response.ok) {
      return res.status(response.status).json({
        error: 'Upstream CoinGecko API error',
        status: response.status
      });
    }

    const raw = await response.json();
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.data) ? raw.data : [];

    const prices = list
      .map((coin, index) => ({
        rank: Number(coin.market_cap_rank ?? coin.rank) || index + 1,
        id: coin.id,
        symbol: String(coin.symbol || '').toUpperCase(),
        name: coin.name,
        image: coin.image || '',
        price: Number(coin.current_price ?? coin.price),
        change24h: Number(coin.price_change_percentage_24h ?? coin.change24h ?? 0)
      }))
      .filter((coin) => coin.id && coin.symbol && Number.isFinite(coin.price) && coin.price > 0)
      .sort((a, b) => a.rank - b.rank);

    if (prices.length === 0) {
      return res.status(502).json({
        error: 'No live market prices returned by upstream provider'
      });
    }

    res.json({
      data: prices,
      updatedAt: new Date().toISOString()
    });
  } catch (err) {
    console.error('[/api/market/prices error]:', err.message);
    res.status(502).json({
      error: 'Unable to fetch live market prices',
      message: err.message
    });
  }
});

// Live stock / commodity quote via Alpha Vantage GLOBAL_QUOTE (no hardcoded fallback data)
app.get('/api/market/quote', async (req, res) => {
  if (!config.alphaVantageKey) {
    return res.status(503).json({ error: 'ALPHA_VANTAGE_KEY is not configured' });
  }

  const symbol = String(req.query.symbol || '').trim().toUpperCase();
  if (!symbol || !/^[A-Z0-9.:-]{1,20}$/.test(symbol)) {
    return res.status(400).json({ error: 'Valid symbol query parameter is required' });
  }

  try {
    const url = `https://www.alphavantage.co/query?function=GLOBAL_QUOTE&symbol=${encodeURIComponent(
      symbol
    )}&apikey=${encodeURIComponent(config.alphaVantageKey)}`;

    const response = await fetchWithTimeout(url, { headers: { Accept: 'application/json' } }, 8000);
    if (!response.ok) {
      return res.status(response.status).json({
        error: 'Upstream Alpha Vantage API error',
        status: response.status
      });
    }

    const payload = await response.json();
    const quote = payload?.['Global Quote'];
    const price = Number(quote?.['05. price']);

    if (!quote || !Number.isFinite(price) || price <= 0) {
      return res.status(502).json({
        error: 'No live quote returned by Alpha Vantage',
        detail: payload?.Note || payload?.Information || null
      });
    }

    res.json({
      symbol: quote['01. symbol'] || symbol,
      price,
      open: Number(quote['02. open']) || null,
      high: Number(quote['03. high']) || null,
      low: Number(quote['04. low']) || null,
      previousClose: Number(quote['08. previous close']) || null,
      change: Number(quote['09. change']) || null,
      changePercent: quote['10. change percent'] || null,
      latestTradingDay: quote['07. latest trading day'] || null
    });
  } catch (err) {
    console.error('[/api/market/quote error]:', err.message);
    res.status(502).json({
      error: 'Unable to fetch quote from Alpha Vantage',
      message: err.message
    });
  }
});

// Live stocks & commodities endpoint via Alpha Vantage (no hardcoded fallback data)
app.get('/api/market/stocks-commodities', async (req, res) => {
  if (!config.alphaVantageKey) {
    return res.status(503).json({ error: 'ALPHA_VANTAGE_KEY is not configured' });
  }

  const defaultSymbols = ['SPY', 'QQQ', 'AAPL', 'MSFT', 'NVDA', 'GLD', 'SLV', 'USO'];
  const commoditySet = new Set(['GLD', 'SLV', 'USO', 'UNG', 'CPER']);

  const requested = String(req.query.symbols || '')
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter((s) => /^[A-Z0-9.:-]{1,20}$/.test(s));

  const symbols = requested.length > 0 ? requested.slice(0, 12) : defaultSymbols;

  try {
    const quotes = [];

    for (const symbol of symbols) {
      const url = `https://www.alphavantage.co/query?function=GLOBAL_QUOTE&symbol=${encodeURIComponent(
        symbol
      )}&apikey=${encodeURIComponent(config.alphaVantageKey)}`;

      const response = await fetchWithTimeout(url, { headers: { Accept: 'application/json' } }, 8000);
      if (!response.ok) {
        continue;
      }

      const payload = await response.json();
      const q = payload?.['Global Quote'];
      const price = Number(q?.['05. price']);

      if (q && Number.isFinite(price) && price > 0) {
        const cleanSym = String(q['01. symbol'] || symbol).toUpperCase();
        const rawChangePct = String(q['10. change percent'] || '0').replace('%', '');
        const changeNum = Number(rawChangePct) || 0;
        quotes.push({
          id: cleanSym.toLowerCase(),
          symbol: cleanSym,
          name: cleanSym,
          price,
          change24h: changeNum,
          change: changeNum,
          changePercent: q['10. change percent'] || null,
          latestTradingDay: q['07. latest trading day'] || null
        });
      }
    }

    if (quotes.length === 0) {
      return res.status(502).json({
        error: 'No live stock/commodity quotes returned by Alpha Vantage'
      });
    }

    const stocks = quotes.filter((item) => !commoditySet.has(item.symbol));
    const commodities = quotes.filter((item) => commoditySet.has(item.symbol));

    res.json({
      data: quotes,
      stocks,
      commodities,
      updatedAt: new Date().toISOString()
    });
  } catch (err) {
    console.error('[/api/market/stocks-commodities error]:', err.message);
    res.status(502).json({
      error: 'Unable to fetch stocks and commodities data',
      message: err.message
    });
  }
});

// Account holdings endpoint (defaults to {} => 0 balance when no assets exist)
app.get('/api/account/assets', (req, res) => {
  const accountId = getAccountIdFromRequest(req);
  const holdings = accountHoldingsStore.get(accountId) || {};

  res.json({
    accountId,
    holdings,
    defaultBalance: 0
  });
});

app.post('/api/account/assets/sync', (req, res) => {
  const accountId = getAccountIdFromRequest(req);
  const incoming = req.body?.holdings;

  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
    return res.status(400).json({ error: 'holdings object is required' });
  }

  const sanitized = {};
  for (const [asset, qty] of Object.entries(incoming)) {
    const cleanKey = String(asset || '').trim().toLowerCase();
    const numQty = Number(qty);
    if (cleanKey && Number.isFinite(numQty) && numQty > 0) {
      sanitized[cleanKey] = numQty;
    }
  }

  accountHoldingsStore.set(accountId, sanitized);
  res.json({
    ok: true,
    accountId,
    holdings: sanitized
  });
});

// Send OTP verification email via Resend
app.post('/api/otp/email/send', async (req, res) => {
  if (!config.resendApiKey) {
    return res.status(503).json({ error: 'RESEND_API_KEY is not configured' });
  }

  const email = String(req.body?.email || '').trim().toLowerCase();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: 'Valid recipient email is required' });
  }

  const code = String(crypto.randomInt(100000, 999999));
  const expiresAt = Date.now() + OTP_TTL_MS;
  emailOtpStore.set(email, { code, expiresAt });

  try {
    const response = await fetchWithTimeout(
      'https://api.resend.com/emails',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.resendApiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          from: config.resendFromEmail,
          to: [email],
          subject: 'Your MEXC Onchain Wallet Verification Code',
          html: `<p>Your verification code is <strong>${code}</strong>. It expires in 10 minutes.</p>`
        })
      },
      8000
    );

    const data = await response.json();
    if (!response.ok) {
      emailOtpStore.delete(email);
      return res.status(response.status).json({
        error: 'Failed to send verification email via Resend',
        detail: data
      });
    }

    res.json({
      ok: true,
      id: data?.id || null,
      expiresInSeconds: OTP_TTL_MS / 1000
    });
  } catch (err) {
    emailOtpStore.delete(email);
    console.error('[/api/otp/email/send error]:', err.message);
    res.status(502).json({
      error: 'Unable to reach Resend email API',
      message: err.message
    });
  }
});

// Verify OTP email code
app.post('/api/otp/email/verify', (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const code = String(req.body?.code || '').trim();

  const record = emailOtpStore.get(email);
  if (!record) {
    return res.status(400).json({ valid: false, error: 'OTP not found or expired' });
  }

  if (Date.now() > record.expiresAt) {
    emailOtpStore.delete(email);
    return res.status(400).json({ valid: false, error: 'OTP expired' });
  }

  if (record.code !== code) {
    return res.status(400).json({ valid: false, error: 'Invalid OTP code' });
  }

  emailOtpStore.delete(email);
  res.json({ valid: true });
});

// Send SMS via TextBee gateway
app.post('/api/sms/send', async (req, res) => {
  if (!config.textbeeApiKey) {
    return res.status(503).json({ error: 'TEXTBEE_API_KEY is not configured' });
  }

  const rawRecipients = req.body?.recipients ?? req.body?.to;
  const recipients = Array.isArray(rawRecipients)
    ? rawRecipients.map((r) => String(r).trim()).filter(Boolean)
    : typeof rawRecipients === 'string' && rawRecipients.trim()
    ? [rawRecipients.trim()]
    : [];

  const message = String(req.body?.message || '').trim();
  if (recipients.length === 0 || !message) {
    return res.status(400).json({ error: 'recipients and message are required' });
  }

  try {
    const response = await fetchWithTimeout(
      'https://api.textbee.dev/api/v1/gateway/send-sms',
      {
        method: 'POST',
        headers: {
          'x-api-key': config.textbeeApiKey,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          recipients,
          message
        })
      },
      8000
    );

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      return res.status(response.status).json({
        error: 'Failed to send SMS via TextBee',
        detail: data
      });
    }

    res.json({
      ok: true,
      data
    });
  } catch (err) {
    console.error('[/api/sms/send error]:', err.message);
    res.status(502).json({
      error: 'Unable to reach TextBee SMS gateway',
      message: err.message
    });
  }
});

// Serve static frontend files from ./public
app.use(express.static(PUBLIC_DIR));

app.get('/', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'trade.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server listening on 0.0.0.0:${PORT} for ${PRIMARY_HOST}`);
});
