// Ventes par jour, par modèle et par plateforme, en centimes d'euro. Source unique du dashboard et de Finances.
//  v = payé par les fans (TTC), ht = hors TVA avant commission, net = après la commission de la plateforme.
//  Reveal : TVA puis 20 % · MyM et OnlyFans : 20 %, sans TVA · Telegram : 15 % (Wysper), sans TVA
const pool = require('../db/pool');
const { netToGross } = require('./mym/ca');
const { toEurRate } = require('./fx');

const NET = `(CASE WHEN p.status = 'paid' THEN p.net_cents WHEN p.status = 'refunded' THEN ROUND(COALESCE(p.net_cents,0) * GREATEST(COALESCE(p.gross_cents,0) - COALESCE(p.refund_cents, p.gross_cents, 0), 0)::numeric / NULLIF(p.gross_cents, 0)) ELSE 0 END)`;
const GROSS = `(CASE WHEN p.status = 'paid' THEN p.gross_cents WHEN p.status = 'refunded' THEN GREATEST(COALESCE(p.gross_cents,0) - COALESCE(p.refund_cents, p.gross_cents, 0), 0) ELSE 0 END)`;
// une plateforme pas encore installée (table absente) ne doit pas casser le dashboard ; toute autre erreur remonte
const safe = (q, v) => pool.query(q, v).then(r => r.rows).catch(e => { if (/does not exist/.test(e.message)) return []; throw e; });

// a = agence, sc = ids des modèles visibles (null = toutes)
async function loadRows(a, from, to, sc = null) {
  // lignes { d, model_id, name, v (centimes TTC), subs }
  const reveal = await safe(
    `SELECT to_char(s.date,'YYYY-MM-DD') d, rm.crm_model_id model_id, COALESCE(m.name, rm.display_name, rm.user_name) name,
            SUM(s.revenue_ttc)::bigint v, SUM(COALESCE(s.revenue_ht, ROUND(s.revenue_ttc / 1.2)))::bigint ht, SUM(COALESCE(s.agency_revenue,0) + COALESCE(s.model_revenue,0))::bigint net,
            SUM(COALESCE(s.model_revenue,0))::bigint model_share, SUM(s.new_subscribers)::int subs
     FROM reveal_stats_daily s JOIN reveal_models rm ON rm.reveal_model_id = s.reveal_model_id LEFT JOIN models m ON m.id = rm.crm_model_id
     WHERE s.agency_id = $1 AND s.date BETWEEN $2::date AND $3::date AND ($4::int[] IS NULL OR rm.crm_model_id = ANY($4::int[]))
     GROUP BY 1,2,3`, [a, from, to, sc]);
  const telegram = await safe(
    `SELECT to_char(p.paid_at AT TIME ZONE 'Europe/Paris','YYYY-MM-DD') d, w.crm_model_id model_id, COALESCE(m.name, w.name, p.account_name) name,
            SUM(${GROSS})::bigint v, SUM(${GROSS})::bigint ht, SUM(${NET})::bigint net, 0 subs
     FROM wysper_payments p LEFT JOIN wysper_accounts w ON w.agency_id = p.agency_id AND w.telegram_id = p.account_tid LEFT JOIN models m ON m.id = w.crm_model_id
     WHERE p.agency_id = $1 AND p.currency = 'EUR' AND to_char(p.paid_at AT TIME ZONE 'Europe/Paris','YYYY-MM-DD') BETWEEN $2::text AND $3::text
       AND ($4::int[] IS NULL OR w.crm_model_id = ANY($4::int[]))
     GROUP BY 1,2,3`, [a, from, to, sc]);
  const tgContacts = await safe(
    `SELECT to_char(c.first_message_at AT TIME ZONE 'Europe/Paris','YYYY-MM-DD') d, COUNT(*)::int n
     FROM wysper_conversations c LEFT JOIN wysper_accounts w ON w.agency_id = c.agency_id AND w.telegram_id = c.account_tid
     WHERE c.agency_id = $1 AND to_char(c.first_message_at AT TIME ZONE 'Europe/Paris','YYYY-MM-DD') BETWEEN $2::text AND $3::text
       AND ($4::int[] IS NULL OR w.crm_model_id = ANY($4::int[])) GROUP BY 1`, [a, from, to, sc]);
  const mymRaw = await safe(
    `SELECT to_char(d.date,'YYYY-MM-DD') d, d.model_id, m.name, d.net_cents::bigint net,
            (SELECT COUNT(*) FROM mym_transactions t WHERE t.model_id = d.model_id AND t.type ILIKE 'abonnement%'
               AND (t.at AT TIME ZONE 'Europe/Paris')::date = d.date)::int subs
     FROM mym_daily d JOIN models m ON m.id = d.model_id
     WHERE (m.agency_id = $1 OR m.agency_id IS NULL) AND d.date BETWEEN $2::date AND $3::date AND ($4::int[] IS NULL OR d.model_id = ANY($4::int[]))`, [a, from, to, sc]);
  // jours MyM sans vente mais avec des abonnés (le graphique MyM ne liste que les jours avec du CA)
  const mymSubsOnly = await safe(
    `SELECT to_char(t.at AT TIME ZONE 'Europe/Paris','YYYY-MM-DD') d, t.model_id, m.name, COUNT(*)::int subs
     FROM mym_transactions t JOIN models m ON m.id = t.model_id
     WHERE (m.agency_id = $1 OR m.agency_id IS NULL) AND t.type ILIKE 'abonnement%' AND ($4::int[] IS NULL OR t.model_id = ANY($4::int[]))
       AND to_char(t.at AT TIME ZONE 'Europe/Paris','YYYY-MM-DD') BETWEEN $2::text AND $3::text
       AND NOT EXISTS (SELECT 1 FROM mym_daily d WHERE d.model_id = t.model_id AND d.date = (t.at AT TIME ZONE 'Europe/Paris')::date)
     GROUP BY 1,2,3`, [a, from, to, sc]);
  const mym = mymRaw.map(r => { const v = netToGross(r.net); return { ...r, net: Number(r.net), v, ht: v }; }).concat(mymSubsOnly.map(r => ({ ...r, net: 0, v: 0, ht: 0 })));

  // OnlyFans compte en dollars : brut = net ÷ 0,8, sans TVA (TTC = brut), converti en euros
  const usdEur = await toEurRate('USD');
  const onlyfans = await safe(
    `SELECT to_char(d.date,'YYYY-MM-DD') d, d.model_id, m.name,
            ROUND(d.net_cents / 0.8 * $5)::bigint v,
            ROUND(d.net_cents / 0.8 * $5)::bigint ht, ROUND(d.net_cents * $5)::bigint net,
            COALESCE((SELECT s.sales FROM of_daily s WHERE s.model_id = d.model_id AND s.date = d.date AND s.type = 'subscribes'), 0)::int subs
     FROM of_daily d JOIN models m ON m.id = d.model_id
     WHERE (m.agency_id = $1 OR m.agency_id IS NULL) AND d.type = 'total' AND d.date BETWEEN $2::date AND $3::date AND ($4::int[] IS NULL OR d.model_id = ANY($4::int[]))`,
    [a, from, to, sc, usdEur]);
  return { reveal, telegram, tgContacts, mym, onlyfans, usdEur };
}

module.exports = { loadRows, safe };
