// Calcul des partages. Tous les pourcentages s'appliquent au net, après la commission de la plateforme :
//   net = modèle + chatting + associé + compte principal
// Modèle d'un associé solo : le compte principal ne touche rien, le reste va à l'associé.
const PLATFORMS = ['reveal', 'telegram', 'mym', 'onlyfans'];
const num = v => (v === null || v === undefined || v === '' ? null : Number(v));

const monthEnd = m => new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7), 0)).toISOString().slice(0, 10);
const addMonth = (m, n) => new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7) - 1 + n, 1)).toISOString().slice(0, 7);

// factures de chatting : ventes du 1 au 14 (reçue le 15), puis du 15 à la fin du mois (reçue le 1er du mois suivant)
function periods(month) {
  return [
    { start: month + '-01', end: month + '-14', due: month + '-15' },
    { start: month + '-15', end: monthEnd(month), due: addMonth(month, 1) + '-01' },
  ];
}

// une ligne de vente -> { net, model, chatting, partner, me, todo }
function splitRow(platform, r, cfg) {
  const net = Number(r.net) || 0;
  const out = { net, ca: Number(r.ht) || 0, model: 0, chatting: 0, partner: 0, me: 0, todo: 0 };
  const pct = cfg ? num((cfg.model_pct || {})[platform]) : null;
  // Reveal partage lui-même : on prend ce que la modèle a vraiment touché
  const real = platform === 'reveal' && Number(r.model_share) > 0 ? Number(r.model_share) : null;
  if (!cfg || pct === null) { out.todo = net; return out; }
  out.model = real !== null ? real : net * pct / 100;
  out.chatting = net * (num((cfg.chatting_pct || {})[platform]) || 0) / 100;
  const rest = net - out.model - out.chatting;
  if (cfg.manager === 'partner') out.partner = rest;
  else if (cfg.manager === 'shared') { out.partner = net * (num(cfg.partner_pct) || 0) / 100; out.me = rest - out.partner; }
  else out.me = rest;
  return out;
}

const KEYS = ['net', 'ca', 'model', 'chatting', 'partner', 'me', 'todo'];
const zero = () => Object.fromEntries(KEYS.map(k => [k, 0]));
const add = (a, b) => { for (const k of KEYS) a[k] += b[k]; return a; };

// aplatit les 4 plateformes : { d, platform, model_id, name, ...partage }
function lines(rows, cfgs) {
  const out = [];
  for (const p of PLATFORMS) for (const r of rows[p] || []) {
    if (!Number(r.net) && !Number(r.ht)) continue;
    out.push({ d: r.d, platform: p, model_id: r.model_id || null, name: r.name || 'Sans modèle', ...splitRow(p, r, r.model_id ? cfgs[r.model_id] : null) });
  }
  return out;
}

function byModel(list) {
  const m = {};
  for (const l of list) {
    const k = l.model_id ? 'm' + l.model_id : 'x:' + l.name;
    const o = m[k] = m[k] || { model_id: l.model_id, name: l.name, ...zero(), platforms: {} };
    add(o, l);
    add(o.platforms[l.platform] = o.platforms[l.platform] || zero(), l);
  }
  return Object.values(m).sort((a, b) => b.net - a.net);
}

// période affichée : mois calendaire (complet ou en cours) ou dates libres, avec la période de comparaison
const addDays = (d, n) => new Date(Date.parse(d + 'T12:00:00Z') + n * 86400000).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(b + 'T12:00:00Z') - Date.parse(a + 'T12:00:00Z')) / 86400000) + 1;
function range(from, to, today) {
  const m = from.slice(0, 7), days = daysBetween(from, to), end = monthEnd(m);
  const full = from.slice(8) === '01' && (to === end || (to === today && to.slice(0, 7) === m && m === today.slice(0, 7) && days > 1));
  if (full) {
    const p = addMonth(m, -1), pe = monthEnd(p), same = p + to.slice(7);
    return { from, to, days, month: m, prev: { from: p + '-01', to: to === end || same > pe ? pe : same } };
  }
  if (from.slice(5) === '01-01' && days > 31) return { from, to, days, month: null, prev: { from: (from.slice(0, 4) - 1) + '-01-01', to: addDays((to.slice(0, 4) - 1) + to.slice(4, 7) + '-01', +to.slice(8) - 1) } };
  const shift = days === 1 ? 1 : days <= 7 ? 7 : days;   // une semaine entamée se compare aux mêmes jours de la semaine d'avant
  return { from, to, days, month: null, prev: { from: addDays(from, -shift), to: addDays(to, -shift) } };
}

// ?from=&to= (ou « ce mois » par défaut) -> période validée
function readRange(q, today) {
  const bad = msg => Object.assign(new Error(msg), { status: 400 }), cur = today.slice(0, 7);
  const isDay = d => /^\d{4}-\d{2}-\d{2}$/.test(String(d || '')) && !isNaN(Date.parse(d)) && new Date(d).toISOString().slice(0, 10) === d;
  let from = cur + '-01', to = today;
  if (q.from || q.to) {
    from = q.from; to = q.to;
    if (!isDay(from) || !isDay(to)) throw bad('Dates invalides');
    if (from > to) [from, to] = [to, from];
    if (to > today) to = today;
    if (from > to) from = to;
    if (daysBetween(from, to) > 800) throw bad('Choisis une période de 2 ans maximum');
  }
  const R = range(from, to, today), p = addMonth(cur, -1) + '-01';
  // le 1er du mois, « ce mois » tient sur un seul jour : on garde quand même la vue du mois
  if (from === cur + '-01' && to === today && today.slice(8) === '01' && q.whole === '1') Object.assign(R, { month: cur, prev: { from: p, to: p } });
  return R;
}

// frais sur une période : au prorata des jours, sauf les mois complets et le mois en cours quand la période part d'un 1er du mois
function costsRange(costs, from, to, today, wholeMonth, netOf) {
  const out = {};
  for (let m = from.slice(0, 7); m <= to.slice(0, 7); m = addMonth(m, 1)) {
    const s = from > m + '-01' ? from : m + '-01', end = monthEnd(m), e = to < end ? to : end;
    const whole = s === m + '-01' && (e === end || (e === today && (wholeMonth || (from < s && from.slice(8) === '01'))));
    const part = whole ? 1 : daysBetween(s, e) / +end.slice(8);
    for (const c of costsOf(costs, m, 0)) (out[c.id] = out[c.id] || { ...c, amount: 0 }).amount += c.amount * part;
    const net = netOf(m);
    for (const c of costsOf(costs.map(x => ({ ...x, monthly_cents: 0 })), m, net)) out[c.id].amount += c.amount;
  }
  return Object.values(out);
}

// frais du compte principal pour un mois ; net = net de ses modèles
function costsOf(costs, month, net) {
  return costs.filter(c => c.from_month <= month && (!c.to_month || c.to_month >= month))
    .map(c => ({ id: c.id, label: c.label, amount: (Number(c.monthly_cents) || 0) + net * (Number(c.pct) || 0) / 100 }));
}

// facture de chatting d'une période : attendu, détail par modèle et ce que chaque associé doit renvoyer
function invoice(list, period, cfgs, sharedPayback) {
  const inP = list.filter(l => l.d >= period.start && l.d <= period.end);
  const owed = {};
  for (const l of inP) {
    const c = cfgs[l.model_id];
    if (!c || !c.partner_user_id || c.manager === 'me') continue;
    const part = c.manager === 'partner' ? 1 : (Number(sharedPayback) || 0) / 100;
    if (part) owed[c.partner_user_id] = (owed[c.partner_user_id] || 0) + l.chatting * part;
  }
  for (const k in owed) owed[k] = Math.round(owed[k]);
  const models = byModel(inP).filter(m => m.chatting > 0).map(m => ({
    model_id: m.model_id, name: m.name, net: Math.round(m.net), chatting: Math.round(m.chatting),
    platforms: Object.fromEntries(Object.entries(m.platforms).filter(([, v]) => v.chatting > 0).map(([k, v]) => [k, Math.round(v.chatting)])),
  }));
  return { ...period, expected: Math.round(inP.reduce((s, l) => s + l.chatting, 0)), owed, models };
}

// facture PDF -> comptes reliés à un modèle et une plateforme, en centimes d'euro (au prorata du montant vraiment payé)
function matchLines(start, pdf, amountCents, models, aliases) {
  const { platformOf, modelOf, norm } = require('./pdf');
  const paid = amountCents != null ? amountCents : pdf.amount_cents, sum = pdf.lines.reduce((s, l) => s + l.fee_cents, 0);
  const items = pdf.lines.map(l => {
    const al = aliases[norm(l.account)] || {}, id = al.model_id || modelOf(l.account, models), m = models.find(x => x.id === id);
    return { account: l.account, model_id: m ? m.id : null, name: m ? m.name : null, platform: al.platform || platformOf(l.account), pct: l.pct, cents: sum ? l.fee_cents / sum * paid : 0 };
  });
  return { start, end: periods(start.slice(0, 7)).find(p => p.start === start).end, complete: items.every(i => i.model_id && i.platform), items };
}

// remplace le chatting estimé par celui de la facture ; la différence va à celui qui touche le reste.
// Une facture dont un compte n'est pas encore relié n'est pas appliquée.
function applyInvoices(list, billed, cfgs, scope) {
  let out = list;
  for (const b of billed) {
    if (!b.complete) continue;
    const real = {}, groups = {};
    for (const i of b.items) if (!scope || scope.includes(i.model_id)) { const k = i.model_id + '|' + i.platform; (real[k] = real[k] || { ...i, cents: 0 }).cents += i.cents; }
    const inP = l => l.d >= b.start && l.d <= b.end && l.model_id;
    for (const l of out) if (inP(l)) { const k = l.model_id + '|' + l.platform, g = groups[k] = groups[k] || { est: 0, net: 0, n: 0 }; g.est += l.chatting; g.net += Math.max(0, l.net); g.n++; }
    const move = (l, c) => {
      const diff = c - l.chatting, cfg = cfgs[l.model_id], o = { ...l, chatting: c };
      const to = l.net > 0 && (!cfg || num((cfg.model_pct || {})[l.platform]) === null) ? 'todo' : cfg && cfg.manager === 'partner' ? 'partner' : 'me';
      o[to] -= diff;
      return o;
    };
    out = out.map(l => {
      if (!inP(l)) return l;
      const k = l.model_id + '|' + l.platform, g = groups[k], r = real[k] ? real[k].cents : 0;
      return move(l, r * (g.est > 0 ? l.chatting / g.est : g.net > 0 ? Math.max(0, l.net) / g.net : 1 / g.n));
    });
    // facturé sans aucune vente connue ici (compte déconnecté) : le coût compte quand même
    for (const k in real) if (!groups[k] && real[k].cents) out.push(move({ d: b.end, platform: real[k].platform, model_id: real[k].model_id, name: real[k].name, ...zero() }, real[k].cents));
  }
  return out;
}

module.exports = { readRange, matchLines, applyInvoices, range, costsRange, addDays, daysBetween, PLATFORMS, KEYS, periods, addMonth, monthEnd, splitRow, lines, byModel, costsOf, invoice, zero, add };
