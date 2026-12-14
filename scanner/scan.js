// Pipwise2 : scanner exécuté par GitHub Actions toutes les ~5 minutes. Envoie les alertes via ntfy.
// Mêmes règles que l'application ; aucune condition ajoutée. Les cours sont indicatifs.
const fs = require('fs'), path = require('path'), E = require('./engine.js');
const STATE = path.join(__dirname, '..', 'state.json');
const TOPIC = (process.env.NTFY_TOPIC || '').trim(), SERVER = (process.env.NTFY_SERVER || 'https://ntfy.sh').replace(/\/$/, '');
const WATCH = (process.env.WATCH || 'XAU/USD,EUR/USD,GBP/USD,USD/JPY,BTC/USD').split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
const MIN_CORE = +process.env.MIN_CORE || 3, COOL_H = +process.env.COOL_HOURS || 6, DRY = process.env.DRY_RUN === '1';
const CORE = ['trend', 'zone', 'signal', 'rr', 'session'];
const CCY = 'EUR USD GBP JPY CHF AUD NZD CAD TRY ZAR MXN SEK NOK DKK PLN CZK HUF CNH SGD HKD THB ILS XAU XAG BTC ETH'.split(' ');
const SPECIAL = ['XAUUSD', 'XAGUSD', 'BTCUSD', 'ETHUSD'];
const toPair = s => { s = String(s || '').toUpperCase().replace(/[^A-Z]/g, ''); if (s.length !== 6) return null; const a = s.slice(0, 3), b = s.slice(3); return CCY.includes(a) && CCY.includes(b) && a !== b && (SPECIAL.includes(s) || !['XAU', 'XAG', 'BTC', 'ETH'].includes(a)) ? a + '/' + b : null; };
const TFS = { m15: ['15m', 'M15', 192], m30: ['30m', 'M30', 192], h1: ['1h', 'H1', 168], h4: ['4h', 'H4', 180], d: ['1d', 'D1', 500] };
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
async function getJSON(u) { const c = new AbortController(), t = setTimeout(() => c.abort(), 15000); try { const r = await fetch(u, { signal: c.signal }); if (!r.ok) throw new Error('HTTP ' + r.status); return await r.json(); } finally { clearTimeout(t); } }
const bars = async (p, k) => E.parseBars(await getJSON(`https://biquote.io/api/${p.replace('/', '')}/ohlc?interval=${TFS[k][0]}&limit=${TFS[k][2]}`), TFS[k][1]);
async function pool(items, n, fn) { const out = []; let i = 0; await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]).then(v => ({ ok: true, v }), e => ({ ok: false, e })); } })); return out; }
async function notify(title, message, tags) {
  if (DRY) return log('[essai à blanc]', title, '|', message);
  if (!TOPIC) throw new Error('NTFY_TOPIC absent : ajoute le secret dans GitHub (voir LISEZ-MOI).');
  const r = await fetch(SERVER, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ topic: TOPIC, title, message, tags: tags || [], priority: 3 }) });
  if (!r.ok) throw new Error('ntfy a refusé : HTTP ' + r.status);
  log('envoyé :', title);
}
const load = () => { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { return { pairs: {}, sent: {} }; } };
const word = d => d > 0 ? 'haussier' : d < 0 ? 'baissier' : 'neutre';
async function main() {
  if (process.argv.includes('--test')) { await notify('Test Pipwise2', 'Si tu lis ceci sur ton iPhone, les alertes serveur fonctionnent.', ['white_check_mark']); return; }
  const state = load(), now = Date.now(); state.sent = state.sent || {}; state.pairs = state.pairs || {};
  let list = []; try { const j = await getJSON('https://biquote.io/api/symbols'); const arr = Array.isArray(j) ? j : j && (j.symbols || j.data || j.items || j.instruments) || []; list = [...new Set(arr.map(x => toPair(typeof x === 'string' ? x : x && (x.symbol || x.name || x.code || x.ticker))).filter(Boolean))]; } catch (e) { log('liste des symboles illisible :', e.message); }
  if (list.length < 10) list = [...new Set([...WATCH, 'EUR/USD', 'GBP/USD', 'USD/JPY', 'USD/CHF', 'AUD/USD', 'NZD/USD', 'USD/CAD', 'XAU/USD', 'XAG/USD', 'BTC/USD', 'ETH/USD', 'EUR/GBP', 'EUR/JPY', 'GBP/JPY'])];
  const data = {}, res = await pool(list, 8, async p => { const r = await bars(p, 'd'); if (r.closed.length < 100) throw new Error('historique insuffisant'); data[p] = { d: r.closed, m15: [], m30: [], h1: [], h4: [], live: r.live && r.live.price }; });
  const ok = list.filter((p, i) => res[i].ok); log(ok.length, 'marchés lus sur', list.length);
  if (ok.length < Math.max(3, list.length / 4)) throw new Error('trop peu de données reçues : biquote.io inaccessible depuis GitHub ?');
  const analyse = p => { const o = data[p]; return E.analyse(p, o.d, Date.now(), { h4: o.h4, h1: o.h1, m30: o.m30, m15: o.m15, price: o.live }); };
  const first = {}; for (const p of ok) first[p] = analyse(p);
  const focus = new Set([...WATCH.filter(p => data[p]), ...Object.values(first).filter(a => a.d.trend && a.near <= 3).sort((a, b) => b.score - a.score).slice(0, 10).map(a => a.pair)]);
  await pool([...focus], 5, async p => { const o = data[p]; for (const k of ['m15', 'm30', 'h1', 'h4']) { try { const r = await bars(p, k); o[k] = r.closed; if (r.live) o.live = r.live.price; } catch { /* unité absente : critère « signal » en données insuffisantes */ } } });
  const sent = (key, title, msg, tags) => { const cool = COOL_H * 36e5; if (state.sent[key] && now - state.sent[key] < cool) return null; state.sent[key] = now; return notify(title, msg, tags); };
  const jobs = [], next = {};
  for (const p of ok) {
    const a = focus.has(p) ? analyse(p) : first[p], closed = E.closedFor(p, now);
    const oks = a.checks.filter(c => c.state === 'ok').map(c => c.id), core = a.checks.filter(c => CORE.includes(c.id) && c.state === 'ok').length;
    const zone = a.inZone ? a.inZone.tf + a.inZone.lo.toFixed(E.dec(p)) : '', sig = a.entry ? a.entry.tf + a.entry.t : '';
    const prev = state.pairs[p]; next[p] = { bias: a.bias, verdict: a.verdict, ok: oks, zone, sig: sig || (prev && prev.sig) || '', core };
    if (!prev || closed) { if (prev && closed) next[p] = prev; continue; } // première observation = base de comparaison, jamais d'alerte
    const watched = WATCH.includes(p), px = a.price.toFixed(E.dec(p)), tail = ` Cours indicatif ${px}. Hypothèse, pas un conseil. Score ${a.score}/100, données ${a.quality} %.`;
    if (a.verdict.includes('possible') && (!String(prev.verdict).includes('possible') || (sig && prev.sig !== sig))) jobs.push(sent(`${p}|setup|${sig}`, `${p} : ${a.verdict}`, `${a.entry ? a.entry.signal.name + ' en ' + a.entry.tf + '. ' : ''}${a.reason}${tail}`, ['chart_with_upwards_trend']));
    if (!watched) continue;
    if (prev.bias !== a.bias) jobs.push(sent(`${p}|bias|${a.bias}`, `${p} : structure ${word(a.bias)}`, `Avant : ${word(prev.bias)}. ${a.reason}${tail}`, ['arrows_counterclockwise']));
    if (zone && prev.zone !== zone) jobs.push(sent(`${p}|zone|${zone}`, `${p} : prix dans une zone ${a.inZone.tf}`, `Zone ${a.inZone.lo.toFixed(E.dec(p))} à ${a.inZone.hi.toFixed(E.dec(p))}. Attendre un signal clôturé.${tail}`, ['round_pushpin']));
    if (core >= MIN_CORE && (prev.core || 0) < MIN_CORE) jobs.push(sent(`${p}|crit|${core}`, `${p} : ${core} critères sur 5 validés`, `${a.reason}${tail}`, ['white_check_mark']));
  }
  for (const j of jobs) await j;
  for (const k of Object.keys(state.sent)) if (now - state.sent[k] > 7 * 864e5) delete state.sent[k];
  state.pairs = { ...state.pairs, ...next }; state.at = new Date(now).toISOString(); state.markets = ok.length;
  fs.writeFileSync(STATE, JSON.stringify(state)); log('terminé :', jobs.length, 'alerte(s)');
}
main().catch(e => { console.error('ERREUR :', e.message); process.exit(1); });
