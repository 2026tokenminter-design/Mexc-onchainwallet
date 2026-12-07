const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const multer = require('multer');
require('dotenv').config();

const KYC_UPLOAD_DIR = path.join(__dirname, 'uploads', 'kyc');
fs.mkdirSync(KYC_UPLOAD_DIR, { recursive: true });

const kycStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, KYC_UPLOAD_DIR),
  filename: (req, file, cb) => {
    const accountId = req.user?.accountId || req.body?.accountId || 'user';
    const ext = path.extname(file.originalname || '.jpg');
    cb(null, `${accountId}-${file.fieldname}-${Date.now()}${ext}`);
  }
});

const uploadKyc = multer({
  storage: kycStorage,
  limits: { fileSize: 5 * 1024 * 1024 }
});

const app = express();

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE = process.env.DB_FILE || path.join(DATA_DIR, 'users.json');
const PRIMARY_HOST = (process.env.PRIMARY_HOST || 'mexc-onchainwallet.com').toLowerCase();
const ENFORCE_DOMAIN = process.env.ENFORCE_DOMAIN === 'true';
const STRICT_RESEND_TEMPLATES = process.env.RESEND_STRICT_TEMPLATES === 'true';

const config = {
  textbeeApiKey: String(process.env.TEXTBEE_API_KEY || '').trim(),
  coingeckoApiKey: String(process.env.COINGECKO_API_KEY || '').trim(),
  alphaVantageKey: String(process.env.ALPHA_VANTAGE_KEY || '').trim(),
  resendApiKey: String(process.env.RESEND_API_KEY || '').trim(),
  resendFromEmail:
    String(process.env.RESEND_FROM_EMAIL || '').trim() ||
    'MEXC Onchain Wallet <otp@mexc-onchainwallet.com>',
  resendOtpTemplate: String(process.env.RESEND_TEMPLATE_OTP || '').trim(),
  resendSupportFromEmail:
    String(process.env.RESEND_SUPPORT_FROM || process.env.RESEND_SUPPORT_EMAIL || '').trim() ||
    'MEXC-Onchain Support <support-team@mexc-onchainwallet.com>',
  resendTemplates: {
    welcomeVerify: String(process.env.RESEND_TEMPLATE_WELCOME_VERIFY || '').trim(),
    kycPending: String(process.env.RESEND_TEMPLATE_KYC_PENDING || '').trim(),
    kycApproved: String(process.env.RESEND_TEMPLATE_KYC_APPROVED || '').trim(),
    kycRejected: String(process.env.RESEND_TEMPLATE_KYC_REJECTED || '').trim(),
    supportAlert: String(process.env.RESEND_TEMPLATE_SUPPORT_ALERT || '').trim()
  },
  adminPanelToken: String(process.env.ADMIN_PANEL_TOKEN || process.env.ADMIN_API_KEY || '').trim(),
  alchemyApiKey: String(process.env.ALCHEMY_API_KEY || '').trim(),
  trongridApiKey: String(process.env.TRONGRID_API_KEY || '').trim(),
  walletEncryptionKey: String(process.env.WALLET_ENCRYPTION_KEY || '').trim()
};

const OTP_TTL_MS = 30 * 60 * 1000;
const USDC_ERC20_CONTRACT = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
const USDT_ERC20_CONTRACT = '0xdAC17F958D2ee523a2206206994597C13D831ec7';

app.set('trust proxy', 1);
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

function parseCookies(req) {
  const header = req.headers?.cookie || '';
  const map = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = decodeURIComponent(part.slice(idx + 1).trim());
      map[k] = v;
    }
  }
  return map;
}

function setAccountCookie(res, accountId) {
  const cleanId = String(accountId || '').trim();
  if (!cleanId) return;
  const maxAge = 365 * 24 * 60 * 60;
  res.setHeader(
    'Set-Cookie',
    `mexc_uid=${encodeURIComponent(cleanId)}; Path=/; Max-Age=${maxAge}; SameSite=Lax`
  );
}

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

function encryptPrivateKeyIfConfigured(privateKeyDerBase64) {
  if (!config.walletEncryptionKey) {
    return privateKeyDerBase64;
  }
  const key = crypto.createHash('sha256').update(config.walletEncryptionKey).digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(privateKeyDerBase64, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('base64')}`;
}

function generateUserWalletMaterial(seedContext = '') {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'der' }
  });

  const publicKeyHex = publicKey.toString('hex');
  const publicKeyBase64 = publicKey.toString('base64');
  const privateKeyBase64 = privateKey.toString('base64');
  const encryptedPrivateKey = encryptPrivateKeyIfConfigured(privateKeyBase64);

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
    privateKey: encryptedPrivateKey,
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
  const hasStoredWallet = Boolean(user?.publicKey && user?.privateKey && user?.depositAddresses);
  const generated = hasStoredWallet ? null : generateUserWalletMaterial(`acct-${accountId}`);

  const baseDepositAddrs = generated ? generated.depositAddresses : {};
  const existingDepositAddrs =
    user?.depositAddresses && typeof user.depositAddresses === 'object'
      ? user.depositAddresses
      : {};

  const mergedDepositAddresses = {
    ...baseDepositAddrs,
    ...existingDepositAddrs
  };
  if (!mergedDepositAddresses.USDC) {
    mergedDepositAddresses.USDC =
      mergedDepositAddresses.DEFAULT || generated?.depositAddresses?.USDC || '';
  }

  return {
    ...user,
    id: accountId,
    accountId,
    verified: Boolean(user?.verified === true),
    vipLevel: Number.isFinite(Number(user?.vipLevel)) ? Number(user.vipLevel) : 0,
    keyAlgorithm: user?.keyAlgorithm || generated?.keyAlgorithm || 'ed25519',
    privateKey: user?.privateKey || generated?.privateKey,
    publicKey: user?.publicKey || generated?.publicKey,
    publicKeyBase64: user?.publicKeyBase64 || generated?.publicKeyBase64,
    publicKeyFingerprint: user?.publicKeyFingerprint || generated?.publicKeyFingerprint,
    depositAddresses: mergedDepositAddresses,
    holdings:
      user?.holdings && typeof user.holdings === 'object' && !Array.isArray(user.holdings)
        ? user.holdings
        : {},
    creditedTxIds: Array.isArray(user?.creditedTxIds) ? user.creditedTxIds : [],
    depositHistory: Array.isArray(user?.depositHistory) ? user.depositHistory : []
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
    if (method === 'email') return Boolean(uEmail && uEmail === cleanLower);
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

  const assignedId = Number(db.nextAccountId) || 108000;
  db.nextAccountId = assignedId + 1;

  const newUser = normalizeUserRecord(
    {
      id: assignedId,
      accountId: assignedId,
      email: cleanEmail || null,
      phone: cleanPhone || null,
      verified: false,
      kycStatus: 'unverified',
      vipLevel: 0,
      holdings: {},
      creditedTxIds: [],
      depositHistory: [],
      createdAt: new Date().toISOString()
    },
    assignedId
  );

  db.users.push(newUser);
  return { user: newUser, created: true };
}

function getEffectiveUserLookup(req) {
  const cookies = parseCookies(req);
  const accountId =
    req.query?.accountId ||
    req.body?.accountId ||
    req.headers['x-account-id'] ||
    cookies.mexc_uid ||
    '';
  const email = req.query?.email || req.body?.email || '';
  const phone = req.query?.phone || req.body?.phone || '';
  return { accountId, email, phone };
}

function resolveDepositAddressForAsset(user, coin = 'USDC', network = '') {
  const sym = String(coin || 'USDC').trim().toUpperCase();
  const net = String(network || '').trim().toUpperCase();
  const addrs = user?.depositAddresses || {};

  if (sym === 'USDC') return addrs.USDC || addrs.DEFAULT;
  if (sym === 'USDT') {
    if (net.includes('TRC')) return addrs.USDT_TRC20 || addrs.DEFAULT;
    if (net.includes('ERC') || net.includes('ETH')) return addrs.USDT_ERC20 || addrs.DEFAULT;
    return addrs.USDT_TRC20 || addrs.USDT_ERC20 || addrs.DEFAULT;
  }
  if (sym === 'BTC') return addrs.BTC || addrs.DEFAULT;
  if (sym === 'SOL') return addrs.SOL || addrs.DEFAULT;
  if (sym === 'ETH') return addrs.ETH || addrs.DEFAULT;
  return addrs[sym] || addrs.DEFAULT;
}

function mapSymbolToHoldingKey(symbol = 'USDC') {
  const sym = String(symbol || 'USDC').trim().toUpperCase();
  const map = {
    BTC: 'bitcoin',
    ETH: 'ethereum',
    USDT: 'tether',
    USDC: 'usd-coin',
    BNB: 'binancecoin',
    XRP: 'ripple',
    SOL: 'solana',
    TRX: 'tron',
    DOGE: 'dogecoin',
    ADA: 'cardano'
  };
  return map[sym] || sym.toLowerCase();
}

function computeUserUsdBalance(holdings, marketCoins = []) {
  if (!holdings || typeof holdings !== 'object' || Array.isArray(holdings)) return 0;
  const priceByKey = new Map();
  if (Array.isArray(marketCoins)) {
    for (const coin of marketCoins) {
      const price = Number(coin?.price ?? coin?.current_price ?? 0);
      if (!Number.isFinite(price) || price <= 0) continue;
      if (coin?.id) priceByKey.set(String(coin.id).toLowerCase(), price);
      if (coin?.symbol) priceByKey.set(String(coin.symbol).toLowerCase(), price);
    }
  }
  if (!priceByKey.has('usd-coin')) priceByKey.set('usd-coin', 1);
  if (!priceByKey.has('usdc')) priceByKey.set('usdc', 1);
  if (!priceByKey.has('tether')) priceByKey.set('tether', 1);
  if (!priceByKey.has('usdt')) priceByKey.set('usdt', 1);
  let total = 0;
  for (const [rawAsset, rawQty] of Object.entries(holdings)) {
    const qty = Number(rawQty);
    if (!Number.isFinite(qty) || qty <= 0) continue;
    const key = String(rawAsset || '').trim().toLowerCase();
    const unitPrice = priceByKey.get(key) || 0;
    total += qty * unitPrice;
  }
  return Number.isFinite(total) && total > 0 ? Number(total.toFixed(2)) : 0;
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
    depositHistory: normalized.depositHistory,
    createdAt: normalized.createdAt || null
  };
}

function requireAdminAuth(req, res, next) {
  if (!config.adminPanelToken) {
    return res.status(503).json({
      ok: false,
      error: '[ADMIN_NOT_CONFIGURED] ADMIN_PANEL_TOKEN (or ADMIN_API_KEY) is not configured in .env.'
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

function decodeBase58TronAddress(address) {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  const clean = String(address || '').trim();
  if (!clean) return null;

  let num = 0n;
  for (const ch of clean) {
    const idx = alphabet.indexOf(ch);
    if (idx === -1) return null;
    num = num * 58n + BigInt(idx);
  }

  let hex = num.toString(16);
  if (hex.length % 2 !== 0) hex = '0' + hex;

  let leadingZeros = 0;
  for (const ch of clean) {
    if (ch === '1') leadingZeros += 1;
    else break;
  }

  const fullHex = ('00'.repeat(leadingZeros) + hex).toLowerCase();
  if (fullHex.length < 50) return null;
  const payloadHex = fullHex.slice(0, 42);
  if (!payloadHex.startsWith('41')) return null;
  return payloadHex;
}

async function fetchBtcTransfers(address) {
  const cleanAddr = String(address || '').trim();
  if (!cleanAddr) return [];
  const url = `https://blockstream.info/api/address/${encodeURIComponent(cleanAddr)}/txs`;
  const res = await fetchWithTimeout(url, { headers: { Accept: 'application/json' } }, 8000);
  if (!res.ok) return [];
  const txs = await res.json();
  if (!Array.isArray(txs)) return [];

  const incoming = [];
  for (const tx of txs) {
    if (!tx?.txid || !Array.isArray(tx.vout)) continue;
    let satsReceived = 0;
    for (const out of tx.vout) {
      if (String(out?.scriptpubkey_address || '').trim() === cleanAddr) {
        satsReceived += Number(out?.value || 0);
      }
    }
    const btcAmount = satsReceived / 1e8;
    if (btcAmount > 0) {
      incoming.push({
        txId: `BTC:${tx.txid}`,
        symbol: 'BTC',
        amount: Number(btcAmount.toFixed(8)),
        confirmed: Boolean(tx?.status?.confirmed)
      });
    }
  }
  return incoming;
}

async function fetchEvmNativeAndTokenTransfers(address, coin = 'ETH') {
  const cleanAddr = String(address || '').trim().toLowerCase();
  if (!cleanAddr || !/^0x[a-f0-9]{40}$/.test(cleanAddr)) return [];

  const rpcUrl = config.alchemyApiKey
    ? `https://eth-mainnet.g.alchemy.com/v2/${encodeURIComponent(config.alchemyApiKey)}`
    : 'https://ethereum-rpc.publicnode.com';

  const sym = String(coin || 'ETH').toUpperCase();
  const transfers = [];

  try {
    const balRes = await fetchWithTimeout(
      rpcUrl,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'eth_getBalance',
          params: [cleanAddr, 'latest']
        })
      },
      8000
    );
    const balJson = await balRes.json();
    const wei = BigInt(balJson?.result || '0x0');
    if (wei > 0n && sym === 'ETH') {
      const ethAmount = Number(wei) / 1e18;
      if (ethAmount > 0) {
        transfers.push({
          txId: `ETH_BAL:${cleanAddr}:${wei.toString()}`,
          symbol: 'ETH',
          amount: Number(ethAmount.toFixed(8)),
          confirmed: true
        });
      }
    }
  } catch {
    // Ignore RPC transient error
  }

  if (sym === 'USDC' || sym === 'USDT') {
    const contract = sym === 'USDC' ? USDC_ERC20_CONTRACT : USDT_ERC20_CONTRACT;
    const paddedAddr = cleanAddr.replace(/^0x/, '').padStart(64, '0');
    const dataPayload = `0x70a08231${paddedAddr}`;
    try {
      const tokRes = await fetchWithTimeout(
        rpcUrl,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'eth_call',
            params: [{ to: contract, data: dataPayload }, 'latest']
          })
        },
        8000
      );
      const tokJson = await tokRes.json();
      const rawUnits = BigInt(tokJson?.result || '0x0');
      if (rawUnits > 0n) {
        const tokenAmount = Number(rawUnits) / 1e6;
        if (tokenAmount > 0) {
          transfers.push({
            txId: `${sym}_ERC20_BAL:${cleanAddr}:${rawUnits.toString()}`,
            symbol: sym,
            amount: Number(tokenAmount.toFixed(6)),
            confirmed: true
          });
        }
      }
    } catch {
      // Ignore token RPC transient error
    }
  }

  return transfers;
}

async function fetchAlchemyIncomingTransfers(address, coin = 'ETH') {
  const cleanAddr = String(address || '').trim().toLowerCase();
  if (!config.alchemyApiKey || !/^0x[a-f0-9]{40}$/.test(cleanAddr)) return [];

  const url = `https://eth-mainnet.g.alchemy.com/v2/${encodeURIComponent(config.alchemyApiKey)}`;
  const sym = String(coin || 'ETH').toUpperCase();
  const categories = sym === 'ETH' ? ['external', 'internal'] : ['erc20'];

  const filter = {
    fromBlock: '0x0',
    toAddress: cleanAddr,
    category: categories,
    excludeZeroValue: true
  };

  if (sym === 'USDC') filter.contractAddresses = [USDC_ERC20_CONTRACT];
  if (sym === 'USDT') filter.contractAddresses = [USDT_ERC20_CONTRACT];

  try {
    const res = await fetchWithTimeout(
      url,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'alchemy_getAssetTransfers',
          params: [filter]
        })
      },
      8000
    );
    if (!res.ok) return [];
    const json = await res.json();
    const transfers = Array.isArray(json?.result?.transfers) ? json.result.transfers : [];

    return transfers
      .filter((t) => t?.hash && Number(t?.value) > 0)
      .map((t) => ({
        txId: `ALCHEMY:${t.hash}:${t.uniqueId || ''}`,
        symbol: String(t.asset || sym).toUpperCase(),
        amount: Number(Number(t.value).toFixed(8)),
        confirmed: true
      }));
  } catch {
    return [];
  }
}

async function fetchAlchemyTronTransfers(address, coin = 'USDT') {
  const cleanAddr = String(address || '').trim();
  const tronHexAddr = decodeBase58TronAddress(cleanAddr);
  if (!tronHexAddr) return [];

  const baseUrl = config.alchemyApiKey
    ? `https://tron-mainnet.g.alchemy.com/v2/${encodeURIComponent(config.alchemyApiKey)}`
    : 'https://api.trongrid.io';

  const sym = String(coin || 'USDT').toUpperCase();
  const transfers = [];

  if (sym === 'TRX') {
    try {
      const res = await fetchWithTimeout(
        `${baseUrl}/wallet/getaccount`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ address: tronHexAddr, visible: false })
        },
        8000
      );
      if (res.ok) {
        const data = await res.json();
        const sun = BigInt(data?.balance || 0);
        if (sun > 0n) {
          const trxAmt = Number(sun) / 1e6;
          transfers.push({
            txId: `ALCHEMY_TRON_TRX:${cleanAddr}:${sun.toString()}`,
            symbol: 'TRX',
            amount: Number(trxAmt.toFixed(6)),
            confirmed: true
          });
        }
      }
    } catch {
      // Ignore transient TRON RPC error
    }
    return transfers;
  }

  const usdtTronHex = '41a614f803b6fd780986a42c78ec9c7f77e6ded13c';
  const paramPadded = tronHexAddr.slice(2).toLowerCase().padStart(64, '0');

  try {
    const res = await fetchWithTimeout(
      `${baseUrl}/wallet/triggersmartcontract`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          owner_address: tronHexAddr,
          contract_address: usdtTronHex,
          function_selector: 'balanceOf(address)',
          parameter: paramPadded,
          visible: false
        })
      },
      8000
    );
    if (res.ok) {
      const data = await res.json();
      const rawHex = Array.isArray(data?.constant_result) ? data.constant_result[0] : '';
      if (rawHex) {
        const rawUnits = BigInt('0x' + rawHex);
        if (rawUnits > 0n) {
          const usdtAmt = Number(rawUnits) / 1e6;
          transfers.push({
            txId: `ALCHEMY_TRON_USDT:${cleanAddr}:${rawUnits.toString()}`,
            symbol: 'USDT',
            amount: Number(usdtAmt.toFixed(6)),
            confirmed: true
          });
        }
      }
    }
  } catch {
    // Ignore transient TRON TRC-20 error
  }

  return transfers;
}

async function detectIncomingBlockchainTransfers(user, coin = 'USDC', network = '') {
  const sym = String(coin || 'USDC').trim().toUpperCase();
  const net = String(network || '').trim().toUpperCase();
  const address = resolveDepositAddressForAsset(user, sym, net);

  if (sym === 'BTC' || net === 'BTC') {
    return fetchBtcTransfers(address);
  }
  if (net.includes('TRC') || sym === 'TRX') {
    return fetchAlchemyTronTransfers(address, sym === 'TRX' ? 'TRX' : 'USDT');
  }
  if (config.alchemyApiKey) {
    return fetchAlchemyIncomingTransfers(address, sym);
  }
  return fetchEvmNativeAndTokenTransfers(address, sym);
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

function sanitizeResendVariables(variables = {}) {
  const reservedKeys = new Set(['EMAIL', 'FIRST_NAME', 'LAST_NAME', 'UNSUBSCRIBE_URL', 'RESEND_UNSUBSCRIBE_URL']);
  const cleaned = {};
  for (const [key, val] of Object.entries(variables || {})) {
    const cleanKey = String(key || '').trim();
    if (!cleanKey || reservedKeys.has(cleanKey.toUpperCase())) continue;
    if (val !== undefined && val !== null) {
      cleaned[cleanKey] = val;
    }
  }
  return cleaned;
}

async function postResendEmail(payload) {
  const response = await fetchWithTimeout(
    'https://api.resend.com/emails',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.resendApiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    },
    10000
  );

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = data?.message || data?.error || `Resend email failed (${response.status})`;
    const err = new Error(typeof detail === 'string' ? detail : JSON.stringify(detail));
    err.statusCode = response.status;
    err.resendDetail = data;
    throw err;
  }

  return data;
}

async function sendResendTemplateEmail({
  toEmail,
  templateKey,
  templateId,
  fromEmail,
  subject,
  variables = {},
  fallbackHtml,
  fallbackText
}) {
  const recipient = normalizeEmail(toEmail);
  const resolvedTemplateId = String(
    templateId || (templateKey ? config.resendTemplates?.[templateKey] : '') || ''
  ).trim();
  const sender = String(fromEmail || config.resendFromEmail || '').trim();

  if (!config.resendApiKey) {
    throw new Error('RESEND_API_KEY is missing in .env');
  }
  if (!recipient) {
    throw new Error('Recipient email is missing');
  }
  if (!sender) {
    throw new Error('RESEND_FROM_EMAIL is missing');
  }

  const htmlContent = fallbackHtml || '<p>MEXC-Onchain Notification</p>';
  const textContent = fallbackText || 'MEXC-Onchain Notification';

  if (resolvedTemplateId) {
    try {
      const templatePayload = {
        from: sender,
        to: [recipient],
        ...(subject ? { subject } : {}),
        template: {
          id: resolvedTemplateId,
          variables: sanitizeResendVariables(variables)
        }
      };
      const data = await postResendEmail(templatePayload);
      return { ok: true, id: data?.id || null, templateId: resolvedTemplateId };
    } catch (templateErr) {
      if (STRICT_RESEND_TEMPLATES) {
        throw templateErr;
      }
      console.warn(
        `[Resend Template Fallback] Template "${resolvedTemplateId}" failed (${templateErr.message}). Falling back to direct HTML send.`
      );
    }
  }

  const fallbackPayload = {
    from: sender,
    to: [recipient],
    subject: subject || 'MEXC-Onchain Notification',
    html: htmlContent,
    text: textContent
  };
  const data = await postResendEmail(fallbackPayload);
  return { ok: true, id: data?.id || null, templateId: null };
}

function buildUserTemplateVariables(user, extra = {}) {
  const email = String(user?.email || '').trim();
  const displayName =
    String(extra.userName || user?.kyc?.fullName || user?.name || '').trim() ||
    (email ? email.split('@')[0] : `User ${user?.accountId || ''}`);
  const acctStr = String(user?.accountId || user?.id || '');
  const reasonStr = String(
    extra.reason || user?.kyc?.rejectReason || 'Verification details did not match.'
  );

  return {
    user_name: displayName,
    USER_NAME: displayName,
    account_id: acctStr,
    ACCOUNT_ID: acctStr,
    user_email: email,
    USER_EMAIL: email,
    reject_reason: reasonStr,
    REJECT_REASON: reasonStr
  };
}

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
        kycStatus: 'unverified',
        vipLevel: 0,
        holdings: {},
        creditedTxIds: [],
        depositHistory: [],
        createdAt: new Date().toISOString()
      },
      accountId
    );

    db.users.push(newUser);
    if (type === 'email' && email) {
      delete db.emailOtps[email];
    }
    writeDb(db);
    setAccountCookie(res, newUser.accountId);

    if (type === 'email' && newUser.email) {
      sendResendTemplateEmail({
        toEmail: newUser.email,
        templateKey: 'welcomeVerify',
        fromEmail: config.resendSupportFromEmail,
        subject: 'Welcome to MEXC-Onchain — Verify Your Account',
        variables: buildUserTemplateVariables(newUser),
        fallbackHtml: `<p>Welcome to <strong>MEXC-Onchain</strong>! Your Account ID is <strong>${newUser.accountId}</strong>.</p>`,
        fallbackText: `Welcome to MEXC-Onchain! Your Account ID is ${newUser.accountId}.`
      }).catch((err) => {
        console.error('[Resend welcome-verify Error]:', err.message);
      });
    }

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
    setAccountCookie(res, ensuredUser.accountId);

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

app.get('/api/wallet/deposit', (req, res) => {
  try {
    const { accountId, email, phone } = getEffectiveUserLookup(req);
    const coin = String(req.query.coin || 'USDC').trim().toUpperCase();
    const network = String(req.query.network || '').trim().toUpperCase();

    const db = readDb();
    const { user, created } = resolveOrCreateUserWallet(db, { accountId, email, phone });
    if (created) writeDb(db);
    setAccountCookie(res, user.accountId);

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
      depositAddresses: user.depositAddresses,
      holdings: user.holdings || {},
      depositHistory: user.depositHistory || []
    });
  } catch (err) {
    console.error('[/api/wallet/deposit error]:', err.message);
    return res.status(500).json({ ok: false, error: 'Unable to load user deposit wallet' });
  }
});

app.get('/api/wallet/deposit/watch', async (req, res) => {
  try {
    const { accountId, email, phone } = getEffectiveUserLookup(req);
    const coin = String(req.query.coin || 'USDC').trim().toUpperCase();
    const network = String(req.query.network || '').trim().toUpperCase();

    const db = readDb();
    const { user } = resolveOrCreateUserWallet(db, { accountId, email, phone });
    setAccountCookie(res, user.accountId);

    const depositAddress = resolveDepositAddressForAsset(user, coin, network);
    const detected = await detectIncomingBlockchainTransfers(user, coin, network);
    const creditedSet = new Set(user.creditedTxIds || []);
    const newlyCredited = [];

    for (const tx of detected) {
      if (!tx?.txId || !Number.isFinite(Number(tx.amount)) || Number(tx.amount) <= 0) continue;
      if (creditedSet.has(tx.txId)) continue;

      const holdingKey = mapSymbolToHoldingKey(tx.symbol || coin);
      const prevQty = Number(user.holdings?.[holdingKey] || 0);
      user.holdings[holdingKey] = Number((prevQty + Number(tx.amount)).toFixed(8));
      creditedSet.add(tx.txId);

      const entry = {
        txId: tx.txId,
        coin: (tx.symbol || coin).toUpperCase(),
        network: network || 'MAINNET',
        address: depositAddress,
        amount: Number(tx.amount),
        creditedAt: new Date().toISOString()
      };
      user.depositHistory = [entry, ...(user.depositHistory || [])].slice(0, 50);
      newlyCredited.push(entry);
    }

    user.creditedTxIds = Array.from(creditedSet);
    user.updatedAt = new Date().toISOString();

    const idx = db.users.findIndex((u) => String(u.accountId) === String(user.accountId));
    if (idx !== -1) db.users[idx] = user;
    writeDb(db);

    return res.json({
      ok: true,
      success: true,
      accountId: user.accountId,
      coin,
      network: network || 'MAINNET',
      depositAddress,
      newlyCredited,
      holdings: user.holdings || {},
      depositHistory: user.depositHistory || [],
      checkedAt: new Date().toISOString(),
      providersConfigured: {
        alchemy: Boolean(config.alchemyApiKey),
        trongrid: Boolean(config.trongridApiKey)
      }
    });
  } catch (err) {
    console.error('[/api/wallet/deposit/watch error]:', err.message);
    return res.status(500).json({ ok: false, error: 'Unable to poll blockchain deposits' });
  }
});

app.post('/api/wallet/public-key', (req, res) => {
  try {
    const { accountId, email, phone } = getEffectiveUserLookup(req);
    const db = readDb();
    const { user } = resolveOrCreateUserWallet(db, { accountId, email, phone });
    writeDb(db);
    setAccountCookie(res, user.accountId);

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

app.get('/api/account/assets', (req, res) => {
  try {
    const { accountId, email, phone } = getEffectiveUserLookup(req);
    const db = readDb();
    const { user, created } = resolveOrCreateUserWallet(db, { accountId, email, phone });
    if (created) writeDb(db);
    setAccountCookie(res, user.accountId);

    const cachedOverview = getCachedMarket('overview');
    const marketCoins = Array.isArray(cachedOverview?.markets) ? cachedOverview.markets : [];
    const totalBalanceUsd = computeUserUsdBalance(user.holdings || {}, marketCoins);

    return res.json({
      ok: true,
      accountId: user.accountId,
      totalBalanceUsd,
      balanceUsd: totalBalanceUsd,
      holdings: user.holdings || {},
      depositHistory: user.depositHistory || [],
      publicKey: user.publicKey,
      publicKeyFingerprint: user.publicKeyFingerprint,
      usdcDepositAddress: user.depositAddresses.USDC,
      defaultBalance: 0
    });
  } catch (err) {
    console.error('[/api/account/assets error]:', err.message);
    return res.status(500).json({
      ok: false,
      totalBalanceUsd: 0,
      balanceUsd: 0,
      defaultBalance: 0,
      error: 'Unable to fetch account assets'
    });
  }
});

app.post('/api/account/assets/sync', (req, res) => {
  try {
    const { accountId, email, phone } = getEffectiveUserLookup(req);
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
    const { user } = resolveOrCreateUserWallet(db, { accountId, email, phone });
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
  if (req.body?.verified !== undefined) user.verified = Boolean(req.body.verified);
  if (req.body?.vipLevel !== undefined) {
    const lvl = Number(req.body.vipLevel);
    if (Number.isFinite(lvl) && lvl >= 0) user.vipLevel = lvl;
  }
  if (req.body?.holdings && typeof req.body.holdings === 'object' && !Array.isArray(req.body.holdings)) {
    const cleanHoldings = {};
    for (const [k, v] of Object.entries(req.body.holdings)) {
      const sym = String(k || '').trim().toLowerCase();
      const qty = Number(v);
      if (sym && Number.isFinite(qty) && qty > 0) cleanHoldings[sym] = qty;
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

app.post('/api/admin/wallets/:accountId/kyc-decision', requireAdminAuth, async (req, res) => {
  try {
    const decision = String(req.body?.decision || req.body?.action || '').trim().toLowerCase();
    const rejectReason = String(
      req.body?.rejectReason || req.body?.reason || 'Your submitted KYC details could not be approved.'
    ).trim();

    if (!['approve', 'approved', 'reject', 'rejected'].includes(decision)) {
      return res.status(400).json({
        ok: false,
        error: 'decision must be "approve" or "reject"'
      });
    }

    const isApproved = decision === 'approve' || decision === 'approved';
    const db = readDb();
    const targetId = String(req.params.accountId || '').trim();
    const idx = db.users.findIndex(
      (u) => String(u.accountId) === targetId || String(u.id) === targetId
    );

    if (idx === -1) {
      return res.status(404).json({ ok: false, error: 'User account not found' });
    }

    const existing = normalizeUserRecord(db.users[idx], db.users[idx].accountId);
    const updated = normalizeUserRecord(
      {
        ...existing,
        verified: isApproved,
        kycStatus: isApproved ? 'approved' : 'rejected',
        kyc: {
          ...(existing.kyc || {}),
          status: isApproved ? 'approved' : 'rejected',
          reviewedAt: new Date().toISOString(),
          rejectReason: isApproved ? null : rejectReason
        },
        updatedAt: new Date().toISOString()
      },
      existing.accountId
    );

    db.users[idx] = updated;
    writeDb(db);

    let emailResult = { ok: false, skipped: true };
    if (updated.email) {
      try {
        emailResult = await sendResendTemplateEmail({
          toEmail: updated.email,
          templateKey: isApproved ? 'kycApproved' : 'kycRejected',
          fromEmail: config.resendSupportFromEmail,
          subject: isApproved
            ? 'MEXC-Onchain — KYC Verification Approved'
            : 'MEXC-Onchain — KYC Verification Rejected',
          variables: buildUserTemplateVariables(updated, { reason: rejectReason }),
          fallbackHtml: `<p>Your KYC status for Account <strong>${updated.accountId}</strong> is now: <strong>${isApproved ? 'Approved' : 'Rejected'}</strong>.</p>`,
          fallbackText: `Your KYC status for Account ${updated.accountId} is ${isApproved ? 'Approved' : 'Rejected'}.`
        });
      } catch (mailErr) {
        console.error('[Resend KYC Decision Email Error]:', mailErr.message);
        emailResult = { ok: false, error: mailErr.message };
      }
    }

    return res.json({
      ok: true,
      success: true,
      decision: isApproved ? 'approved' : 'rejected',
      emailSent: emailResult,
      user: sanitizePublicUserView(updated)
    });
  } catch (err) {
    console.error('[/api/admin/wallets/:accountId/kyc-decision error]:', err.message);
    return res.status(500).json({ ok: false, error: 'Unable to process KYC decision' });
  }
});

app.post(
  '/api/user/kyc-submit',
  uploadKyc.fields([
    { name: 'frontFile', maxCount: 1 },
    { name: 'backFile', maxCount: 1 },
    { name: 'selfieFile', maxCount: 1 }
  ]),
  (req, res) => {
    try {
      const lookup = getEffectiveUserLookup(req);
      const { docType, country, fullName, docNumber, dob } = req.body || {};
      const email = req.body?.email || lookup.email;
      const accountId = req.body?.accountId || lookup.accountId;

      const db = readDb();
      const idx = db.users.findIndex(
        (u) =>
          (req.user?.accountId && String(u.accountId) === String(req.user.accountId)) ||
          (accountId && String(u.accountId) === String(accountId).trim()) ||
          (email && normalizeEmail(u.email) === normalizeEmail(email))
      );

      if (idx === -1) {
        return res.status(404).json({ ok: false, success: false, message: 'User account not found.' });
      }

      const verificationRecord = {
        status: 'pending',
        confirmationRequired: true,
        docType: docType || 'national_id',
        country: String(country || '').trim(),
        fullName: String(fullName || '').trim(),
        docNumber: String(docNumber || '').trim(),
        dob: String(dob || '').trim(),
        files: {
          frontFile: req.files?.frontFile?.[0]?.filename || null,
          backFile: req.files?.backFile?.[0]?.filename || null,
          selfieFile: req.files?.selfieFile?.[0]?.filename || null
        },
        submittedAt: new Date().toISOString(),
        reviewedAt: null,
        reviewedBy: null
      };

      const updated = normalizeUserRecord(
        {
          ...db.users[idx],
          verified: false,
          kycStatus: 'pending',
          verification: verificationRecord,
          kyc: {
            fullName: verificationRecord.fullName,
            documentType: verificationRecord.docType,
            documentNumber: verificationRecord.docNumber,
            country: verificationRecord.country || null,
            dob: verificationRecord.dob || null,
            files: verificationRecord.files,
            status: 'pending',
            submittedAt: verificationRecord.submittedAt,
            rejectReason: null
          },
          updatedAt: new Date().toISOString()
        },
        db.users[idx].accountId
      );

      db.users[idx] = updated;
      writeDb(db);
      setAccountCookie(res, updated.accountId);

      if (updated.email) {
        sendResendTemplateEmail({
          toEmail: updated.email,
          templateKey: 'kycPending',
          fromEmail: config.resendSupportFromEmail,
          subject: 'MEXC-Onchain — KYC Verification Under Review',
          variables: buildUserTemplateVariables(updated, { userName: verificationRecord.fullName }),
          fallbackHtml: `<p>Your KYC submission for Account <strong>${updated.accountId}</strong> is under review.</p>`,
          fallbackText: `Your KYC submission for Account ${updated.accountId} is under review.`
        }).catch((err) => console.error('[Resend kyc-pending Error]:', err.message));
      }

      if (config.resendSupportFromEmail) {
        sendResendTemplateEmail({
          toEmail: config.resendSupportFromEmail,
          templateKey: 'supportAlert',
          fromEmail: config.resendFromEmail,
          subject: `New KYC Submission — Account ID ${updated.accountId}`,
          variables: buildUserTemplateVariables(updated, {
            userName: verificationRecord.fullName,
            reason: `New KYC (${verificationRecord.docType}) submitted by ${updated.email || updated.accountId}`
          }),
          fallbackHtml: `<p>New KYC (${verificationRecord.docType}) submitted by Account <strong>${updated.accountId}</strong> (${updated.email || 'no email'}).</p>`,
          fallbackText: `New KYC submitted by Account ${updated.accountId}.`
        }).catch((err) => console.error('[Resend supportAlert KYC Error]:', err.message));
      }

      return res.json({
        ok: true,
        success: true,
        message: 'Verification submitted and waiting control panel confirmation.',
        verification: verificationRecord,
        user: sanitizePublicUserView(updated)
      });
    } catch (err) {
      console.error('KYC submit error:', err);
      return res.status(500).json({ ok: false, success: false, message: 'Failed to save verification submission.' });
    }
  }
);

app.get('/api/admin/kyc/pending', requireAdminAuth, (_req, res) => {
  const db = readDb();
  const pendingApplications = db.users
    .filter((u) => (u.verification?.status || u.kycStatus) === 'pending')
    .map((u) => ({
      accountId: u.accountId,
      email: u.email,
      verification: u.verification || u.kyc || null
    }));
  return res.json({ ok: true, pending: pendingApplications });
});

app.post('/api/admin/kyc/decision', requireAdminAuth, async (req, res) => {
  try {
    const { accountId, decision } = req.body || {};
    const rejectReason = String(
      req.body?.rejectReason || req.body?.reason || 'Your submitted KYC details could not be approved.'
    ).trim();

    if (!['verified', 'approved', 'rejected'].includes(decision)) {
      return res.status(400).json({ ok: false, message: 'Invalid decision.' });
    }

    const isApproved = decision === 'verified' || decision === 'approved';
    const finalStatus = isApproved ? 'verified' : 'rejected';

    const db = readDb();
    const idx = db.users.findIndex(
      (u) => String(u.accountId) === String(accountId).trim() || String(u.id) === String(accountId).trim()
    );

    if (idx === -1 || (!db.users[idx].verification && !db.users[idx].kyc)) {
      return res.status(404).json({ ok: false, message: 'Verification application not found.' });
    }

    const reviewedAt = new Date().toISOString();
    const existing = normalizeUserRecord(db.users[idx], db.users[idx].accountId);
    const updatedVerification = {
      ...(existing.verification || existing.kyc || {}),
      status: finalStatus,
      confirmationRequired: false,
      reviewedAt,
      reviewedBy: 'admin',
      rejectReason: isApproved ? null : rejectReason
    };

    const updated = normalizeUserRecord(
      {
        ...existing,
        verified: isApproved,
        kycStatus: finalStatus,
        verification: updatedVerification,
        kyc: {
          ...(existing.kyc || {}),
          status: isApproved ? 'approved' : 'rejected',
          reviewedAt,
          rejectReason: isApproved ? null : rejectReason
        },
        updatedAt: reviewedAt
      },
      existing.accountId
    );

    db.users[idx] = updated;
    writeDb(db);

    if (updated.email) {
      sendResendTemplateEmail({
        toEmail: updated.email,
        templateKey: isApproved ? 'kycApproved' : 'kycRejected',
        fromEmail: config.resendSupportFromEmail,
        subject: isApproved
          ? 'MEXC-Onchain — KYC Verification Approved'
          : 'MEXC-Onchain — KYC Verification Rejected',
        variables: buildUserTemplateVariables(updated, { reason: rejectReason }),
        fallbackHtml: `<p>Your KYC status for Account <strong>${updated.accountId}</strong> is now: <strong>${isApproved ? 'Approved' : 'Rejected'}</strong>.</p>`,
        fallbackText: `Your KYC status for Account ${updated.accountId} is ${isApproved ? 'Approved' : 'Rejected'}.`
      }).catch((err) => console.error('[Resend KYC Decision Error]:', err.message));
    }

    return res.json({
      ok: true,
      success: true,
      accountId: updated.accountId,
      status: finalStatus,
      user: sanitizePublicUserView(updated)
    });
  } catch (err) {
    console.error('[/api/admin/kyc/decision error]:', err);
    return res.status(500).json({ ok: false, message: 'Failed to update KYC decision.' });
  }
});

function hashUserSecret(secret, saltHex = null) {
  const salt = saltHex || crypto.randomBytes(16).toString('hex');
  const hash = crypto.pbkdf2Sync(String(secret), salt, 100000, 64, 'sha512').toString('hex');
  return { salt, hash };
}

function verifyUserSecret(secret, storedObj) {
  if (!storedObj || !storedObj.salt || !storedObj.hash) return false;
  const { hash } = hashUserSecret(secret, storedObj.salt);
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(storedObj.hash, 'hex'));
}

function generateBase32Secret(byteLen = 20) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bytes = crypto.randomBytes(byteLen);
  let bits = 0;
  let value = 0;
  let output = '';
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      output += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += alphabet[(value << (5 - bits)) & 31];
  }
  return output;
}

function decodeBase32(base32Str) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = String(base32Str || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (let i = 0; i < clean.length; i++) {
    const idx = alphabet.indexOf(clean[i]);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function generateTotpCode(secretBase32, counterOffset = 0) {
  const key = decodeBase32(secretBase32);
  const counter = Math.floor(Date.now() / 1000 / 30) + counterOffset;
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  buf.writeUInt32BE(counter >>> 0, 4);
  const hmac = crypto.createHmac('sha1', key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code =
    (((hmac[offset] & 0x7f) << 24) |
      ((hmac[offset + 1] & 0xff) << 16) |
      ((hmac[offset + 2] & 0xff) << 8) |
      (hmac[offset + 3] & 0xff)) %
    1000000;
  return String(code).padStart(6, '0');
}

function verifyTotpCode(secretBase32, token) {
  const cleanToken = String(token || '').trim();
  if (!/^\d{6}$/.test(cleanToken) || !secretBase32) return false;
  for (const offset of [-1, 0, 1]) {
    if (generateTotpCode(secretBase32, offset) === cleanToken) return true;
  }
  return false;
}

function findSessionUserIndex(db, req) {
  const { accountId, email, phone } = getEffectiveUserLookup(req);
  let idx = -1;
  if (accountId) {
    idx = db.users.findIndex(
      (u) => String(u.accountId) === String(accountId).trim() || String(u.id) === String(accountId).trim()
    );
  }
  if (idx === -1 && email) {
    idx = db.users.findIndex((u) => normalizeEmail(u.email) === normalizeEmail(email));
  }
  if (idx === -1 && phone) {
    idx = db.users.findIndex((u) => normalizePhone(u.phone) === normalizePhone(phone));
  }
  return idx;
}

function formatPublicSecurityState(user) {
  const sec = user?.security || {};
  return {
    hasAccountPassword: Boolean(sec.accountPassword?.hash || user?.passwordHash),
    accountPasswordUpdatedAt: sec.accountPassword?.updatedAt || null,
    twoFactorEnabled: Boolean(sec.twoFactor?.enabled),
    twoFactorUpdatedAt: sec.twoFactor?.updatedAt || null,
    biometricEnabled: Boolean(sec.biometric?.enabled),
    biometricDeviceName: sec.biometric?.deviceName || null,
    biometricUpdatedAt: sec.biometric?.updatedAt || null,
    hasWithdrawalPassword: Boolean(sec.withdrawalPassword?.hash),
    withdrawalPasswordUpdatedAt: sec.withdrawalPassword?.updatedAt || null
  };
}

app.get('/api/account/security', (req, res) => {
  try {
    const db = readDb();
    const idx = findSessionUserIndex(db, req);
    if (idx === -1) {
      return res.status(404).json({ ok: false, error: 'User account not found. Please log in.' });
    }
    const user = normalizeUserRecord(db.users[idx], db.users[idx].accountId);
    setAccountCookie(res, user.accountId);
    return res.json({
      ok: true,
      accountId: user.accountId,
      email: user.email || null,
      phone: user.phone || null,
      security: formatPublicSecurityState(user)
    });
  } catch (err) {
    console.error('[/api/account/security error]:', err.message);
    return res.status(500).json({ ok: false, error: 'Unable to load security settings' });
  }
});

app.post('/api/account/security/password', (req, res) => {
  try {
    const currentPassword = String(req.body?.currentPassword || '');
    const newPassword = String(req.body?.newPassword || '');

    if (newPassword.length < 8) {
      return res.status(400).json({ ok: false, error: 'New account password must be at least 8 characters.' });
    }

    const db = readDb();
    const idx = findSessionUserIndex(db, req);
    if (idx === -1) {
      return res.status(404).json({ ok: false, error: 'User account not found.' });
    }

    const existing = db.users[idx];
    const existingPwd = existing.security?.accountPassword;
    if (existingPwd?.hash && !verifyUserSecret(currentPassword, existingPwd)) {
      return res.status(401).json({ ok: false, error: 'Current account password is incorrect.' });
    }

    const hashed = hashUserSecret(newPassword);
    const now = new Date().toISOString();
    existing.security = {
      ...(existing.security || {}),
      accountPassword: { ...hashed, updatedAt: now }
    };
    existing.updatedAt = now;
    db.users[idx] = existing;
    writeDb(db);

    return res.json({
      ok: true,
      message: 'Account password updated and saved.',
      security: formatPublicSecurityState(existing)
    });
  } catch (err) {
    console.error('[/api/account/security/password error]:', err.message);
    return res.status(500).json({ ok: false, error: 'Unable to update account password' });
  }
});

app.post('/api/account/security/2fa/setup', (req, res) => {
  try {
    const db = readDb();
    const idx = findSessionUserIndex(db, req);
    if (idx === -1) {
      return res.status(404).json({ ok: false, error: 'User account not found.' });
    }

    const existing = db.users[idx];
    const secret = generateBase32Secret(20);
    const label = encodeURIComponent(`MEXC-Onchain:${existing.email || existing.accountId}`);
    const otpauthUrl = `otpauth://totp/${label}?secret=${secret}&issuer=MEXC-Onchain`;

    existing.security = {
      ...(existing.security || {}),
      twoFactor: {
        ...(existing.security?.twoFactor || {}),
        pendingSecret: secret
      }
    };
    db.users[idx] = existing;
    writeDb(db);

    return res.json({
      ok: true,
      secret,
      otpauthUrl,
      security: formatPublicSecurityState(existing)
    });
  } catch (err) {
    console.error('[/api/account/security/2fa/setup error]:', err.message);
    return res.status(500).json({ ok: false, error: 'Unable to initialize 2FA setup' });
  }
});

app.post('/api/account/security/2fa/verify', (req, res) => {
  try {
    const action = String(req.body?.action || 'enable').toLowerCase();
    const code = String(req.body?.code || '').trim();

    const db = readDb();
    const idx = findSessionUserIndex(db, req);
    if (idx === -1) {
      return res.status(404).json({ ok: false, error: 'User account not found.' });
    }

    const existing = db.users[idx];
    const tf = existing.security?.twoFactor || {};
    const now = new Date().toISOString();

    if (action === 'disable') {
      if (tf.enabled && tf.secret && !verifyTotpCode(tf.secret, code)) {
        return res.status(401).json({ ok: false, error: 'Invalid 6-digit 2FA code to disable.' });
      }
      existing.security = {
        ...(existing.security || {}),
        twoFactor: { enabled: false, secret: null, pendingSecret: null, updatedAt: now }
      };
      existing.updatedAt = now;
      db.users[idx] = existing;
      writeDb(db);
      return res.json({
        ok: true,
        message: '2FA Authentication disabled.',
        security: formatPublicSecurityState(existing)
      });
    }

    const candidateSecret = tf.pendingSecret || tf.secret;
    if (!candidateSecret) {
      return res.status(400).json({ ok: false, error: 'Generate a 2FA setup key first.' });
    }
    if (!verifyTotpCode(candidateSecret, code)) {
      return res.status(401).json({ ok: false, error: 'Invalid 6-digit authenticator code.' });
    }

    existing.security = {
      ...(existing.security || {}),
      twoFactor: {
        enabled: true,
        secret: candidateSecret,
        pendingSecret: null,
        updatedAt: now
      }
    };
    existing.updatedAt = now;
    db.users[idx] = existing;
    writeDb(db);

    return res.json({
      ok: true,
      message: '2FA Authentication is now active.',
      security: formatPublicSecurityState(existing)
    });
  } catch (err) {
    console.error('[/api/account/security/2fa/verify error]:', err.message);
    return res.status(500).json({ ok: false, error: 'Unable to verify 2FA code' });
  }
});

app.post('/api/account/security/biometric', (req, res) => {
  try {
    const enabled = Boolean(req.body?.enabled);
    const credentialId = String(req.body?.credentialId || '').trim() || crypto.randomBytes(16).toString('hex');
    const deviceName = String(req.body?.deviceName || 'Mobile / Browser Biometric ID').trim();

    const db = readDb();
    const idx = findSessionUserIndex(db, req);
    if (idx === -1) {
      return res.status(404).json({ ok: false, error: 'User account not found.' });
    }

    const existing = db.users[idx];
    const now = new Date().toISOString();
    existing.security = {
      ...(existing.security || {}),
      biometric: enabled
        ? { enabled: true, credentialId, deviceName, updatedAt: now }
        : { enabled: false, credentialId: null, deviceName: null, updatedAt: now }
    };
    existing.updatedAt = now;
    db.users[idx] = existing;
    writeDb(db);

    return res.json({
      ok: true,
      message: enabled ? 'Biometric ID enabled for this account.' : 'Biometric ID disabled.',
      security: formatPublicSecurityState(existing)
    });
  } catch (err) {
    console.error('[/api/account/security/biometric error]:', err.message);
    return res.status(500).json({ ok: false, error: 'Unable to update Biometric ID' });
  }
});

app.post('/api/account/security/withdrawal-password', (req, res) => {
  try {
    const currentWithdrawalPassword = String(req.body?.currentWithdrawalPassword || '').trim();
    const newWithdrawalPassword = String(req.body?.newWithdrawalPassword || '').trim();

    if (!/^\d{6}$/.test(newWithdrawalPassword)) {
      return res.status(400).json({ ok: false, error: 'Withdrawal password must be a 6-digit numeric PIN.' });
    }

    const db = readDb();
    const idx = findSessionUserIndex(db, req);
    if (idx === -1) {
      return res.status(404).json({ ok: false, error: 'User account not found.' });
    }

    const existing = db.users[idx];
    const existingPin = existing.security?.withdrawalPassword;
    if (existingPin?.hash && !verifyUserSecret(currentWithdrawalPassword, existingPin)) {
      return res.status(401).json({ ok: false, error: 'Current withdrawal password is incorrect.' });
    }

    const hashed = hashUserSecret(newWithdrawalPassword);
    const now = new Date().toISOString();
    existing.security = {
      ...(existing.security || {}),
      withdrawalPassword: { ...hashed, updatedAt: now }
    };
    existing.updatedAt = now;
    db.users[idx] = existing;
    writeDb(db);

    return res.json({
      ok: true,
      message: 'Withdrawal password saved to your account.',
      security: formatPublicSecurityState(existing)
    });
  } catch (err) {
    console.error('[/api/account/security/withdrawal-password error]:', err.message);
    return res.status(500).json({ ok: false, error: 'Unable to update withdrawal password' });
  }
});

app.get(['/markets', '/market'], (_req, res) => {
  const candidates = [
    path.join(PUBLIC_DIR, 'market.html'),
    path.join(PUBLIC_DIR, 'market_2.html'),
    path.join(PUBLIC_DIR, 'markets.html')
  ];
  const found = candidates.find((filePath) => fs.existsSync(filePath));
  if (found) {
    return res.sendFile(found);
  }
  return res.status(404).send('Market page not found');
});

app.get('/security', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'security.html'));
});

app.get('/login', (_req, res) => {
  const candidates = [
    path.join(__dirname, 'public', 'login.html'),
    path.join(__dirname, 'public', 'register.html'),
    path.join(__dirname, 'public', 'auth.html'),
    path.join(__dirname, 'public', 'index.html'),
    path.join(__dirname, 'public', 'home.html')
  ];
  const found = candidates.find((p) => fs.existsSync(p));
  if (found) {
    return res.sendFile(found);
  }
  return res.status(404).send('Login page not found');
});

const marketCache = new Map();

function getCachedMarket(key) {
  const hit = marketCache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    marketCache.delete(key);
    return null;
  }
  return hit.data;
}

function setCachedMarket(key, data, ttlMs = 20000) {
  marketCache.set(key, { data, expiresAt: Date.now() + ttlMs });
}

app.get('/api/market/overview', async (req, res) => {
  try {
    const cached = getCachedMarket('overview');
    if (cached) return res.json(cached);

    const cgKey = config.coingeckoApiKey;
    const avKey = config.alphaVantageKey;
    const headers = { Accept: 'application/json' };
    if (cgKey) {
      if (cgKey.startsWith('CG-')) {
        headers['x-cg-demo-api-key'] = cgKey;
      } else {
        headers['x-cg-pro-api-key'] = cgKey;
      }
    }

    const ids = 'bitcoin,ethereum,solana,binancecoin';
    const cgUrl = `https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&ids=${ids}&order=market_cap_desc&per_page=10&page=1&sparkline=false&price_change_percentage=24h`;
    let cgRes = await fetchWithTimeout(cgUrl, { headers }, 8000);
    if ((cgRes.status === 400 || cgRes.status === 401 || cgRes.status === 403) && cgKey) {
      cgRes = await fetchWithTimeout(cgUrl, { headers: { Accept: 'application/json' } }, 8000);
    }
    if (!cgRes.ok) {
      const errBody = await cgRes.text().catch(() => '');
      return res.status(cgRes.status).json({
        ok: false,
        error: `[MARKET_API_ERROR] CoinGecko returned HTTP ${cgRes.status}`,
        detail: errBody.slice(0, 200)
      });
    }

    const coins = await cgRes.json();
    const formatted = Array.isArray(coins)
      ? coins.map((c) => ({
          id: c.id,
          symbol: String(c.symbol || '').toUpperCase(),
          pair: `${String(c.symbol || '').toUpperCase()} / USDT`,
          name: c.name,
          image: c.image,
          price: Number(c.current_price || 0),
          change24h: Number(c.price_change_percentage_24h || 0),
          volume24h: Number(c.total_volume || 0),
          marketCap: Number(c.market_cap || 0)
        }))
      : [];

    const payload = {
      ok: true,
      source: 'coingecko',
      alphaVantageConfigured: Boolean(avKey),
      coingeckoConfigured: Boolean(cgKey),
      updatedAt: new Date().toISOString(),
      markets: formatted
    };

    setCachedMarket('overview', payload, 20000);
    return res.json(payload);
  } catch (err) {
    return res.status(502).json({
      ok: false,
      error: `[MARKET_FETCH_FAILED] ${err.message || 'Unable to fetch live market prices.'}`
    });
  }
});

app.get('/api/market/chart', async (req, res) => {
  try {
    const coinId = String(req.query.coinId || 'bitcoin').toLowerCase().replace(/[^a-z0-9-]/g, '');
    const range = String(req.query.range || '1D').toUpperCase();
    const daysMap = { '1D': '1', '7D': '7', '30D': '30', '90D': '90' };
    const days = daysMap[range] || '1';
    const cacheKey = `chart:${coinId}:${days}`;
    const cached = getCachedMarket(cacheKey);
    if (cached) return res.json(cached);

    const cgKey = config.coingeckoApiKey;
    const headers = { Accept: 'application/json' };
    if (cgKey) {
      headers['x-cg-demo-api-key'] = cgKey;
      headers['x-cg-pro-api-key'] = cgKey;
    }

    const chartUrl = `https://api.coingecko.com/api/v3/coins/${encodeURIComponent(coinId)}/market_chart?vs_currency=usd&days=${days}`;
    const chartRes = await fetchWithTimeout(chartUrl, { headers }, 8000);
    if (!chartRes.ok) {
      return res.status(chartRes.status).json({
        ok: false,
        error: `[CHART_API_ERROR] Unable to load chart for ${coinId} (HTTP ${chartRes.status})`
      });
    }

    const data = await chartRes.json();
    const prices = Array.isArray(data?.prices) ? data.prices.map(([ts, val]) => ({ ts, price: Number(val) })) : [];
    const payload = { ok: true, coinId, range, prices };
    setCachedMarket(cacheKey, payload, 30000);
    return res.json(payload);
  } catch (err) {
    return res.status(502).json({
      ok: false,
      error: `[CHART_FETCH_FAILED] ${err.message || 'Unable to fetch chart data.'}`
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
      resendFromEmail: config.resendFromEmail,
      resendSupportFromEmail: config.resendSupportFromEmail,
      resendTemplates: config.resendTemplates,
      adminPanelConfigured: Boolean(config.adminPanelToken),
      alchemyConfigured: Boolean(config.alchemyApiKey),
      trongridConfigured: Boolean(config.trongridApiKey),
      walletEncryptionConfigured: Boolean(config.walletEncryptionKey)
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
  const cacheKey = `stocks_commodities:${symbols.join(',')}`;
  const forceRefresh = String(req.query.refresh || '') === '1';

  if (!forceRefresh) {
    const cached = getCachedMarket(cacheKey);
    if (cached) {
      return res.json(cached);
    }
  }

  try {
    const results = await Promise.all(
      symbols.map(async (symbol) => {
        const url = `https://www.alphavantage.co/query?function=GLOBAL_QUOTE&symbol=${encodeURIComponent(
          symbol
        )}&apikey=${encodeURIComponent(config.alphaVantageKey)}`;

        const response = await fetchWithTimeout(url, { headers: { Accept: 'application/json' } }, 8000);
        if (!response.ok) return null;

        const payload = await response.json();
        const q = payload?.['Global Quote'];
        const price = Number(q?.['05. price']);

        if (q && Number.isFinite(price) && price > 0) {
          const cleanSym = String(q['01. symbol'] || symbol).toUpperCase();
          const rawChangePct = String(q['10. change percent'] || '0').replace('%', '');
          const changeNum = Number(rawChangePct) || 0;
          return {
            id: cleanSym.toLowerCase(),
            symbol: cleanSym,
            name: cleanSym,
            price,
            change24h: changeNum,
            change: changeNum,
            changePercent: q['10. change percent'] || null,
            latestTradingDay: q['07. latest trading day'] || null
          };
        }
        return null;
      })
    );

    const quotes = results.filter(Boolean);

    if (quotes.length === 0) {
      return res.status(502).json({
        error: 'No live stock/commodity quotes returned by Alpha Vantage'
      });
    }

    const stocks = quotes.filter((item) => !commoditySet.has(item.symbol));
    const commodities = quotes.filter((item) => commoditySet.has(item.symbol));

    const responsePayload = {
      data: quotes,
      stocks,
      commodities,
      updatedAt: new Date().toISOString()
    };

    setCachedMarket(cacheKey, responsePayload, 60000);
    return res.json(responsePayload);
  } catch (err) {
    console.error('[/api/market/stocks-commodities error]:', err.message);
    return res.status(502).json({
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

  const otpCode = String(crypto.randomInt(100000, 999999));
  const expiresAt = Date.now() + OTP_TTL_MS;

  try {
    const db = readDb();
    db.emailOtps[email] = { code: otpCode, expiresAt };
    writeDb(db);

    const sent = await sendResendTemplateEmail({
      toEmail: email,
      templateId: config.resendOtpTemplate,
      fromEmail: config.resendFromEmail,
      subject: 'Your MEXC Onchain Wallet Verification Code',
      variables: {
        otp_code: otpCode,
        OTP_CODE: otpCode,
        code: otpCode,
        CODE: otpCode,
        user_email: email,
        expires_minutes: '30'
      },
      fallbackHtml: `<p>Your MEXC Onchain Wallet verification code is <strong>${otpCode}</strong>. It expires in 30 minutes.</p>`,
      fallbackText: `Your MEXC Onchain Wallet verification code is ${otpCode}. It expires in 30 minutes.`
    });

    return res.json({
      ok: true,
      success: true,
      id: sent?.id || null,
      expiresInSeconds: OTP_TTL_MS / 1000
    });
  } catch (err) {
    try {
      const latestDb = readDb();
      delete latestDb.emailOtps[email];
      writeDb(latestDb);
    } catch (_) {}
    console.error('[/api/otp/email/send error]:', err.message);
    return res.status(502).json({
      ok: false,
      error: 'Unable to send verification email via Resend',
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
        body: JSON.stringify({ recipients, message })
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

    res.json({ ok: true, success: true, data });
  } catch (err) {
    console.error('[/api/sms/send error]:', err.message);
    res.status(502).json({
      ok: false,
      error: 'Unable to reach TextBee SMS gateway',
      message: err.message
    });
  }
});

app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const cleanPath = decodeURIComponent(req.path || '/');
  if (cleanPath.startsWith('/api/') || !cleanPath.toLowerCase().endsWith('.html')) return next();
  const withoutHtml = cleanPath.slice(0, -5);
  const targetPath = withoutHtml === '/index' ? '/' : withoutHtml || '/';
  const search = req.originalUrl.includes('?')
    ? req.originalUrl.slice(req.originalUrl.indexOf('?'))
    : '';
  return res.redirect(301, `${targetPath}${search}`);
});

app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const cleanPath = decodeURIComponent(req.path || '/');
  if (cleanPath === '/' || cleanPath.startsWith('/api/') || path.extname(cleanPath)) return next();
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
