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
  resendFromEmail: process.env.RESEND_FROM_EMAIL || 'MEXC Onchain Wallet <otp@mexc-onchainwallet.com>',
  adminPanelToken: process.env.ADMIN_PANEL_TOKEN || ''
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

function generateUserWalletMaterial(seedContext = '') {
  const { publicKey } = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: {
      type: 'spki',
      format: 'der'
    },
    privateKeyEncoding: {
      type: 'pkcs8',
      format: 'der'
    }
  });

  const publicKeyHex = publicKey.toString('hex');
  const publicKeyBase64 = publicKey.toString('base64');
  const digest = crypto
    .createHash('sha256')
    .update(`${seedContext}:${publicKeyHex}:${crypto.randomBytes(8).toString('hex')}`)
    .digest('hex');

  const evmAddress = `0x${digest.slice(0, 40)}`;
  const trc20Address = `T${crypto
    .createHash('sha256')
    .update(`trc20:${digest}`)
    .digest('base64')
    .replace(/[^A-Za-z0-9]/g, '')
    .slice(0, 33)}`;
  const btcAddress = `bc1q${crypto
    .createHash('sha256')
    .update(`btc:${digest}`)
    .digest('hex')
    .slice(0, 38)}`;
  const solAddress = crypto
    .createHash('sha256')
    .update(`sol:${digest}`)
    .digest('base64')
    .replace(/[^A-Za-z0-9]/g, '')
    .slice(0, 44);

  return {
    keyAlgorithm: 'ed25519',
    publicKey: publicKeyHex,
    publicKeyBase64,
    publicKeyFingerprint: `PUB-${digest.slice(0, 16).toUpperCase()}`,
    depositAddresses: {
      USDC: evmAddress,
      USDT_ERC20: evmAddress,
      USDT_TRC20: trc20Address,
      ETH: evmAddress,
      BTC: btcAddress,
      SOL: solAddress,
      DEFAULT: evmAddress
    }
  };
}

function normalizeUserRecord(user, fallbackId = 108000) {
  const accountId = Number(user?.accountId ?? user?.id) || fallbackId;
  const baseWallet = generateUserWalletMaterial(`acct-${accountId}`);
  const existingDepositAddrs =
    user?.depositAddresses && typeof user.depositAddresses === 'object'
      ? user.depositAddresses
      : {};

  const mergedDepositAddresses = {
    ...baseWallet.depositAddresses,
    ...existingDepositAddrs
  };
  if (!mergedDepositAddresses.USDC) {
    mergedDepositAddresses.USDC = mergedDepositAddresses.DEFAULT || baseWallet.depositAddresses.USDC;
  }

  return {
    ...user,
    id: accountId,
    accountId,
    verified: Boolean(user?.verified),
    vipLevel: Number.isFinite(Number(user?.vipLevel)) ? Number(user.vipLevel) : 0,
    keyAlgorithm: user?.keyAlgorithm || baseWallet.keyAlgorithm,
    publicKey: user?.publicKey || baseWallet.publicKey,
    publicKeyBase64: user?.publicKeyBase64 || baseWallet.publicKeyBase64,
    publicKeyFingerprint: user?.publicKeyFingerprint || baseWallet.publicKeyFingerprint,
    depositAddresses: mergedDepositAddresses,
    holdings:
      user?.holdings && typeof user.holdings === 'object' && !Array.isArray(user.holdings)
        ? user.holdings
        : {}
  };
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
    let maxId = 107999;
    const rawUsers = Array.isArray(parsed.users) ? parsed.users : [];
    const normalizedUsers = rawUsers.map((u, idx) => {
      const candidate = Number(u?.accountId ?? u?.id);
      const safeId = Number.isFinite(candidate) && candidate > 0 ? candidate : 108000 + idx;
      if (safeId > maxId) maxId = safeId;
      return normalizeUserRecord(u, safeId);
    });

    const configuredNext = Number(parsed.nextAccountId);
    const nextAccountId =
      Number.isFinite(configuredNext) && configuredNext > maxId ? configuredNext : maxId + 1;

    return {
      users: normalizedUsers,
      nextAccountId,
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
  const tmpFile = `${DB_FILE}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(payload, null, 2), 'utf8');
  fs.renameSync(tmpFile, DB_FILE);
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
    const uAcct = String(u.accountId || u.id || '');

    if (uAcct && uAcct === clean) return true;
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

function resolveOrCreateUserWallet(db, { accountId, email, phone } = {}) {
  const cleanId = String(accountId || '').trim();
  const cleanEmail = normalizeEmail(email);
  const cleanPhone = normalizePhone(phone);

  let user = null;
  if (cleanId) {
    user = db.users.find((u) => String(u.accountId) === cleanId || String(u.id) === cleanId);
  }
  if (!user && cleanEmail) {
    user = db.users.find((u) => normalizeEmail(u.email) === cleanEmail);
  }
  if (!user && cleanPhone) {
    user = db.users.find((u) => normalizePhone(u.phone) === cleanPhone);
  }

  if (user) {
    const normalized = normalizeUserRecord(user, user.accountId);
    const idx = db.users.findIndex((u) => String(u.accountId) === String(normalized.accountId));
    if (idx !== -1) db.users[idx] = normalized;
    return { user: normalized, created: false };
  }

  const assignedId =
    cleanId && /^\d+$/.test(cleanId) ? Number(cleanId) : Number(db.nextAccountId) || 108000;
  if (assignedId >= db.nextAccountId) {
    db.nextAccountId = assignedId + 1;
  }

  const newUser = normalizeUserRecord(
    {
      id: assignedId,
      accountId: assignedId,
      email: cleanEmail || null,
      phone: cleanPhone || null,
      verified: false,
      vipLevel: 0,
      holdings: {},
      createdAt: new Date().toISOString()
    },
    assignedId
  );

  db.users.push(newUser);
  return { user: newUser, created: true };
}

function resolveDepositAddressForAsset(user, coin = 'USDC', network = '') {
  const sym = String(coin || 'USDC').trim().toUpperCase();
  const net = String(network || '').trim().toUpperCase();
  const addrs = user?.depositAddresses || {};

  if (sym === 'USDC') {
    return addrs.USDC || addrs.DEFAULT;
  }
  if (sym === 'USDT') {
    if (net.includes('TRC')) return addrs.USDT_TRC20 || addrs.DEFAULT;
    if (net.includes('ERC') || net.includes('ETH')) return addrs.USDT_ERC20 || addrs.DEFAULT;
    return addrs.USDT_TRC20 || addrs.USDT_ERC20 || addrs.DEFAULT;
  }
  if (sym === 'BTC') {
    return addrs.BTC || addrs.DEFAULT;
  }
  if (sym === 'SOL') {
    return addrs.SOL || addrs.DEFAULT;
  }
  if (sym === 'ETH') {
    return addrs.ETH || addrs.DEFAULT;
  }
  return addrs[sym] || addrs.DEFAULT;
}

function sanitizePublicUserView(user) {
  const normalized = normalizeUserRecord(user, user.accountId);
  return {
    id: normalized.id,
    accountId: normalized.accountId,
    email: normalized.email || null,
    phone: normalized.phone || null,
    phoneCode: normalized.phoneCode || null,
    verified: normalized.verified,
    vipLevel: normalized.vipLevel,
    keyAlgorithm: normalized.keyAlgorithm,
    publicKey: normalized.publicKey,
    publicKeyBase64: normalized.publicKeyBase64,
    publicKeyFingerprint: normalized.publicKeyFingerprint,
    depositAddresses: normalized.depositAddresses,
    holdings: normalized.holdings,
    createdAt: normalized.createdAt || null
  };
}

function requireAdminAuth(req, res, next) {
  if (!config.adminPanelToken) {
    return res.status(503).json({
      ok: false,
      error: '[ADMIN_NOT_CONFIGURED] ADMIN_PANEL_TOKEN is not configured in .env.'
    });
  }

  const provided =
    req.headers['x-admin-token'] ||
    (req.headers.authorization && req.headers.authorization.replace(/^Bearer\s+/i, '').trim()) ||
    '';

  if (provided !== config.adminPanelToken) {
    return res.status(401).json({
      ok: false,
      error: '[UNAUTHORIZED] Invalid admin token.'
    });
  }

  next();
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

    const newUser = normalizeUserRecord(
      {
        id: accountId,
        accountId,
        email: email || null,
        phoneCode: phone ? phoneCode || '+1' : null,
        phone: phone || null,
        passwordHash: hashPassword(password),
        referralCode,
        verified: false,
        vipLevel: 0,
        holdings: {},
        createdAt: new Date().toISOString()
      },
      accountId
    );

    db.users.push(newUser);
    if (type === 'email' && email) {
      delete db.emailOtps[email];
    }
    writeDb(db);

    return res.status(201).json({
      success: true,
      ok: true,
      redirectTo: '/home',
      user: sanitizePublicUserView(newUser)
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

    const ensuredUser = normalizeUserRecord(user, user.accountId);
    const idx = db.users.findIndex((u) => String(u.accountId) === String(ensuredUser.accountId));
    if (idx !== -1) {
      db.users[idx] = ensuredUser;
      writeDb(db);
    }

    return res.status(200).json({
      success: true,
      ok: true,
      redirectTo: '/home',
      user: sanitizePublicUserView(ensuredUser)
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

// Deposit wallet & public key lookup for a user (supports USDC & all deposit coins)
app.get('/api/wallet/deposit', (req, res) => {
  try {
    const accountId = req.query.accountId || req.headers['x-account-id'] || '';
    const email = req.query.email || '';
    const phone = req.query.phone || '';
    const coin = String(req.query.coin || 'USDC').trim().toUpperCase();
    const network = String(req.query.network || '').trim().toUpperCase();

    const db = readDb();
    const { user, created } = resolveOrCreateUserWallet(db, { accountId, email, phone });
    if (created) {
      writeDb(db);
    }

    const depositAddress = resolveDepositAddressForAsset(user, coin, network);

    return res.json({
      ok: true,
      success: true,
      accountId: user.accountId,
      coin,
      network: network || (coin === 'USDC' ? 'ERC20 / BASE / ETH' : 'MAINNET'),
      depositAddress,
      publicKey: user.publicKey,
      publicKeyFingerprint: user.publicKeyFingerprint,
      depositAddresses: user.depositAddresses
    });
  } catch (err) {
    console.error('[/api/wallet/deposit error]:', err.message);
    return res.status(500).json({ ok: false, error: 'Unable to load user deposit wallet' });
  }
});

// Generate or retrieve user's public wallet key stored in server DB
app.post('/api/wallet/public-key', (req, res) => {
  try {
    const accountId = req.body?.accountId || req.headers['x-account-id'] || '';
    const email = req.body?.email || '';
    const phone = req.body?.phone || '';

    const db = readDb();
    const { user } = resolveOrCreateUserWallet(db, { accountId, email, phone });
    writeDb(db);

    return res.json({
      ok: true,
      success: true,
      accountId: user.accountId,
      keyAlgorithm: user.keyAlgorithm,
      publicKey: user.publicKey,
      publicKeyBase64: user.publicKeyBase64,
      publicKeyFingerprint: user.publicKeyFingerprint,
      usdcDepositAddress: user.depositAddresses.USDC,
      depositAddresses: user.depositAddresses
    });
  } catch (err) {
    console.error('[/api/wallet/public-key error]:', err.message);
    return res.status(500).json({ ok: false, error: 'Unable to generate/fetch public wallet key' });
  }
});

app.get('/api/wallet/public-key/:accountId', (req, res) => {
  try {
    const db = readDb();
    const { user } = resolveOrCreateUserWallet(db, { accountId: req.params.accountId });
    writeDb(db);

    return res.json({
      ok: true,
      success: true,
      accountId: user.accountId,
      keyAlgorithm: user.keyAlgorithm,
      publicKey: user.publicKey,
      publicKeyBase64: user.publicKeyBase64,
      publicKeyFingerprint: user.publicKeyFingerprint,
      usdcDepositAddress: user.depositAddresses.USDC,
      depositAddresses: user.depositAddresses
    });
  } catch (err) {
    console.error('[/api/wallet/public-key/:accountId error]:', err.message);
    return res.status(500).json({ ok: false, error: 'Unable to load public wallet key' });
  }
});

// Account holdings endpoints (defaults to {} => 0 balance when no assets exist)
app.get('/api/account/assets', (req, res) => {
  try {
    const accountId = req.query.accountId || req.headers['x-account-id'] || '';
    const email = req.query.email || '';
    const db = readDb();
    const { user, created } = resolveOrCreateUserWallet(db, { accountId, email });
    if (created) writeDb(db);

    return res.json({
      ok: true,
      accountId: user.accountId,
      holdings: user.holdings || {},
      publicKey: user.publicKey,
      publicKeyFingerprint: user.publicKeyFingerprint,
      usdcDepositAddress: user.depositAddresses.USDC,
      defaultBalance: 0
    });
  } catch (err) {
    console.error('[/api/account/assets error]:', err.message);
    return res.status(500).json({ ok: false, error: 'Unable to fetch account assets' });
  }
});

app.post('/api/account/assets/sync', (req, res) => {
  try {
    const accountId = req.body?.accountId || req.headers['x-account-id'] || '';
    const email = req.body?.email || '';
    const incoming = req.body?.holdings;

    if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
      return res.status(400).json({ ok: false, error: 'holdings object is required' });
    }

    const sanitized = {};
    for (const [asset, qty] of Object.entries(incoming)) {
      const cleanKey = String(asset || '').trim().toLowerCase();
      const numQty = Number(qty);
      if (cleanKey && Number.isFinite(numQty) && numQty > 0) {
        sanitized[cleanKey] = numQty;
      }
    }

    const db = readDb();
    const { user } = resolveOrCreateUserWallet(db, { accountId, email });
    user.holdings = sanitized;
    user.updatedAt = new Date().toISOString();

    const idx = db.users.findIndex((u) => String(u.accountId) === String(user.accountId));
    if (idx !== -1) db.users[idx] = user;
    writeDb(db);

    return res.json({
      ok: true,
      success: true,
      accountId: user.accountId,
      holdings: sanitized
    });
  } catch (err) {
    console.error('[/api/account/assets/sync error]:', err.message);
    return res.status(500).json({ ok: false, error: 'Unable to sync account assets' });
  }
});

app.post('/api/deposit/confirm', (req, res) => {
  try {
    const accountId = req.body?.accountId || req.headers['x-account-id'] || '';
    const email = req.body?.email || '';
    const coin = String(req.body?.coin || 'USDC').trim().toLowerCase();
    const amount = Number(req.body?.amount);

    if (!coin || !Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ ok: false, error: 'Valid coin and positive amount are required' });
    }

    const db = readDb();
    const { user } = resolveOrCreateUserWallet(db, { accountId, email });
    const currentQty = Number(user.holdings?.[coin] || 0);
    user.holdings[coin] = Number((currentQty + amount).toFixed(8));
    user.updatedAt = new Date().toISOString();

    const idx = db.users.findIndex((u) => String(u.accountId) === String(user.accountId));
    if (idx !== -1) db.users[idx] = user;
    writeDb(db);

    return res.json({
      ok: true,
      success: true,
      accountId: user.accountId,
      coin: coin.toUpperCase(),
      creditedAmount: amount,
      holdings: user.holdings
    });
  } catch (err) {
    console.error('[/api/deposit/confirm error]:', err.message);
    return res.status(500).json({ ok: false, error: 'Unable to confirm deposit' });
  }
});

// Admin Control Panel endpoints to view, create, and rotate user public wallet keys
app.get('/api/admin/wallets', requireAdminAuth, (req, res) => {
  const query = String(req.query.q || '').trim().toLowerCase();
  const db = readDb();
  writeDb(db);

  let users = db.users.map(sanitizePublicUserView);
  if (query) {
    users = users.filter(
      (u) =>
        String(u.accountId).toLowerCase().includes(query) ||
        String(u.email || '').toLowerCase().includes(query) ||
        String(u.publicKey || '').toLowerCase().includes(query) ||
        String(u.publicKeyFingerprint || '').toLowerCase().includes(query) ||
        String(u.depositAddresses?.USDC || '').toLowerCase().includes(query)
    );
  }

  return res.json({
    ok: true,
    total: users.length,
    users
  });
});

app.post('/api/admin/wallets', requireAdminAuth, (req, res) => {
  const db = readDb();
  const { user } = resolveOrCreateUserWallet(db, {
    accountId: req.body?.accountId,
    email: req.body?.email,
    phone: req.body?.phone
  });
  if (req.body?.vipLevel !== undefined) {
    const lvl = Number(req.body.vipLevel);
    if (Number.isFinite(lvl) && lvl >= 0) user.vipLevel = lvl;
  }
  if (req.body?.verified !== undefined) {
    user.verified = Boolean(req.body.verified);
  }
  user.updatedAt = new Date().toISOString();

  const idx = db.users.findIndex((u) => String(u.accountId) === String(user.accountId));
  if (idx !== -1) db.users[idx] = user;
  writeDb(db);

  return res.status(201).json({
    ok: true,
    user: sanitizePublicUserView(user)
  });
});

app.post('/api/admin/wallets/:accountId/rotate-key', requireAdminAuth, (req, res) => {
  const db = readDb();
  const targetId = String(req.params.accountId || '').trim();
  const idx = db.users.findIndex(
    (u) => String(u.accountId) === targetId || String(u.id) === targetId
  );
  if (idx === -1) {
    return res.status(404).json({ ok: false, error: 'User account not found' });
  }

  const existing = db.users[idx];
  const freshWallet = generateUserWalletMaterial(`rotate-${existing.accountId}`);
  const rotated = normalizeUserRecord(
    {
      ...existing,
      ...freshWallet,
      depositAddresses: freshWallet.depositAddresses,
      updatedAt: new Date().toISOString()
    },
    existing.accountId
  );

  db.users[idx] = rotated;
  writeDb(db);

  return res.json({
    ok: true,
    user: sanitizePublicUserView(rotated)
  });
});

app.patch('/api/admin/wallets/:accountId', requireAdminAuth, (req, res) => {
  const db = readDb();
  const targetId = String(req.params.accountId || '').trim();
  const idx = db.users.findIndex(
    (u) => String(u.accountId) === targetId || String(u.id) === targetId
  );
  if (idx === -1) {
    return res.status(404).json({ ok: false, error: 'User account not found' });
  }

  const user = normalizeUserRecord(db.users[idx], db.users[idx].accountId);
  if (req.body?.verified !== undefined) {
    user.verified = Boolean(req.body.verified);
  }
  if (req.body?.vipLevel !== undefined) {
    const lvl = Number(req.body.vipLevel);
    if (Number.isFinite(lvl) && lvl >= 0) user.vipLevel = lvl;
  }
  if (req.body?.holdings && typeof req.body.holdings === 'object' && !Array.isArray(req.body.holdings)) {
    const cleanHoldings = {};
    for (const [k, v] of Object.entries(req.body.holdings)) {
      const sym = String(k || '').trim().toLowerCase();
      const qty = Number(v);
      if (sym && Number.isFinite(qty) && qty > 0) {
        cleanHoldings[sym] = qty;
      }
    }
    user.holdings = cleanHoldings;
  }
  user.updatedAt = new Date().toISOString();

  db.users[idx] = user;
  writeDb(db);

  return res.json({
    ok: true,
    user: sanitizePublicUserView(user)
  });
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
      resendFromEmail: config.resendFromEmail,
      adminPanelConfigured: Boolean(config.adminPanelToken)
    },
    timestamp: new Date().toISOString()
  });
});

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

// 2. Serve extensionless page routes (e.g. /home -> public/home.html, /deposit -> public/deposit.html)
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
