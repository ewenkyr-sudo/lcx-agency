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
module.exports = { loadConfig, parisDate };
