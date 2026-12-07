(() => {
  const HOLDINGS_STORAGE_KEY = 'mexc_onchain_holdings_v1';
  const REFRESH_MS = 15000;
  const previousPrices = {};

  let coinsList = [];
  let backendHoldings = {};
  let searchQuery = '';
  let hideBalances = false;

  function getStoredAccountId() {
    try {
      const raw = localStorage.getItem('mexc_current_user');
      if (!raw) return '';
      const parsed = JSON.parse(raw);
      return parsed && parsed.accountId ? String(parsed.accountId).trim() : '';
    } catch {
      return '';
    }
  }

  function formatUsd(value) {
    const num = Number(value);
    if (!Number.isFinite(num) || num <= 0) return '$0.00';
    if (num >= 1) {
      return '$' + num.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }
    return '$' + num.toFixed(6);
  }

  function formatQty(qty) {
    const num = Number(qty);
    if (!Number.isFinite(num) || num <= 0) return '0';
    return num.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 6 });
  }

  function formatChange(change) {
    const num = Number(change);
    if (!Number.isFinite(num)) return '0.00%';
    const sign = num >= 0 ? '+' : '';
    return sign + num.toFixed(2) + '%';
  }

  function showAssetsStatus(message, type = 'error') {
    const el = document.getElementById('assets-status');
    if (!el) return;
    if (!message) {
      el.textContent = '';
      el.className = 'hidden p-3 rounded-xl text-xs border';
      return;
    }
    const classes = {
      error: 'bg-red-500/10 text-red-400 border-red-500/30',
      warn: 'bg-amber-500/10 text-amber-300 border-amber-500/30',
      info: 'bg-emerald-500/10 text-emerald-400 border-emerald-500/30'
    };
    el.textContent = message;
    el.className = 'p-3 rounded-xl text-xs border ' + (classes[type] || classes.error);
  }

  function getActiveHoldingsMap() {
    const merged = {};
    for (const [k, v] of Object.entries(backendHoldings || {})) {
      const qty = Number(v);
      if (Number.isFinite(qty) && qty > 0) {
        merged[String(k).toLowerCase()] = qty;
      }
    }
    try {
      const raw = localStorage.getItem(HOLDINGS_STORAGE_KEY);
      if (raw) {
        const localObj = JSON.parse(raw);
        if (localObj && typeof localObj === 'object') {
          for (const [k, v] of Object.entries(localObj)) {
            const qty = Number(v);
            if (Number.isFinite(qty) && qty > 0) {
              merged[String(k).toLowerCase()] = qty;
            }
          }
        }
      }
    } catch {}
    return merged;
  }

  function getCoinHoldingQty(coin, holdings) {
    const idKey = String(coin.id || '').toLowerCase();
    const symKey = String(coin.symbol || '').toLowerCase();
    const rawQty = holdings[idKey] ?? holdings[symKey] ?? 0;
    const num = Number(rawQty);
    return Number.isFinite(num) && num > 0 ? num : 0;
  }

  function renderAssetsView() {
    const totalEl = document.getElementById('assets-total-balance');
    const listEl = document.getElementById('assets-holdings-list');
    if (!totalEl || !listEl) return;

    const holdings = getActiveHoldingsMap();
    let totalUsd = 0;
    for (const coin of coinsList) {
      const qty = getCoinHoldingQty(coin, holdings);
      if (qty > 0) {
        totalUsd += qty * Number(coin.price ?? 0);
      }
    }

    totalEl.textContent = hideBalances ? '******' : formatUsd(totalUsd);

    const q = searchQuery.trim().toLowerCase();
    const filtered = coinsList.filter((coin) => {
      if (!q) return true;
      return (
        (coin.symbol && coin.symbol.toLowerCase().includes(q)) ||
        (coin.name && coin.name.toLowerCase().includes(q))
      );
    });

    if (filtered.length === 0) {
      listEl.innerHTML = '<div class="p-4 text-xs text-gray-400 text-center bg-[#181A20]/50 border border-[#2B313A] rounded-2xl">' + (q ? 'No matching cryptocurrencies found.' : 'No live market tokens available.') + '</div>';
      return;
    }

    listEl.innerHTML = filtered.map((coin) => {
      const key = coin.id || coin.symbol;
      const price = Number(coin.price ?? 0);
      const prev = previousPrices[key];
      let flashClass = '';
      if (prev !== undefined && price > prev) flashClass = 'flash-up';
      if (prev !== undefined && price < prev) flashClass = 'flash-down';
      previousPrices[key] = price;

      const qty = getCoinHoldingQty(coin, holdings);
      const ownedUsd = qty * price;
      const change = Number(coin.change24h ?? 0);
      const changeColor = change >= 0 ? 'text-emerald-500' : 'text-red-500';
      const ownedText = hideBalances ? 'Owned: ****** (' + coin.symbol + ')' : 'Owned: ' + formatQty(qty) + ' ' + coin.symbol + ' (' + formatUsd(ownedUsd) + ')';

      return '<a href="/trade?pair=' + encodeURIComponent(coin.id) + '" class="flex items-center justify-between py-2.5 px-3 rounded-2xl bg-[#181A20]/60 hover:bg-[#181A20] border border-[#2B313A]/70 transition ' + flashClass + '">' +
        '<div class="flex items-center space-x-3">' +
        (coin.image ? '<img src="' + coin.image + '" alt="' + coin.symbol + '" class="w-9 h-9 rounded-full bg-[#0B0E11] object-cover" />' : '<div class="w-9 h-9 rounded-full bg-[#0B0E11] border border-[#2B313A] flex items-center justify-center text-xs font-bold text-emerald-400">' + coin.symbol + '</div>') +
        '<div><div class="flex items-center space-x-1.5"><span class="text-sm font-bold text-white">' + coin.symbol + '</span><span class="text-[11px] text-gray-400">' + coin.name + '</span></div><p class="text-[11px] font-medium ' + (qty > 0 ? 'text-emerald-400' : 'text-gray-400') + '">' + ownedText + '</p></div></div>' +
        '<div class="text-right"><div class="text-sm font-semibold text-white">' + formatUsd(price) + '</div><div class="text-[11px] font-medium ' + changeColor + '">' + formatChange(change) + '</div></div></a>';
    }).join('');
  }

  async function loadAccountHoldings() {
    try {
      const acctId = getStoredAccountId();
      const url = acctId ? '/api/account/assets?accountId=' + encodeURIComponent(acctId) : '/api/account/assets';
      const res = await fetch(url, { cache: 'no-store', credentials: 'include' });
      if (!res.ok) {
        backendHoldings = {};
        return;
      }
      const json = await res.json();
      backendHoldings = json && typeof json.holdings === 'object' && json.holdings !== null ? json.holdings : {};
    } catch {
      backendHoldings = {};
    }
  }

  async function loadMarketTokens() {
    try {
      const res = await fetch('/api/market/prices', { cache: 'no-store' });
      const text = await res.text();
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        throw new Error('Invalid JSON (HTTP ' + res.status + ')');
      }

      const rawList = Array.isArray(json) ? json : Array.isArray(json?.data) ? json.data : Array.isArray(json?.prices) ? json.prices : [];
      if (!res.ok || json?.success === false || rawList.length === 0) {
        throw new Error(json?.error || json?.message || ('HTTP ' + res.status));
      }

      coinsList = rawList
        .map((coin, index) => {
          const symbol = String(coin?.symbol || '').toUpperCase();
          const price = Number(coin?.price ?? coin?.current_price ?? 0);
          const change24h = Number(coin?.change24h ?? coin?.price_change_percentage_24h ?? 0);
          return {
            rank: Number(coin?.rank ?? coin?.market_cap_rank) || index + 1,
            id: String(coin?.id || symbol.toLowerCase()),
            symbol,
            name: coin?.name || symbol,
            image: coin?.image || '',
            price: Number.isFinite(price) ? price : 0,
            change24h: Number.isFinite(change24h) ? change24h : 0
          };
        })
        .filter((coin) => coin.symbol && coin.price > 0)
        .sort((a, b) => a.rank - b.rank);

      showAssetsStatus('', 'info');
    } catch (err) {
      coinsList = [];
      showAssetsStatus('Unable to fetch live market tokens: ' + err.message, 'error');
    }
  }

  async function refreshAssetsPage() {
    await Promise.all([loadAccountHoldings(), loadMarketTokens()]);
    renderAssetsView();
  }

  document.addEventListener('DOMContentLoaded', () => {
    document.getElementById('toggle-assets-balance-btn')?.addEventListener('click', () => {
      hideBalances = !hideBalances;
      const icon = document.getElementById('assets-eye-icon');
      if (icon) {
        icon.className = hideBalances ? 'fa-regular fa-eye-slash text-xs' : 'fa-regular fa-eye text-xs';
      }
      renderAssetsView();
    });

    document.getElementById('assets-search-input')?.addEventListener('input', (e) => {
      searchQuery = e.target.value || '';
      renderAssetsView();
    });

    window.addEventListener('storage', (e) => {
      if (e.key === HOLDINGS_STORAGE_KEY) {
        renderAssetsView();
      }
    });

    refreshAssetsPage();
    setInterval(refreshAssetsPage, REFRESH_MS);
  });
})();
