// Finances est personnel : le propriétaire de l'agence suit tout, les autres ne voient que leurs chiffres.
const pool = require('../../db/pool');

async function isOwner(req) {
  if (req.modelScope || req.noSettings) return false;
  if (req.user.role === 'platform_admin') return true;
  const { rows } = await pool.query('SELECT owner_id FROM agencies WHERE id = $1', [req.agencyId]);
  if (rows[0] && rows[0].owner_id) return rows[0].owner_id === req.user.id;
  return req.user.role === 'super_admin';
}
module.exports = { isOwner };
