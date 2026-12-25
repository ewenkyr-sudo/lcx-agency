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

module.exports = { PLATFORMS, KEYS, periods, addMonth, monthEnd, splitRow, lines, byModel, costsOf, invoice, zero, add };
