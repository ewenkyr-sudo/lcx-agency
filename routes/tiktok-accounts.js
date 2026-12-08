// Comptes TikTok (lives) : modèle, bans 7 jours / définitifs, accès (mots de passe chiffrés)
const express = require('express');
const pool = require('../db/pool');
const { encrypt, decrypt } = require('../services/autopost/session');
const { authMiddleware, adminOnly } = require('../middlewares/auth');

const router = express.Router();
router.use(authMiddleware, adminOnly, (req, res, next) => {
  // les accès ne sont jamais visibles depuis un compte partenaire
  if (req.modelScope || !req.user.accounts_access) return res.status(403).json({ error: 'Accès aux comptes non autorisé' });
  next();
});
const wrap = fn => (req, res) => fn(req, res).catch(e => {
  console.error('[tiktok-accounts]', e.message);
  res.status(e.status || 500).json({ error: e.status ? e.message : 'Erreur serveur' });
});
const fail = (status, msg) => Object.assign(new Error(msg), { status });
const SECRET_KEYS = ['password', 'email_password', 'email_code'];
const PROVIDERS = ['gmail', 'outlook', 'other'];

// bans de 7 jours terminés : le compte repasse actif tout seul
async function liftExpired(agencyId) {
  const { rows } = await pool.query(
    `UPDATE tiktok_accounts SET status = 'active', ban_until = NULL, updated_at = NOW()
     WHERE agency_id = $1 AND status = 'temp_ban' AND ban_until <= NOW() RETURNING id`, [agencyId]);
  if (rows.length) await pool.query(
    `UPDATE tiktok_bans SET lifted_at = ends_at WHERE account_id = ANY($1::int[]) AND type = 'temp' AND lifted_at IS NULL AND ends_at <= NOW()`,
    [rows.map(r => r.id)]);
}
async function own(req, id) {
  const { rows } = await pool.query('SELECT * FROM tiktok_accounts WHERE id = $1 AND agency_id = $2', [id, req.agencyId]);
  if (!rows[0]) throw fail(404, 'Compte introuvable');
  return rows[0];
}
async function checkModel(req, id) {
  if (id == null) return;
  const { rows } = await pool.query('SELECT 1 FROM models WHERE id = $1 AND (agency_id = $2 OR agency_id IS NULL)', [id, req.agencyId]);
  if (!rows[0]) throw fail(400, 'Modèle introuvable');
}
function clean(b) {
  const v = {};
  if (b.username !== undefined) {
    v.username = String(b.username || '').trim().replace(/^@/, '').replace(/^https?:\/\/(www\.)?tiktok\.com\/@?/i, '').split(/[/?\s]/)[0].slice(0, 60);
    if (!v.username) throw fail(400, 'Pseudo TikTok obligatoire');
  }
  if (b.model_id !== undefined) v.model_id = b.model_id === '' || b.model_id == null ? null : parseInt(b.model_id) || null;
  if (b.status !== undefined) { if (!['active', 'inactive'].includes(b.status)) throw fail(400, 'Statut invalide (utilise les boutons de ban)'); v.status = b.status; }
  if (b.email !== undefined) v.email = String(b.email || '').trim().slice(0, 200) || null;
  if (b.email_provider !== undefined) { v.email_provider = b.email_provider || null; if (v.email_provider && !PROVIDERS.includes(v.email_provider)) throw fail(400, 'Messagerie invalide'); }
  if (b.phone !== undefined) v.phone = String(b.phone || '').trim().slice(0, 40) || null;
  if (b.notes !== undefined) v.notes = String(b.notes || '').slice(0, 2000) || null;
  return v;
}
// secrets : champ absent = inchangé, chaîne vide = effacé
function mergeSecrets(curEnc, b) {
  const cur = curEnc ? decrypt(curEnc) : {};
  let touched = false;
  for (const k of SECRET_KEYS) if (b[k] !== undefined) { touched = true; const s = String(b[k] || '').slice(0, 500); if (s) cur[k] = s; else delete cur[k]; }
  if (!touched) return undefined;
  return Object.keys(cur).length ? encrypt(cur) : null;
}
function publicRow(r) {
  const s = r.secrets_enc ? (() => { try { return decrypt(r.secrets_enc); } catch (e) { return {}; } })() : {};
  const { secrets_enc, ...rest } = r;
  return { ...rest, has_password: !!s.password, has_email_password: !!s.email_password, has_email_code: !!s.email_code };
}

router.get('/', wrap(async (req, res) => {
  await liftExpired(req.agencyId);
  const { rows } = await pool.query(
    `SELECT a.*, m.name AS model_name,
            (SELECT COUNT(*)::int FROM tiktok_bans b WHERE b.account_id = a.id) AS bans_total,
            (SELECT COUNT(*)::int FROM tiktok_bans b WHERE b.account_id = a.id AND b.type = 'temp') AS bans_temp,
            (SELECT MAX(started_at) FROM tiktok_bans b WHERE b.account_id = a.id) AS last_ban_at
     FROM tiktok_accounts a LEFT JOIN models m ON m.id = a.model_id
     WHERE a.agency_id = $1
     ORDER BY CASE a.status WHEN 'active' THEN 0 WHEN 'temp_ban' THEN 1 WHEN 'inactive' THEN 2 ELSE 3 END, m.name NULLS LAST, a.username`, [req.agencyId]);
  res.json(rows.map(publicRow));
}));

router.post('/', wrap(async (req, res) => {
  const b = req.body || {};
  const v = clean({ ...b, username: b.username == null ? '' : b.username });
  await checkModel(req, v.model_id);
  const dup = await pool.query('SELECT 1 FROM tiktok_accounts WHERE agency_id = $1 AND LOWER(username) = LOWER($2)', [req.agencyId, v.username]);
  if (dup.rows[0]) throw fail(400, '@' + v.username + ' est déjà enregistré');
  const sec = mergeSecrets(null, b);
  const { rows } = await pool.query(
    `INSERT INTO tiktok_accounts (agency_id, username, model_id, status, email, email_provider, phone, secrets_enc, notes, created_by)
     VALUES ($1,$2,$3,COALESCE($4,'active'),$5,$6,$7,$8,$9,$10) RETURNING id`,
    [req.agencyId, v.username, v.model_id || null, v.status || null, v.email || null, v.email_provider || null, v.phone || null, sec || null, v.notes || null, req.user && req.user.id]);
  res.json({ id: rows[0].id });
}));

router.put('/:id', wrap(async (req, res) => {
  const cur = await own(req, req.params.id);
  const b = req.body || {};
  const v = clean(b);
  if (v.model_id !== undefined) await checkModel(req, v.model_id);
  if (v.status && ['temp_ban', 'perm_ban'].includes(cur.status)) delete v.status;   // un ban se lève avec « Débannir »
  const sec = mergeSecrets(cur.secrets_enc, b);
  if (sec !== undefined) v.secrets_enc = sec;
  const keys = Object.keys(v);
  if (keys.length) await pool.query(`UPDATE tiktok_accounts SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')}, updated_at = NOW() WHERE id = $1`, [cur.id, ...keys.map(k => v[k])]);
  res.json({ ok: true });
}));

router.delete('/:id', wrap(async (req, res) => {
  const cur = await own(req, req.params.id);
  await pool.query('DELETE FROM tiktok_accounts WHERE id = $1', [cur.id]);
  res.json({ ok: true });
}));

// accès en clair (uniquement quand on clique sur « Accès »)
router.get('/:id/secrets', wrap(async (req, res) => {
  const cur = await own(req, req.params.id);
  const s = cur.secrets_enc ? decrypt(cur.secrets_enc) : {};
  console.log(`[tiktok-accounts] accès affichés : @${cur.username} par l'utilisateur ${req.user && req.user.id}`);
  res.set('Cache-Control', 'no-store');
  res.json({ password: s.password || '', email_password: s.email_password || '', email_code: s.email_code || '' });
}));

// ---------- bans ----------
router.get('/:id/bans', wrap(async (req, res) => {
  const cur = await own(req, req.params.id);
  const { rows } = await pool.query('SELECT * FROM tiktok_bans WHERE account_id = $1 ORDER BY started_at DESC LIMIT 100', [cur.id]);
  res.json(rows);
}));
router.post('/:id/ban', wrap(async (req, res) => {
  const cur = await own(req, req.params.id);
  const b = req.body || {};
  const type = b.type === 'perm' ? 'perm' : b.type === 'temp' ? 'temp' : null;
  if (!type) throw fail(400, 'Type de ban : temp ou perm');
  const started = b.started_at ? new Date(b.started_at) : new Date();
  if (isNaN(started)) throw fail(400, 'Date invalide');
  let ends = null;
  if (type === 'temp') {
    const days = Math.min(365, Math.max(1, parseInt(b.days) || 7));
    ends = new Date(started.getTime() + days * 86400000);
  }
  const reason = String(b.reason || '').slice(0, 500) || null;
  // un éventuel ban en cours est remplacé
  await pool.query('UPDATE tiktok_bans SET lifted_at = NOW() WHERE account_id = $1 AND lifted_at IS NULL', [cur.id]);
  await pool.query('INSERT INTO tiktok_bans (account_id, type, started_at, ends_at, reason, created_by) VALUES ($1,$2,$3,$4,$5,$6)',
    [cur.id, type, started.toISOString(), ends && ends.toISOString(), reason, req.user && req.user.id]);
  await pool.query(`UPDATE tiktok_accounts SET status = $2, ban_until = $3, updated_at = NOW() WHERE id = $1`,
    [cur.id, type === 'temp' ? 'temp_ban' : 'perm_ban', ends && ends.toISOString()]);
  await liftExpired(req.agencyId);   // ban saisi après coup et déjà fini
  res.json({ ok: true, ban_until: ends });
}));
router.post('/:id/unban', wrap(async (req, res) => {
  const cur = await own(req, req.params.id);
  await pool.query('UPDATE tiktok_bans SET lifted_at = NOW() WHERE account_id = $1 AND lifted_at IS NULL', [cur.id]);
  await pool.query(`UPDATE tiktok_accounts SET status = 'active', ban_until = NULL, updated_at = NOW() WHERE id = $1`, [cur.id]);
  res.json({ ok: true });
}));
router.delete('/bans/:banId', wrap(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT b.id, b.lifted_at, a.id AS account_id FROM tiktok_bans b JOIN tiktok_accounts a ON a.id = b.account_id WHERE b.id = $1 AND a.agency_id = $2`, [req.params.banId, req.agencyId]);
  if (!rows[0]) throw fail(404, 'Ban introuvable');
  if (!rows[0].lifted_at) throw fail(400, 'Ban en cours : utilise « Débannir »');
  await pool.query('DELETE FROM tiktok_bans WHERE id = $1', [rows[0].id]);
  res.json({ ok: true });
}));

module.exports = router;
