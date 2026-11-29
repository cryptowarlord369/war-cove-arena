/* War Cove Arena — board logic.
 *
 * Pure P&L math (exported for tests) + browser rendering.
 * The math mirrors the engine exactly (wcengine.py):
 *   segment P&L = ±(P − ref)/ref × lev × 10,000   (+ long, − short)
 *   total uPnL  = carried_pnl + segment P&L
 *   books book in integer sats, rounded half away from zero (R7).
 */
(function (global) {
  'use strict';

  var MARGIN = 10000;

  function roundHalfUp(x) {
    // Half away from zero, matching Python Decimal ROUND_HALF_UP.
    var r = Math.sign(x) * Math.round(Math.abs(x));
    return r === 0 ? 0 : r; // normalize -0
  }

  function segmentPnl(side, refPrice, lev, price) {
    if (side === 'long') return (price - refPrice) / refPrice * lev * MARGIN;
    return (refPrice - price) / refPrice * lev * MARGIN;
  }

  // Unrounded total uPnL of a position at a live price.
  function computeUpnlFloat(pos, price) {
    return pos.carried_pnl + segmentPnl(pos.side, pos.ref_price, pos.lev, price);
  }

  // Displayed (integer-sat) uPnL, the way the engine prints it.
  function computeUpnl(pos, price) {
    return roundHalfUp(computeUpnlFloat(pos, price));
  }

  // A book's live displayed balance: published balance (100k + realized)
  // plus the live uPnL of every open position.
  function bookEquity(account, positions, prices) {
    var total = account.balance;
    (positions || []).forEach(function (pos) {
      var p = prices ? prices[pos.coin] : undefined;
      if (typeof p === 'number' && isFinite(p)) total += computeUpnl(pos, p);
    });
    return total;
  }

  var api = {
    MARGIN: MARGIN,
    roundHalfUp: roundHalfUp,
    segmentPnl: segmentPnl,
    computeUpnlFloat: computeUpnlFloat,
    computeUpnl: computeUpnl,
    bookEquity: bookEquity
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
    return; // node (tests): no DOM work
  }
  global.WCBoard = api;

  /* ------------------------------------------------------------ browser */

  var COIN_SYMBOLS = { LTC: 'LTCUSDT', BTC: 'BTCUSDT', ETH: 'ETHUSDT', BNB: 'BNBUSDT', SOL: 'SOLUSDT' };
  var state = null;          // last published state.json
  var livePrices = null;     // {COIN: price} from Binance, null until first success
  var priceError = false;    // last live fetch failed

  function $(id) { return document.getElementById(id); }

  function fmtSats(n) {
    var sign = n < 0 ? '−' : (n > 0 ? '+' : '');
    return sign + Math.abs(n).toLocaleString('en-US');
  }
  function fmtPlain(n) { return Number(n).toLocaleString('en-US'); }
  function fmtPrice(p) {
    if (p == null || !isFinite(p)) return '—';
    return p >= 1000 ? p.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
                     : String(Math.round(p * 100) / 100);
  }
  function fmtTime(ts) {
    if (!ts) return '—';
    return new Date(ts * 1000).toLocaleString('en-US', { hour12: false });
  }
  function fmtAge(ts) {
    if (!ts) return '';
    var s = Math.max(0, Math.round(Date.now() / 1000 - ts));
    if (s < 60) return s + 's ago';
    if (s < 3600) return Math.floor(s / 60) + 'm ' + (s % 60) + 's ago';
    return Math.floor(s / 3600) + 'h ' + Math.floor((s % 3600) / 60) + 'm ago';
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function pnlClass(n) { return n > 0 ? 'pos' : (n < 0 ? 'neg' : 'flat'); }

  // Effective price for a coin: live Binance price if we have one, else the
  // price snapshot carried in the published state.
  function effPrice(coin) {
    if (livePrices && typeof livePrices[coin] === 'number') return livePrices[coin];
    if (state && state.prices && typeof state.prices[coin] === 'number') return state.prices[coin];
    return null;
  }
  function effPrices() {
    var out = {};
    Object.keys(COIN_SYMBOLS).forEach(function (c) {
      var p = effPrice(c);
      if (p != null) out[c] = p;
    });
    return out;
  }

  function render() {
    if (!state) return;
    var prices = effPrices();

    // header / staleness
    $('asof').textContent = 'State as of ' + fmtTime(state.engine_ts) + ' (' + fmtAge(state.engine_ts) + ')';
    $('feednote').textContent = priceError
      ? 'Live prices unavailable — showing last published values.'
      : (livePrices ? 'Prices ticking live from Binance.' : 'Loading live prices…');
    $('feednote').className = priceError ? 'note warn' : 'note';

    // ticker strip
    $('ticker').innerHTML = (state.coins || Object.keys(COIN_SYMBOLS)).map(function (c) {
      var stalled = state.stalled_by_coin && state.stalled_by_coin[c];
      return '<span class="tick"><b>' + c + '</b> $' + fmtPrice(effPrice(c)) +
        (stalled ? ' <em class="stall">stalled</em>' : '') + '</span>';
    }).join('');

    // leaderboard (balance ticks live: balance + live uPnL)
    var byUser = {};
    (state.players || []).forEach(function (pl) { byUser[pl.user] = pl; });
    var rows = (state.leaderboard || []).map(function (e, i) {
      var pl = byUser[e.user];
      var eq = pl ? bookEquity(pl.account, pl.positions, prices) : e.balance;
      var streak = e.streak > 0 ? '+' + e.streak : String(e.streak);
      return '<tr>' +
        '<td class="rank r' + (i + 1) + '">' + (i + 1) + '</td>' +
        '<td class="name">' + esc(e.display) + '</td>' +
        '<td class="num strong">' + fmtPlain(eq) + '</td>' +
        '<td class="num ' + pnlClass(e.realized) + '">' + fmtSats(e.realized) + '</td>' +
        '<td class="num">' + e.wins + '–' + e.losses + '</td>' +
        '<td class="num">' + e.liqs + '</td>' +
        '<td class="num">' + e.busts + '</td>' +
        '<td class="num ' + pnlClass(e.streak) + '">' + streak + '</td>' +
        '<td class="num dim">' + e.trades + '</td></tr>';
    }).join('');
    $('leaderboard').innerHTML = rows || '<tr><td colspan="9" class="dim">No books yet.</td></tr>';

    // armies
    if (state.armies) {
      $('armies').innerHTML =
        '<span class="army green">▲ Green (longs): realized ' + fmtSats(state.armies.green.realized) +
        ' · open ' + state.armies.green.open + ' · uPnL <span class="' + pnlClass(state.armies.green.unrealized) + '">' +
        fmtSats(state.armies.green.unrealized) + '</span></span>' +
        '<span class="army red">▼ Red (shorts): realized ' + fmtSats(state.armies.red.realized) +
        ' · open ' + state.armies.red.open + ' · uPnL <span class="' + pnlClass(state.armies.red.unrealized) + '">' +
        fmtSats(state.armies.red.unrealized) + '</span></span>';
    }

    if (state.biggest_win) {
      var bw = state.biggest_win;
      $('biggest').innerHTML = 'Biggest win: <b>' + esc(bw.display) + '</b> ' + esc(bw.coin) + ' ' +
        esc(bw.side) + (bw.lev ? ' ' + bw.lev + 'x' : '') + ' → <span class="pos">' + fmtSats(bw.pnl) + ' sats</span>';
    }

    // per-book cards
    $('books').innerHTML = (state.players || []).map(function (pl) {
      var a = pl.account;
      var eq = bookEquity(a, pl.positions, prices);
      var posRows = (pl.positions || []).map(function (pos) {
        var p = effPrice(pos.coin);
        var u = (p != null) ? computeUpnl(pos, p) : pos.upnl;
        var pct = (u / 100).toFixed(1);
        return '<tr>' +
          '<td><b>' + esc(pos.coin) + '</b></td>' +
          '<td><span class="side ' + pos.side + '">' + pos.side.toUpperCase() + '</span></td>' +
          '<td class="num">' + pos.lev + 'x</td>' +
          '<td class="num">$' + fmtPrice(pos.entry) + '</td>' +
          '<td class="num dim">$' + fmtPrice(pos.ref_price) + '</td>' +
          '<td class="num ' + pnlClass(pos.carried_pnl) + '">' + fmtSats(pos.carried_pnl) + '</td>' +
          '<td class="num neg">$' + fmtPrice(pos.liq) + '</td>' +
          '<td class="num ' + pnlClass(u) + '"><b>' + fmtSats(u) + '</b> <span class="dim">(' + pct + '%)</span></td></tr>';
      }).join('');
      var results = (pl.recent_results || []).slice(-8).reverse().map(function (r) {
        var res = r.result || {};
        var pnl = (typeof res.pnl === 'number')
          ? ' <span class="' + pnlClass(res.pnl) + '">' + fmtSats(res.pnl) + '</span>' : '';
        return '<li><span class="dim">' + fmtTime(r.processed_ts) + '</span> ' +
          esc(r.command || (r.intent && r.intent.action) || '') +
          ' <span class="dim">' + esc(res.status || '') + '</span>' + pnl + '</li>';
      }).join('');
      return '<section class="card">' +
        '<h3>' + esc(pl.display) + '</h3>' +
        '<div class="acct">' +
          '<span>Balance <b>' + fmtPlain(eq) + '</b> <span class="dim">sats (live)</span></span>' +
          '<span>Realized <span class="' + pnlClass(a.realized) + '">' + fmtSats(a.realized) + '</span></span>' +
          '<span>' + a.wins + 'W–' + a.losses + 'L</span>' +
          '<span>Liqs ' + a.liqs + '</span><span>Busts ' + a.busts + '</span>' +
          '<span>Trades ' + a.trades + '</span></div>' +
        (posRows
          ? '<table class="pos"><thead><tr><th>Coin</th><th>Side</th><th>Lev</th><th>Entry</th><th>Ref</th><th>Carried</th><th>Liq</th><th>uPnL</th></tr></thead><tbody>' + posRows + '</tbody></table>'
          : '<p class="dim">No open positions.</p>') +
        (results ? '<h4>Recent results</h4><ul class="results">' + results + '</ul>' : '') +
        '</section>';
    }).join('');

    // desk calls (Dani + Lexa, from state.desk_calls)
    function callLine(c) {
      var what;
      if (c.kind === 'temp_top') what = 'temp TOP @ ' + fmtPrice(c.level);
      else if (c.kind === 'temp_bottom') what = 'temp BOTTOM @ ' + fmtPrice(c.level);
      else if (c.kind === 'exit_call') what = 'EXIT CALL';
      else if (c.kind === 'spread') what = 'spread — ' + esc(c.detail || '');
      else what = esc(c.kind || 'call');
      var det = (c.kind === 'temp_top' || c.kind === 'temp_bottom')
        ? ' · live ' + fmtPrice(c.live) : '';
      return '<li><span class="dim">' + esc(c.ts_mst || '') + '</span> <b>' +
        esc(c.coin) + ' ' + esc(c.frame) + '</b> ' + what + ' — ' +
        esc(c.state || '') + det + '</li>';
    }
    var dc = state.desk_calls || {};
    $('calls-dani').innerHTML = (dc.dani || []).slice(0, 15).map(callLine).join('') || '<li class="dim">No calls yet.</li>';
    $('calls-lexa').innerHTML = (dc.lexa || []).slice(0, 15).map(callLine).join('') || '<li class="dim">No calls yet.</li>';

    // global events feed
    $('events').innerHTML = (state.events || []).slice(0, 30).map(function (ev) {
      var pnl = (typeof ev.pnl === 'number')
        ? ' <span class="' + pnlClass(ev.pnl) + '">' + fmtSats(ev.pnl) + '</span>' : '';
      return '<li><span class="dim">' + fmtTime(ev.ts) + '</span> ' + esc(ev.text) + pnl + '</li>';
    }).join('') || '<li class="dim">No events yet.</li>';
  }

  function loadState() {
    fetch('state.json?t=' + Date.now(), { cache: 'no-store' })
      .then(function (r) { if (!r.ok) throw new Error('state ' + r.status); return r.json(); })
      .then(function (s) { state = s; render(); })
      .catch(function () { $('asof').textContent = 'State unavailable — retrying…'; });
  }

  function tickPrices() {
    var symbols = Object.keys(COIN_SYMBOLS).map(function (c) { return COIN_SYMBOLS[c]; });
    var url = 'https://data-api.binance.vision/api/v3/ticker/price?symbols=' +
      encodeURIComponent(JSON.stringify(symbols));
    fetch(url)
      .then(function (r) { if (!r.ok) throw new Error('binance ' + r.status); return r.json(); })
      .then(function (rows) {
        var map = {};
        rows.forEach(function (row) {
          Object.keys(COIN_SYMBOLS).forEach(function (c) {
            if (COIN_SYMBOLS[c] === row.symbol) map[c] = parseFloat(row.price);
          });
        });
        if (Object.keys(map).length) { livePrices = map; priceError = false; render(); }
      })
      .catch(function () { priceError = true; render(); });
  }

  loadState();
  tickPrices();
  setInterval(tickPrices, 5000);       // live P&L ticking (Addition 1)
  setInterval(loadState, 60000);       // pick up new publishes
  setInterval(render, 1000);           // keep the "state as of … ago" honest
})(typeof window !== 'undefined' ? window : this);
