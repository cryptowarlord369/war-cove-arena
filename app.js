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
  var selectedUser = null;   // tap-a-soldier selection (section 7)
  var lastRadar = '';        // field radar content guard (section 5)
  var livePrices = null;     // {COIN: price} from Binance, null until first success
  var priceError = false;    // last live fetch failed
  var live24 = null;         // {COIN: {chg, high, low}} 24h stats from Binance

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
    // Rank by the same live equity the table displays (owner rule 2026-11-28:
    // the top leader holds the most sats, as shown — never order vs numbers drift).
    var entries = (state.leaderboard || []).map(function (e) {
      var pl = byUser[e.user];
      var eq = pl ? bookEquity(pl.account, pl.positions, prices) : e.balance;
      return { e: e, eq: eq };
    });
    entries.sort(function (a, b) {
      return (b.eq - a.eq) || (b.e.realized - a.e.realized) ||
        String(a.e.display).localeCompare(String(b.e.display));
    });
    var rankOf = {};
    entries.forEach(function (en, i) { rankOf[en.e.user] = i + 1; });
    var rows = entries.map(function (en, i) {
      var e = en.e;
      var eq = en.eq;
      var streak = e.streak > 0 ? '+' + e.streak : String(e.streak);
      var pl2 = byUser[e.user];
      var fp = pl2 && pl2.positions && pl2.positions[0];
      var status = fp ? (esc(fp.coin) + ' ' + fp.side.toUpperCase() + ' ' + fp.lev + 'x @ $' + fmtPrice(fp.entry)) : 'on the books';
      return '<tr data-user="' + esc(e.user) + '"' + (selectedUser === e.user ? ' class="selected"' : '') + '>' +
        '<td class="rank r' + (i + 1) + '">' + (i + 1) + '</td>' +
        '<td class="name">' + esc(e.display) + '<span class="lb-status">' + status + '</span></td>' +
        '<td class="num strong">' + fmtPlain(eq) + '</td>' +
        '<td class="num ' + pnlClass(e.realized) + '">' + fmtSats(e.realized) + '</td>' +
        '<td class="num">' + e.wins + '–' + e.losses + '</td>' +
        '<td class="num">' + e.liqs + '</td>' +
        '<td class="num">' + e.busts + '</td>' +
        '<td class="num ' + pnlClass(e.streak) + '">' + streak + '</td>' +
        '<td class="num dim">' + e.trades + '</td></tr>';
    }).join('');
    $('leaderboard').innerHTML = rows || '<tr><td colspan="9" class="dim">No books yet.</td></tr>';

    // the podium — top of the books (Longshot-style, owner request 2026-11-28)
    var tiers = [
      { cls: 'diamond', label: '💎 #1 DIAMOND' },
      { cls: 'gold', label: '🥇 #2 · 24-KARAT GOLD' },
      { cls: 'platinum', label: '🤍 #3 PLATINUM' }
    ];
    $('podium').innerHTML = entries.slice(0, 3).map(function (en, i) {
      var e = en.e;
      return '<div class="podium-card ' + tiers[i].cls + (selectedUser === e.user ? ' selected' : '') + '" data-user="' + esc(e.user) + '"><small>' + tiers[i].label + '</small>' +
        '<b>' + esc(e.display) + '</b><span>' + fmtPlain(en.eq) + ' sats · ' + e.wins + 'W–' + e.losses + 'L</span></div>';
    }).join('');

    // tap-a-soldier panel (section 7, 2026-11-29 — Longshot mirror):
    // the tapped book, live — defaults to the #1 book.
    if (!selectedUser || !byUser[selectedUser]) {
      selectedUser = entries.length ? entries[0].e.user : null;
    }
    if (selectedUser && byUser[selectedUser]) {
      var spl = byUser[selectedUser];
      var sEq = bookEquity(spl.account, spl.positions, prices);
      var sLong = 0, sShort = 0, sPnl = 0;
      (spl.positions || []).forEach(function (pos) {
        var p = effPrice(pos.coin);
        var u = (p != null) ? computeUpnl(pos, p) : pos.upnl;
        sPnl += u;
        if (pos.side === 'long') sLong++; else sShort++;
      });
      var sfp = spl.positions && spl.positions[0];
      $('playerName').textContent = spl.display;
      $('playerNote').textContent = sfp
        ? sfp.coin + ' ' + sfp.side.toUpperCase() + ' ' + sfp.lev + 'x @ $' + fmtPrice(sfp.entry) +
          (spl.positions.length > 1 ? ' · +' + (spl.positions.length - 1) + ' more open' : '')
        : 'No open positions — standing by';
      $('playerBal').textContent = fmtPlain(sEq) + ' sats';
      $('playerArmy').textContent = (sLong && sShort) ? '⚔ Mixed — long & short'
        : sLong ? '🟢 Green — riding long' : sShort ? '🔴 Red — riding short' : '— No open position';
      var pnlEl = $('playerPnl');
      var hasPos = !!(spl.positions && spl.positions.length);
      pnlEl.textContent = hasPos ? fmtSats(sPnl) + ' sats' : '—';
      pnlEl.className = hasPos ? pnlClass(sPnl) : '';
      $('playerRank').textContent = '#' + (rankOf[selectedUser] || '—');
    }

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

    // biggest winner — top 3 (section 6, 2026-11-29 — Longshot mirror):
    // banner for #1, silver/bronze places for #2/#3, all from the
    // publisher's biggest_wins (fallback: the single biggest_win).
    var winsList = (state.biggest_wins && state.biggest_wins.length) ? state.biggest_wins
      : (state.biggest_win ? [state.biggest_win] : []);
    var bwEl = $('bigWin');
    if (winsList.length) {
      var bw = winsList[0];
      bwEl.hidden = false;
      $('bigWinWho').textContent = bw.display || '—';
      $('bigWinTrade').textContent = (bw.side === 'long' ? 'LONG' : 'SHORT') + ' ' + bw.coin +
        (bw.lev ? ' ' + bw.lev + 'x' : '') + ' · $' + fmtPrice(bw.entry) + ' → $' + fmtPrice(bw.exit);
      $('bigWinPnl').textContent = '+' + fmtPlain(bw.pnl) + ' sats';
      var places = [['silver', '🥈 2ND PLACE'], ['bronze', '🥉 3RD PLACE']];
      $('bigWinPodium').innerHTML = winsList.slice(1, 3).map(function (w, i) {
        return '<div class="bw-place ' + places[i][0] + '"><span class="bw-rank">' + places[i][1] + '</span>' +
          '<b>' + esc(w.display || '—') + '</b>' +
          '<span class="bw-trade">' + (w.side === 'long' ? 'LONG' : 'SHORT') + ' ' + esc(w.coin) +
          (w.lev ? ' ' + w.lev + 'x' : '') + ' · $' + fmtPrice(w.entry) + ' → $' + fmtPrice(w.exit) + '</span>' +
          '<span class="bw-pnl2">+' + fmtPlain(w.pnl) + ' sats</span></div>';
      }).join('');
      $('bigWinPodium').style.display = winsList.length > 1 ? '' : 'none';
    } else { bwEl.hidden = true; }

    // coin cards (section 3, 2026-11-29): one card per desk coin — live
    // price, 24h change/range from Binance, and the desk's live position on
    // that coin aggregated across every book (count, L/S split, net sats).
    $('coingrid').innerHTML = (state.coins || Object.keys(COIN_SYMBOLS)).map(function (c) {
      var p = effPrice(c);
      var s24 = live24 && live24[c];
      var chg = s24
        ? '<span class="cc-chg ' + pnlClass(s24.chg) + '">' + (s24.chg > 0 ? '+' : '') + s24.chg.toFixed(2) + '% 24h</span>'
        : '<span class="cc-chg flat">24h —</span>';
      var range = s24
        ? '24h H $' + fmtPrice(s24.high) + ' · L $' + fmtPrice(s24.low)
        : '24h range —';
      var n = 0, nL = 0, nS = 0, net = 0;
      (state.players || []).forEach(function (pl) {
        (pl.positions || []).forEach(function (pos) {
          if (pos.coin !== c) return;
          var pp = effPrice(pos.coin);
          var u = (pp != null) ? computeUpnl(pos, pp) : pos.upnl;
          n++; if (pos.side === 'long') nL++; else nS++;
          net += u;
        });
      });
      var desk = n
        ? '<b>' + n + ' open</b> · ' + nL + 'L / ' + nS + 'S · net <span class="cc-net ' + pnlClass(net) + '">' + fmtSats(net) + ' sats</span>'
        : '<span class="dim">Flat — no soldiers on this coin</span>';
      return '<div class="coincard">' +
        '<div class="cc-head"><span class="cc-name">' + esc(c) + (c === 'LTC' ? ' <span class="star">★</span>' : '') + '</span>' + chg + '</div>' +
        '<div class="cc-price">$' + fmtPrice(p) + '</div>' +
        '<div class="cc-range">' + range + '</div>' +
        '<div class="cc-desk">' + desk + '</div></div>';
    }).join('');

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
        '<h3>' + (rankOf[pl.user] === 1 ? '💎 ' : rankOf[pl.user] === 2 ? '🥇 ' : rankOf[pl.user] === 3 ? '🤍 ' : '') + esc(pl.display) + '</h3>' +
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

    // the armies — soldiers on the field (owner request 2026-11-28):
    // green = open longs, red = open shorts, counted live off the same books
    var gN = 0, rN = 0, gS = 0, rS = 0;
    (state.players || []).forEach(function (pl) {
      (pl.positions || []).forEach(function (pos) {
        var p = effPrice(pos.coin);
        var u = (p != null) ? computeUpnl(pos, p) : pos.upnl;
        var tot = u;
        if (pos.side === 'long') { gN++; gS += tot; } else { rN++; rS += tot; }
      });
    });
    // Longshot-style army stats: "N soldiers in" + "sats riding · settled"
    // (every Arena position rides a 10,000-sat base — the same base his board uses)
    $('army-green').textContent = gN + ' soldiers in';
    $('army-red').textContent = rN + ' soldiers in';
    $('army-total').textContent = gN + rN;
    var aG = (state.armies && state.armies.green) || {}, aR = (state.armies && state.armies.red) || {};
    $('army-green-sats').textContent = fmtPlain(gN * 10000) + ' sats riding · settled ' + fmtSats(aG.realized || 0);
    $('army-red-sats').textContent = fmtPlain(rN * 10000) + ' sats riding · settled ' + fmtSats(aR.realized || 0);
    var gp = (gN + rN) > 0 ? Math.round(gN / (gN + rN) * 100) : 50;
    $('army-pct').textContent = 'Green ' + gp + '% · Red ' + (100 - gp) + '%';
    $('army-bar-green').style.width = gp + '%';

    // open positions — Longshot-style cards (owner request 2026-11-28):
    // trader + ★ on LTC, SIDE LEVx pill, labelled Entry / Now / Liq / uPnL.
    // uPnL shows the trade's TOTAL sats (carried + segment) — our books carry
    // pushed P&L his board folds in; carried is noted on the sub-line.
    var op = [], net = 0, nOpen = 0;
    (state.players || []).forEach(function (pl) {
      (pl.positions || []).forEach(function (pos) {
        var p = effPrice(pos.coin);
        var u = (p != null) ? computeUpnl(pos, p) : pos.upnl;
        var tot = u;
        net += tot; nOpen++;
        var pct = tot / 100;
        op.push('<div class="pos-row">' +
          '<span class="pos-who"><b>' + esc(pl.display) + (pos.coin === 'LTC' ? ' <span class="star">★</span>' : '') + '</b>' +
          '<small>' + esc(pos.coin) + ' ' + pos.side.toUpperCase() + ((pos.carried_pnl || 0) !== 0 ? ' · carried ' + fmtSats(pos.carried_pnl) : '') + '</small></span>' +
          '<span class="side ' + pos.side + '">' + pos.side.toUpperCase() + ' ' + pos.lev + 'x</span>' +
          '<span class="pos-num"><label>Entry</label><b>$' + fmtPrice(pos.entry) + '</b></span>' +
          '<span class="pos-num"><label>Now</label><b>' + (p != null ? '$' + fmtPrice(p) : '—') + '</b></span>' +
          '<span class="pos-num"><label>Liq</label><b class="neg">$' + fmtPrice(pos.liq) + '</b></span>' +
          '<span class="pos-num"><label>uPnL</label><b class="' + pnlClass(tot) + '">' + fmtSats(tot) + ' sats (' + (pct > 0 ? '+' : '') + pct.toFixed(1) + '%)</b></span></div>');
      });
    });
    $('openpos').innerHTML = op.join('') || '<div class="dim" style="padding:6px 2px">No open positions — the field is empty.</div>';
    $('pos-summary').textContent = nOpen + ' open • Net P&L calculated live';
    var npEl = $('pos-net');
    npEl.textContent = fmtSats(net) + ' sats';
    npEl.className = pnlClass(net);

    // thesis groups — the combined exposure line (Entangled War Cove
    // Piece 1, 2026-12-27): one line per group from state.thesis_groups
    // (desk-exposure.json via the publisher). Read-only display.
    var th = [];
    (state.thesis_groups || []).forEach(function (g) {
      var books = (g.legs || []).map(function (l) {
        return l.owner ? '<span class="king">👑 ' + esc(l.display) + '</span>' : esc(l.display);
      }).join(' · ');
      var w = g.worst_leg || {};
      th.push('<div class="thesis-line">🔗 <b>DESK ' + esc(g.coin) + ' ' + esc((g.side || '').toUpperCase()) + '</b>' +
        ' ×' + g.leg_count + ' leg' + (g.leg_count === 1 ? '' : 's') + ' · ' + books +
        ' · combined <b class="' + pnlClass(g.combined_upnl) + '">' + fmtSats(g.combined_upnl) + ' sats</b>' +
        ' · margin ' + fmtPlain(g.combined_margin_sats) +
        ' · worst leg ' + esc(w.display || '') + ' <span class="' + pnlClass(w.upnl || 0) + '">' +
        ((w.pct > 0 ? '+' : '') + Number(w.pct || 0).toFixed(1) + '%') + '</span></div>');
    });
    $('thesis').innerHTML = th.join('');

    // Longshot daily calls (2026-12-28) — DISPLAY + AWARENESS ONLY:
    // Longshot's daily predicted top/bottom for LTC + BTC, pulled once a
    // day by the longshot_daily collector into state.longshot_daily.
    // Never a desk input. The call date is always labeled so a stale
    // pull can never masquerade as fresh; our own independent grades
    // (Binance actuals, NYC day) ride alongside his marks.
    (function () {
      var ld = state.longshot_daily || {};
      var el = $('longshot');
      if (!el) return;
      var lines = [];
      var coins = ['LTC', 'BTC'];
      var any = false;
      coins.forEach(function (coin) {
        var c = (ld.calls || {})[coin];
        if (!c) return;
        any = true;
        var his = coin === 'LTC'
          ? ('his marks: top ' + (c.his_top_mark || '—') + ' · bottom ' + (c.his_bottom_mark || '—'))
          : ('his mark: ' + (c.his_mark || '—'));
        lines.push('<div class="longshot-line">📡 <b>' + coin + '</b> · call for <b>' +
          esc(ld.banner_date_text || ld.call_date || '—') + '</b>' +
          ' · TOP <b>$' + fmtPrice(c.top) + '</b> · BOTTOM <b>$' + fmtPrice(c.bottom) + '</b>' +
          ' · ' + esc(his) + '</div>');
        var g = (ld.grades || {})[coin];
        if (g) {
          lines.push('<div class="longshot-line">↳ our grade · ' + esc(g.call_date) +
            ' · top <b>' + (g.top_hit ? 'HIT' : 'MISS') + '</b> · bottom <b>' +
            (g.bottom_hit ? 'HIT' : 'MISS') + '</b>' +
            ' · Binance actual ' + fmtPrice(g.actual_high) + ' / ' + fmtPrice(g.actual_low) + '</div>');
        }
      });
      if (!any) {
        el.innerHTML = '<div class="longshot-line">No daily call pulled yet.</div>';
        return;
      }
      lines.push('<div class="longshot-line" style="border-left-color:var(--line)">Awareness only — never a gate, trigger, direction or sizing input on this desk. As of the last daily pull' +
        (ld.pulled_at_utc ? ' · ' + esc(String(ld.pulled_at_utc).slice(0, 16).replace('T', ' ')) + ' UTC' : '') + '.</div>');
      el.innerHTML = lines.join('');
    })();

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

    // field radar ticker (section 5, 2026-11-29 — Longshot mirror):
    // prices, the latest battlefield events, the latest desk calls and the
    // biggest win run through the bottom bar. Rebuilt only when the content
    // actually changes, so the scroll never restarts on a price tick.
    var radarItems = [];
    (state.coins || Object.keys(COIN_SYMBOLS)).forEach(function (c) {
      var p = effPrice(c);
      if (p != null) radarItems.push('<b>' + c + '</b> $' + fmtPrice(p));
    });
    (state.events || []).slice(0, 8).forEach(function (ev) { radarItems.push(esc(ev.text)); });
    var dcR = state.desk_calls || {};
    (dcR.dani || []).slice(0, 3).forEach(function (c) {
      radarItems.push('🎯 DANI — ' + esc(c.coin) + ' ' + esc(c.frame) + ' ' +
        esc(String(c.kind || '').replace('_', ' ')) + ' ' + esc(c.state || ''));
    });
    (dcR.lexa || []).slice(0, 3).forEach(function (c) {
      radarItems.push('🎯 LEXA — ' + esc(c.coin) + ' ' + esc(c.frame) + ' ' +
        esc(String(c.kind || '').replace('_', ' ')) + ' ' + esc(c.state || ''));
    });
    if (winsList.length) {
      radarItems.push('🏆 BIGGEST WIN — ' + esc(winsList[0].display || '') + ' +' + fmtPlain(winsList[0].pnl) + ' sats');
    }
    var radarText = radarItems.join(' &nbsp;⚔&nbsp; ');
    if (radarText && radarText !== lastRadar) {
      lastRadar = radarText;
      var ri = $('radar-inner');
      ri.innerHTML = radarText;
      var plainLen = (ri.textContent || '').length;
      ri.style.animationDuration = Math.max(30, Math.round(plainLen * 0.16)) + 's';
    }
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

  function tick24() {
    var symbols = Object.keys(COIN_SYMBOLS).map(function (c) { return COIN_SYMBOLS[c]; });
    var url = 'https://data-api.binance.vision/api/v3/ticker/24hr?symbols=' +
      encodeURIComponent(JSON.stringify(symbols));
    fetch(url)
      .then(function (r) { if (!r.ok) throw new Error('binance ' + r.status); return r.json(); })
      .then(function (rows) {
        var map = {};
        rows.forEach(function (row) {
          Object.keys(COIN_SYMBOLS).forEach(function (c) {
            if (COIN_SYMBOLS[c] === row.symbol) {
              map[c] = { chg: parseFloat(row.priceChangePercent), high: parseFloat(row.highPrice), low: parseFloat(row.lowPrice) };
            }
          });
        });
        if (Object.keys(map).length) { live24 = map; render(); }
      })
      .catch(function () { /* keep last 24h stats; cards fall back to — */ });
  }

  // tap-a-soldier selection (section 7): delegated clicks survive the
  // per-second re-renders because they live on the containers, not the rows.
  function selectUser(u) { if (u && u !== selectedUser) { selectedUser = u; render(); } }
  $('leaderboard').addEventListener('click', function (ev) {
    var tr = ev.target.closest ? ev.target.closest('tr[data-user]') : null;
    if (tr) selectUser(tr.getAttribute('data-user'));
  });
  $('podium').addEventListener('click', function (ev) {
    var card = ev.target.closest ? ev.target.closest('[data-user]') : null;
    if (card) selectUser(card.getAttribute('data-user'));
  });

  loadState();
  tickPrices();
  tick24();
  setInterval(tickPrices, 5000);       // live P&L ticking (Addition 1)
  setInterval(tick24, 60000);          // 24h stats for the coin cards
  setInterval(loadState, 60000);       // pick up new publishes
  setInterval(render, 1000);           // keep the "state as of … ago" honest
})(typeof window !== 'undefined' ? window : this);


/* ===== Live Heikin Ashi chart (added 2026-11-28) =====
 * Binance klines in-browser, HA computed with the desk formula:
 *   HA close = (O+H+L+C)/4; HA open = prev (HA open+HA close)/2 (seed (O+C)/2);
 *   HA high = max(H, HA open, HA close); HA low = min(L, HA open, HA close).
 * Coins: the five desk coins. Frames: MONTH/WEEK/DAY/6H/4H/3M.
 */
(function(){
  if (typeof document === 'undefined') return; // node (math tests): no DOM work
  const COINS=[["LTC","LTCUSDT"],["BTC","BTCUSDT"],["ETH","ETHUSDT"],["BNB","BNBUSDT"],["SOL","SOLUSDT"]];
  const TFS=[["MONTH","1M"],["WEEK","1w"],["DAY","1d"],["6H","6h"],["4H","4h"],["1H","1h"],["3M","3m"]];
  let coin="LTCUSDT", coinName="LTC", tf="6h", tfName="6H";
  let candles=[], view={count:60, end:0}; // end = index of last visible candle
  const cv=document.getElementById('chart'); if(!cv) return;
  const ctx=cv.getContext('2d');
  const meta=document.getElementById('chart-meta');

  function toggles(elId, items, cur, fn){
    const el=document.getElementById(elId); el.innerHTML='';
    items.forEach(([label,val])=>{
      const b=document.createElement('button'); b.textContent=label;
      if(val===cur) b.className='on';
      b.onclick=()=>fn(label,val); el.appendChild(b);
    });
  }
  function drawToggles(){
    toggles('coin-tgl', COINS.map(([n,s])=>[n,s]), coin, (n,s)=>{coin=s;coinName=n;drawToggles();load();});
    toggles('tf-tgl', TFS, tf, (n,v)=>{tf=v;tfName=n;drawToggles();load();});
  }
  function toHA(raw){
    const out=[]; let po=null, pc=null;
    for(const k of raw){
      const o=+k[1], h=+k[2], l=+k[3], c=+k[4];
      const hc=(o+h+l+c)/4;
      const ho=(po===null)?(o+c)/2:(po+pc)/2;
      out.push({t:k[0], o:ho, c:hc, h:Math.max(h,ho,hc), l:Math.min(l,ho,hc), raw:{o,h,l,c}});
      po=ho; pc=hc;
    }
    return out;
  }
  async function load(){
    try{
      const r=await fetch(`https://data-api.binance.vision/api/v3/klines?symbol=${coin}&interval=${tf}&limit=500`);
      const raw=await r.json();
      candles=toHA(raw);
      view.end=candles.length-1;
      if(view.count>candles.length) view.count=candles.length;
      draw(); drawMeta();
    }catch(e){ if(meta) meta.textContent='chart feed unavailable — retrying'; }
    loadRace();
  }
  /* Win Race bar (section 4, 2026-11-29 — Longshot mirror): where live
   * price sits inside the selected coin's forming 6H candle range —
   * pct = (live − low)/(high − low) on the RAW 6H candle, bulls measure
   * the distance left to the high, bears to the low. */
  async function loadRace(){
    try{
      const r=await fetch(`https://data-api.binance.vision/api/v3/klines?symbol=${coin}&interval=6h&limit=2`);
      const raw=await r.json();
      const f=raw[raw.length-1]; if(!f) return;
      const hi=+f[2], lo=+f[3], px=+f[4];
      if(!(hi>lo) || !isFinite(px)) return;
      const pct=Math.max(0,Math.min(100,(px-lo)/(hi-lo)*100));
      const fp=v=>v.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
      document.getElementById('wr-label').textContent=`WIN RACE — ${coinName} 6H BATTLE RANGE`;
      document.getElementById('wr-pct').textContent=pct.toFixed(0)+'%';
      document.getElementById('wr-green').style.width=pct.toFixed(1)+'%';
      document.getElementById('wr-green-label').textContent=pct.toFixed(0)+'% — '+(pct>=50?'Pressing the high':'Building');
      document.getElementById('wr-red-label').textContent=(100-pct).toFixed(0)+'% — '+(pct<50?'Pressing the low':'Building');
      document.getElementById('wr-bulls').textContent=`Bulls $${fp(hi-px)} to the 6H high $${fp(hi)}`;
      document.getElementById('wr-bears').textContent=`Bears $${fp(px-lo)} to the low $${fp(lo)}`;
    }catch(e){ /* keep the last race read */ }
  }
  function drawMeta(){
    const k=candles[candles.length-1]; if(!k) return;
    const live=k.raw.c, spread=((live-k.c)/k.c*100);
    meta.innerHTML=`<span>${coinName} / USDT — <b>${tfName}</b> HA</span>`+
      `<span>HA Open <b>${k.o.toFixed(2)}</b></span><span>HA Close <b>${k.c.toFixed(2)}</b></span>`+
      `<span>HA High <b>${k.h.toFixed(2)}</b></span><span>HA Low <b>${k.l.toFixed(2)}</b></span>`+
      `<span>Live <b>${live.toFixed(2)}</b></span>`+
      `<span>Spread vs HA close <b class="${spread>=0?'pos':'neg'}">${spread>=0?'+':''}${spread.toFixed(2)}%</b></span>`;
  }
  function resize(){
    const dpr=window.devicePixelRatio||1, r=cv.getBoundingClientRect();
    cv.width=r.width*dpr; cv.height=r.height*dpr; ctx.setTransform(dpr,0,0,dpr,0,0); draw();
  }
  function draw(){
    const W=cv.getBoundingClientRect().width, H=cv.getBoundingClientRect().height;
    ctx.clearRect(0,0,W,H);
    ctx.fillStyle='#03182e'; ctx.fillRect(0,0,W,H);
    if(!candles.length){ ctx.fillStyle='#8fa9c4'; ctx.font='14px IBM Plex Mono'; ctx.fillText('loading candles…',18,30); return; }
    const end=Math.min(view.end, candles.length-1), start=Math.max(0, end-view.count+1);
    const vis=candles.slice(start,end+1);
    let hi=-Infinity, lo=Infinity;
    vis.forEach(k=>{hi=Math.max(hi,k.h); lo=Math.min(lo,k.l);});
    const pad=(hi-lo)*0.08||1; hi+=pad; lo-=pad;
    const axisW=64, cw=(W-axisW)/vis.length, bw=Math.max(2, cw*0.68);
    const Y=v=>H-((v-lo)/(hi-lo))*H;
    ctx.strokeStyle='rgba(13,58,102,.55)'; ctx.fillStyle='#8fa9c4'; ctx.font='11px IBM Plex Mono'; ctx.lineWidth=1;
    for(let i=0;i<=4;i++){ const v=lo+(hi-lo)*i/4, y=Y(v);
      ctx.beginPath(); ctx.moveTo(0,y); ctx.lineTo(W-axisW,y); ctx.stroke();
      ctx.fillText(v.toFixed(v>=100?0:2), W-axisW+6, y+4); }
    vis.forEach((k,i)=>{
      const x=i*cw+cw/2, up=k.c>=k.o, col=up?'#2fd67a':'#ff4d5e', live=(start+i===candles.length-1);
      ctx.strokeStyle=col; ctx.fillStyle=col; ctx.lineWidth=Math.max(1,bw*0.14);
      ctx.beginPath(); ctx.moveTo(x,Y(k.h)); ctx.lineTo(x,Y(k.l)); ctx.stroke();
      const yO=Y(k.o), yC=Y(k.c), top=Math.min(yO,yC), hgt=Math.max(2,Math.abs(yC-yO));
      ctx.fillRect(x-bw/2, top, bw, hgt);
      if(live){ ctx.strokeStyle='#00c8ff'; ctx.lineWidth=2; ctx.shadowColor='#00c8ff'; ctx.shadowBlur=9;
        ctx.strokeRect(x-bw/2-1.5, top-1.5, bw+3, hgt+3); ctx.shadowBlur=0; }
    });
    const last=candles[candles.length-1].raw.c, ly=Y(last);
    if(ly>=0&&ly<=H){ ctx.strokeStyle='rgba(0,200,255,.5)'; ctx.setLineDash([4,4]);
      ctx.beginPath(); ctx.moveTo(0,ly); ctx.lineTo(W-axisW,ly); ctx.stroke(); ctx.setLineDash([]); }
  }
  let drag=null;
  cv.addEventListener('wheel',e=>{ e.preventDefault();
    const f=e.deltaY>0?1.18:0.85;
    view.count=Math.max(12,Math.min(candles.length||500,Math.round(view.count*f))); draw();
  },{passive:false});
  cv.addEventListener('pointerdown',e=>{ drag={x:e.clientX,end:view.end}; cv.setPointerCapture(e.pointerId); });
  cv.addEventListener('pointermove',e=>{ if(!drag) return;
    const W=cv.getBoundingClientRect().width-64, cw=W/Math.max(1,view.count);
    const shift=Math.round((e.clientX-drag.x)/cw);
    view.end=Math.max(view.count-1, Math.min(candles.length-1, drag.end-shift)); draw(); });
  cv.addEventListener('pointerup',()=>drag=null);
  cv.addEventListener('dblclick',()=>{ view.count=60; view.end=candles.length-1; draw(); });
  window.addEventListener('resize',resize);
  drawToggles(); resize(); load();
  setInterval(()=>{ load(); }, 20000);
})();

/* ===== Temp tops & bottoms — THE LIGHTS (2026-12-01, CryptoWarLord369's order) =====
 * The Live Board light law, running on OUR board, computed in the browser
 * straight off Binance (data-api.binance.vision) — no publishing lag.
 * Law: level rides the FORMING Heikin-Ashi candle (bottom = HA low, top =
 * HA high). Hit within 0.15%; through = more than 0.05% past it. A fresh
 * extension of the extreme is a new hit and fires once per level; a candle
 * roll starts clean. LIT = on the level now + a 60s flashing hold after a
 * hit or a bounce off the point. King's read (2026-12-01): a light STAYING
 * lit means still pressing — pumping into a top / dumping into a bottom,
 * or pinned — NOT a turn. Lit, never through, then OUT = the rejection.
 * The internal desk reads the same law from the house lit watcher. */
(function(){
  var BASE='https://data-api.binance.vision';
  var COINS=[['LTC','LTCUSDT'],['BTC','BTCUSDT'],['ETH','ETHUSDT'],['BNB','BNBUSDT'],['SOL','SOLUSDT']];
  var FRAMES=[['MONTH','1M'],['WEEK','1w'],['DAY','1d'],['6H','6h'],['4H','4h']];
  var HIT_BAND=0.0015, PIERCE_BAND=0.0005, FLASH_MS=60000, POLL_MS=10000;
  var cells={};   // key sym|frame|side -> cell state
  var prices={};

  function key(sym,frame,side){ return sym+'|'+frame+'|'+side; }
  function cell(sym,frame,side){
    var k=key(sym,frame,side);
    if(!cells[k]) cells[k]={candleTime:null,level:null,record:null,state:null,flashUntil:0};
    return cells[k];
  }
  function toHA(raw){
    var out=[],po=null,pc=null;
    for(var i=0;i<raw.length;i++){
      var o=+raw[i][1],h=+raw[i][2],l=+raw[i][3],c=+raw[i][4];
      var hc=(o+h+l+c)/4, ho=(po===null)?(o+c)/2:(po+pc)/2;
      out.push({time:raw[i][0],open:ho,close:hc,high:Math.max(h,ho,hc),low:Math.min(l,ho,hc)});
      po=ho; pc=hc;
    }
    return out;
  }
  function hitState(side,live,level){
    if(side==='bottom'){
      if(live<level*(1-PIERCE_BAND)) return {s:'through'};
      if(live<=level*(1+HIT_BAND)) return {s:'hit'};
      return {s:'clear',dist:(live-level)/level*100};
    }
    if(live>level*(1+PIERCE_BAND)) return {s:'through'};
    if(live>=level*(1-HIT_BAND)) return {s:'hit'};
    return {s:'clear',dist:(level-live)/level*100};
  }
  function fireHit(c,level){
    c.record={price:level,ts:Date.now(),count:c.record?c.record.count+1:1};
    c.flashUntil=Date.now()+FLASH_MS;
  }
  function evaluate(c,ha,live){
    var now=Date.now(), forming=ha[ha.length-1];
    if(c.candleTime!==forming.time){
      c.candleTime=forming.time; c.level=null; c.record=null; c.state=null; c.flashUntil=0;
    }
    var extreme=(c.side==='bottom')?forming.low:forming.high;
    if(c.level===null){ c.level=extreme; if(hitState(c.side,live,extreme).s==='hit') fireHit(c,extreme); }
    else if(extreme!==c.level){ c.level=extreme; fireHit(c,extreme); }
    var hs=hitState(c.side,live,c.level);
    if(c.state==='hit'&&hs.s!=='hit'&&c.flashUntil<now+FLASH_MS) c.flashUntil=now+FLASH_MS;
    c.state=hs.s; c.dist=hs.dist;
    c.lit=(hs.s==='hit')||(now<c.flashUntil);
  }
  function fmtP(v){ return v==null?'—':v.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2}); }
  function fmtT(ts){ return new Date(ts).toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit'}); }
  function cellHTML(sym,frame,side){
    var c=cell(sym,frame,side), live=prices[sym];
    var cls='tcell', st='';
    if(c.level===null||live==null){ return '<td class="'+cls+'"><div class="lv">—</div><div class="st">loading</div></td>'; }
    if(c.state==='through'){ cls+=' through'; st='THROUGH — level failed'; }
    else if(c.lit){
      cls+=(side==='bottom')?' lit-b':' lit-t';
      st='<b class="'+(side==='bottom'?'litword-b':'litword-t')+'">LIT</b> '+(c.state==='hit'?'· price on it':'· holding flash');
      if(c.record) st+='<br>hit '+fmtP(c.record.price)+' · '+fmtT(c.record.ts)+' · ×'+c.record.count;
    }
    else if(c.state==='clear'){
      st=(c.dist!=null?c.dist.toFixed(2)+'% away':'');
      if(c.record) st+='<br>hit '+fmtP(c.record.price)+' · '+fmtT(c.record.ts)+' · ×'+c.record.count;
    }
    return '<td class="'+cls+'"><div class="lv">'+fmtP(c.level)+'</div><div class="st">'+st+'</div></td>';
  }
  function renderSide(elId,side){
    var el=document.getElementById(elId); if(!el) return;
    var h='<table class="tempgrid"><tr><th></th>';
    for(var f=0;f<FRAMES.length;f++) h+='<th>'+FRAMES[f][0]+'</th>';
    h+='</tr>';
    for(var i=0;i<COINS.length;i++){
      h+='<tr><td class="coin">'+COINS[i][0]+'</td>';
      for(var j=0;j<FRAMES.length;j++) h+=cellHTML(COINS[i][1],FRAMES[j][0],side);
      h+='</tr>';
    }
    el.innerHTML=h+'</table>';
  }
  function render(){
    renderSide('temp-bottoms','bottom');
    renderSide('temp-tops','top');
    var a=document.getElementById('temp-asof');
    if(a) a.textContent='lights updated '+new Date().toLocaleTimeString('en-US')+' — Binance live, computed on this page';
  }
  function getJSON(url){
    return fetch(url,{headers:{}}).then(function(r){ if(!r.ok) throw new Error('http '+r.status); return r.json(); });
  }
  function cycle(){
    COINS.forEach(function(coin){
      var sym=coin[1];
      getJSON(BASE+'/api/v3/ticker/price?symbol='+sym).then(function(t){
        prices[sym]=+t.price;
        FRAMES.forEach(function(fr){
          getJSON(BASE+'/api/v3/klines?symbol='+sym+'&interval='+fr[1]+'&limit=100').then(function(raw){
            var ha=toHA(raw);
            ['bottom','top'].forEach(function(side){
              var c=cell(sym,fr[0],side); c.side=side;
              evaluate(c,ha,prices[sym]);
            });
            render();
          }).catch(function(){ /* keep last state — never guess */ });
        });
      }).catch(function(){});
    });
  }
  // seed side on every cell up front
  COINS.forEach(function(coin){ FRAMES.forEach(function(fr){ ['bottom','top'].forEach(function(side){ cell(coin[1],fr[0],side).side=side; }); }); });
  cycle();
  setInterval(cycle, POLL_MS);
  setInterval(render, 1000);  // the 60s flash hold must expire on screen even between polls
})();
