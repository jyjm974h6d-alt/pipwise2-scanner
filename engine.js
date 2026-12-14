/* Moteur d'analyse : fonctions pures, sans accès réseau ni DOM. Bougie = {t:ms,o,h,l,c} */
const E = (() => {
  const FX = ['EUR/USD','GBP/USD','USD/JPY','AUD/USD','USD/CHF','USD/CAD'];
  const PAIRS = ['XAU/USD', ...FX];
  const DEMO_PAIRS = ['XAU/USD', 'XAG/USD', 'BTC/USD', 'ETH/USD', ...FX, 'EUR/GBP', 'EUR/JPY', 'GBP/JPY', 'AUD/JPY', 'EUR/CHF'];
  const isGold = p => p === 'XAU/USD';
  const base = p => p.split('/')[0], quote = p => p.split('/')[1];
  const kind = p => ['XAU', 'XAG'].includes(base(p)) ? 'metal' : ['BTC', 'ETH'].includes(base(p)) ? 'crypto' : 'fx';
  const atrBased = p => kind(p) !== 'fx';           // zones, marge du stop et tolérance suivent la volatilité (choix ajouté)
  const BIG = ['JPY', 'HUF', 'KRW', 'THB', 'INR'];   // devises cotées avec 2-3 décimales : 1 pip = 0,01
  // Conventions retenues : or 0,10 $ ; argent 0,01 $ ; BTC 1 $ ; ETH 0,10 $ (à vérifier chez le courtier)
  const pip = p => ({ XAU: .1, XAG: .01, BTC: 1, ETH: .1 })[base(p)] || (BIG.includes(quote(p)) ? 0.01 : 0.0001);
  const dec = p => ({ XAU: 2, XAG: 3, BTC: 2, ETH: 2 })[base(p)] || (BIG.includes(quote(p)) ? 3 : 5);
  const closedFor = (p, now) => kind(p) === 'crypto' ? false : marketClosed(now);
  const DAY = 864e5;
  const DUR = { M15: 9e5, M30: 18e5, H1: 36e5, H2: 72e5, H4: 144e5, D1: DAY };

  // Taux BCE (base EUR) -> séries des paires, en clôtures seules
  function fromEur(byDate, list = PAIRS) {
    const out = Object.fromEntries(list.map(p => [p, []]));
    for (const d of Object.keys(byDate).sort()) {
      const r = { ...byDate[d], EUR: 1 };
      for (const p of list) {
        const [a, b] = p.split('/');
        if (!(r[a] > 0 && r[b] > 0)) continue;
        const c = r[b] / r[a], s = out[p], o = s.length ? s[s.length - 1].c : c;
        s.push({ t: Date.parse(d), o, h: Math.max(o, c), l: Math.min(o, c), c });
      }
    }
    return out;
  }
  // Accepte la réponse v2 (liste) ou v1 (objet "rates")
  function parseRates(json, list = PAIRS) {
    const by = {};
    if (Array.isArray(json)) for (const x of json) (by[x.date] ||= {})[x.quote] = x.rate;
    else if (json && json.rates) Object.assign(by, json.rates);
    return fromEur(by, list);
  }
  function isDaily(c) {
    if (c.length < 60) return false;
    const g = c.slice(-40).map((x, i, a) => i ? x.t - a[i - 1].t : 0).slice(1).sort((a, b) => a - b);
    return g[g.length >> 1] <= 1.5 * DAY;
  }
  // Semaines terminées seulement (une semaine est close quand la suivante a commencé, ou le samedi)
  function weekly(d, now) {
    const key = t => Math.floor((t / DAY + 3) / 7), w = [];
    for (const x of d) {
      const k = key(x.t), last = w[w.length - 1];
      if (last && last.k === k) { last.h = Math.max(last.h, x.h); last.l = Math.min(last.l, x.l); last.c = x.c; last.t = x.t; }
      else w.push({ ...x, k });
    }
    const last = w[w.length - 1];
    if (last && now !== undefined && key(now) === last.k && ![0, 6].includes(new Date(now).getUTCDay())) w.pop();
    return w;
  }
  function atr(c, n = 14) {
    const out = []; let a = 0;
    c.forEach((x, i) => {
      const pc = i ? c[i - 1].c : x.o;
      const tr = Math.max(x.h - x.l, Math.abs(x.h - pc), Math.abs(x.l - pc));
      a = i < n ? (a * i + tr) / (i + 1) : (a * (n - 1) + tr) / n; out.push(a);
    });
    return out;
  }
  function ema(c, n = 50) {
    const k = 2 / (n + 1); let e = c.length ? c[0].c : 0;
    return c.map(x => (e = x.c * k + e * (1 - k)));
  }
  function rsi(c, n = 14) {
    let g = 0, l = 0, v = 50;
    for (let i = 1; i < c.length; i++) {
      const d = c[i].c - c[i - 1].c, m = Math.min(i, n);
      g = (g * (m - 1) + Math.max(d, 0)) / m; l = (l * (m - 1) + Math.max(-d, 0)) / m;
      v = l === 0 ? (g === 0 ? 50 : 100) : 100 - 100 / (1 + g / l);
    }
    return v;
  }
  // Zigzag sur clôtures : un pivot n'existe qu'après un retournement de mult x ATR (définition ajoutée)
  function pivots(c, mult = 1.5, A = atr(c)) {
    const out = []; if (c.length < 3) return out;
    let dir = 0, hi = 0, lo = 0;
    for (let i = 1; i < c.length; i++) {
      if (c[i].c > c[hi].c) hi = i;
      if (c[i].c < c[lo].c) lo = i;
      const th = mult * A[i];
      if (dir >= 0 && c[hi].c - c[i].c >= th && hi < i) { out.push({ i: hi, price: c[hi].c, type: 'H', at: i }); dir = -1; lo = i; }
      else if (dir <= 0 && c[i].c - c[lo].c >= th && lo < i) { out.push({ i: lo, price: c[lo].c, type: 'L', at: i }); dir = 1; hi = i; }
    }
    return out;
  }
  // Structure : cassure en clôture seulement ; creux/sommet protégé = extrême entre le niveau cassé et la cassure
  function structureSeries(c, mult = 1.5) {
    const pv = pivots(c, mult), states = []; let k = 0, trend = 0, H = null, L = null, prot = null, brk = null;
    const extreme = (from, to, f) => { let j = from; for (let x = from; x <= to; x++) if (f(c[x].c, c[j].c)) j = x; return { i: j, price: c[j].c }; };
    for (let i = 0; i < c.length; i++) {
      const x = c[i].c;
      if (trend === 1 && prot && x < prot.price) { trend = -1; brk = { i, price: prot.price, dir: -1, change: true }; prot = extreme(prot.i, i, (a, b) => a > b); L = null; }
      else if (trend === -1 && prot && x > prot.price) { trend = 1; brk = { i, price: prot.price, dir: 1, change: true }; prot = extreme(prot.i, i, (a, b) => a < b); H = null; }
      else if (H && x > H.price && trend !== -1) { prot = extreme(H.i, i, (a, b) => a < b); brk = { i, price: H.price, dir: 1, change: trend === 0 }; trend = 1; H = null; }
      else if (L && x < L.price && trend !== 1) { prot = extreme(L.i, i, (a, b) => a > b); brk = { i, price: L.price, dir: -1, change: trend === 0 }; trend = -1; L = null; }
      while (k < pv.length && pv[k].at <= i) { const p = pv[k++]; if (p.type === 'H') H = p; else L = p; }
      states.push({ trend, prot, brk });
    }
    return states;
  }
  function structure(c) {
    const s = structureSeries(c), last = s[s.length - 1] || { trend: 0, prot: null, brk: null };
    let ext = null;
    if (last.prot) for (let i = last.prot.i; i < c.length; i++) if (!ext || (last.trend === 1 ? c[i].c > ext.price : c[i].c < ext.price)) ext = { i, price: c[i].c };
    return { ...last, ext };
  }
  // Zones : au moins 3 pivots regroupés, 5 à 60 pips, dans la structure en cours
  function zones(c, pair, st = structure(c)) {
    if (!st.prot || !st.ext) return [];
    const P = pip(pair), lo = Math.min(st.prot.price, st.ext.price), hi = Math.max(st.prot.price, st.ext.price);
    // Forex : règle du cours en pips. Or : le cours ne dit rien, largeurs adaptées à la volatilité (choix ajouté)
    const A = atr(c), a1 = A[A.length - 1];
    const AB = atrBased(pair), MIN = AB ? .1 * a1 : 5 * P, SWEET = AB ? .35 * a1 : 20 * P, MAX = AB ? .6 * a1 : 60 * P, GAP = AB ? .15 * a1 : 10 * P;
    const v = pivots(c, 1).map(p => p.price).filter(x => x >= lo - MIN && x <= hi + MIN).sort((a, b) => a - b);
    const cand = [];
    for (let i = 0; i < v.length; i++) {
      let j = i; while (j + 1 < v.length && v[j + 1] - v[i] <= MAX + 1e-9) j++;
      for (let k = i + 2; k <= j; k++) cand.push({ lo: v[i], hi: v[k], n: k - i + 1 });
    }
    // Préférence : plus de réactions, pénalisées par la largeur au-delà de 20 pips
    const score = z => z.n - Math.max(0, z.hi - z.lo - SWEET) / (.6 * SWEET);
    const out = [];
    for (const z of cand.sort((a, b) => score(b) - score(a))) {
      let { lo: a, hi: b } = z;
      if (b - a < MIN) { const m = (a + b) / 2; a = m - MIN / 2; b = m + MIN / 2; }
      if (out.some(o => a <= o.hi + GAP && b >= o.lo - GAP)) continue;
      out.push({ lo: a, hi: b, n: z.n, width: Math.round((b - a) / P) });
      if (out.length === 3) break;
    }
    return out.sort((a, b) => b.lo - a.lo);
  }
  // Signaux en bougies (seulement avec de vraies données OHLC)
  function signal(c) {
    if (c.length < 4) return null;
    const [a, b, x] = c.slice(-3), body = k => Math.abs(k.c - k.o);
    const top = k => Math.max(k.o, k.c), bot = k => Math.min(k.o, k.c);
    const eng = d => (x.c - x.o) * d > 0 && top(x) >= Math.max(top(a), top(b)) && bot(x) <= Math.min(bot(a), bot(b)) && body(x) > Math.max(body(a), body(b));
    const small = body(b) <= 0.3 * (b.h - b.l);
    for (const d of [1, -1]) if (eng(d)) return { dir: d, name: small ? (d > 0 ? 'étoile du matin' : 'étoile du soir') : (d > 0 ? 'englobante haussière' : 'englobante baissière') };
    return null;
  }
  // Fréquence historique, sans regarder le futur : mêmes conditions -> sens du cours "h" jours plus tard.
  // Un épisode compté au plus tous les h jours, pour limiter les chevauchements.
  function history(d, dir, h = 10) {
    if (!dir) return { n: 0, hits: 0, pct: null, base: null };
    const sd = structureSeries(d), wk = weekly(d), sw = structureSeries(wk);
    let n = 0, hits = 0, j = -1, next = 0, bn = 0, bh = 0;
    for (let i = 60; i + h < d.length; i++) {
      while (j + 1 < wk.length - 1 && wk[j + 1].t <= d[i].t) j++;
      bn++; if ((d[i + h].c - d[i].c) * dir > 0) bh++;
      if (i < next || j < 0) continue;
      if (sd[i].trend === dir && sw[j].trend === dir) { n++; if ((d[i + h].c - d[i].c) * dir > 0) hits++; next = i + h; }
    }
    return { n, hits, pct: n >= 20 ? Math.round(100 * hits / n) : null, base: bn ? Math.round(100 * bh / bn) : null };
  }
  function volatility(d, pair) {
    const a = atr(d), now = a[a.length - 1], ref = a.slice(-120), avg = ref.reduce((s, x) => s + x, 0) / ref.length;
    const r = now / avg;
    return { pips: Math.round(now / pip(pair)), ratio: r, label: r < 0.8 ? 'faible' : r > 1.2 ? 'élevée' : 'normale' };
  }
  function sigma(d, n = 60) {
    const r = d.slice(-n - 1).map((x, i, a) => i ? Math.log(x.c / a[i - 1].c) : 0).slice(1);
    const m = r.reduce((s, x) => s + x, 0) / r.length;
    return Math.sqrt(r.reduce((s, x) => s + (x - m) ** 2, 0) / Math.max(1, r.length - 1));
  }
  function correlation(a, b, n = 60) {
    const mb = new Map(b.map(x => [x.t, x.c])), com = a.filter(x => mb.has(x.t)).slice(-n - 1);
    const ra = [], rb = [];
    for (let i = 1; i < com.length; i++) { ra.push(com[i].c / com[i - 1].c - 1); rb.push(mb.get(com[i].t) / mb.get(com[i - 1].t) - 1); }
    if (ra.length < 20) return null;
    const avg = v => v.reduce((s, x) => s + x, 0) / v.length, x = avg(ra), y = avg(rb);
    let s = 0, p = 0, q = 0;
    ra.forEach((v, i) => { s += (v - x) * (rb[i] - y); p += (v - x) ** 2; q += (rb[i] - y) ** 2; });
    return p && q ? s / Math.sqrt(p * q) : null;
  }
  // Session du cours : 1 h à 10 h 30, heure de New York, du lundi au vendredi
  function session(now = Date.now()) {
    const q = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }).formatToParts(new Date(now)).map(x => [x.type, x.value]));
    const m = +q.hour * 60 + +q.minute;
    return !['Sat', 'Sun'].includes(q.weekday) && m >= 60 && m < 630;
  }
  // Marché fermé (approximation) : du vendredi 21 h au dimanche 22 h UTC
  function marketClosed(now = Date.now()) {
    const d = new Date(now), w = d.getUTCDay(), h = d.getUTCHours();
    return w === 6 || (w === 5 && h >= 21) || (w === 0 && h < 22);
  }
  // Réponse biquote -> bougies clôturées + bougie en cours
  function parseBars(json, tf, now = Date.now()) {
    const all = (json && Array.isArray(json.bars) ? json.bars : []).map(b => ({ t: Date.parse(b.openTime), o: +b.open, h: +b.high, l: +b.low, c: +b.close, open: b.isOpen === true }))
      .filter(x => [x.t, x.o, x.h, x.l, x.c].every(Number.isFinite) && x.l > 0 && x.h >= x.l).sort((a, b) => a.t - b.t);
    const last = all[all.length - 1] || null;
    let closed = all.filter(x => !x.open && (tf === 'D1' || x.t + DUR[tf] <= now)).map(({ open, ...x }) => x);
    if (tf === 'D1') closed = tradingDays(closed);
    return { closed, live: last ? { price: last.c, t: last.t } : null };
  }
  // Une bougie par jour ouvré (date de séance : +3 h pour les journées qui commencent le soir UTC)
  function tradingDays(c) {
    const out = []; let sunday = null;
    for (const x of c) {
      const d = new Date(x.t + 3 * 36e5), w = d.getUTCDay(), t = Date.parse(d.toISOString().slice(0, 10));
      if (w === 6) continue;
      if (w === 0) { sunday = x; continue; }
      let y = { ...x, t };
      if (sunday) { y = { ...y, o: sunday.o, h: Math.max(sunday.h, y.h), l: Math.min(sunday.l, y.l) }; sunday = null; }
      const last = out[out.length - 1];
      if (last && last.t === t) { last.h = Math.max(last.h, y.h); last.l = Math.min(last.l, y.l); last.c = y.c; } else out.push(y);
    }
    return out;
  }
  // Regroupe des bougies (2 h à partir de 1 h), uniquement les groupes complets
  function group(c, ms, size) {
    const m = new Map();
    for (const x of c) { const k = Math.floor(x.t / ms) * ms; (m.get(k) || m.set(k, []).get(k)).push(x); }
    return [...m].filter(([, v]) => v.length === size).map(([t, v]) => ({ t, o: v[0].o, h: Math.max(...v.map(x => x.h)), l: Math.min(...v.map(x => x.l)), c: v[v.length - 1].c }));
  }
  // Rejet (marteau / étoile filante) : information, pas un signal d'entrée à lui seul
  function rejection(c) {
    const x = c[c.length - 1]; if (!x || x.h <= x.l) return null;
    const range = x.h - x.l, body = Math.abs(x.c - x.o), up = x.h - Math.max(x.o, x.c), down = Math.min(x.o, x.c) - x.l;
    if (body <= .1 * range) return 'doji (indécision)';
    if (down >= 2 * body && up <= .2 * range) return 'marteau (rejet par le bas)';
    if (up >= 2 * body && down <= .2 * range) return 'mèche haute (étoile filante ou marteau inversé)';
    return null;
  }
  // Double sommet / creux et tête-épaules, cassure de la ligne de cou en clôture. Détection approximative (définition ajoutée)
  function patterns(c) {
    if (c.length < 30) return [];
    const A = atr(c), a = A[A.length - 1], pv = pivots(c, 1.2, A), out = [], n = c.length - 1;
    for (const d of [1, -1]) { // 1 : figure au sommet (baissière)
      const type = d > 0 ? 'H' : 'L', ext = pv.filter(p => p.type === type);
      const neckOf = (i, j) => { const v = c.slice(i, j + 1).map(x => x.c); return d > 0 ? Math.min(...v) : Math.max(...v); };
      const broken = (neck, from) => { for (let k = from + 1; k <= n; k++) if ((neck - c[k].c) * d > 0) return n - k <= 15 && (neck - c[n].c) * d > 0; return false; };
      const [p, q, r] = ext.slice(-3);
      if (r) {
        const neck = neckOf(p.i, r.i);
        if ((q.price - p.price) * d > .5 * a && (q.price - r.price) * d > .5 * a && Math.abs(p.price - r.price) <= .8 * a && broken(neck, r.i)) { out.push({ name: d > 0 ? 'tête-épaules' : 'tête-épaules inversée', dir: -d, neck }); continue; }
      }
      const [x, y] = ext.slice(-2);
      if (y && y.i - x.i >= 5 && Math.abs(x.price - y.price) <= .4 * a) {
        const neck = neckOf(x.i, y.i);
        if (Math.abs(x.price - neck) >= 1.5 * a && broken(neck, y.i)) out.push({ name: d > 0 ? 'double sommet' : 'double creux', dir: -d, neck });
      }
    }
    return out;
  }
  // Niveau rond le plus proche
  function roundLevel(pair, price) {
    const step = atrBased(pair) ? Math.pow(10, Math.floor(Math.log10(price)) - 1) * 5 : BIG.includes(quote(pair)) ? .5 : .005;
    return Math.round(price / step) * step;
  }
  // Fréquence sur une seule unité de temps : structure dans un sens -> sens du cours h bougies plus tard
  function tfHistory(c, dir, h = 10) {
    const s = structureSeries(c); let n = 0, hits = 0, next = 0;
    for (let i = 60; i + h < c.length; i++) if (i >= next && s[i].trend === dir) { n++; if ((c[i + h].c - c[i].c) * dir > 0) hits++; next = i + h; }
    return { n, hits, pct: n >= 20 ? Math.round(100 * hits / n) : null };
  }
  function scenarios(price, dir, st, a1, zonesList) {
    const one = k => {
      const opp = zonesList.filter(z => k > 0 ? z.lo > price : z.hi < price).map(z => k > 0 ? z.lo : z.hi).sort((x, y) => Math.abs(x - price) - Math.abs(y - price))[0];
      let target = price + k * 3 * a1;
      if (opp !== undefined && Math.abs(opp - price) >= a1 && Math.abs(opp - price) <= 6 * a1) target = opp;
      else if (st.ext && (st.ext.price - price) * k >= a1) target = st.ext.price;
      const inval = st.trend === k && st.prot && (price - st.prot.price) * k > 0 ? st.prot.price : price - k * 2 * a1;
      // le repli reste toujours avant le seuil d'invalidation
      const pull = price - k * Math.min(a1, .6 * Math.abs(price - inval));
      return { dir: k, pull, target, inval };
    };
    return { main: one(dir), alt: one(-dir) };
  }
  // Vue d'une unité de temps courte : structure, scénarios dessinés. Zones W/D seulement (règle du cours)
  function view(pair, c, A, price = c[c.length - 1].c) {
    const st = structure(c), a1 = atr(c)[c.length - 1], e = ema(c)[c.length - 1];
    const dir = A.bias || st.trend || (price >= e ? 1 : -1);
    return { pair, price, dir, st, atr: a1, ema: e, rsi: rsi(c), sigma: sigma(c), zones: A.zones, hist: tfHistory(c, dir), rejection: rejection(c), patterns: patterns(c), ...scenarios(price, dir, st, a1, A.zones) };
  }
  // Analyse complète. d : bougies journalières clôturées. x : { h4, h1, m30, m15, price, long }
  function analyse(pair, d, now = Date.now(), x = {}) {
    const P = pip(pair), price = x.price || d[d.length - 1].c;
    const lastClose = d[d.length - 1].c, prev = Math.abs(price - lastClose) > 1e-9 ? lastClose : d[d.length - 2].c;
    const w = weekly(d, now), sd = structure(d), sw = structure(w);
    const h4 = x.h4 && x.h4.length >= 40 ? x.h4 : null, s4 = h4 ? structure(h4) : null;
    // Cours : deux unités consécutives alignées, W + D ou D + 4 h
    let bias = 0, align = null;
    if (sd.trend && sw.trend === sd.trend) { bias = sd.trend; align = s4 && s4.trend === bias ? 'W + D + 4H' : 'W + D'; }
    else if (sd.trend && s4 && s4.trend === sd.trend) { bias = sd.trend; align = 'D + 4H'; }
    const against = bias ? [['W', sw.trend], ['4H', s4 ? s4.trend : 0]].filter(([, t]) => t === -bias).map(([n]) => n) : [];
    const all = [...zones(w, pair, sw).map(z => ({ ...z, tf: 'W' })), ...zones(d, pair, sd).map(z => ({ ...z, tf: 'D' }))];
    const A = atr(d), a14 = A[A.length - 1], tol = atrBased(pair) ? .05 * a14 : 3 * P;
    const inZone = all.find(z => price >= z.lo - tol && price <= z.hi + tol) || null;
    const support = all.filter(z => z.hi < price).sort((a, b) => b.hi - a.hi)[0] || null;
    const resist = all.filter(z => z.lo > price).sort((a, b) => a.lo - b.lo)[0] || null;
    const e = ema(d), emaNow = e[e.length - 1];
    const retest = sd.brk && d.length - 1 - sd.brk.i <= 20 && d.length - 1 - sd.brk.i >= 2 && Math.abs(price - sd.brk.price) <= 0.5 * a14;
    const lean = bias || sd.trend || (price >= emaNow ? 1 : -1);
    // Signaux d'entrée : bougies clôturées, unités citées par le cours
    const sets = { '4H': h4, '2H': x.h1 ? group(x.h1, DUR.H2, 2) : null, '1H': x.h1, '30M': x.m30, '15M': x.m15 };
    if (x.bt) sets.D = d; // backtest : seule l'unité D a un historique assez long
    const closed = closedFor(pair, now);
    const signals = Object.entries(sets).map(([tf, c]) => {
      if (!c || c.length < 4) return { tf, available: false };
      const sg = signal(c), three = c.slice(-3), lo = Math.min(...three.map(k => k.l)), hi = Math.max(...three.map(k => k.h));
      const zone = all.find(z => lo <= z.hi + tol && hi >= z.lo - tol) || null;
      const fresh = x.bt || closed || now - c[c.length - 1].t <= 3 * DUR[tf === '4H' ? 'H4' : tf === '2H' ? 'H2' : tf === '1H' ? 'H1' : tf === '30M' ? 'M30' : 'M15'];
      return { tf, available: true, fresh, signal: sg, zone, lo, hi, t: c[c.length - 1].t, rejection: rejection(c), atr: atr(c)[c.length - 1], valid: !!(sg && zone && fresh && bias && sg.dir === bias) };
    });
    const entry = signals.find(s => s.valid) || null;
    // Plan : stop au-delà des mèches du signal (exemple du cours : 10 à 15 pips), objectif à la zone opposée, 1:2 minimum
    let plan = null;
    if (entry) {
      const buf = atrBased(pair) ? .25 * entry.atr : 12 * P;
      const stop = bias > 0 ? entry.lo - buf : entry.hi + buf, risk = (price - stop) * bias;
      const opp = bias > 0 ? resist : support;
      const target = opp ? (bias > 0 ? opp.lo : opp.hi) : (sd.ext && (sd.ext.price - price) * bias > 0 ? sd.ext.price : null);
      plan = { tf: entry.tf, entry: price, stop, target, two: price + 2 * risk * bias, risk, rr: risk > 0 && target !== null ? (target - price) * bias / risk : null, late: risk <= 0 };
    }
    const pats = [['D', patterns(d)], ['4H', h4 ? patterns(h4) : []], ['1H', x.h1 ? patterns(x.h1) : []]].flatMap(([tf, l]) => l.map(q => ({ ...q, tf })));
    const rl = roundLevel(pair, price), roundNear = Math.abs(rl - price) <= .25 * a14 ? rl : null;
    // ---------- Critères de la stratégie : chacun a un degré de 0 à 1, un état et une explication ----------
    const inSession = x.bt ? true : session(now), P0 = P;
    const distOf = z => price < z.lo ? z.lo - price : price > z.hi ? price - z.hi : 0;
    const nearest = all.map(z => ({ z, dist: distOf(z) })).sort((u, v) => u.dist - v.dist)[0] || null;
    const near = nearest ? nearest.dist / a14 : Infinity, nearPips = nearest ? Math.round(nearest.dist / P) : null;
    const tfName = { W: 'hebdomadaire', D: 'journalier' }, trendWord = t => t > 0 ? 'haussier' : t < 0 ? 'baissier' : 'indéfini';
    const avail = signals.filter(s => s.available), withSig = avail.filter(s => s.signal);
    const C = [];
    const add = (id, label, w, deg, why, state, na = false) => C.push({ id, label, w, deg: na ? 0 : deg, pts: na ? 0 : +(w * deg).toFixed(1), state: na ? 'na' : state || (deg >= 1 ? 'ok' : deg > 0 ? 'partial' : 'no'), why, ok: deg >= 1 && !na });
    // 1. Tendance : deux unités consécutives alignées
    if (d.length < 120) add('trend', 'Tendance : deux unités consécutives alignées (W+D ou D+4H)', 30, 0, 'Historique journalier trop court pour lire la structure.', 'nodata');
    else if (bias) add('trend', 'Tendance : deux unités consécutives alignées (W+D ou D+4H)', 30, 1, `${align} : tendance ${trendWord(bias)}${against.length ? ` (${against.join(', ')} à contre-sens, signalé)` : ''}.`);
    else if (sd.trend) add('trend', 'Tendance : deux unités consécutives alignées (W+D ou D+4H)', 30, .4, `D ${trendWord(sd.trend)}, mais W est ${trendWord(sw.trend)} et ${s4 ? '4H ' + trendWord(s4.trend) : '4H non chargé (D+4H non vérifiable)'}. Pas d’alignement.`);
    else add('trend', 'Tendance : deux unités consécutives alignées (W+D ou D+4H)', 30, 0, 'Pas de structure claire sur D (sommets/creux non tranchés).');
    // 2. Zone W ou D : degré selon la distance, en ATR journalier
    if (!all.length) add('zone', 'Prix dans une zone d’intérêt W ou D', 25, 0, 'Aucune zone W/D identifiable (moins de 3 réactions regroupées).');
    else if (inZone || entry && entry.zone) add('zone', 'Prix dans une zone d’intérêt W ou D', 25, 1, `Dans la zone ${(inZone || entry.zone).tf} ${(inZone || entry.zone).lo.toFixed(dec(pair))} – ${(inZone || entry.zone).hi.toFixed(dec(pair))}.`);
    else if (near <= 3) add('zone', 'Prix dans une zone d’intérêt W ou D', 25, +(.8 * (1 - near / 3)).toFixed(2) || .05, `Hors zone : ${nearPips} pips (${near.toFixed(1)} ATR) de la zone ${nearest.z.tf} la plus proche. Proximité comptée au prorata, jusqu’à 3 ATR.`);
    else add('zone', 'Prix dans une zone d’intérêt W ou D', 25, 0, `Zone la plus proche à ${nearPips} pips (${near.toFixed(1)} ATR) : trop loin.`);
    // 3. Signal d'entrée clôturé dans une zone, dans le sens du biais
    if (!avail.length) add('signal', 'Signal d’entrée clôturé (englobante, étoile) dans la zone', 20, 0, 'Aucune bougie 4H à 15M chargée pour ce marché : signal non vérifiable.', 'nodata');
    else if (entry) add('signal', 'Signal d’entrée clôturé (englobante, étoile) dans la zone', 20, 1, `${entry.signal.name} clôturée en ${entry.tf}, dans la zone, dans le sens du biais.`);
    else {
      const wrongZone = withSig.find(s => bias && s.signal.dir === bias && s.fresh), against2 = withSig.find(s => bias && s.signal.dir === -bias && s.fresh);
      if (wrongZone) add('signal', 'Signal d’entrée clôturé (englobante, étoile) dans la zone', 20, .5, `${wrongZone.signal.name} en ${wrongZone.tf} dans le bon sens, mais hors zone W/D : non retenue.`);
      else if (against2) add('signal', 'Signal d’entrée clôturé (englobante, étoile) dans la zone', 20, 0, `Seul signal récent : ${against2.signal.name} en ${against2.tf}, contre le biais.`);
      else add('signal', 'Signal d’entrée clôturé (englobante, étoile) dans la zone', 20, 0, `Aucune englobante ni étoile récente (${avail.map(s => s.tf).join(', ')} examinées).`);
    }
    // 4. Stop au-delà du signal, objectif à la zone opposée, ratio minimum 1:2
    if (plan && !plan.late && plan.rr !== null) add('rr', 'Ratio gain/risque d’au moins 1:2 (stop au-delà du signal, objectif à la zone opposée)', 10, Math.min(1, plan.rr / 2) * (plan.rr >= 2 ? 1 : .8), `Ratio 1:${plan.rr.toFixed(1)}${plan.rr >= 2 ? '.' : ' : sous le minimum de 1:2.'}`);
    else if (plan && plan.late) add('rr', 'Ratio gain/risque d’au moins 1:2 (stop au-delà du signal, objectif à la zone opposée)', 10, 0, 'Le cours a déjà dépassé le niveau du stop.');
    else if (plan) add('rr', 'Ratio gain/risque d’au moins 1:2 (stop au-delà du signal, objectif à la zone opposée)', 10, 0, 'Aucun objectif structurel : ratio non vérifiable.', 'nodata');
    else add('rr', 'Ratio gain/risque d’au moins 1:2 (stop au-delà du signal, objectif à la zone opposée)', 10, 0, 'Sans signal d’entrée, il n’y a ni stop ni objectif à mesurer.');
    // 5. Session de New York (règle du cours, marchés Forex et or)
    add('session', 'Session : 01h00–10h30 heure de New York, en semaine', 5, inSession ? 1 : 0, kind(pair) === 'crypto' ? 'Marché 24h/24 : la fenêtre de session du cours ne s’applique pas.' : inSession ? 'Dans la fenêtre horaire.' : closed ? 'Marché fermé.' : 'Hors de la fenêtre horaire.', null, kind(pair) === 'crypto');
    // Bonus cités dans la vidéo
    add('retest', 'Bonus : cassure puis retest', 4, retest && sd.brk.dir === lean ? 1 : 0, retest && sd.brk.dir === lean ? 'Retest en cours d’un niveau cassé, dans le sens du biais.' : 'Pas de retest d’une cassure récente.');
    add('pattern', 'Bonus : double sommet/creux ou tête-épaules', 3, pats.some(q => q.dir === lean) ? 1 : 0, pats.some(q => q.dir === lean) ? 'Figure approximative détectée dans le sens retenu.' : 'Aucune figure détectée.');
    add('ema', 'Bonus : cours du bon côté de l’EMA 50 (D)', 3, (price - emaNow) * lean > 0 ? 1 : 0, (price - emaNow) * lean > 0 ? 'Cours du bon côté.' : 'Cours du mauvais côté.');
    const evalW = C.filter(c => c.state !== 'na').reduce((t, c) => t + c.w, 0), checks = C;
    const score = Math.round(100 * C.reduce((t, c) => t + c.pts, 0) / evalW);
    // Qualité des données : ce qui a réellement été chargé, et sa fraîcheur
    const miss = [];
    if (d.length < 250) miss.push('historique D court');
    if (!h4) miss.push('4H'); if (!x.h1) miss.push('1H'); if (!x.m30) miss.push('30M'); if (!x.m15) miss.push('15M');
    const quality = Math.max(0, Math.round(40 * Math.min(1, d.length / 250) + (h4 ? 20 : 0) + (x.h1 ? 20 : 0) + (x.m30 ? 10 : 0) + (x.m15 ? 10 : 0)));
    // ---------- Verdict ----------
    let verdict, reason;
    if (!bias) { verdict = 'Écarter'; reason = sd.trend ? `D ${trendWord(sd.trend)} sans confirmation de W ni de 4H.` : 'Aucune structure claire sur D.'; }
    else if (entry && plan && !plan.late && plan.rr !== null && plan.rr < 2) { verdict = 'Écarter'; reason = `Ratio 1:${plan.rr.toFixed(1)}, inférieur au minimum 1:2.`; }
    else if (entry && plan.late) { verdict = 'Attendre'; reason = 'Le prix a déjà dépassé le niveau du stop.'; }
    else if (entry && plan.rr === null) { verdict = 'En formation'; reason = `Signal ${entry.tf} en zone, mais aucun objectif structurel : ratio non vérifiable.`; }
    else if (entry && !inSession) { verdict = 'En formation'; reason = closed ? 'Critères réunis, mais le marché est fermé.' : 'Critères réunis, mais hors session du cours.'; }
    else if (entry) { verdict = bias > 0 ? 'Achat possible' : 'Vente possible'; reason = `Tendance ${align}, zone et signal ${entry.tf}, ratio 1:${plan.rr.toFixed(1)}.`; }
    else if (inZone) { verdict = 'En formation'; reason = `Tendance ${align} et prix dans la zone ${inZone.tf} : il manque un signal d’entrée clôturé.`; }
    else if (near <= 1.5) { verdict = 'Surveiller'; reason = `Tendance ${align}. Prix à ${nearPips} pips (${near.toFixed(1)} ATR) de la zone ${nearest.z.tf}.`; }
    else { verdict = 'Attendre'; reason = nearest ? `Tendance ${align}, mais la zone la plus proche est à ${nearPips} pips (${near.toFixed(1)} ATR).` : `Tendance ${align}, mais aucune zone W/D identifiable.`; }
    const sc = scenarios(price, lean, sd, a14, all);
    const long = x.long && x.long.length > d.length ? x.long : d;
    return {
      pair, price, prev, chg: (price / prev - 1) * 100, pips: (price - prev) / P, date: d[d.length - 1].t,
      w: sw, d: sd, h4: s4, bias, align, against, lean, zones: all, inZone, support, resist, ema: emaNow, rsi: rsi(d), atr: a14, vol: volatility(d, pair),
      retest, checks, score, quality, missing: miss, nearest, near, main: sc.main, alt: sc.alt, signals, entry, plan, patterns: pats, roundNear, verdict, reason, inSession,
      hist: x.bt ? null : history(long, lean), histDays: long.length, sigma: sigma(d)
    };
  }
  function parseCSV(text) {
    const lines = text.trim().split(/\r?\n/); if (lines.length < 2) return [];
    const sep = [';', '\t', ','].find(s => lines[0].includes(s)) || ',';
    const head = lines[0].toLowerCase().split(sep).map(s => s.replace(/["<> ]/g, ''));
    const col = (...n) => head.findIndex(h => n.includes(h));
    const it = col('time', 'date', 'datetime'), io = col('open', 'o'), ih = col('high', 'h'), il = col('low', 'l'), ic = col('close', 'c');
    if ([it, io, ih, il, ic].some(i => i < 0)) return [];
    return lines.slice(1).map(l => {
      const f = l.split(sep).map(s => s.replace(/"/g, '').trim());
      const t = /^\d{9,10}$/.test(f[it]) ? +f[it] * 1000 : Date.parse(f[it].replace(/\./g, '-').replace(' ', 'T'));
      const num = i => parseFloat(String(f[i]).replace(',', '.'));
      return { t, o: num(io), h: num(ih), l: num(il), c: num(ic) };
    }).filter(x => [x.t, x.o, x.h, x.l, x.c].every(Number.isFinite) && x.l > 0 && x.h >= Math.max(x.o, x.c) && x.l <= Math.min(x.o, x.c))
      .sort((a, b) => a.t - b.t);
  }
  // Données FICTIVES pour essayer l'application hors ligne
  function demo(now = Date.now()) {
    let s = 7; const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
    const start = { USD: 1.1, GBP: .86, JPY: 160, AUD: 1.65, CHF: .94, CAD: 1.5 }, by = {};
    const v = { ...start };
    for (let t = now - 1900 * DAY; t <= now; t += DAY) {
      if ([0, 6].includes(new Date(t).getUTCDay())) continue;
      for (const k in v) v[k] *= 1 + (rnd() - .5) * .008 + (start[k] - v[k]) / start[k] * .004;
      by[new Date(t).toISOString().slice(0, 10)] = { ...v };
    }
    const out = fromEur(by, DEMO_PAIRS.filter(p => !['XAU/USD', 'XAG/USD', 'BTC/USD', 'ETH/USD'].includes(p)));
    // Métaux et cryptos fictifs : marche aléatoire qui revient vers une valeur centrale
    for (const [p, c0, vol] of [['XAU/USD', 3000, .018], ['XAG/USD', 35, .025], ['BTC/USD', 90000, .035], ['ETH/USD', 3200, .04]]) {
      let g = c0; out[p] = out['EUR/USD'].map(x => { const o = g; g *= 1 + (rnd() - .5) * vol + (c0 - g) / c0 * .004; return { t: x.t, o, h: Math.max(o, g) * (1 + rnd() * vol / 4), l: Math.min(o, g) * (1 - rnd() * vol / 4), c: g }; });
    }
    return out;
  }
  // Bougies courtes fictives, qui finissent au dernier cours journalier
  function demoBars(d, tf, n, now = Date.now()) {
    let s = 11 + n + DUR[tf] % 97 + Math.round(d[d.length - 1].c * 1000) % 5000; const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
    const step = sigma(d) * Math.sqrt(DUR[tf] / DAY), closes = [d[d.length - 1].c];
    for (let i = 1; i <= n; i++) closes.unshift(closes[0] * (1 - (rnd() - .5) * 2.8 * step));
    const end = Math.floor(now / DUR[tf]) * DUR[tf];
    return closes.slice(1).map((c, i) => { const o = closes[i]; return { t: end - (n - i) * DUR[tf], o, h: Math.max(o, c) * (1 + rnd() * step * .6), l: Math.min(o, c) * (1 - rnd() * step * .6), c }; });
  }

  // Simulation sans argent réel, sans regarder le futur : chaque jour, l'analyse n'utilise que les bougies déjà clôturées.
  // Entrée à l'ouverture du jour suivant ; si stop et objectif sont touchés le même jour, le stop est compté en premier.
  function backtest(pair, d, o = {}) {
    const from = o.from || 140, maxHold = o.maxHold || 30, trades = [];
    let open = null;
    for (let i = from; i < d.length - 1; i++) {
      if (open) {
        const k = d[i], hitS = open.dir > 0 ? k.l <= open.stop : k.h >= open.stop;
        const hitT = open.dir > 0 ? k.h >= open.target : k.l <= open.target;
        let r = null;
        // stop franchi à l'ouverture (écart de cours) : exécuté à l'ouverture, donc perte supérieure à 1 R
        if (hitS) { const fill = open.dir > 0 ? Math.min(k.o, open.stop) : Math.max(k.o, open.stop); r = (fill - open.entry) * open.dir / open.risk; } else if (hitT) r = open.rr; else if (i - open.i >= maxHold) r = (k.c - open.entry) * open.dir / open.risk;
        if (r !== null) { trades.push({ ...open, exit: i, r, why: hitS ? 'stop' : hitT ? 'objectif' : 'durée max' }); open = null; }
        continue;
      }
      const a = analyse(pair, d.slice(0, i + 1), d[i].t, { bt: true });
      if (!a.verdict.includes('possible') || !a.plan) continue;
      const entry = d[i + 1].o, risk = (entry - a.plan.stop) * a.bias;
      if (!(risk > 0) || a.plan.target === null || (a.plan.target - entry) * a.bias <= 0) continue;
      const rr = (a.plan.target - entry) * a.bias / risk;
      if (rr < 2) continue;
      open = { i: i + 1, t: d[i + 1].t, dir: a.bias, entry, stop: a.plan.stop, target: a.plan.target, risk, rr, score: a.score };
    }
    const n = trades.length, wins = trades.filter(t => t.r > 0).length, R = trades.reduce((s, t) => s + t.r, 0);
    let eq = 0, peak = 0, dd = 0; const curve = trades.map(t => { eq += t.r; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq); return +eq.toFixed(2); });
    const gp = trades.filter(t => t.r > 0).reduce((s, t) => s + t.r, 0), gl = -trades.filter(t => t.r < 0).reduce((s, t) => s + t.r, 0);
    return { n, wins, pct: n ? Math.round(100 * wins / n) : null, expectancy: n ? R / n : null, totalR: R, maxDD: dd, pf: gl > 0 ? gp / gl : null, curve, trades, bars: d.length, from, enough: n >= 30 };
  }
  return { PAIRS, DEMO_PAIRS, kind, atrBased, closedFor, backtest, base, quote, pip, dec, parseRates, isDaily, weekly, atr, ema, rsi, pivots, structure, structureSeries, zones, signal, history, volatility, correlation, analyse, parseCSV, demo, demoBars, sigma, FX, isGold, DUR, session, marketClosed, parseBars, tradingDays, group, rejection, patterns, roundLevel, tfHistory, scenarios, view };
})();
if (typeof module !== 'undefined') module.exports = E;
