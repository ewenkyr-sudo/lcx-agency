// ============ MES STATS — page des comptes « Modèle » ============
// Monté dans server.js :  app.use('/api/my-stats', require('./routes/my-stats'));
// Une modèle voit seulement les chiffres des fiches reliées à son compte
// (Contenu > Comptes des modèles, table content_model_users). Tout est en lecture seule.
const express = require('express');
const pool = require('../db/pool');
const { authMiddleware } = require('../middlewares/auth');
const platforms = require('./platforms');
const { loadRows } = require('../services/platform-rows');
const { loadConfig } = require('../services/finance/data');
const F = require('../services/finance/compute');

const router = express.Router();
const wrap = fn => (req, res) => fn(req, res).catch(e => {
  console.error('[MY-STATS]', e);
  res.status(e.status && e.status < 500 ? e.status : 500).json({ error: e.status && e.status < 500 ? e.message : 'Erreur : ' + e.message });
});
const fail = (status, msg) => Object.assign(new Error(msg), { status });
const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
const parisDate = (off = 0) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(Date.now() + off * 86400000));
function range(req) {
  let from = isDate(req.query.from) ? req.query.from : parisDate(0).slice(0, 8) + '01';
  let to = isDate(req.query.to) ? req.query.to : parisDate(0);
  if (to < from) [from, to] = [to, from];
  return { from, to };
}
// une plateforme pas encore installée (table absente) ne casse pas la page
const safe = (q, v) => pool.query(q, v).then(r => r.rows).catch(e => { if (/does not exist/.test(e.message)) return []; throw e; });
const GROSS = `(CASE WHEN p.status = 'paid' THEN p.gross_cents WHEN p.status = 'refunded' THEN GREATEST(COALESCE(p.gross_cents,0) - COALESCE(p.refund_cents, p.gross_cents, 0), 0) ELSE 0 END)`;

// réservé aux comptes Modèle ; req.modelScope = ses fiches, pour réutiliser les requêtes filtrées des associés
const withNext = fn => (req, res, next) => fn(req, res, next).catch(e => wrap(() => Promise.reject(e))(req, res));
router.use(authMiddleware, withNext(async (req, res, next) => {
  if (req.user.role !== 'model') throw fail(403, 'Page réservée aux comptes Modèle');
  const { rows } = await pool.query(
    `SELECT m.id, m.name FROM content_model_users cm JOIN models m ON m.id = cm.model_id
     WHERE cm.user_id = $1 AND (m.agency_id = $2 OR m.agency_id IS NULL) ORDER BY m.name`, [req.user.id, req.agencyId]).catch(() => ({ rows: [] }));
  req.myModels = rows;
  req.modelScope = rows.map(r => r.id);
  next();
}));

async function revealIds(req) {
  return (await safe(`SELECT reveal_model_id FROM reveal_models WHERE agency_id = $1 AND crm_model_id = ANY($2::int[])`, [req.agencyId, req.modelScope])).map(r => r.reveal_model_id);
}
async function telegramIds(req) {
  return (await safe(`SELECT telegram_id::text tid, name FROM wysper_accounts WHERE agency_id = $1 AND crm_model_id = ANY($2::int[])`, [req.agencyId, req.modelScope]));
}

// ---------- revenus ----------
router.get('/summary', wrap(async (req, res) => {
  if (!req.myModels.length) return res.json({ linked: false, models: [] });
  const { from, to } = range(req);
  req.query.from = from; req.query.to = to;
  const s = await platforms.buildSummary(req);
  // sa part n'est pas ici : elle est dans ses Finances
  const rv = await revealIds(req);
  const share = rv.length ? (await safe(
    `SELECT COALESCE(SUM(ppv_purchased),0)::int ppv, COALESCE(SUM(tips_count),0)::int tips
     FROM reveal_stats_daily WHERE agency_id = $1 AND reveal_model_id = ANY($2::text[]) AND date BETWEEN $3 AND $4`, [req.agencyId, rv, from, to]))[0] : null;
  res.json({
    linked: true, models: req.myModels, from: s.from, to: s.to, days: s.days, today: s.today, yesterday: s.yesterday,
    // pas d'état de connexion de l'agence ni de taux de change : seulement ses chiffres
    platforms: Object.fromEntries(Object.entries(s.platforms).map(([k, p]) => [k, { today: p.today, yesterday: p.yesterday, period: p.period, subs_period: p.subs_period, contacts_period: p.contacts_period }])),
    total: s.total, daily: s.daily,
    reveal_sales: share ? { ppv: share.ppv, tips: share.tips } : null,
  });
}));

// ---------- meilleurs fans (sur la période) ----------
router.get('/fans', wrap(async (req, res) => {
  if (!req.myModels.length) return res.json({ linked: false, fans: [] });
  const { from, to } = range(req);
  const rv = await revealIds(req), tg = (await telegramIds(req)).map(t => t.tid);
  const reveal = rv.length ? await safe(
    `SELECT 'reveal' platform, s.fan_username fan, COUNT(*)::int n, SUM(CASE WHEN s.status = 'refunded' THEN 0 ELSE s.amount_ttc END)::bigint total,
            MAX(s.sale_created_at) last_at
     FROM reveal_sales s WHERE s.agency_id = $1 AND s.reveal_model_id = ANY($2::text[]) AND s.fan_username IS NOT NULL
       AND to_char(s.sale_created_at AT TIME ZONE 'Europe/Paris','YYYY-MM-DD') BETWEEN $3 AND $4
     GROUP BY s.fan_username ORDER BY total DESC LIMIT 20`, [req.agencyId, rv, from, to]) : [];
  const telegram = tg.length ? await safe(
    `SELECT 'telegram' platform, COALESCE('@' || MAX(p.buyer_username), 'Fan Telegram') fan, COUNT(*) FILTER (WHERE p.status = 'paid')::int n, SUM(${GROSS})::bigint total,
            MAX(p.paid_at) last_at
     FROM wysper_payments p WHERE p.agency_id = $1 AND p.account_tid::text = ANY($2::text[]) AND p.currency = 'EUR'
       AND to_char(p.paid_at AT TIME ZONE 'Europe/Paris','YYYY-MM-DD') BETWEEN $3 AND $4
     GROUP BY p.buyer_tid ORDER BY total DESC LIMIT 20`, [req.agencyId, tg, from, to]) : [];
  // fans saisis à la main dans le Fan CRM (OnlyFans, MyM…), cumul depuis le début ; sans les notes de l'équipe
  const crm = await safe(
    `SELECT f.platform, f.username fan, NULL::int n, ROUND(f.total_spent * 100)::bigint total, f.last_spent_at last_at
     FROM fans f WHERE f.agency_id = $1 AND f.model_id = ANY($2::int[]) AND f.platform NOT IN ('reveal', 'telegram') AND f.total_spent > 0
     ORDER BY f.total_spent DESC LIMIT 20`, [req.agencyId, req.modelScope]);
  const fans = reveal.concat(telegram).filter(f => Number(f.total) > 0)
    .map(f => ({ ...f, total: Number(f.total) })).sort((a, b) => b.total - a.total).slice(0, 20);
  res.json({ linked: true, from, to, fans, other: crm.map(f => ({ ...f, total: Number(f.total) })) });
}));

// ---------- liens de tracking ----------
router.get('/tracking', wrap(async (req, res) => {
  if (!req.myModels.length) return res.json({ linked: false, links: [] });
  const { from, to } = range(req);
  const rv = await revealIds(req);
  const reveal = rv.length ? (await safe(
    `SELECT l.name, COALESCE(SUM(d.clicks),0)::int clicks, COALESCE(SUM(d.new_subscribers),0)::int subs, COALESCE(SUM(d.revenue_ttc),0)::bigint revenue
     FROM reveal_tracking_links l LEFT JOIN reveal_tracking_daily d ON d.tracking_link_id = l.tracking_link_id AND d.date BETWEEN $3 AND $4
     WHERE l.agency_id = $1 AND l.reveal_model_id = ANY($2::text[])
     GROUP BY l.tracking_link_id, l.name ORDER BY revenue DESC, clicks DESC`, [req.agencyId, rv, from, to])).map(l => ({
    platform: 'reveal', name: l.name || 'Lien', arrivals: l.clicks, contacts: l.subs, buyers: null, revenue: Number(l.revenue),
  })) : [];
  // Telegram : lus en direct chez Wysper, gardés seulement pour ses comptes
  let telegram = [], telegram_error = null;
  const accounts = await telegramIds(req);
  if (accounts.length) {
    try {
      const sync = require('../services/wysper/sync');
      const api = require('../services/wysper/client');
      const key = await sync.getKey(req.agencyId);
      if (key) {
        for (const a of accounts) {
          const r = await api.trackingLinks(key, { from, to, account: a.tid, currency: 'EUR' });
          const mine = x => String(x.account?.telegram_id ?? x.account ?? x.telegram_id ?? a.tid) === a.tid;
          let links = [];
          (Array.isArray(r.accounts) ? r.accounts.filter(mine) : []).forEach(acc => (acc.links || []).forEach(l => links.push(l)));
          if (!links.length) links = (Array.isArray(r.links) ? r.links : Array.isArray(r.data) ? r.data : []).filter(mine);
          links.forEach(l => telegram.push({
            platform: 'telegram', name: l.name || l.url_masked || 'Lien', arrivals: Number(l.arrivals) || 0, contacts: Number(l.contacts) || 0,
            buyers: Number(l.buyers) || 0, revenue: Number(l.brut_cents) || 0, revoked: !!(l.revoked || l.gone),
          }));
        }
      }
    } catch (e) { telegram_error = 'Liens Telegram indisponibles pour le moment'; }
  }
  const links = reveal.concat(telegram).sort((a, b) => b.revenue - a.revenue || b.arrivals - a.arrivals);
  res.json({ linked: true, from, to, links, telegram_error });
}));

// ---------- finances : sa part, plateforme par plateforme et mois par mois ----------
// Rien sur l'agence de chatting, les associés ou la part de l'agence n'est envoyé ici.
router.get('/finances', wrap(async (req, res) => {
  if (!req.myModels.length) return res.json({ linked: false });
  const a = req.agencyId, today = parisDate(0), cur = today.slice(0, 7), R = F.readRange(req.query, today);
  const first = F.addMonth(cur, -11);
  const { cfgs } = await loadConfig(a);
  const since = [first, R.prev.from.slice(0, 7)].sort()[0] + '-01';
  const all = F.lines(await loadRows(a, since, today, req.modelScope), cfgs).filter(l => l.d <= today);
  const sum = list => list.reduce((s, l) => ({ net: s.net + l.net, share: s.share + l.model, unset: s.unset + l.todo }), { net: 0, share: 0, unset: 0 });
  const round = o => ({ net: Math.round(o.net), share: Math.round(o.share), unset: Math.round(o.unset) });
  const inR = all.filter(l => l.d >= R.from && l.d <= R.to);
  const platforms = F.PLATFORMS.map(p => {
    const t = sum(inR.filter(l => l.platform === p)), base = t.net - t.unset;
    return { platform: p, ...round(t), pct: base > 0 && t.share > 0 ? Math.round(t.share / base * 1000) / 10 : null };
  }).filter(p => p.net || p.share);

  // les notes internes de l'agence ne sont pas renvoyées
  const pays = await safe(
    `SELECT p.month, p.amount, p.net_amount, p.status, p.payment_date FROM payments p
     WHERE p.model_id = ANY($1::int[]) AND (p.agency_id = $2 OR p.agency_id IS NULL)`, [req.modelScope, a]);
  const months = {};
  for (let m = first; m <= cur; m = F.addMonth(m, 1)) months[m] = { month: m, ...round(sum(all.filter(l => l.d.slice(0, 7) === m))), paid: 0, pending: 0, paid_at: null };
  for (const p of pays) {
    if (!/^\d{4}-\d{2}$/.test(p.month)) continue;
    const m = months[p.month] = months[p.month] || { month: p.month, net: null, share: null, unset: 0, paid: 0, pending: 0, paid_at: null };
    m[p.status === 'paid' ? 'paid' : 'pending'] += Math.round(Number(p.net_amount ?? p.amount ?? 0) * 100);
    if (p.status === 'paid' && p.payment_date && (!m.paid_at || p.payment_date > m.paid_at)) m.paid_at = p.payment_date;
  }
  res.json({
    linked: true, models: req.myModels, range: R, today, current: cur, total: round(sum(inR)), prev: round(sum(all.filter(l => l.d >= R.prev.from && l.d <= R.prev.to))), platforms,
    months: Object.values(months).filter(m => m.net || m.share || m.paid || m.pending).sort((x, y) => (x.month < y.month ? 1 : -1)),
  });
}));

module.exports = router;
