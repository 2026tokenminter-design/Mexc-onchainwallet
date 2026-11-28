const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
require('dotenv').config();

const app = express();

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE = process.env.DB_FILE || path.join(DATA_DIR, 'users.json');
const PRIMARY_HOST = (process.env.PRIMARY_HOST || 'mexc-onchainwallet.com').toLowerCase();
const ENFORCE_DOMAIN = process.env.ENFORCE_DOMAIN === 'true';

const config = {
  textbeeApiKey: process.env.TEXTBEE_API_KEY || '',
  coingeckoApiKey: process.env.COINGECKO_API_KEY || '',
  alphaVantageKey: process.env.ALPHA_VANTAGE_KEY || '',
  resendApiKey: process.env.RESEND_API_KEY || '',
  resendFromEmail: process.env.RESEND_FROM_EMAIL || 'MEXC Onchain Wallet <otp@mexc-onchainwallet.com>'
};

const OTP_TTL_MS = 30 * 60 * 1000;

app.set('trust proxy', 1);
app.use(express.json());

function pruneExpiredOtps(emailOtps) {
  const now = Date.now();
  const cleaned = {};
  if (!emailOtps || typeof emailOtps !== 'object') return cleaned;
  for (const [key, record] of Object.entries(emailOtps)) {
    if (record && Number(record.expiresAt) > now && record.code) {
      cleaned[key] = {
        code: String(record.code),
        expiresAt: Number(record.expiresAt)
      };
    }
  }
  return cleaned;
}

function ensureDbFile() {
  const dir = path.dirname(DB_FILE);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  if (!fs.existsSync(DB_FILE)) {
    fs.writeFileSync(
      DB_FILE,
      JSON.stringify({ users: [], nextAccountId: 108000, emailOtps: {} }, null, 2),
      'utf8'
    );
  }
}

function readDb() {
  ensureDbFile();
  try {
    const raw = fs.readFileSync(DB_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      users: Array.isArray(parsed.users) ? parsed.users : [],
      nextAccountId: Number.isFinite(Number(parsed.nextAccountId))
        ? Number(parsed.nextAccountId)
        : 108000,
      emailOtps: pruneExpiredOtps(parsed.emailOtps)
    };
  } catch (err) {
    console.error('[DB Read Error]:', err.message);
    return { users: [], nextAccountId: 108000, emailOtps: {} };
  }
}

function writeDb(dbData) {
  ensureDbFile();
  const payload = {
    users: Array.isArray(dbData.users) ? dbData.users : [],
    nextAccountId: Number.isFinite(Number(dbData.nextAccountId))
      ? Number(dbData.nextAccountId)
      : 108000,
    emailOtps: pruneExpiredOtps(dbData.emailOtps)
  };
  fs.writeFileSync(DB_FILE, JSON.stringify(payload, null, 2), 'utf8');
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function normalizePhone(phone) {
  return String(phone || '').replace(/[^\d+]/g, '').trim();
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derivedKey = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${derivedKey}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, originalHex] = storedHash.split(':');
  const derivedBuf = crypto.scryptSync(String(password), salt, 64);
  const originalBuf = Buffer.from(originalHex, 'hex');
  if (derivedBuf.length !== originalBuf.length) return false;
  return crypto.timingSafeEqual(derivedBuf, originalBuf);
}

function findUserByIdentifier(users, rawIdentifier, method = '') {
  const clean = String(rawIdentifier || '').trim();
  const cleanLower = clean.toLowerCase();
  const cleanDigits = normalizePhone(clean);

  return users.find((u) => {
    const uEmail = normalizeEmail(u.email);
    const uPhone = normalizePhone(u.phone);
    const uFullPhone = normalizePhone(`${u.phoneCode || ''}${u.phone || ''}`);

    if (method === 'email') {
      return Boolean(uEmail && uEmail === cleanLower);
    }
    if (method === 'phone') {
      return Boolean(
        cleanDigits &&
          ((uPhone && uPhone === cleanDigits) || (uFullPhone && uFullPhone === cleanDigits))
      );
    }
    return Boolean(
      (uEmail && uEmail === cleanLower) ||
        (cleanDigits &&
          ((uPhone && uPhone === cleanDigits) || (uFullPhone && uFullPhone === cleanDigits)))
    );
  });
}

function getClientIp(req) {
  const cfIp = req.headers['cf-connecting-ip'];
  if (typeof cfIp === 'string' && cfIp.trim()) {
    return cfIp.trim();
  }
  return req.ip;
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

app.post('/api/auth/register', (req, res) => {
  try {
    const type = req.body?.type === 'email' ? 'email' : 'phone';
    const email = normalizeEmail(req.body?.email);
    const phoneCode = String(req.body?.phoneCode || '').trim();
    const phone = normalizePhone(req.body?.phoneNumber || req.body?.phone);
    const code = String(req.body?.code || '').trim();
    const password = String(req.body?.password || '');
    const confirmPassword = String(req.body?.confirmPassword ?? password);
    const referralCode = String(req.body?.referralCode || '').trim() || null;

    if (type === 'email' && (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
      return res.status(400).json({
        success: false,
        ok: false,
        code: 'INVALID_EMAIL',
        error: '[INVALID_EMAIL] Please enter a valid email address.'
      });
    }

    if (type === 'phone' && (!phone || phone.length < 6)) {
      return res.status(400).json({
        success: false,
        ok: false,
        code: 'INVALID_PHONE',
        error: '[INVALID_PHONE] Please enter a valid phone number.'
      });
    }

    const db = readDb();

    if (type === 'email') {
      const otpRecord = db.emailOtps[email];
      if (!code || !otpRecord) {
        return res.status(400).json({
          success: false,
          ok: false,
          code: 'OTP_REQUIRED',
          error: '[OTP_REQUIRED] Please request and enter a valid 6-digit verification code.'
        });
      }
      if (Date.now() > otpRecord.expiresAt) {
        delete db.emailOtps[email];
        writeDb(db);
        return res.status(400).json({
          success: false,
          ok: false,
          code: 'OTP_EXPIRED',
          error: '[OTP_EXPIRED] Verification code expired. Please click Get Code again.'
        });
      }
      if (otpRecord.code !== code) {
        return res.status(400).json({
          success: false,
          ok: false,
          code: 'INVALID_OTP',
          error: '[INVALID_OTP] Verification code is incorrect.'
        });
      }
    }

    if (!password || password.length < 6) {
      return res.status(400).json({
        success: false,
        ok: false,
        code: 'WEAK_PASSWORD',
        error: '[WEAK_PASSWORD] Password must be at least 6 characters.'
      });
    }

    if (password !== confirmPassword) {
      return res.status(400).json({
        success: false,
        ok: false,
        code: 'PASSWORD_MISMATCH',
        error: '[PASSWORD_MISMATCH] Password and confirm password do not match.'
      });
    }

    const existingByEmail = email ? db.users.find((u) => normalizeEmail(u.email) === email) : null;
    const existingByPhone = phone
      ? db.users.find(
          (u) =>
            normalizePhone(u.phone) === phone ||
            normalizePhone(`${u.phoneCode || ''}${u.phone || ''}`) ===
              normalizePhone(`${phoneCode}${phone}`)
        )
      : null;

    if (existingByEmail || existingByPhone) {
      return res.status(409).json({
        success: false,
        ok: false,
        code: 'ACCOUNT_EXISTS',
        error: '[ACCOUNT_EXISTS] An account with this email or phone number already exists.'
      });
    }

    const accountId = db.nextAccountId;
    db.nextAccountId = accountId + 1;

    const newUser = {
      id: accountId,
      accountId,
      email: email || null,
      phoneCode: phone ? phoneCode || '+1' : null,
      phone: phone || null,
      passwordHash: hashPassword(password),
      referralCode,
      createdAt: new Date().toISOString()
    };

    db.users.push(newUser);
    if (type === 'email' && email) {
      delete db.emailOtps[email];
    }
    writeDb(db);

    return res.status(201).json({
      success: true,
      ok: true,
      redirectTo: '/home',
      user: {
        id: newUser.id,
        accountId: newUser.accountId,
        email: newUser.email,
        phone: newUser.phone,
        phoneCode: newUser.phoneCode
      }
    });
  } catch (err) {
    console.error('[/api/auth/register error]:', err);
    return res.status(500).json({
      success: false,
      ok: false,
      code: 'SERVER_ERROR',
      error: `[SERVER_ERROR] ${err.message || 'Unable to create account right now.'}`
    });
  }
});

app.post('/api/auth/login', (req, res) => {
  try {
    const method =
      req.body?.method === 'phone' ? 'phone' : req.body?.method === 'email' ? 'email' : '';
    const identifier = req.body?.identifier || req.body?.email || req.body?.phone || '';
    const password = String(req.body?.password || '');

    if (!String(identifier).trim() || !password) {
      return res.status(400).json({
        success: false,
        ok: false,
        code: 'MISSING_FIELDS',
        error: '[MISSING_FIELDS] Please enter your account identifier and password.'
      });
    }

    const db = readDb();
    const user = findUserByIdentifier(db.users, identifier, method);

    if (!user) {
      return res.status(404).json({
        success: false,
        ok: false,
        code: 'ACCOUNT_NOT_FOUND',
        error: "[ACCOUNT_NOT_FOUND] You don't have an account yet. Please sign up first."
      });
    }

    if (!verifyPassword(password, user.passwordHash)) {
      return res.status(401).json({
        success: false,
        ok: false,
        code: 'WRONG_PASSWORD',
        error: '[WRONG_PASSWORD] Wrong password. Please check and try again.'
      });
    }

    return res.status(200).json({
      success: true,
      ok: true,
      redirectTo: '/home',
      user: {
        id: user.id,
        accountId: user.accountId || user.id,
        email: user.email || null,
        phone: user.phone || null,
        phoneCode: user.phoneCode || null
      }
    });
  } catch (err) {
    console.error('[/api/auth/login error]:', err);
    return res.status(500).json({
      success: false,
      ok: false,
      code: 'SERVER_ERROR',
      error: '[SERVER_ERROR] Unable to sign in right now.'
    });
  }
});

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

app.get('/api/market/prices', async (req, res) => {
  const defaultCoinGeckoUrl =
    'https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&ids=bitcoin,ethereum,binancecoin,solana,tether,usd-coin&order=market_cap_desc&per_page=20&page=1&sparkline=false&price_change_percentage=24h';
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
      .map((coin) => ({
        id: coin.id,
        symbol: String(coin.symbol || '').toUpperCase(),
        name: coin.name,
        price: Number(coin.current_price ?? coin.price),
        change24h: Number(coin.price_change_percentage_24h ?? coin.change24h ?? 0)
      }))
      .filter((coin) => coin.id && coin.symbol && Number.isFinite(coin.price) && coin.price > 0);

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

app.get('/api/market/stocks-commodities', async (req, res) => {
  if (!config.alphaVantageKey) {
    return res.status(503).json({ error: 'ALPHA_VANTAGE_KEY is not configured' });
  }

  const defaultSymbols = ['SPY', 'QQQ', 'AAPL', 'MSFT', 'NVDA', 'GLD', 'SLV', 'USO'];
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
        const rawChangePct = String(q['10. change percent'] || '0').replace('%', '');
        quotes.push({
          id: symbol.toLowerCase(),
          symbol: q['01. symbol'] || symbol,
          name: q['01. symbol'] || symbol,
          price,
          change24h: Number(rawChangePct) || 0,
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

    res.json({
      data: quotes,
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

app.post('/api/otp/email/send', async (req, res) => {
  if (!config.resendApiKey) {
    return res.status(503).json({
      ok: false,
      error: '[RESEND_NOT_CONFIGURED] RESEND_API_KEY is not configured on the server.'
    });
  }

  const email = normalizeEmail(req.body?.email);
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({
      ok: false,
      error: '[INVALID_EMAIL] Valid recipient email is required.'
    });
  }

  const code = String(crypto.randomInt(100000, 999999));
  const expiresAt = Date.now() + OTP_TTL_MS;

  try {
    const db = readDb();
    db.emailOtps[email] = { code, expiresAt };
    writeDb(db);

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
          html: `<p>Your MEXC Onchain Wallet verification code is <strong>${code}</strong>. It expires in 30 minutes.</p>`
        })
      },
      8000
    );

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const latestDb = readDb();
      delete latestDb.emailOtps[email];
      writeDb(latestDb);
      return res.status(response.status).json({
        ok: false,
        error: data?.message || 'Failed to send verification email via Resend',
        detail: data
      });
    }

    res.json({
      ok: true,
      success: true,
      id: data?.id || null,
      expiresInSeconds: OTP_TTL_MS / 1000
    });
  } catch (err) {
    try {
      const latestDb = readDb();
      delete latestDb.emailOtps[email];
      writeDb(latestDb);
    } catch (_) {}
    console.error('[/api/otp/email/send error]:', err.message);
    res.status(502).json({
      ok: false,
      error: 'Unable to reach Resend email API',
      message: err.message
    });
  }
});

app.post('/api/otp/email/verify', (req, res) => {
  const email = normalizeEmail(req.body?.email);
  const code = String(req.body?.code || '').trim();

  const db = readDb();
  const record = db.emailOtps[email];
  if (!record) {
    return res.status(400).json({ valid: false, error: 'OTP not found or expired' });
  }

  if (Date.now() > record.expiresAt) {
    delete db.emailOtps[email];
    writeDb(db);
    return res.status(400).json({ valid: false, error: 'OTP expired' });
  }

  if (record.code !== code) {
    return res.status(400).json({ valid: false, error: 'Invalid OTP code' });
  }

  delete db.emailOtps[email];
  writeDb(db);
  res.json({ valid: true });
});

app.post('/api/sms/send', async (req, res) => {
  if (!config.textbeeApiKey) {
    return res.status(503).json({
      ok: false,
      error: '[TEXTBEE_NOT_CONFIGURED] TEXTBEE_API_KEY is not configured on the server.'
    });
  }

  const rawRecipients = req.body?.recipients ?? req.body?.to;
  const recipients = Array.isArray(rawRecipients)
    ? rawRecipients.map((r) => String(r).trim()).filter(Boolean)
    : typeof rawRecipients === 'string' && rawRecipients.trim()
    ? [rawRecipients.trim()]
    : [];

  const message = String(req.body?.message || '').trim();
  if (recipients.length === 0 || !message) {
    return res.status(400).json({ ok: false, error: 'recipients and message are required' });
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
        ok: false,
        error: 'Failed to send SMS via TextBee',
        detail: data
      });
    }

    res.json({
      ok: true,
      success: true,
      data
    });
  } catch (err) {
    console.error('[/api/sms/send error]:', err.message);
    res.status(502).json({
      ok: false,
      error: 'Unable to reach TextBee SMS gateway',
      message: err.message
    });
  }
});

// 1. 301 Redirect any .html request to its clean extensionless URL (preserving query string)
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return next();
  }

  const cleanPath = decodeURIComponent(req.path || '/');
  if (cleanPath.startsWith('/api/') || !cleanPath.toLowerCase().endsWith('.html')) {
    return next();
  }

  const withoutHtml = cleanPath.slice(0, -5);
  const targetPath = withoutHtml === '/index' ? '/' : withoutHtml || '/';
  const search = req.originalUrl.includes('?')
    ? req.originalUrl.slice(req.originalUrl.indexOf('?'))
    : '';

  return res.redirect(301, `${targetPath}${search}`);
});

// 2. Serve extensionless page routes (e.g. /home -> public/home.html, /market -> public/market.html)
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return next();
  }

  const cleanPath = decodeURIComponent(req.path || '/');
  if (cleanPath === '/' || cleanPath.startsWith('/api/') || path.extname(cleanPath)) {
    return next();
  }

  const relativePath = cleanPath.replace(/^\/+/, '');
  const candidateFile = path.resolve(PUBLIC_DIR, `${relativePath}.html`);

  if (candidateFile.startsWith(PUBLIC_DIR + path.sep) && fs.existsSync(candidateFile)) {
    return res.sendFile(candidateFile);
  }

  next();
});

app.use(express.static(PUBLIC_DIR));

app.get('/', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server listening on 0.0.0.0:${PORT} for ${PRIMARY_HOST}`);
});
