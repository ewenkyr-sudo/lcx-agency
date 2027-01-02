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
  const R = F.readRange(req.query, today);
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

// ============ FACTURES AUX MODÈLES (QONTO) — compte principal ============
// OnlyFans, MyM et Telegram : la modèle encaisse, puis te paie ta part + le chatting sur facture.
// Reveal paie lui-même l'agence : pas de facture. Modèle solo d'un associé : c'est lui qui facture.
const Q = require('../services/finance/qonto');
const BILL_PLATS = ['onlyfans', 'mym', 'telegram'];
const PLAT_NAME = { onlyfans: 'OnlyFans', mym: 'MyM', telegram: 'Telegram' };
const eur = c => (c / 100).toLocaleString('fr-FR', { style: 'currency', currency: 'EUR' });
const monthLabel = m => new Date(m + '-15T12:00:00Z').toLocaleDateString('fr-FR', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const normTxt = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

async function dueFor(a, month, today) {
  const { cfgs, settings } = await loadConfig(a);
  const end = F.monthEnd(month) < today ? F.monthEnd(month) : today;
  const rows = await loadRows(a, month + '-01', end, null);
  const billed = await loadBilled(a, settings);
  const all = F.applyInvoices(F.lines(rows, cfgs).filter(l => l.d <= today), billed, cfgs, null).filter(l => l.d.slice(0, 7) === month);
  const out = {};
  for (const l of all) {
    const c = cfgs[l.model_id];
    if (!c || c.manager === 'partner' || !BILL_PLATS.includes(l.platform)) continue;
    const o = out[l.model_id] = out[l.model_id] || { model_id: l.model_id, name: l.name, plats: {} };
    const p = o.plats[l.platform] = o.plats[l.platform] || { net: 0, cents: 0 };
    p.net += l.net; p.cents += l.me + l.chatting;
  }
  return Object.values(out).map(o => {
    const lines = BILL_PLATS.filter(p => o.plats[p] && Math.round(o.plats[p].cents) > 0).map(p => {
      const x = o.plats[p], cents = Math.round(x.cents), pc = x.net ? Math.round(x.cents / x.net * 1000) / 10 : 0;
      return { platform: p, cents, net: Math.round(x.net), title: `Gestion ${PLAT_NAME[p]} ${monthLabel(month)}`,
        description: `Gestion du compte ${PLAT_NAME[p]} et chatting, ${monthLabel(month)} : ${String(pc).replace('.', ',')} % du net (${eur(Math.round(x.net))})` };
    });
    return { model_id: o.model_id, name: o.name, lines, cents: lines.reduce((s, l) => s + l.cents, 0) };
  }).filter(o => o.cents > 0).sort((x, y) => y.cents - x.cents);
}

const clientOk = c => !!c && (c.kind === 'company' ? !!c.company : !!(c.first_name && c.last_name)) && !!(c.street && c.zip && c.city);
const maskIban = i => (i ? i.slice(0, 4) + ' •••• ' + i.slice(-4) : null);

// virement reçu qui correspond à une facture : même montant, et si possible le nom de la modèle dans le libellé
function matchTx(bill, txs, used, client) {
  const names = [bill.name, client && client.last_name, client && client.company].filter(Boolean).map(normTxt).filter(n => n.length > 2);
  const from = new Date(bill.created_at).getTime() - 30 * 864e5;
  const c = txs.filter(t => !used.has(t.id) && Number(t.amount_cents) === bill.amount_cents && (!t.settled_at || new Date(t.settled_at).getTime() >= from));
  const named = c.find(t => names.some(n => normTxt([t.label, t.reference, t.note].join(' ')).includes(n)));
  const t = named || c[0];
  return t ? { id: t.id, label: t.label, reference: t.reference, day: t.settled_at ? parisDay(t.settled_at) : null, sure: !!named } : null;
}

async function billsView(a, month, today) {
  const { row } = await Q.load(a);
  const [due, saved, clients, models, owed, txs] = await Promise.all([
    dueFor(a, month, today),
    pool.query('SELECT * FROM finance_bills WHERE agency_id = $1 AND month = $2', [a, month]),
    pool.query('SELECT * FROM finance_clients WHERE agency_id = $1', [a]),
    pool.query('SELECT id, name FROM models WHERE agency_id = $1 OR agency_id IS NULL', [a]),
    pool.query(`SELECT b.*, m.name FROM finance_bills b JOIN models m ON m.id = b.model_id WHERE b.agency_id = $1 AND b.status IN ('draft','unpaid') ORDER BY b.month, m.name`, [a]),
    pool.query('SELECT * FROM finance_qonto_tx WHERE agency_id = $1 ORDER BY settled_at DESC NULLS LAST LIMIT 300', [a]),
  ]);
  const cl = Object.fromEntries(clients.rows.map(c => [c.model_id, c])), sv = Object.fromEntries(saved.rows.map(b => [b.model_id, b]));
  const used = new Set((await pool.query('SELECT tx_id FROM finance_bills WHERE agency_id = $1 AND tx_id IS NOT NULL', [a])).rows.map(r => r.tx_id));
  const bill = b => b && { id: b.id, status: b.status, number: b.number, amount: b.amount_cents, url: b.invoice_url, due_date: b.due_date ? parisDay(b.due_date) : null, paid_at: b.paid_at ? parisDay(b.paid_at) : null, lines: b.lines };
  const list = due.map(d => ({ ...d, bill: bill(sv[d.model_id]), client: cl[d.model_id] || null, client_ok: clientOk(cl[d.model_id]) }));
  // factures déjà faites pour une modèle qui n'a plus rien à facturer (chiffres corrigés depuis)
  for (const b of saved.rows) if (!list.find(x => x.model_id === b.model_id)) {
    const m = models.rows.find(x => x.id === b.model_id);
    list.push({ model_id: b.model_id, name: m ? m.name : 'Modèle', lines: [], cents: 0, bill: bill(b), client: cl[b.model_id] || null, client_ok: clientOk(cl[b.model_id]) });
  }
  const waiting = owed.rows.map(b => {
    const due = b.due_date ? parisDay(b.due_date) : null;
    return { id: b.id, model_id: b.model_id, name: b.name, month: b.month, amount: b.amount_cents, status: b.status, number: b.number, url: b.invoice_url, due_date: due,
      late: due && due < today ? Math.round((Date.parse(today) - Date.parse(due)) / 864e5) : 0,
      match: b.status === 'unpaid' ? matchTx(b, txs.rows, used, cl[b.model_id]) : null };
  });
  return {
    month, current: today.slice(0, 7), today,
    qonto: row && row.creds ? { connected: true, org_name: row.org_name, iban: maskIban(row.iban), balance: row.balance_cents != null ? Number(row.balance_cents) : null, balance_at: row.balance_at, last_sync_at: row.last_sync_at, last_error: row.last_error,
      vat_rate: Number(row.vat_rate), vat_reason: row.vat_reason, due_days: row.due_days, finalize: row.finalize } : { connected: false },
    models: list, waiting,
    received: txs.rows.slice(0, 8).map(t => ({ id: t.id, amount: Number(t.amount_cents), label: t.label, day: t.settled_at ? parisDay(t.settled_at) : null })),
  };
}

// après une synchro : les virements sûrs (montant exact + nom de la modèle) marquent la facture payée
async function autoMatch(a, today) {
  const v = await billsView(a, today.slice(0, 7), today);
  for (const w of v.waiting) if (w.match && w.match.sure) {
    const b = (await pool.query('SELECT qonto_id FROM finance_bills WHERE id = $1', [w.id])).rows[0];
    await Q.saveInvoice(w.id, await Q.markPaid(a, b.qonto_id, w.match.day && w.match.day <= today ? w.match.day : null));
    await pool.query('UPDATE finance_bills SET tx_id = $2 WHERE id = $1', [w.id, w.match.id]);
  }
}

router.get('/bills', ownerOnly, wrap(async (req, res) => {
  const today = parisDate(0), cur = today.slice(0, 7);
  const month = isMonth(req.query.month) && req.query.month <= cur ? req.query.month : F.addMonth(cur, -1);
  res.json(await billsView(req.agencyId, month, today));
}));

router.put('/qonto', ownerOnly, wrap(async (req, res) => {
  await Q.connect(req.agencyId, req.body?.login, req.body?.secret);
  await Q.sync(req.agencyId).catch(() => {});
  res.json({ ok: true });
}));
router.delete('/qonto', ownerOnly, wrap(async (req, res) => {
  await pool.query('UPDATE finance_qonto SET creds = NULL WHERE agency_id = $1', [req.agencyId]);
  res.json({ ok: true });
}));
router.put('/qonto/settings', ownerOnly, wrap(async (req, res) => {
  const b = req.body || {}, rate = Number(String(b.vat_rate ?? 0).replace(',', '.')), days = Math.round(Number(b.due_days));
  if (![0, 5.5, 10, 20].includes(rate)) throw fail(400, 'TVA : 0, 5,5, 10 ou 20 %');
  if (!(days >= 0 && days <= 90)) throw fail(400, 'Délai de paiement : entre 0 et 90 jours');
  const reason = ['S293B', 'S262.1', 'S259', 'S283', 'S261', 'S262', 'S263'].includes(b.vat_reason) ? b.vat_reason : null;
  const r = await pool.query('UPDATE finance_qonto SET vat_rate=$2, vat_reason=$3, due_days=$4, finalize=$5 WHERE agency_id=$1', [req.agencyId, rate, reason, days, !!b.finalize]);
  if (!r.rowCount) throw fail(400, 'Connecte d\'abord ton compte Qonto');
  res.json({ ok: true });
}));
router.post('/qonto/sync', ownerOnly, wrap(async (req, res) => {
  await Q.sync(req.agencyId);
  await autoMatch(req.agencyId, parisDate(0));
  res.json({ ok: true });
}));

router.put('/clients/:id', ownerOnly, wrap(async (req, res) => {
  const a = req.agencyId, id = Number(req.params.id), b = req.body || {};
  if (!(await pool.query('SELECT 1 FROM models WHERE id = $1 AND (agency_id = $2 OR agency_id IS NULL)', [id, a])).rows[0]) throw fail(404, 'Modèle introuvable');
  const t = (v, n) => String(v || '').trim().slice(0, n) || null;
  const c = { kind: b.kind === 'company' ? 'company' : 'individual', first_name: t(b.first_name, 60), last_name: t(b.last_name, 60), company: t(b.company, 250), siren: t(b.siren, 20),
    email: t(b.email, 200), street: t(b.street, 250), zip: t(b.zip, 20), city: t(b.city, 50), country: (t(b.country, 2) || 'FR').toUpperCase() };
  if (c.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(c.email)) throw fail(400, 'Email invalide');
  if (!clientOk(c)) throw fail(400, c.kind === 'company' ? 'Mets le nom de la société et l\'adresse complète' : 'Mets le prénom, le nom et l\'adresse complète');
  await pool.query(`INSERT INTO finance_clients (model_id, agency_id, kind, first_name, last_name, company, siren, email, street, zip, city, country) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
    ON CONFLICT (model_id) DO UPDATE SET agency_id=$2, kind=$3, first_name=$4, last_name=$5, company=$6, siren=$7, email=$8, street=$9, zip=$10, city=$11, country=$12, updated_at=NOW()`,
  [id, a, c.kind, c.first_name, c.last_name, c.company, c.siren, c.email, c.street, c.zip, c.city, c.country]);
  res.json({ ok: true });
}));

router.post('/bills', ownerOnly, wrap(async (req, res) => {
  const a = req.agencyId, today = parisDate(0), month = req.body?.month, id = Number(req.body?.model_id);
  if (!isMonth(month) || month >= today.slice(0, 7)) throw fail(400, 'On facture un mois terminé');
  const d = (await dueFor(a, month, today)).find(x => x.model_id === id);
  if (!d) throw fail(400, 'Rien à facturer pour cette modèle ce mois-ci');
  const client = (await pool.query('SELECT * FROM finance_clients WHERE model_id = $1 AND agency_id = $2', [id, a])).rows[0];
  if (!clientOk(client)) throw fail(400, 'Remplis d\'abord les infos de facturation de ' + d.name);
  const prev = (await pool.query('SELECT * FROM finance_bills WHERE agency_id = $1 AND model_id = $2 AND month = $3', [a, id, month])).rows[0];
  if (prev && prev.status !== 'canceled') throw fail(400, 'La facture existe déjà dans Qonto');
  const bill = (await pool.query(`INSERT INTO finance_bills (agency_id, model_id, month, amount_cents, lines, status, qonto_id, number, invoice_url, paid_at, tx_id, created_at)
    VALUES ($1,$2,$3,$4,$5,'draft',NULL,NULL,NULL,NULL,NULL,NOW()) ON CONFLICT (agency_id, model_id, month) DO UPDATE SET amount_cents=$4, lines=$5, status='draft', qonto_id=NULL, number=NULL, invoice_url=NULL, paid_at=NULL, tx_id=NULL, created_at=NOW() RETURNING *`,
  [a, id, month, d.cents, JSON.stringify(d.lines)])).rows[0];
  try { await Q.createInvoice(a, { ...bill, lines: d.lines }, client, today); }
  catch (e) { await pool.query('DELETE FROM finance_bills WHERE id = $1', [bill.id]); throw e; }
  res.json({ ok: true });
}));

// « c'est bien ce virement » ou « payée » à la main
router.post('/bills/:id/paid', ownerOnly, wrap(async (req, res) => {
  const a = req.agencyId, b = (await pool.query('SELECT * FROM finance_bills WHERE id = $1 AND agency_id = $2', [Number(req.params.id), a])).rows[0];
  if (!b || !b.qonto_id) throw fail(404, 'Facture introuvable');
  if (b.status !== 'unpaid') throw fail(400, b.status === 'draft' ? 'Valide d\'abord la facture dans Qonto' : 'Facture déjà réglée');
  const today = parisDate(0); let day = null, tx = null;
  if (req.body?.tx_id) {
    const t = (await pool.query('SELECT * FROM finance_qonto_tx WHERE agency_id = $1 AND id = $2', [a, String(req.body.tx_id)])).rows[0];
    if (!t) throw fail(404, 'Virement introuvable');
    tx = t.id; day = t.settled_at ? parisDay(t.settled_at) : null;
  }
  await Q.saveInvoice(b.id, await Q.markPaid(a, b.qonto_id, day && day <= today ? day : null));
  await pool.query('UPDATE finance_bills SET tx_id = $2 WHERE id = $1', [b.id, tx]);
  res.json({ ok: true });
}));

// synchro Qonto automatique (toutes les 3 h)
router.qontoSyncAll = async () => {
  const { rows } = await pool.query('SELECT agency_id FROM finance_qonto WHERE creds IS NOT NULL');
  for (const r of rows) {
    try { await Q.sync(r.agency_id); await autoMatch(r.agency_id, parisDate(0)); } catch (e) { console.error('[QONTO] synchro agence', r.agency_id, e.message); }
  }
};

module.exports = router;
