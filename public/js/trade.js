// public/js/trade.js
let marketAssets = [];
let selectedSide = 'buy'; // 'buy' | 'sell'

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
  return `${sign}${num.toFixed(2)}%`;
}

function showTradeMessage(msg, type = 'info') {
  const box = document.getElementById('trade-feedback');
  if (!box) return;
  if (!msg) {
    box.textContent = '';
    box.className = 'trade-feedback';
    box.style.display = 'none';
    return;
  }
  box.textContent = msg;
  box.className = `trade-feedback feedback-${type}`;
  box.style.display = 'block';
}

function getSelectedAsset() {
  const select = document.getElementById('trade-pair');
  if (!select || !marketAssets.length) return null;
  return marketAssets.find((item) => item.id === select.value) || marketAssets[0];
}

function updateSelectedTicker() {
  const asset = getSelectedAsset();
  if (!asset) return;

  const priceEl = document.getElementById('pair-live-price');
  const changeEl = document.getElementById('pair-live-change');
  const spendLabel = document.getElementById('spend-label');
  const receiveLabel = document.getElementById('receive-label');

  if (priceEl) priceEl.textContent = formatUsd(asset.price);
  if (changeEl) {
    const chg = Number(asset.change24h ?? 0);
    changeEl.textContent = formatChange(chg);
    changeEl.className = `pair-change ${chg >= 0 ? 'badge-up' : 'badge-down'}`;
  }

  if (spendLabel && receiveLabel) {
    if (selectedSide === 'buy') {
      spendLabel.textContent = 'Pay Amount (USD)';
      receiveLabel.textContent = `Estimated Receive (${asset.symbol})`;
    } else {
      spendLabel.textContent = `Sell Amount (${asset.symbol})`;
      receiveLabel.textContent = 'Estimated Receive (USD)';
    }
  }

  recalculateEstimate();
}

function recalculateEstimate() {
  const asset = getSelectedAsset();
  const amountInput = document.getElementById('trade-amount');
  const estimateEl = document.getElementById('trade-estimate');
  if (!asset || !amountInput || !estimateEl) return;

  const amount = parseFloat(amountInput.value);
  const price = Number(asset.price);

  if (!Number.isFinite(amount) || amount <= 0 || !Number.isFinite(price) || price <= 0) {
    estimateEl.textContent = selectedSide === 'buy' ? `0.000000 ${asset.symbol}` : '$0.00';
    return;
  }

  if (selectedSide === 'buy') {
    const qty = amount / price;
    estimateEl.textContent = `${qty.toFixed(6)} ${asset.symbol}`;
  } else {
    const usdValue = amount * price;
    estimateEl.textContent = formatUsd(usdValue);
  }
}

function populatePairSelect(assets) {
  const select = document.getElementById('trade-pair');
  if (!select) return;

  const previousValue = select.value;
  select.innerHTML = assets
    .map(
      (coin) =>
        `<option value="${coin.id}">${coin.symbol}/USD — ${coin.name} (${formatUsd(coin.price)})</option>`
    )
    .join('');

  if (previousValue && assets.some((a) => a.id === previousValue)) {
    select.value = previousValue;
  }
}

async function loadTradeMarketPrices() {
  try {
    const res = await fetch('/api/market/prices');
    const json = await res.json();
    if (!res.ok || !json.success || !Array.isArray(json.data) || json.data.length === 0) {
      throw new Error(json.message || 'No live market prices available');
    }

    marketAssets = json.data;
    populatePairSelect(marketAssets);
    updateSelectedTicker();
    showTradeMessage('');
  } catch (err) {
    console.error('[Trade Market Load Error]:', err.message);
    showTradeMessage('Unable to load live prices from /api/market/prices.', 'error');
  }
}

function setTradeSide(side) {
  selectedSide = side === 'sell' ? 'sell' : 'buy';
  document.querySelectorAll('.side-tab-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.side === selectedSide);
  });

  const submitBtn = document.getElementById('trade-submit-btn');
  if (submitBtn) {
    submitBtn.textContent = selectedSide === 'buy' ? 'Place Buy Order' : 'Place Sell Order';
    submitBtn.className = `trade-submit-btn side-${selectedSide}`;
  }

  updateSelectedTicker();
}

function handleTradeSubmit(e) {
  e.preventDefault();
  const asset = getSelectedAsset();
  const amountInput = document.getElementById('trade-amount');
  const amount = parseFloat(amountInput?.value);

  if (!asset) {
    showTradeMessage('Please wait for market prices to load.', 'error');
    return;
  }
  if (!Number.isFinite(amount) || amount <= 0) {
    showTradeMessage('Enter a valid amount greater than 0.', 'error');
    return;
  }

  const estimateText = document.getElementById('trade-estimate')?.textContent || '';
  showTradeMessage(
    `${selectedSide.toUpperCase()} preview ready for ${asset.symbol}/USD at ${formatUsd(asset.price)} (Est. ${estimateText}).`,
    'success'
  );
}

function syncBottomNav() {
  const path = window.location.pathname.toLowerCase();
  document.querySelectorAll('.bottom-nav a').forEach((link) => {
    const href = (link.getAttribute('href') || '').toLowerCase();
    link.classList.toggle('active', path === href || (path === '/trade.html' && href === '/trade.html'));
  });
}

document.addEventListener('DOMContentLoaded', () => {
  syncBottomNav();

  document.querySelectorAll('.side-tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => setTradeSide(btn.dataset.side));
  });

  document.getElementById('trade-pair')?.addEventListener('change', updateSelectedTicker);
  document.getElementById('trade-amount')?.addEventListener('input', recalculateEstimate);
  document.getElementById('trade-form')?.addEventListener('submit', handleTradeSubmit);

  loadTradeMarketPrices();
  setInterval(loadTradeMarketPrices, 15000);
});