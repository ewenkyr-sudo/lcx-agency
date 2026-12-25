const pool = require('../../db/pool');

const parisDate = (off = 0) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(Date.now() + off * 86400000));

async function loadConfig(agencyId) {
  const [models, settings, costs] = await Promise.all([
    pool.query(`SELECT f.*, u.display_name partner_name FROM finance_models f LEFT JOIN users u ON u.id = f.partner_user_id WHERE f.agency_id = $1`, [agencyId]),
    pool.query('SELECT * FROM finance_settings WHERE agency_id = $1', [agencyId]),
    pool.query('SELECT * FROM finance_costs WHERE agency_id = $1 ORDER BY from_month, id', [agencyId]),
  ]);
  return {
    cfgs: Object.fromEntries(models.rows.map(r => [r.model_id, r])),
    settings: settings.rows[0] || { agency_id: agencyId, chatting_name: null, shared_payback: 0, remind: true },
    costs: costs.rows,
  };
}

// factures PDF importées, prêtes pour applyInvoices : [{ start, end, complete, items: [{ model_id, name, platform, cents }] }]
const { matchLines } = require('./compute');
async function loadBilled(agencyId, settings) {
  const [inv, models] = await Promise.all([
    pool.query(`SELECT to_char(period_start,'YYYY-MM-DD') k, amount_cents, pdf FROM finance_invoices WHERE agency_id = $1 AND pdf IS NOT NULL`, [agencyId]),
    pool.query('SELECT id, name FROM models WHERE agency_id = $1 OR agency_id IS NULL', [agencyId]),
  ]);
  return inv.rows.map(r => matchLines(r.k, r.pdf, r.amount_cents, models.rows, settings.aliases || {}));
}
module.exports = { loadBilled, loadConfig, parisDate };
