const MARKET_REFRESH_MS = 15000;
const previousMarketPrices = {};

function formatUsd(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return '$0.00';
  if (num >= 1) {
    return '$' + num.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  return '$' + num.toFixed(6);
}

function formatChange(change) {
  const num = Number(change);
  if (!Number.isFinite(num)) return '0.00%';
  const sign = num >= 0 ? '+' : '';
  return sign + num.toFixed(2) + '%';
}

function renderStatusBanner(message, type = 'info') {
  const el = document.getElementById('market-status');
  if (!el) return;
  if (!message) {
    el.textContent = '';
    el.className = 'market-status';
    el.style.display = 'none';
    return;
  }
  el.textContent = message;
  el.className = 'market-status status-' + type;
  el.style.display = 'block';
}

function setActiveMarketTab(tabName) {
  document.querySelectorAll('.market-tab-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  });
  document.querySelectorAll('.market-tab-pane').forEach((pane) => {
    pane.classList.toggle('active', pane.dataset.tab === tabName);
  });
}

function syncBottomNavActiveState() {
  const currentPath = window.location.pathname.toLowerCase();
  document.querySelectorAll('.bottom-nav a').forEach((link) => {
    const href = (link.getAttribute('href') || '').toLowerCase().replace(/^\/+/, '').replace(/\.html$/, '');
    const cleanPath = currentPath.replace(/^\/+/, '').replace(/\.html$/, '');
    link.classList.toggle('active', Boolean(href && cleanPath === href));
  });
}

function renderCryptoList(coins) {
  const container = document.getElementById('crypto-list');
  if (!container) return;

  if (!Array.isArray(coins) || coins.length === 0) {
    container.innerHTML = '<div class="market-empty">No live crypto market data available.</div>';
    return;
  }

  container.innerHTML = coins.map((coin) => {
    const key = coin.id || coin.symbol;
    const price = Number(coin.price ?? coin.current_price ?? 0);
    const prev = previousMarketPrices[key];
    let flashClass = '';
    if (prev !== undefined && price > prev) flashClass = 'flash-up';
    if (prev !== undefined && price < prev) flashClass = 'flash-down';
    previousMarketPrices[key] = price;

    const change = Number(coin.change24h ?? coin.price_change_percentage_24h ?? coin.change ?? 0);
    const badgeClass = change >= 0 ? 'badge-up' : 'badge-down';

    return '<div class="market-row ' + flashClass + '">' +
      '<div class="coin-info">' +
      (coin.image ? '<img class="coin-icon" src="' + coin.image + '" alt="' + coin.symbol + '" />' : '') +
      '<div><div class="coin-symbol">' + (coin.symbol || '') + '<span>/USD</span></div><div class="coin-name">' + (coin.name || '') + '</div></div></div>' +
      '<div class="coin-price">' + formatUsd(price) + '</div>' +
      '<div class="coin-change ' + badgeClass + '">' + formatChange(change) + '</div></div>';
  }).join('');
}

function renderSimpleAssetList(containerId, items, pairLabel = '') {
  const container = document.getElementById(containerId);
  if (!container) return;

  if (!Array.isArray(items) || items.length === 0) {
    container.innerHTML = '<div class="market-empty">No live data available right now.</div>';
    return;
  }

  container.innerHTML = items.map((item) => {
    const change = Number(item.change24h ?? item.change ?? 0);
    const badgeClass = change >= 0 ? 'badge-up' : 'badge-down';

    return '<div class="market-row">' +
      '<div class="coin-info"><div><div class="coin-symbol">' + (item.symbol || '') + (pairLabel ? '<span>' + pairLabel + '</span>' : '') + '</div><div class="coin-name">' + (item.name || '') + '</div></div></div>' +
      '<div class="coin-price">' + formatUsd(item.price) + '</div>' +
      '<div class="coin-change ' + badgeClass + '">' + formatChange(change) + '</div></div>';
  }).join('');
}

async function fetchCryptoPrices() {
  const res = await fetch('/api/market/prices', { cache: 'no-store' });
  const json = await res.json();
  const list = Array.isArray(json) ? json : Array.isArray(json?.data) ? json.data : Array.isArray(json?.prices) ? json.prices : [];
  if (!res.ok || json?.success === false || list.length === 0) {
    throw new Error(json?.error || json?.message || ('HTTP ' + res.status));
  }
  renderCryptoList(list);
  return Boolean(json?.stale);
}

async function fetchStocksAndCommodities() {
  const res = await fetch('/api/market/stocks-commodities', { cache: 'no-store' });
  const json = await res.json();
  if (!res.ok || json?.success === false) {
    throw new Error(json?.error || json?.message || ('HTTP ' + res.status));
  }
  const commoditySymbols = new Set(['GLD', 'SLV', 'USO', 'UNG', 'CPER', 'GOLD', 'SILVER', 'OIL']);
  const allItems = Array.isArray(json?.data) ? json.data : [];
  const stocks = Array.isArray(json?.stocks) ? json.stocks : allItems.filter((item) => !commoditySymbols.has(String(item.symbol || '').toUpperCase()));
  const commodities = Array.isArray(json?.commodities) ? json.commodities : allItems.filter((item) => commoditySymbols.has(String(item.symbol || '').toUpperCase()));
  renderSimpleAssetList('stocks-list', stocks, '/USD');
  renderSimpleAssetList('commodities-list', commodities, '/USD');
}

async function refreshAllMarkets() {
  const errors = [];
  let isStale = false;

  try {
    isStale = await fetchCryptoPrices();
  } catch (err) {
    console.error('[Crypto Fetch Error]:', err.message);
    errors.push('Crypto');
    renderCryptoList([]);
  }

  try {
    await fetchStocksAndCommodities();
  } catch (err) {
    console.error('[Stocks/Commodities Fetch Error]:', err.message);
    errors.push('Stocks & Commodities');
    renderSimpleAssetList('stocks-list', []);
    renderSimpleAssetList('commodities-list', []);
  }

  if (errors.length > 0) {
    renderStatusBanner('Live fetch failed for: ' + errors.join(', ') + '.', 'error');
  } else if (isStale) {
    renderStatusBanner('Showing cached market data while upstream refreshes.', 'warn');
  } else {
    renderStatusBanner('');
  }
}

document.addEventListener('DOMContentLoaded', () => {
  syncBottomNavActiveState();
  document.querySelectorAll('.market-tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      setActiveMarketTab(btn.dataset.tab);
      syncBottomNavActiveState();
    });
  });
  refreshAllMarkets();
  setInterval(refreshAllMarkets, MARKET_REFRESH_MS);
});
