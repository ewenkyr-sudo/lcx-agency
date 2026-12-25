// ============ FINANCES ============
// Compte principal : suivi complet. Autres admins : seulement leurs modèles et leur part (le reste n'est jamais envoyé).
const express = require('express');
const pool = require('../db/pool');
const { authMiddleware, adminOnly } = require('../middlewares/auth');
const { loadRows, safe } = require('../services/platform-rows');
const { isOwner } = require('../services/finance/access');
const { loadConfig, loadBilled, parisDate } = require('../services/finance/data');
const F = require('../services/finance/compute');
const { readInvoice, norm } = require('../services/finance/pdf');

const router = express.Router();
const wrap = fn => (req, res) => fn(req, res).catch(e => {
  if (!e.status) console.error('[FINANCES]', e);
  res.status(e.status || 500).json({ error: e.status ? e.message : 'Erreur serveur' });
});
const fail = (status, msg) => Object.assign(new Error(msg), { status });
const isMonth = m => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(m || ''));
const r0 = o => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === 'number' && k !== 'model_id' ? Math.round(v) : v]));
const parisDay = d => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris' }).format(new Date(d));
const sumOf = list => list.reduce((a, l) => F.add(a, l), F.zero());

router.use(authMiddleware, adminOnly, (req, res, next) => isOwner(req).then(o => { req.finOwner = o; next(); }).catch(next));
const ownerOnly = (req, res, next) => (req.finOwner ? next() : res.status(403).json({ error: 'Réservé au compte principal' }));

router.get('/', wrap(async (req, res) => {
  const a = req.agencyId, today = parisDate(0), cur = today.slice(0, 7);
  const month = isMonth(req.query.month) && req.query.month <= cur ? req.query.month : cur;
  // la vue d'ensemble suit from/to, les factures suivent month
  const isDay = d => /^\d{4}-\d{2}-\d{2}$/.test(String(d || '')) && !isNaN(Date.parse(d)) && new Date(d).toISOString().slice(0, 10) === d;
  let from = cur + '-01', to = today;
  if (req.query.from || req.query.to) {
    from = req.query.from; to = req.query.to;
    if (!isDay(from) || !isDay(to)) throw fail(400, 'Dates invalides');
    if (from > to) [from, to] = [to, from];
    if (to > today) to = today;
    if (from > to) from = to;
    if (F.daysBetween(from, to) > 800) throw fail(400, 'Choisis une période de 2 ans maximum');
  }
  // le 1er du mois, « ce mois » tient sur un seul jour : on garde quand même la vue du mois
  const R = F.range(from, to, today);
  if (from === cur + '-01' && to === today && today.slice(8) === '01' && req.query.whole === '1') Object.assign(R, { month: cur, prev: { from: F.addMonth(cur, -1) + '-01', to: F.addMonth(cur, -1) + '-01' } });
  const { cfgs, settings, costs } = await loadConfig(a);
  const owner = req.finOwner, me = req.user.id;
  const mine = id => { const c = cfgs[id]; return !!c && c.manager !== 'me' && c.partner_user_id === me; };
  const scope = owner ? null : Object.keys(cfgs).map(Number).filter(mine);

  const first = [F.addMonth(cur, -11) + '-01', month + '-01', R.prev.from.slice(0, 7) + '-01'].sort()[0];
  const rows = await loadRows(a, first, today, scope);
  const billed = await loadBilled(a, settings);
  const estimated = F.lines(rows, cfgs).filter(l => l.d <= today);        // chatting aux % des réglages
  const all = F.applyInvoices(estimated, billed, cfgs, scope);             // chatting des factures PDF quand on les a
  const inMonth = all.filter(l => l.d.slice(0, 7) === month);           // factures
  const inRange = all.filter(l => l.d >= R.from && l.d <= R.to);
  const total = sumOf(inRange);
  const myNet = list => list.reduce((s, l) => { const c = cfgs[l.model_id]; return s + (c && c.manager !== 'partner' ? l.net : 0); }, 0);

  const prevList = all.filter(l => l.d >= R.prev.from && l.d <= R.prev.to);
  const costsFor = (list, f, t) => F.costsRange(costs, f, t, today, !!R.month, m => myNet(list.filter(l => l.d.slice(0, 7) === m)));
  const prevTotal = sumOf(prevList);

  // modèles : un associé ne reçoit ni la part du compte principal ni les % des autres
  const view = m => {
    const c = cfgs[m.model_id] || null;
    const hide = o => { const x = r0(o); if (!owner) { delete x.me; delete x.todo; } return x; };
    const o = hide({ ...m, platforms: undefined });
    o.platforms = Object.fromEntries(Object.entries(m.platforms).map(([k, v]) => [k, hide(v)]));
    o.manager = c ? c.manager : null;
    if (owner) {
      o.partner_name = c && c.manager !== 'me' ? c.partner_name : null;
      o.partner_user_id = c ? c.partner_user_id : null;
      const rv = m.platforms.reveal, want = c ? (c.model_pct || {}).reveal : null;
      if (rv && rv.net > 0 && rv.model > 0 && want != null) {
        const real = rv.model / rv.net * 100;
        if (Math.abs(real - want) > 1) o.reveal_gap = { real: Math.round(real * 10) / 10, want: Number(want), cents: Math.round(rv.model - rv.net * want / 100) };
      }
    }
    return o;
  };
  const models = F.byModel(inRange).map(view);

  const evolution = [];
  for (let m = F.addMonth(cur, -11); m <= cur; m = F.addMonth(m, 1)) {
    const list = all.filter(l => l.d.slice(0, 7) === m), t = r0(sumOf(list));
    if (!owner) { evolution.push({ month: m, net: t.net, partner: t.partner }); continue; }
    const cost = Math.round(F.costsOf(costs, m, myNet(list)).reduce((s, c) => s + c.amount, 0));
    evolution.push({ month: m, net: t.net, model: t.model, chatting: t.chatting, partner: t.partner, todo: t.todo, costs: t.net ? cost : 0, me: t.me - (t.net ? cost : 0) });
  }

  // factures de chatting
  const saved = Object.fromEntries((await pool.query(
    `SELECT *, to_char(period_start,'YYYY-MM-DD') k FROM finance_invoices WHERE agency_id = $1 AND to_char(period_start,'YYYY-MM') = $2`, [a, month])).rows.map(r => [r.k, r]));
  const invoices = F.periods(month).map(p => {
    const i = F.invoice(inMonth, p, cfgs, settings.shared_payback), s = saved[p.start] || {};
    const bill = billed.find(b => b.start === p.start), real = !!(bill && bill.complete);
    const est = F.invoice(estimated, p, cfgs, settings.shared_payback);
    const snap = s.paid_at && s.snapshot ? s.snapshot : null;
    const owed = snap && !real ? snap.owed || {} : i.owed;
    const base = { start: i.start, end: i.end, due: i.due, status: s.paid_at ? 'paid' : today <= i.end ? 'open' : 'due' };
    if (!owner) return { ...base, owed: owed[me] || 0, paid_back: !!(s.partners_paid || {})[me], real, models: i.models };
    return { ...base, expected: snap ? snap.expected : est.expected, real, pdf: s.pdf ? pdfView(s.pdf, bill, est) : null, amount: s.amount_cents ?? null, paid_at: s.paid_at || null, models: i.models,
      owed: Object.entries(owed).map(([id, v]) => ({ user_id: +id, name: (Object.values(cfgs).find(c => c.partner_user_id === +id) || {}).partner_name || 'Associé', amount: v, paid: !!(s.partners_paid || {})[id] })) };
  });

  // connexions coupées : les chiffres de ces modèles sont incomplets
  const stale = [];
  for (const [table, platform] of [['mym_accounts', 'MyM'], ['of_accounts', 'OnlyFans']]) {
    (await safe(`SELECT m.name, a.last_sync_at FROM ${table} a JOIN models m ON m.id = a.model_id
      WHERE a.status = 'expired' AND (m.agency_id = $1 OR m.agency_id IS NULL) AND ($2::int[] IS NULL OR m.id = ANY($2::int[]))`, [a, scope]))
      .filter(r => !r.last_sync_at || parisDay(r.last_sync_at) <= R.to)
      .forEach(r => stale.push({ name: r.name, platform, since: r.last_sync_at }));
  }

  const out = { owner, month, current: cur, first_month: F.addMonth(cur, -11), today, range: R, chatting_name: settings.chatting_name, billed: billed.filter(b => b.complete && b.start <= R.to && b.end >= R.from).map(b => ({ start: b.start, end: b.end })).sort((x, y) => (x.start < y.start ? -1 : 1)), models, evolution, invoices, stale };
  const t = r0(total), pt = r0(prevTotal);
  if (!owner) return res.json({ ...out, total: { net: t.net, ca: t.ca, model: t.model, chatting: t.chatting, partner: t.partner }, prev: { net: pt.net, partner: pt.partner } });

  const costList = costsFor(inRange, R.from, R.to).map(r0), costSum = costList.reduce((s, c) => s + c.amount, 0);
  // mois entamé : frais complets des deux côtés
  const prevCosts = Math.round((R.month ? F.costsOf(costs, R.prev.from.slice(0, 7), myNet(prevList)) : costsFor(prevList, R.prev.from, R.prev.to)).reduce((s, c) => s + c.amount, 0));
  const partners = {};
  for (const l of inRange) if (l.partner) { const c = cfgs[l.model_id]; const k = c.partner_user_id || 0; (partners[k] = partners[k] || { user_id: k, name: c.partner_name || 'Associé', amount: 0 }).amount += l.partner; }
  const settled = Object.fromEntries((await pool.query('SELECT * FROM finance_settlements WHERE agency_id = $1 AND month = $2', [a, R.month || ''])).rows.map(r => [r.kind + r.ref, r]));
  const names = invoices.some(i => i.pdf && i.pdf.unmatched.length) ? (await pool.query('SELECT id, name FROM models WHERE agency_id = $1 OR agency_id IS NULL ORDER BY name', [a])).rows : [];
  res.json({
    ...out, crm_models: names, total: { ...t, costs: costSum, left: t.me - costSum }, prev: { net: pt.net, left: pt.me - prevCosts }, costs: costList,
    partners: Object.values(partners).map(r0).map(p => ({ ...p, settled: settled['partner' + p.user_id]?.amount_cents ?? null })),
    settled_models: Object.fromEntries(Object.values(settled).filter(s => s.kind === 'model').map(s => [s.ref, s.amount_cents])),
  });
}));

// ---------- réglages (compte principal) ----------
router.get('/config', ownerOnly, wrap(async (req, res) => {
  const { cfgs, settings, costs } = await loadConfig(req.agencyId);
  const models = (await pool.query('SELECT id, name FROM models WHERE (agency_id = $1 OR agency_id IS NULL) ORDER BY name', [req.agencyId])).rows;
  const people = (await pool.query(
    `SELECT DISTINCT u.id, u.display_name FROM users u LEFT JOIN agency_memberships am ON am.user_id = u.id AND am.agency_id = $1 AND am.is_active
     WHERE (u.agency_id = $1 OR am.agency_id = $1) AND COALESCE(am.role, u.role) IN ('admin','super_admin') AND u.id <> $2 ORDER BY u.display_name`, [req.agencyId, req.user.id])).rows;
  res.json({
    settings: { chatting_name: settings.chatting_name, shared_payback: Number(settings.shared_payback), remind: settings.remind }, costs, people,
    models: models.map(m => { const c = cfgs[m.id]; return { id: m.id, name: m.name, set: !!c, manager: c ? c.manager : 'me', partner_user_id: c ? c.partner_user_id : null, partner_pct: c && c.partner_pct != null ? Number(c.partner_pct) : null, model_pct: c ? c.model_pct : {}, chatting_pct: c ? c.chatting_pct : {} }; }),
  });
}));

const pct = (v, label) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(',', '.').replace('%', ''));
  if (!(n >= 0 && n <= 100)) throw fail(400, `${label} : mets un pourcentage entre 0 et 100`);
  return n;
};
router.put('/config', ownerOnly, wrap(async (req, res) => {
  const b = req.body || {}, a = req.agencyId, list = Array.isArray(b.models) ? b.models : [];
  const ids = new Set((await pool.query('SELECT id FROM models WHERE (agency_id = $1 OR agency_id IS NULL)', [a])).rows.map(r => r.id));
  const people = new Set((await pool.query('SELECT u.id FROM users u LEFT JOIN agency_memberships am ON am.user_id = u.id AND am.agency_id = $1 WHERE u.agency_id = $1 OR am.agency_id = $1', [a])).rows.map(r => r.id));
  const clean = list.map(m => {
    const id = Number(m.id), name = String(m.name || 'Modèle');
    if (!ids.has(id)) throw fail(404, 'Modèle introuvable');
    const manager = ['me', 'shared', 'partner'].includes(m.manager) ? m.manager : 'me';
    const partner = manager === 'me' ? null : Number(m.partner_user_id) || null;
    if (manager !== 'me' && !people.has(partner)) throw fail(400, `${name} : choisis l'associé`);
    const mp = {}, cp = {};
    for (const p of F.PLATFORMS) {
      const x = pct((m.model_pct || {})[p], name), y = pct((m.chatting_pct || {})[p], name);
      if (x !== null) mp[p] = x;
      if (y !== null) cp[p] = y;
    }
    const pp = manager === 'shared' ? pct(m.partner_pct, name) : null;
    if (manager === 'shared' && pp === null) throw fail(400, `${name} : mets le % de l'associé`);
    for (const p of F.PLATFORMS) if ((mp[p] || 0) + (cp[p] || 0) + (pp || 0) > 100) throw fail(400, `${name} : le total dépasse 100 %`);
    return [id, a, manager, partner, pp, JSON.stringify(mp), JSON.stringify(cp)];
  });
  const s = b.settings || {}, payback = pct(s.shared_payback, 'Chatting des modèles communes') || 0;
  const costs = (Array.isArray(b.costs) ? b.costs : []).filter(c => String(c.label || '').trim()).map(c => {
    const label = String(c.label).trim().slice(0, 80);
    if (!isMonth(c.from_month) || (c.to_month && !isMonth(c.to_month))) throw fail(400, `${label} : mois invalide`);
    const amount = c.monthly === '' || c.monthly == null ? null : Math.round(Number(String(c.monthly).replace(',', '.')) * 100), p = pct(c.pct, label);
    if (amount !== null && !(amount >= 0 && amount < 1e9)) throw fail(400, `${label} : montant invalide`);
    if (amount === null && p === null) throw fail(400, `${label} : mets un montant ou un %`);
    return [a, label, amount, p, c.from_month, c.to_month || null];
  });
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    for (const v of clean) await db.query(
      `INSERT INTO finance_models (model_id, agency_id, manager, partner_user_id, partner_pct, model_pct, chatting_pct) VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (model_id) DO UPDATE SET agency_id=$2, manager=$3, partner_user_id=$4, partner_pct=$5, model_pct=$6, chatting_pct=$7, updated_at=NOW()`, v);
    await db.query(`INSERT INTO finance_settings (agency_id, chatting_name, shared_payback, remind) VALUES ($1,$2,$3,$4)
       ON CONFLICT (agency_id) DO UPDATE SET chatting_name=$2, shared_payback=$3, remind=$4`, [a, String(s.chatting_name || '').trim().slice(0, 80) || null, payback, s.remind !== false]);
    await db.query('DELETE FROM finance_costs WHERE agency_id = $1', [a]);
    for (const v of costs) await db.query('INSERT INTO finance_costs (agency_id, label, monthly_cents, pct, from_month, to_month) VALUES ($1,$2,$3,$4,$5,$6)', v);
    await db.query('COMMIT');
  } catch (e) { await db.query('ROLLBACK').catch(() => {}); throw e; } finally { db.release(); }
  res.json({ ok: true });
}));

// ---------- factures de chatting (compte principal) ----------
// comparaison compte par compte entre la facture et ce que le CRM attendait
function pdfView(pdf, bill, est) {
  const o = { number: pdf.number, total: pdf.total_cents, currency: pdf.currency, rate: pdf.rate, amount: pdf.amount_cents, unmatched: [], compare: [] };
  if (!bill) return o;
  o.unmatched = bill.items.filter(i => !i.model_id || !i.platform).map(i => ({ account: i.account, model_id: i.model_id, platform: i.platform, cents: Math.round(i.cents) }));
  const c = {}, at = (id, name, p) => c[id + '|' + p] = c[id + '|' + p] || { model_id: id, name, platform: p, expected: 0, billed: 0 };
  for (const m of est.models) for (const [p, v] of Object.entries(m.platforms)) at(m.model_id, m.name, p).expected += v;
  for (const i of bill.items) if (i.model_id && i.platform) at(i.model_id, i.name, i.platform).billed += i.cents;
  o.compare = Object.values(c).map(r0).sort((x, y) => Math.abs(y.billed - y.expected) - Math.abs(x.billed - x.expected));
  return o;
}

router.post('/invoices/pdf', ownerOnly, express.raw({ type: 'application/pdf', limit: '5mb' }), wrap(async (req, res) => {
  if (!Buffer.isBuffer(req.body) || req.body.slice(0, 1024).indexOf('%PDF-') < 0) throw fail(400, 'Choisis un fichier PDF');
  const { start, end, ...pdf } = await readInvoice(req.body);
  if (end >= parisDate(0)) throw fail(400, 'La période de cette facture n\'est pas terminée');
  await pool.query(`INSERT INTO finance_invoices (agency_id, period_start, pdf, amount_cents) VALUES ($1,$2,$3,$4)
    ON CONFLICT (agency_id, period_start) DO UPDATE SET pdf = $3, amount_cents = $4`, [req.agencyId, start, JSON.stringify(pdf), pdf.amount_cents]);
  res.json({ ok: true, start });
}));
router.delete('/invoices/:start/pdf', ownerOnly, wrap(async (req, res) => {
  if (!/^\d{4}-\d{2}-(01|15)$/.test(req.params.start)) throw fail(400, 'Période invalide');
  await pool.query('UPDATE finance_invoices SET pdf = NULL, amount_cents = NULL WHERE agency_id = $1 AND period_start = $2', [req.agencyId, req.params.start]);
  res.json({ ok: true });
}));
// compte de la facture non reconnu : à quel modèle et quelle plateforme il correspond (retenu pour les suivantes)
router.put('/invoices/account', ownerOnly, wrap(async (req, res) => {
  const b = req.body || {}, a = req.agencyId, key = norm(b.account), id = Number(b.model_id);
  if (!key || key.length > 120 || !F.PLATFORMS.includes(b.platform)) throw fail(400, 'Choisis le modèle et la plateforme');
  if (!(await pool.query('SELECT 1 FROM models WHERE id = $1 AND (agency_id = $2 OR agency_id IS NULL)', [id || 0, a])).rows[0]) throw fail(404, 'Modèle introuvable');
  await pool.query(`INSERT INTO finance_settings (agency_id, aliases) VALUES ($1, $2) ON CONFLICT (agency_id) DO UPDATE SET aliases = finance_settings.aliases || $2`, [a, JSON.stringify({ [key]: { model_id: id, platform: b.platform } })]);
  res.json({ ok: true });
}));

router.put('/invoices/:start', ownerOnly, wrap(async (req, res) => {
  const start = String(req.params.start), a = req.agencyId, b = req.body || {};
  const p = isMonth(start.slice(0, 7)) && F.periods(start.slice(0, 7)).find(x => x.start === start);
  if (!p) throw fail(400, 'Période invalide');
  await pool.query('INSERT INTO finance_invoices (agency_id, period_start) VALUES ($1,$2) ON CONFLICT DO NOTHING', [a, start]);
  if (b.amount !== undefined) {
    const v = b.amount === null || b.amount === '' ? null : Math.round(Number(String(b.amount).replace(/\s/g, '').replace(',', '.')) * 100);
    if (v !== null && !(v >= 0 && v < 1e9)) throw fail(400, 'Montant invalide');
    await pool.query('UPDATE finance_invoices SET amount_cents = $3 WHERE agency_id = $1 AND period_start = $2', [a, start, v]);
  }
  if (b.paid !== undefined) {
    let snap = null;
    if (b.paid) {
      if (parisDate(0) <= p.end) throw fail(400, 'La période n\'est pas encore terminée');
      const { cfgs, settings } = await loadConfig(a);
      const est = F.lines(await loadRows(a, p.start, p.end), cfgs).filter(l => l.d >= p.start && l.d <= p.end);
      const real = F.applyInvoices(est, (await loadBilled(a, settings)).filter(x => x.start === start), cfgs);
      snap = JSON.stringify({ expected: F.invoice(est, p, cfgs, 0).expected, owed: F.invoice(real, p, cfgs, settings.shared_payback).owed });
    }
    await pool.query('UPDATE finance_invoices SET paid_at = CASE WHEN $3 THEN NOW() ELSE NULL END, snapshot = $4 WHERE agency_id = $1 AND period_start = $2', [a, start, !!b.paid, snap]);
  }
  if (b.partner !== undefined) {
    const id = String(Number(b.partner) || 0);
    if (b.partner_paid) await pool.query(`UPDATE finance_invoices SET partners_paid = partners_paid || jsonb_build_object($3::text, NOW()) WHERE agency_id = $1 AND period_start = $2`, [a, start, id]);
    else await pool.query(`UPDATE finance_invoices SET partners_paid = partners_paid - $3::text WHERE agency_id = $1 AND period_start = $2`, [a, start, id]);
  }
  res.json({ ok: true });
}));

// ---------- « réglé » (compte principal) ; pour une modèle, le paiement apparaît aussi dans ses stats ----------
const NOTE = 'Réglé dans Finances';
router.put('/settle', ownerOnly, wrap(async (req, res) => {
  const { month, kind, done } = req.body || {}, a = req.agencyId, ref = Number(req.body?.ref), amount = Math.round(Number(req.body?.amount));
  if (!isMonth(month) || !['model', 'partner'].includes(kind) || !Number.isInteger(ref) || (done && !Number.isFinite(amount))) throw fail(400, 'Demande invalide');
  if (kind === 'model' && !(await pool.query('SELECT 1 FROM models WHERE id = $1 AND (agency_id = $2 OR agency_id IS NULL)', [ref, a])).rows[0]) throw fail(404, 'Modèle introuvable');
  if (kind === 'model') await pool.query('DELETE FROM payments WHERE model_id = $1 AND month = $2 AND agency_id = $3 AND notes = $4', [ref, month, a, NOTE]);
  if (done) {
    await pool.query(`INSERT INTO finance_settlements (agency_id, month, kind, ref, amount_cents) VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT (agency_id, month, kind, ref) DO UPDATE SET amount_cents = $5, settled_at = NOW()`, [a, month, kind, ref, amount]);
    if (kind === 'model') await pool.query(`INSERT INTO payments (model_id, month, amount, status, notes, agency_id) VALUES ($1,$2,$3,'paid',$4,$5)`, [ref, month, amount / 100, NOTE, a]);
  } else await pool.query('DELETE FROM finance_settlements WHERE agency_id = $1 AND month = $2 AND kind = $3 AND ref = $4', [a, month, kind, ref]);
  res.json({ ok: true });
}));

module.exports = router;
