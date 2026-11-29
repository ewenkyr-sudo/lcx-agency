// Contenu : la bibliothèque de chaque modèle (photos, vidéos, scripts, contrats…) à la place du Google Drive.
// Admins : tout. Associés : leurs modèles. Modèle : ses dossiers (dépose, range). Chatters / VA / outreach :
// lecture du contenu, sans les dossiers privés.
const express = require('express');
const path = require('path');
const crypto = require('crypto');
const pool = require('../db/pool');
const storage = require('../services/autopost/storage');
const { authMiddleware } = require('../middlewares/auth');

const router = express.Router();
router.use(authMiddleware);
const wrap = fn => (req, res) => fn(req, res).catch(e => {
  if (!e.status) console.error('[content]', e.message);
  if (!res.headersSent) res.status(e.status || 500).json({ error: e.status ? e.message : 'Erreur serveur' });
});
const fail = (status, msg) => Object.assign(new Error(msg), { status });
const ADMIN = ['admin', 'super_admin', 'platform_admin'];
const TEAM = ['chatter', 'va', 'outreach'];
const MAX_SIZE = 5 * 1024 ** 3;

// arborescence standard (celle des dossiers Candice / Mila du Drive)
const TEMPLATE = [
  ['Contrat / Fiche perso', true],
  ['Documents perso', true, [['Banque / Factures'], ['CNI / Passeport / Vitale'], ['Identifiants'], ['Justificatif de domicile']]],
  ['Photo de profil'],
  ['Insta', false, [['Post'], ['Reels'], ['Story']]],
  ['Reveal', false, [['Bannière'], ['Post', false, [['Nouveaux'], ['Déjà utilisé']]], ['Reels', false, [['Nouveaux'], ['Déjà utilisé']]], ['Story', false, [['Nouveaux'], ['Déjà utilisé']]]]],
  ['MyM', false, [['Feed'], ['Post'], ['Story']]],
  ['OnlyFans'],
  ['TikTok'],
  ['Telegram'],
  ['Script', false, [['À faire'], ['Déjà fait'], ['Hors script']]],
  ['Welcome DM / Vidéo de bienvenue'],
  ['Planning'],
  ['SOP'],
  ['Stats acquisition'],
  ['Tracking / Log'],
];

// qui peut quoi
async function ctx(req) {
  const role = req.user.role;
  if (ADMIN.includes(role)) return { admin: true, write: true, priv: true, models: req.modelScope || null };
  if (role === 'model') {
    const { rows } = await pool.query('SELECT model_id FROM content_model_users WHERE user_id = $1', [req.user.id]);
    return { model: true, write: true, priv: true, models: rows.map(r => r.model_id) };
  }
  if (TEAM.includes(role)) return { team: true, write: false, priv: false, models: null };
  throw fail(403, 'Accès refusé');
}
async function canModel(req, c, modelId) {
  modelId = Number(modelId);
  const { rows } = await pool.query('SELECT id, name FROM models WHERE id = $1 AND (agency_id = $2 OR agency_id IS NULL)', [modelId, req.agencyId]);
  if (!rows[0] || (c.models && !c.models.includes(modelId))) throw fail(404, 'Modèle introuvable');
  return rows[0];
}
// un dossier est privé s'il l'est lui-même ou un de ses parents
async function folderChain(folderId) {
  const { rows } = await pool.query(
    `WITH RECURSIVE up AS (SELECT id, parent_id, name, private, model_id, agency_id, 0 AS d FROM content_folders WHERE id = $1
       UNION ALL SELECT f.id, f.parent_id, f.name, f.private, f.model_id, f.agency_id, up.d + 1 FROM content_folders f JOIN up ON f.id = up.parent_id)
     SELECT * FROM up ORDER BY d DESC`, [folderId]);
  return rows;
}
async function getFolder(req, c, id, { write = false } = {}) {
  const chain = await folderChain(Number(id));
  const f = chain[chain.length - 1];
  if (!f || f.agency_id !== req.agencyId) throw fail(404, 'Dossier introuvable');
  await canModel(req, c, f.model_id);
  if (!c.priv && chain.some(x => x.private)) throw fail(404, 'Dossier introuvable');
  if (write && !c.write) throw fail(403, 'Lecture seule');
  return { ...f, chain };
}
function cleanName(n) {
  const s = String(n || '').replace(/[\/\\]/g, '-').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!s) throw fail(400, 'Nom obligatoire');
  return s;
}

// ---------- modèles visibles ----------
router.get('/me', wrap(async (req, res) => {
  const c = await ctx(req);
  res.json({ admin: !!c.admin, model: !!c.model, write: c.write, private: c.priv });
}));
router.get('/models', wrap(async (req, res) => {
  const c = await ctx(req);
  const { rows } = await pool.query(
    `SELECT m.id, m.name, m.photo_url,
       (SELECT rm.avatar_url FROM reveal_models rm WHERE rm.crm_model_id = m.id AND rm.avatar_url IS NOT NULL LIMIT 1) AS reveal_avatar_url,
       (SELECT COUNT(*)::int FROM content_files f WHERE f.model_id = m.id) AS files,
       (SELECT COALESCE(SUM(size), 0)::bigint FROM content_files f WHERE f.model_id = m.id) AS bytes,
       (SELECT MAX(created_at) FROM content_files f WHERE f.model_id = m.id) AS last_upload,
       (SELECT COUNT(*)::int FROM content_folders d WHERE d.model_id = m.id) AS folders
     FROM models m WHERE (m.agency_id = $1 OR m.agency_id IS NULL) AND COALESCE(m.status, 'active') <> 'archived'
       AND ($2::int[] IS NULL OR m.id = ANY($2::int[]))
     ORDER BY m.name`, [req.agencyId, c.models]);
  res.json(rows);
}));

// ---------- arborescence d'une modèle ----------
router.get('/models/:mid/tree', wrap(async (req, res) => {
  const c = await ctx(req);
  const m = await canModel(req, c, req.params.mid);
  const { rows } = await pool.query(
    `SELECT d.id, d.parent_id, d.name, d.private, d.position, d.color,
       (SELECT COUNT(*)::int FROM content_files f WHERE f.folder_id = d.id) AS files,
       (SELECT MAX(created_at) FROM content_files f WHERE f.folder_id = d.id) AS last_upload
     FROM content_folders d WHERE d.model_id = $1 AND d.agency_id = $2 ORDER BY d.position, d.name`, [m.id, req.agencyId]);
  // on retire les dossiers privés (et tout ce qu'il y a dedans) pour ceux qui n'y ont pas droit
  let list = rows;
  if (!c.priv) {
    const hidden = new Set(rows.filter(r => r.private).map(r => r.id));
    let grew = true;
    while (grew) { grew = false; for (const r of rows) if (!hidden.has(r.id) && hidden.has(r.parent_id)) { hidden.add(r.id); grew = true; } }
    list = rows.filter(r => !hidden.has(r.id));
  }
  const root = (await pool.query('SELECT COUNT(*)::int n FROM content_files WHERE model_id = $1 AND folder_id IS NULL', [m.id])).rows[0].n;
  res.json({ model: m, folders: list, root_files: root });
}));
router.post('/models/:mid/template', wrap(async (req, res) => {
  const c = await ctx(req);
  if (!c.admin) throw fail(403, 'Réservé aux admins');
  const m = await canModel(req, c, req.params.mid);
  const existing = await pool.query('SELECT id, parent_id, name FROM content_folders WHERE model_id = $1', [m.id]);
  const find = (parent, name) => existing.rows.find(r => (r.parent_id || null) === (parent || null) && r.name.toLowerCase() === name.toLowerCase());
  let created = 0;
  const make = async (items, parent) => {
    let pos = 0;
    for (const [name, priv, kids] of items) {
      let f = find(parent, name);
      if (!f) {
        f = (await pool.query(`INSERT INTO content_folders (agency_id, model_id, parent_id, name, private, position, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, parent_id, name`,
          [req.agencyId, m.id, parent || null, name, !!priv, pos, req.user.id])).rows[0];
        existing.rows.push(f); created++;
      }
      pos++;
      if (kids) await make(kids, f.id);
    }
  };
  await make(TEMPLATE, null);
  res.json({ ok: true, created });
}));

// recrée l'arborescence des dossiers « Models X » du Google Drive (dossiers seulement, sans les fichiers)
const DRIVE = require('../db/drive-structure.json');
const norm = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
async function makeTree(req, modelId, items) {
  const existing = (await pool.query('SELECT id, parent_id, name FROM content_folders WHERE model_id = $1', [modelId])).rows;
  let created = 0;
  const walk = async (list, parent) => {
    let pos = 0;
    for (const n of list) {
      let f = existing.find(r => (r.parent_id || null) === (parent || null) && norm(r.name) === norm(n.name));
      if (!f) {
        f = (await pool.query(`INSERT INTO content_folders (agency_id, model_id, parent_id, name, private, position, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, parent_id, name`,
          [req.agencyId, modelId, parent || null, n.name.slice(0, 120), !!n.private, pos, req.user.id])).rows[0];
        existing.push(f); created++;
      }
      pos++;
      if (n.children) await walk(n.children, f.id);
    }
  };
  await walk(items, null);
  return created;
}
router.get('/drive-structure', wrap(async (req, res) => {
  const c = await ctx(req);
  if (!c.admin) throw fail(403, 'Réservé aux admins');
  res.json(Object.keys(DRIVE));
}));
router.post('/import-drive', wrap(async (req, res) => {
  const c = await ctx(req);
  if (!c.admin) throw fail(403, 'Réservé aux admins');
  const { rows: models } = await pool.query(
    `SELECT id, name FROM models WHERE (agency_id = $1 OR agency_id IS NULL) AND ($2::int[] IS NULL OR id = ANY($2::int[]))`, [req.agencyId, c.models]);
  const done = [];
  for (const m of models) {
    const key = Object.keys(DRIVE).find(k => norm(k) === norm(m.name));
    if (key) done.push({ model: m.name, created: await makeTree(req, m.id, DRIVE[key]) });
  }
  res.json({ ok: true, done, missing: Object.keys(DRIVE).filter(k => !models.some(m => norm(m.name) === norm(k))) });
}));

// ---------- dossiers ----------
router.post('/folders', wrap(async (req, res) => {
  const c = await ctx(req);
  if (!c.write) throw fail(403, 'Lecture seule');
  const b = req.body || {};
  const m = await canModel(req, c, b.model_id);
  let parent = null;
  if (b.parent_id) { parent = await getFolder(req, c, b.parent_id, { write: true }); if (parent.model_id !== m.id) throw fail(400, 'Dossier parent invalide'); }
  const name = cleanName(b.name);
  const dup = await pool.query('SELECT 1 FROM content_folders WHERE model_id = $1 AND parent_id IS NOT DISTINCT FROM $2 AND LOWER(name) = LOWER($3)', [m.id, parent ? parent.id : null, name]);
  if (dup.rows[0]) throw fail(400, 'Un dossier « ' + name + ' » existe déjà ici');
  const pos = (await pool.query('SELECT COALESCE(MAX(position), -1) + 1 AS p FROM content_folders WHERE model_id = $1 AND parent_id IS NOT DISTINCT FROM $2', [m.id, parent ? parent.id : null])).rows[0].p;
  const { rows } = await pool.query(`INSERT INTO content_folders (agency_id, model_id, parent_id, name, private, position, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [req.agencyId, m.id, parent ? parent.id : null, name, !!b.private && !!c.admin, pos, req.user.id]);
  res.json({ id: rows[0].id });
}));
router.put('/folders/:id', wrap(async (req, res) => {
  const c = await ctx(req);
  const f = await getFolder(req, c, req.params.id, { write: true });
  const b = req.body || {};
  const sets = [], vals = [f.id];
  if (b.name !== undefined) { vals.push(cleanName(b.name)); sets.push(`name = $${vals.length}`); }
  if (b.color !== undefined) { const col = b.color ? String(b.color) : null; if (col && !/^#[0-9a-f]{6}$/i.test(col)) throw fail(400, 'Couleur invalide'); vals.push(col); sets.push(`color = $${vals.length}`); }
  if (b.private !== undefined) { if (!c.admin) throw fail(403, 'Seul un admin change la confidentialité'); vals.push(!!b.private); sets.push(`private = $${vals.length}`); }
  if (b.parent_id !== undefined) {
    let pid = null;
    if (b.parent_id) {
      const p = await getFolder(req, c, b.parent_id, { write: true });
      if (p.model_id !== f.model_id) throw fail(400, 'Dossier d\'une autre modèle');
      if (p.chain.some(x => x.id === f.id)) throw fail(400, 'Impossible de ranger un dossier dans lui-même');
      pid = p.id;
    }
    vals.push(pid); sets.push(`parent_id = $${vals.length}`);
  }
  if (sets.length) await pool.query(`UPDATE content_folders SET ${sets.join(', ')} WHERE id = $1`, vals);
  res.json({ ok: true });
}));
router.delete('/folders/:id', wrap(async (req, res) => {
  const c = await ctx(req);
  if (!c.admin) throw fail(403, 'Seul un admin peut supprimer un dossier');
  const f = await getFolder(req, c, req.params.id, { write: true });
  const { rows } = await pool.query(
    `WITH RECURSIVE down AS (SELECT id FROM content_folders WHERE id = $1 UNION ALL SELECT d.id FROM content_folders d JOIN down ON d.parent_id = down.id)
     SELECT key FROM content_files WHERE folder_id IN (SELECT id FROM down)`, [f.id]);
  await pool.query('DELETE FROM content_folders WHERE id = $1', [f.id]);   // sous-dossiers et fichiers suivent (cascade)
  for (const r of rows) await storage.remove(r.key);
  res.json({ ok: true, files_deleted: rows.length });
}));

// ---------- fichiers ----------
async function listFiles(req, c, where, vals) {
  const { rows } = await pool.query(
    `SELECT f.id, f.model_id, f.folder_id, f.filename, f.mime, f.size, f.note, f.created_at, f.updated_at, f.uploaded_by, u.display_name AS uploaded_by_name
     FROM content_files f LEFT JOIN users u ON u.id = f.uploaded_by WHERE f.agency_id = $1 AND ${where} ORDER BY f.created_at DESC LIMIT 2000`, [req.agencyId, ...vals]);
  return rows;
}
router.get('/files', wrap(async (req, res) => {
  const c = await ctx(req);
  if (req.query.folder_id) {
    const f = await getFolder(req, c, req.query.folder_id);
    return res.json(await listFiles(req, c, 'f.folder_id = $2', [f.id]));
  }
  const m = await canModel(req, c, req.query.model_id);
  res.json(await listFiles(req, c, 'f.model_id = $2 AND f.folder_id IS NULL', [m.id]));
}));
// recherche par nom dans toute la bibliothèque d'une modèle
router.get('/search', wrap(async (req, res) => {
  const c = await ctx(req);
  const m = await canModel(req, c, req.query.model_id);
  const q = String(req.query.q || '').trim();
  if (q.length < 2) return res.json([]);
  let rows = await listFiles(req, c, 'f.model_id = $2 AND f.filename ILIKE $3', [m.id, '%' + q.replace(/[%_]/g, '\\$&') + '%']);
  if (!c.priv) {
    const priv = (await pool.query(
      `WITH RECURSIVE p AS (SELECT id FROM content_folders WHERE model_id = $1 AND private UNION ALL SELECT d.id FROM content_folders d JOIN p ON d.parent_id = p.id) SELECT id FROM p`, [m.id])).rows.map(r => r.id);
    rows = rows.filter(r => !priv.includes(r.folder_id));
  }
  res.json(rows.slice(0, 200));
}));
router.post('/upload-url', wrap(async (req, res) => {
  const c = await ctx(req);
  if (!c.write) throw fail(403, 'Lecture seule');
  const b = req.body || {};
  const m = await canModel(req, c, b.model_id);
  if (b.folder_id) { const f = await getFolder(req, c, b.folder_id, { write: true }); if (f.model_id !== m.id) throw fail(400, 'Dossier invalide'); }
  if (Number(b.size) > MAX_SIZE) throw fail(400, 'Fichier trop lourd (5 Go max)');
  const ext = (path.extname(String(b.filename || '')).toLowerCase().match(/^\.[a-z0-9]{1,5}$/) || [''])[0];
  const key = `a${req.agencyId}/content/${m.id}/${crypto.randomUUID()}${ext}`;
  if (storage.isRemote()) return res.json({ mode: 'cloud', key, url: await storage.presignPut(key, b.mime || 'application/octet-stream') });
  res.json({ mode: 'local', key, url: `/api/content/local-upload?key=${encodeURIComponent(key)}` });
}));
function checkKey(req, key, modelId) {
  const pre = `a${req.agencyId}/content/${modelId != null ? Number(modelId) + '/' : ''}`;
  if (!String(key).startsWith(pre) || String(key).includes('..')) throw fail(403, 'Fichier refusé');
}
router.put('/local-upload', wrap(async (req, res) => {
  const c = await ctx(req);
  if (!c.write) throw fail(403, 'Lecture seule');
  if (storage.isRemote()) throw fail(400, 'Upload direct désactivé (stockage cloud actif)');
  const key = String(req.query.key || '');
  checkKey(req, key);
  await canModel(req, c, key.split('/')[2]);
  await storage.putStream(key, req);
  res.json({ ok: true });
}));
// enregistre les fichiers une fois envoyés
router.post('/files', wrap(async (req, res) => {
  const c = await ctx(req);
  if (!c.write) throw fail(403, 'Lecture seule');
  const b = req.body || {};
  const m = await canModel(req, c, b.model_id);
  let folder = null;
  if (b.folder_id) { folder = await getFolder(req, c, b.folder_id, { write: true }); if (folder.model_id !== m.id) throw fail(400, 'Dossier invalide'); }
  const list = Array.isArray(b.files) ? b.files : [];
  if (!list.length || list.length > 200) throw fail(400, 'Aucun fichier');
  const ids = [];
  for (const x of list) {
    checkKey(req, x.key, m.id);
    const { rows } = await pool.query(
      `INSERT INTO content_files (agency_id, model_id, folder_id, key, filename, mime, size, uploaded_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [req.agencyId, m.id, folder ? folder.id : null, x.key, String(x.filename || 'fichier').slice(0, 250), String(x.mime || '').slice(0, 100) || null, Number(x.size) || null, req.user.id]);
    ids.push(rows[0].id);
  }
  res.json({ ok: true, ids });
}));
async function ownFiles(req, c, ids, { write = false } = {}) {
  ids = (Array.isArray(ids) ? ids : [ids]).map(Number).filter(Boolean).slice(0, 500);
  if (!ids.length) throw fail(400, 'Aucun fichier');
  const { rows } = await pool.query('SELECT * FROM content_files WHERE id = ANY($1::int[]) AND agency_id = $2', [ids, req.agencyId]);
  if (rows.length !== ids.length) throw fail(404, 'Fichier introuvable');
  const checked = new Set();
  for (const f of rows) {
    if (!checked.has('m' + f.model_id)) { await canModel(req, c, f.model_id); checked.add('m' + f.model_id); }
    if (f.folder_id && !checked.has('f' + f.folder_id)) { await getFolder(req, c, f.folder_id, { write }); checked.add('f' + f.folder_id); }
  }
  if (write && !c.write) throw fail(403, 'Lecture seule');
  return rows;
}
router.put('/files/move', wrap(async (req, res) => {
  const c = await ctx(req);
  const files = await ownFiles(req, c, req.body?.ids, { write: true });
  let target = null;
  if (req.body?.folder_id) target = await getFolder(req, c, req.body.folder_id, { write: true });
  if (files.some(f => f.model_id !== (target ? target.model_id : files[0].model_id))) throw fail(400, 'Les fichiers restent dans le dossier de leur modèle');
  await pool.query('UPDATE content_files SET folder_id = $2 WHERE id = ANY($1::int[])', [files.map(f => f.id), target ? target.id : null]);
  res.json({ ok: true });
}));
router.put('/files/:id', wrap(async (req, res) => {
  const c = await ctx(req);
  const [f] = await ownFiles(req, c, req.params.id, { write: true });
  const b = req.body || {};
  if (b.filename !== undefined) await pool.query('UPDATE content_files SET filename = $2 WHERE id = $1', [f.id, cleanName(b.filename)]);
  if (b.note !== undefined) await pool.query('UPDATE content_files SET note = $2 WHERE id = $1', [f.id, String(b.note || '').slice(0, 1000) || null]);
  res.json({ ok: true });
}));
router.post('/files/delete', wrap(async (req, res) => {
  const c = await ctx(req);
  const files = await ownFiles(req, c, req.body?.ids, { write: true });
  // une modèle ne supprime que ce qu'elle a déposé
  if (!c.admin && files.some(f => f.uploaded_by !== req.user.id)) throw fail(403, 'Tu ne peux supprimer que les fichiers que tu as déposés');
  await pool.query('DELETE FROM content_files WHERE id = ANY($1::int[])', [files.map(f => f.id)]);
  for (const f of files) await storage.remove(f.key);
  res.json({ ok: true });
}));
// enregistrer un document modifié dans le CRM (Word, Excel, texte) : nouveau contenu, même fichier
async function replaceContent(req, c, id, buf, mime) {
  const [f] = await ownFiles(req, c, id, { write: true });
  if (!buf || !buf.length) throw fail(400, 'Document vide');
  const ext = (path.extname(f.key) || path.extname(f.filename)).toLowerCase();
  const key = `a${req.agencyId}/content/${f.model_id}/${crypto.randomUUID()}${ext}`;
  await storage.putBuffer(key, buf, mime || f.mime || 'application/octet-stream');
  await pool.query('UPDATE content_files SET key = $2, size = $3, updated_at = NOW(), updated_by = $4 WHERE id = $1', [f.id, key, buf.length, req.user.id]);
  await storage.remove(f.key).catch(() => {});
  return { ok: true, size: buf.length };
}
router.put('/files/:id/content', express.raw({ type: () => true, limit: '60mb' }), wrap(async (req, res) => {
  const c = await ctx(req);
  res.json(await replaceContent(req, c, req.params.id, req.body, req.headers['content-type']));
}));
// Word : le CRM envoie le texte mis en forme (HTML), le serveur refait le .docx
router.post('/files/:id/save-docx', wrap(async (req, res) => {
  const c = await ctx(req);
  const html = String(req.body?.html || '');
  if (html.length > 10 * 1024 * 1024) throw fail(400, 'Document trop long');
  const HTMLtoDOCX = require('html-to-docx');
  const buf = await HTMLtoDOCX(`<!DOCTYPE html><html><head><meta charset="utf-8"></head><body>${html}</body></html>`, null, {
    font: 'Calibri', fontSize: 22, table: { row: { cantSplit: true } }, footer: false, header: false, pageNumber: false,
  });
  res.json(await replaceContent(req, c, req.params.id, Buffer.from(buf), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'));
}));

// le fichier lui-même (aperçu, lecture vidéo, téléchargement)
router.get('/files/:id/raw', wrap(async (req, res) => {
  const c = await ctx(req);
  const [f] = await ownFiles(req, c, req.params.id);
  const dl = !!req.query.dl;
  const safe = String(f.filename).replace(/[^\w.\- ]/g, '_');
  if (storage.isRemote() && !dl) return res.redirect(302, await storage.presignGet(f.key, 3600));
  const s = await storage.readStream(f.key);
  if (!s) throw fail(404, 'Fichier introuvable dans le stockage');
  res.setHeader('Content-Type', f.mime || s.type || 'application/octet-stream');
  if (s.size) res.setHeader('Content-Length', s.size);
  res.setHeader('Cache-Control', 'private, no-cache');
  if (dl) res.setHeader('Content-Disposition', `attachment; filename="${safe}"; filename*=UTF-8''${encodeURIComponent(f.filename)}`);
  s.stream.pipe(res);
}));

// ---------- comptes modèle reliés ----------
router.get('/model-users', wrap(async (req, res) => {
  const c = await ctx(req);
  if (!c.admin || req.modelScope) throw fail(403, 'Réservé au compte principal');
  const { rows } = await pool.query(
    `SELECT u.id, u.display_name, u.username,
       COALESCE((SELECT json_agg(cm.model_id) FROM content_model_users cm WHERE cm.user_id = u.id), '[]') AS models
     FROM users u JOIN agency_memberships am ON am.user_id = u.id AND am.agency_id = $1 AND am.is_active = true
     WHERE am.role = 'model' ORDER BY u.display_name`, [req.agencyId]).catch(async () => pool.query(
    `SELECT u.id, u.display_name, u.username, COALESCE((SELECT json_agg(cm.model_id) FROM content_model_users cm WHERE cm.user_id = u.id), '[]') AS models
     FROM users u WHERE u.role = 'model' AND (u.agency_id = $1 OR u.current_agency_id = $1) ORDER BY u.display_name`, [req.agencyId]));
  res.json(rows);
}));
router.put('/model-users/:uid', wrap(async (req, res) => {
  const c = await ctx(req);
  if (!c.admin || req.modelScope) throw fail(403, 'Réservé au compte principal');
  const uid = Number(req.params.uid);
  const ok = await pool.query(`SELECT 1 FROM users u WHERE u.id = $1 AND (u.agency_id = $2 OR u.current_agency_id = $2 OR EXISTS (SELECT 1 FROM agency_memberships am WHERE am.user_id = u.id AND am.agency_id = $2))`, [uid, req.agencyId]);
  if (!ok.rows[0]) throw fail(404, 'Compte introuvable');
  const ids = (Array.isArray(req.body?.models) ? req.body.models : []).map(Number).filter(Boolean);
  for (const id of ids) await canModel(req, c, id);
  await pool.query('DELETE FROM content_model_users WHERE user_id = $1', [uid]);
  for (const id of ids) await pool.query('INSERT INTO content_model_users (user_id, model_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [uid, id]);
  res.json({ ok: true });
}));

module.exports = router;
