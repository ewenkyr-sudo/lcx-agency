// ============ TOUTES LES PLATEFORMES — CA TTC / brut / net (dashboard) ============
// Chaque ligne a 3 montants (centimes, en €) :
//  - ttc : ce que le fan a payé, TVA comprise (il n'y a de TVA que sur Reveal ; ailleurs TTC = brut)
//  - ht  : brut hors TVA (avant la commission de la plateforme)
//  - net : ce qui revient après la commission de la plateforme (agence + modèle)
// Monté dans server.js :  app.use('/api/platforms', require('./routes/platforms'));
//  - Reveal   : CA TTC de l'API officielle
//  - Telegram : montant payé par le fan (brut Wysper), remboursements déduits, litiges exclus
//  - MyM      : part de la modèle ÷ 0,8, sans TVA (voir services/mym/ca.js)
//  - OnlyFans : net ÷ 0,8, sans TVA, converti en euros
const express = require('express');
const pool = require('../db/pool');
const { authMiddleware, adminOnly } = require('../middlewares/auth');
const { loadRows, safe } = require('../services/platform-rows');

const router = express.Router();
const parisDate = (off = 0) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(Date.now() + off * 86400000));

router.get('/summary', authMiddleware, adminOnly, async (req, res) => {
  try {
    res.json(await buildSummary(req));
  } catch (e) {
    console.error('[PLATFORMS]', e);
    res.status(500).json({ error: 'Erreur : ' + e.message });
  }
});

// aussi utilisé par « Mes stats » (comptes Modèle), avec req.modelScope = ses modèles
async function buildSummary(req) {
  {
    const today = parisDate(0), yest = parisDate(-1);
    const month = today.slice(0, 8) + '01';
    // période choisie (par défaut : le mois en cours)
    const isD = x => /^\d{4}-\d{2}-\d{2}$/.test(String(x || ''));
    let pFrom = isD(req.query.from) ? req.query.from : month, pTo = isD(req.query.to) ? req.query.to : today;
    if (pTo < pFrom) [pFrom, pTo] = [pTo, pFrom];
    if ((new Date(pTo) - new Date(pFrom)) / 86400000 > 800) pFrom = new Date(new Date(pTo) - 800 * 86400000).toISOString().slice(0, 10);
    const from = [pFrom, yest].sort()[0], to = [pTo, today].sort()[1];
    const a = req.agencyId, sc = req.modelScope || null;

    const { reveal, telegram, tgContacts, mym, onlyfans, usdEur } = await loadRows(a, from, to, sc);

    const connected = {
      reveal: (await safe(`SELECT 1 FROM reveal_api_state WHERE agency_id = $1 AND key_enc IS NOT NULL`, [a])).length > 0,
      telegram: (await safe(`SELECT 1 FROM wysper_state WHERE agency_id = $1 AND key_enc IS NOT NULL`, [a])).length > 0,
      onlyfans: (await safe(`SELECT 1 FROM of_accounts a JOIN models m ON m.id = a.model_id WHERE (m.agency_id = $1 OR m.agency_id IS NULL) AND a.session_enc IS NOT NULL`, [a])).length > 0,
      mym: (await safe(`SELECT 1 FROM mym_accounts a JOIN models m ON m.id = a.model_id WHERE (m.agency_id = $1 OR m.agency_id IS NULL) AND a.session_enc IS NOT NULL`, [a])).length > 0,
    };

    const P = { reveal, onlyfans, telegram, mym };
    const MEAS = { ttc: 'v', ht: 'ht', net: 'net' };
    const inP = r => r.d >= pFrom && r.d <= pTo;
    const sum = (rows, test, k) => rows.filter(test).reduce((s, r) => s + Number(r[k] || 0), 0);
    const three = (rows, test) => ({ ttc: sum(rows, test, 'v'), ht: sum(rows, test, 'ht'), net: sum(rows, test, 'net') });
    const platforms = {};
    for (const [k, rows] of Object.entries(P)) {
      platforms[k] = {
        connected: connected[k],
        today: three(rows, r => r.d === today), yesterday: three(rows, r => r.d === yest), period: three(rows, inP),
        subs_today: sum(rows, r => r.d === today, 'subs'), subs_period: sum(rows, inP, 'subs'),
      };
    }
    platforms.telegram.contacts_period = tgContacts.filter(inP).reduce((s, r) => s + r.n, 0);
    const add3 = (x, y) => ({ ttc: x.ttc + y.ttc, ht: x.ht + y.ht, net: x.net + y.net });
    const z = { ttc: 0, ht: 0, net: 0 };
    const total = {
      today: Object.values(platforms).reduce((s, p) => add3(s, p.today), z), yesterday: Object.values(platforms).reduce((s, p) => add3(s, p.yesterday), z),
      period: Object.values(platforms).reduce((s, p) => add3(s, p.period), z),
      subs_period: Object.values(platforms).reduce((s, p) => s + p.subs_period, 0),
    };
    const days = Math.round((new Date(pTo) - new Date(pFrom)) / 86400000) + 1;

    // par modèle sur la période, détaillé par plateforme et par mesure
    const models = {};
    for (const [k, rows] of Object.entries(P)) {
      for (const r of rows) {
        if (!inP(r)) continue;
        const key = r.model_id ? 'm' + r.model_id : k + ':' + r.name;
        const m = models[key] = models[key] || { model_id: r.model_id, name: r.name || 'Sans modèle', subs: 0, total: { ...z } };
        m[k] = m[k] || { ...z };
        for (const [mk, col] of Object.entries(MEAS)) { m[k][mk] += Number(r[col] || 0); m.total[mk] += Number(r[col] || 0); }
        m.subs += Number(r.subs || 0);
      }
    }
    // jour par jour sur la période, par plateforme
    const daily = [];
    for (const [k, rows] of Object.entries(P)) {
      const by = {};
      rows.filter(inP).forEach(r => { const b = by[r.d] = by[r.d] || { ...z }; for (const [mk, col] of Object.entries(MEAS)) b[mk] += Number(r[col] || 0); });
      Object.entries(by).forEach(([d, v]) => daily.push({ d, platform: k, ...v }));
    }
    return {
      today, yesterday: yest, month, from: pFrom, to: pTo, days,
      platforms, total, daily,
      models: Object.values(models).filter(m => m.total.ttc > 0 || m.total.net > 0 || m.subs > 0).sort((x, y) => y.total.ttc - x.total.ttc),
      usd_eur: usdEur,
    };
  }
}

router.buildSummary = buildSummary;
module.exports = router;
