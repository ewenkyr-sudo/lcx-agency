// Contenu : la bibliothèque de chaque modèle (remplace le Google Drive)
var ct = { me: null, models: [], model: null, folders: [], folder: null, files: [], sel: {}, q: '', uploads: [], view: [] };

function ctEsc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function(c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
function ctApi(method, url, body) {
  return fetch('/api/content' + url, { method: method, credentials: 'include', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined })
    .then(function(r) { return r.json().catch(function() { return {}; }).then(function(j) { if (!r.ok) throw new Error(j.error || ('Erreur ' + r.status)); return j; }); });
}
function ctToast(m, t) { if (typeof showToast === 'function') showToast(m, t || 'info'); }
function ctSize(b) { b = Number(b) || 0; if (b < 1024) return b + ' o'; if (b < 1048576) return Math.round(b / 1024) + ' Ko'; if (b < 1073741824) return (b / 1048576).toFixed(1).replace('.', ',') + ' Mo'; return (b / 1073741824).toFixed(2).replace('.', ',') + ' Go'; }
function ctKind(m, name) {
  m = m || ''; var ext = (String(name || '').match(/\.([a-z0-9]+)$/i) || [])[1]; ext = ext ? ext.toLowerCase() : '';
  if (ext === 'docx' || /wordprocessingml/.test(m)) return 'word';
  if (ext === 'xlsx' || ext === 'xlsm' || /spreadsheetml/.test(m)) return 'excel';
  if (ext === 'csv' || m === 'text/csv') return 'csv';
  if (['txt', 'md', 'json', 'log'].indexOf(ext) >= 0 || /^text\/plain/.test(m)) return 'text';
  if (ext === 'pdf' || /pdf/.test(m)) return 'pdf';
  if (/^image\//.test(m) || /^(jpe?g|png|gif|webp|avif)$/.test(ext)) return 'image';
  if (/^video\//.test(m) || /^(mp4|mov|webm|m4v)$/.test(ext)) return 'video';
  if (/^audio\//.test(m) || /^(mp3|m4a|wav|ogg|aac)$/.test(ext)) return 'audio';
  return 'doc';
}
function ctIcon(k) { return { image: '🖼️', video: '🎬', audio: '🎙️', pdf: '📕', word: '📝', excel: '📊', csv: '📊', text: '📄', doc: '📄' }[k] || '📄'; }
// couleurs des dossiers : automatiques selon le type (comme sur le Drive), modifiables
var CT_COLORS = ['#ef4444', '#f97316', '#f59e0b', '#eab308', '#22c55e', '#14b8a6', '#06b6d4', '#3b82f6', '#6366f1', '#a855f7', '#ec4899', '#f43f5e', '#8b5cf6', '#64748b', '#a16207'];
var CT_AUTO = [
  [/insta/i, '#ec4899'], [/reveal/i, '#a855f7'], [/^mym|my m/i, '#f97316'], [/onlyfans|^of\b/i, '#06b6d4'], [/tik ?tok/i, '#14b8a6'], [/telegram/i, '#3b82f6'],
  [/script/i, '#f59e0b'], [/contrat|fiche|documents? perso|fiscal|cni|banque|identifiant|domicil/i, '#eab308'], [/photo de profil/i, '#f43f5e'],
  [/welcome|bienvenue/i, '#22c55e'], [/planning/i, '#6366f1'], [/sop/i, '#64748b'], [/stats|chiffre|tracking|log/i, '#10b981'],
  [/d[ée]j[aà] (utilis|used|fait)/i, '#94a3b8'], [/nouveau|[àa] faire/i, '#22c55e'], [/hors script/i, '#f97316']
];
function ctColor(f) {
  if (!f) return '#64748b';
  if (f.color) return f.color;
  for (var i = 0; i < CT_AUTO.length; i++) if (CT_AUTO[i][0].test(f.name)) return CT_AUTO[i][1];
  return f.parent_id ? ctColor(ctFolder(f.parent_id)) : '#64748b';
}
function ctFolderSvg(col, priv) {
  return '<svg width="30" height="26" viewBox="0 0 30 26"><path d="M2 5a3 3 0 0 1 3-3h7l3 3h10a3 3 0 0 1 3 3v13a3 3 0 0 1-3 3H5a3 3 0 0 1-3-3z" fill="' + col + '"/><path d="M2 9h26v12a3 3 0 0 1-3 3H5a3 3 0 0 1-3-3z" fill="' + col + '" style="filter:brightness(1.15)"/>'
    + (priv ? '<g transform="translate(10.5 10.5)" fill="#fff"><rect x="0" y="4" width="9" height="7" rx="1.5"/><path d="M2 4V3a2.5 2.5 0 0 1 5 0v1" fill="none" stroke="#fff" stroke-width="1.6"/></g>' : '') + '</svg>';
}
function ctRaw(id, dl) {
  var f = (ct.view || []).concat(ct.files || []).find(function(x) { return x.id === id; });
  var v = f && f.updated_at ? new Date(f.updated_at).getTime() : '';
  return '/api/content/files/' + id + '/raw' + (dl ? '?dl=1' : (v ? '?v=' + v : ''));
}

function renderContent() {
  var c = document.getElementById('content-lib');
  if (!c) return;
  if (!c.dataset.ready) {
    c.dataset.ready = '1';
    c.innerHTML = '<div class="ct-wrap"><aside class="ct-side" id="ct-side"></aside><section class="ct-main" id="ct-main"></section></div><div id="ct-uploads"></div>';
    var main = document.getElementById('ct-main');
    ['dragenter', 'dragover'].forEach(function(ev) { main.addEventListener(ev, function(e) { if (!ct.me || !ct.me.write || !ct.model || !e.dataTransfer || Array.prototype.indexOf.call(e.dataTransfer.types || [], 'Files') < 0) return; e.preventDefault(); main.classList.add('ct-drop'); }); });
    ['dragleave', 'drop'].forEach(function(ev) { main.addEventListener(ev, function(e) { if (ev === 'dragleave' && main.contains(e.relatedTarget)) return; main.classList.remove('ct-drop'); }); });
    main.addEventListener('drop', function(e) { if (!ct.me || !ct.me.write || !ct.model || !e.dataTransfer || !e.dataTransfer.files.length) return; e.preventDefault(); ctUpload(e.dataTransfer.files); });
    main.addEventListener('mousedown', ctLassoStart);
  }
  ctApi('GET', '/me').then(function(me) { ct.me = me; return ctLoadModels(); }).catch(function(e) {
    document.getElementById('ct-main').innerHTML = '<div class="empty-state">' + ctEsc(e.message) + '</div>';
  });
}
function ctLoadModels() {
  return ctApi('GET', '/models').then(function(rows) {
    ct.models = rows;
    if (!ct.model && rows.length) ct.model = rows[0].id;
    if (ct.model && !rows.some(function(m) { return m.id === ct.model; })) ct.model = rows.length ? rows[0].id : null;
    ctRenderSide();
    if (ct.model) return ctOpenModel(ct.model, ct.folder);
    document.getElementById('ct-main').innerHTML = '<div class="empty-state" style="padding:40px">' + (ct.me.model ? 'Ton compte n\'est relié à aucune modèle pour l\'instant : demande à ton manager de le relier.' : 'Aucune modèle.') + '</div>';
  });
}
function ctRenderSide() {
  var el = document.getElementById('ct-side');
  if (!el) return;
  el.innerHTML = '<div class="ct-side-title">Modèles</div>'
    + '<select class="form-input ct-side-select" onchange="ctOpenModel(Number(this.value))">' + ct.models.map(function(m) { return '<option value="' + m.id + '"' + (m.id === ct.model ? ' selected' : '') + '>' + ctEsc(m.name) + '</option>'; }).join('') + '</select>'
    + '<div class="ct-side-list">' + ct.models.map(function(m) {
      return '<button class="ct-model' + (m.id === ct.model ? ' active' : '') + '" onclick="ctOpenModel(' + m.id + ')">'
        + (typeof modelAvatarHtml === 'function' ? modelAvatarHtml(m, 34, !!(ct.me && ct.me.admin && !m.photo_url && !m.reveal_avatar_url)) : '')
        + '<span style="flex:1;min-width:0;text-align:left"><span style="display:block;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">' + ctEsc(m.name) + '</span>'
        + '<span style="font-size:11px;color:var(--text-tertiary)">' + (m.files ? m.files + ' fichier' + (m.files > 1 ? 's' : '') + ' · ' + ctSize(m.bytes) : 'vide') + '</span></span></button>';
    }).join('') + '</div>'
    + (ct.me && ct.me.admin ? '<button class="btn btn-ghost" style="width:100%;margin-top:10px;font-size:12px" onclick="ctImportDrive()">📥 Dossiers du Drive</button>'
      + '<button class="btn btn-ghost" style="width:100%;font-size:12px" onclick="ctModelUsers()">👤 Comptes des modèles</button>' : '');
}
function ctOpenModel(id, folderId) {
  if (ct.model !== id) { ct.folder = null; folderId = null; }
  ct.model = id; ct.sel = {}; ct.q = '';
  ctRenderSide();
  return ctApi('GET', '/models/' + id + '/tree').then(function(t) {
    ct.folders = t.folders; ct.rootFiles = t.root_files;
    if (folderId && !ct.folders.some(function(f) { return f.id === folderId; })) folderId = null;
    return ctOpen(folderId || null);
  }).catch(function(e) { ctToast(e.message, 'error'); });
}
function ctOpen(folderId) {
  ct.folder = folderId; ct.sel = {}; ct.lastIdx = null;
  var q = folderId ? '?folder_id=' + folderId : '?model_id=' + ct.model;
  return ctApi('GET', '/files' + q).then(function(files) { ct.files = files; ctRenderMain(); }).catch(function(e) { ctToast(e.message, 'error'); });
}
function ctFolder(id) { return ct.folders.find(function(f) { return f.id === id; }); }
function ctChildren(pid) { return ct.folders.filter(function(f) { return (f.parent_id || null) === (pid || null); }).sort(function(a, b) { return a.position - b.position || a.name.localeCompare(b.name); }); }
function ctPath(id) { var out = [], f = ctFolder(id); while (f) { out.unshift(f); f = ctFolder(f.parent_id); } return out; }
function ctIsPrivate(id) { return ctPath(id).some(function(f) { return f.private; }); }
function ctCountDeep(id) { return (ctFolder(id) || {}).files + ctChildren(id).reduce(function(s, c) { return s + ctCountDeep(c.id); }, 0); }
function ctModelName() { return (ct.models.find(function(m) { return m.id === ct.model; }) || {}).name || ''; }

function ctRenderMain() {
  var el = document.getElementById('ct-main');
  if (!el) return;
  var w = ct.me.write, admin = ct.me.admin;
  var crumbs = '<a href="#" onclick="event.preventDefault();ctOpen(null)">' + ctEsc(ctModelName()) + '</a>' + ctPath(ct.folder).map(function(f) {
    return ' <span style="opacity:.5">›</span> <a href="#" onclick="event.preventDefault();ctOpen(' + f.id + ')" style="display:inline-flex;align-items:center;gap:6px"><i style="width:9px;height:9px;border-radius:3px;background:' + ctColor(f) + '"></i>' + ctEsc(f.name) + '</a>';
  }).join('');
  var subs = ctChildren(ct.folder);
  var html = '<div class="ct-top"><div class="ct-crumbs">' + crumbs + (ct.folder && ctIsPrivate(ct.folder) ? ' <span class="ct-lock" title="Visible seulement des admins et de la modèle">🔒 privé</span>' : '') + '</div>'
    + '<div class="ct-actions">'
    + '<input class="form-input" id="ct-q" placeholder="🔍 Chercher un fichier" value="' + ctEsc(ct.q) + '" style="width:190px;padding:6px 10px;font-size:13px" oninput="ctSearch(this.value)">'
    + (w ? '<button class="btn btn-secondary" style="padding:6px 12px" onclick="ctNewFolder()">+ Dossier</button>'
      + '<label class="btn btn-primary" style="padding:6px 14px;cursor:pointer">⬆ Déposer<input type="file" multiple style="display:none" onchange="ctUpload(this.files);this.value=\'\'"></label>' : '')
    + '</div></div>';
  if (ct.q && ct.q.length >= 2) html += '<div id="ct-search-res"><div class="skeleton-card" style="height:80px"></div></div>';
  else {
    if (!ct.folders.length && !ct.files.length) {
      html += '<div class="ct-empty"><div style="font-size:40px">📂</div><div style="font-weight:700;margin:6px 0">Bibliothèque vide</div>'
        + (admin ? '<div style="color:var(--text-tertiary);font-size:13px;margin-bottom:12px">Crée l\'arborescence standard (Insta, Reveal, MyM, OF, TikTok, Telegram, Script, Contrat…) ou tes propres dossiers.</div><button class="btn btn-primary" onclick="ctImportDrive()">📥 Recréer les dossiers du Drive</button> <button class="btn btn-secondary" onclick="ctTemplate()">Arborescence standard</button>' : '<div style="color:var(--text-tertiary);font-size:13px">Rien pour l\'instant.</div>') + '</div>';
    }
    if (subs.length) html += '<div class="ct-grid ct-folders">' + subs.map(function(f) {
      var n = ctCountDeep(f.id);
      var col = ctColor(f);
      return '<div class="ct-folder" style="--fc:' + col + '" onclick="ctOpen(' + f.id + ')" ' + (w ? 'ondragover="ctDragOver(event,this)" ondragleave="this.classList.remove(\'ct-over\')" ondrop="ctDropOn(event,' + f.id + ',this)"' : '') + '>'
        + '<span class="ct-ficon">' + ctFolderSvg(col, f.private) + '</span><span class="ct-fname">' + ctEsc(f.name) + '<span class="ct-fmeta">' + (n ? n + ' fichier' + (n > 1 ? 's' : '') : 'vide') + '</span></span>'
        + (w ? '<button class="ct-more" title="Options" onclick="event.stopPropagation();ctFolderMenu(' + f.id + ')">⋯</button>' : '') + '</div>';
    }).join('') + '</div>';
    if (ct.files.length) html += ctFilesHtml(ct.files);
    else if (ct.folder && !subs.length) html += '<div class="ct-empty" style="padding:30px"><div style="color:var(--text-tertiary)">Dossier vide' + (w ? ' : glisse tes photos et vidéos ici ou clique sur « Déposer »' : '') + '</div></div>';
  }
  html += '<div id="ct-selbar"></div>';
  el.innerHTML = html;
  ctLazyVideos();
  if (ct.q && ct.q.length >= 2) ctRunSearch();
  ctSelBar();
}
function ctFilesHtml(files, showPath) {
  ct.view = files;
  return '<div class="ct-grid ct-files">' + files.map(function(f, i) {
    var k = ctKind(f.mime, f.filename);
    var thumb = k === 'image' ? '<img loading="lazy" src="' + ctRaw(f.id) + '" alt="">'
      : k === 'video' ? '<video preload="none" muted playsinline data-src="' + ctRaw(f.id) + '#t=0.5"></video><span class="ct-play">▶</span>'
      : '<span class="ct-doc">' + ctIcon(k) + '</span>';
    var path = showPath ? ctPath(f.folder_id).map(function(x) { return x.name; }).join(' › ') : '';
    return '<div class="ct-file' + (ct.sel[f.id] ? ' sel' : '') + '" data-id="' + f.id + '" draggable="' + (ct.me.write ? 'true' : 'false') + '" ondragstart="ctDragStart(event,' + f.id + ')" onclick="ctFileClick(event,' + i + ')">'
      + '<div class="ct-thumb">' + thumb + '<label class="ct-check" onclick="event.stopPropagation()"><input type="checkbox"' + (ct.sel[f.id] ? ' checked' : '') + ' onchange="ctToggle(' + f.id + ',this.checked)"></label></div>'
      + '<div class="ct-fn" title="' + ctEsc(f.filename) + '">' + ctEsc(f.filename) + '</div>'
      + '<div class="ct-fmeta">' + ctSize(f.size) + ' · ' + new Date(f.created_at).toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit' }) + (f.uploaded_by_name ? ' · ' + ctEsc(f.uploaded_by_name) : '') + (path ? '<br>📁 ' + ctEsc(path) : '') + '</div></div>';
  }).join('') + '</div>';
}
var ctSearchT = null;
function ctSearch(v) {
  ct.q = v; clearTimeout(ctSearchT);
  ctSearchT = setTimeout(function() {
    var pos = document.getElementById('ct-q'); var caret = pos ? pos.selectionStart : null;
    ctRenderMain();
    var n = document.getElementById('ct-q'); if (n) { n.focus(); if (caret != null) n.setSelectionRange(caret, caret); }
  }, 250);
}
function ctRunSearch() {
  ctApi('GET', '/search?model_id=' + ct.model + '&q=' + encodeURIComponent(ct.q)).then(function(rows) {
    var el = document.getElementById('ct-search-res'); if (!el) return;
    el.innerHTML = rows.length ? '<div style="font-size:12px;color:var(--text-tertiary);margin-bottom:8px">' + rows.length + ' résultat(s)</div>' + ctFilesHtml(rows, true) : '<div class="ct-empty" style="padding:30px">Aucun fichier ne contient « ' + ctEsc(ct.q) + ' »</div>';
    ctLazyVideos();
  });
}

// ---------- sélection ----------
function ctToggle(id, on) { if (on) ct.sel[id] = true; else delete ct.sel[id]; var el = document.querySelector('.ct-file[data-id="' + id + '"]'); if (el) el.classList.toggle('sel', !!on); ctSelBar(); }
function ctSelIds() { return Object.keys(ct.sel).map(Number); }
function ctSelBar() {
  var el = document.getElementById('ct-selbar'); if (!el) return;
  var ids = ctSelIds();
  el.innerHTML = ids.length ? '<div class="ct-selbar"><b>' + ids.length + ' sélectionné' + (ids.length > 1 ? 's' : '') + '</b>'
    + (ct.me.write ? '<button class="btn btn-secondary" onclick="ctMovePick()">Déplacer vers…</button>' : '')
    + '<button class="btn btn-secondary" onclick="ctDownloadSel()">⬇ Télécharger</button>'
    + (ct.me.write ? '<button class="btn btn-secondary" style="color:var(--accent-red)" onclick="ctDeleteSel()">Supprimer</button>' : '')
    + (ids.length < ct.view.length ? '<button class="btn btn-ghost" onclick="ctSelectAll()">Tout sélectionner (' + ct.view.length + ')</button>' : '')
    + '<button class="btn btn-ghost" title="Désélectionner (Échap)" onclick="ctClearSel()">✕</button></div>' : '';
}
function ctFileClick(e, i) {
  var f = ct.view[i]; if (!f) return;
  if (ct.lassoJust) return;
  if (e.shiftKey && ct.lastIdx != null) {   // Maj + clic : toute la plage
    var a = Math.min(ct.lastIdx, i), b = Math.max(ct.lastIdx, i);
    for (var k = a; k <= b; k++) ct.sel[ct.view[k].id] = true;
    ctPaintSel(); ct.lastIdx = i; return;
  }
  if (e.metaKey || e.ctrlKey || ctSelIds().length) { ctToggle(f.id, !ct.sel[f.id]); ct.lastIdx = i; return; }
  ct.lastIdx = i;
  ctPreview(i);
}
// vidéos : chargées seulement quand elles arrivent à l'écran (dossiers avec beaucoup de vidéos)
var ctIO = null;
function ctLazyVideos() {
  var vids = document.querySelectorAll('#ct-main video[data-src]');
  if (!vids.length) return;
  if (!('IntersectionObserver' in window)) { vids.forEach(function(v) { v.src = v.dataset.src; v.preload = 'metadata'; }); return; }
  if (!ctIO) ctIO = new IntersectionObserver(function(entries) {
    entries.forEach(function(en) { if (en.isIntersecting) { var v = en.target; v.preload = 'metadata'; v.src = v.dataset.src; v.removeAttribute('data-src'); ctIO.unobserve(v); } });
  }, { rootMargin: '300px' });
  vids.forEach(function(v) { ctIO.observe(v); });
}
function ctPaintSel() {
  document.querySelectorAll('.ct-file').forEach(function(el) {
    var on = !!ct.sel[Number(el.getAttribute('data-id'))];
    el.classList.toggle('sel', on);
    var cb = el.querySelector('.ct-check input'); if (cb) cb.checked = on;
  });
  ctSelBar();
}
function ctSelectAll() { ct.view.forEach(function(f) { ct.sel[f.id] = true; }); ctPaintSel(); }
function ctClearSel() { ct.sel = {}; ctPaintSel(); }
// sélection au cadre : rester appuyé dans un espace vide et glisser
function ctLassoStart(e) {
  if (e.button !== 0) return;
  if (e.target.closest('.ct-file, .ct-folder, button, a, input, select, label, textarea, .ct-selbar, .ct-top')) return;
  var main = document.getElementById('ct-main'); if (!main || !document.querySelector('.ct-file')) return;
  e.preventDefault();
  var x0 = e.clientX, y0 = e.clientY, add = e.shiftKey || e.metaKey || e.ctrlKey;
  var base = add ? Object.assign({}, ct.sel) : {};
  var box = null, moved = false;
  var tiles = Array.prototype.map.call(document.querySelectorAll('.ct-file'), function(el) { return { el: el, id: Number(el.getAttribute('data-id')) }; });
  var move = function(ev) {
    var dx = ev.clientX - x0, dy = ev.clientY - y0;
    if (!moved && Math.abs(dx) + Math.abs(dy) < 6) return;
    if (!moved) { moved = true; box = document.createElement('div'); box.className = 'ct-lasso'; document.body.appendChild(box); document.body.classList.add('ct-noselect'); }
    var l = Math.min(x0, ev.clientX), t = Math.min(y0, ev.clientY), r = Math.max(x0, ev.clientX), b = Math.max(y0, ev.clientY);
    box.style.cssText = 'left:' + l + 'px;top:' + t + 'px;width:' + (r - l) + 'px;height:' + (b - t) + 'px';
    ct.sel = Object.assign({}, base);
    tiles.forEach(function(tl) {
      var rc = tl.el.getBoundingClientRect();
      if (rc.left < r && rc.right > l && rc.top < b && rc.bottom > t) ct.sel[tl.id] = true;
    });
    ctPaintSel();
    // défilement automatique près des bords de la fenêtre
    if (ev.clientY > window.innerHeight - 40) window.scrollBy(0, 20); else if (ev.clientY < 40) window.scrollBy(0, -20);
  };
  var up = function() {
    document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up);
    document.body.classList.remove('ct-noselect');
    if (box) box.remove();
    if (moved) { ct.lassoJust = true; setTimeout(function() { ct.lassoJust = false; }, 50); }
    else if (!add && ctSelIds().length) ctClearSel();   // simple clic dans le vide : on désélectionne
  };
  document.addEventListener('mousemove', move); document.addEventListener('mouseup', up);
}
function ctDownloadSel() {
  ctSelIds().forEach(function(id, i) { setTimeout(function() { var a = document.createElement('a'); a.href = ctRaw(id, 1); document.body.appendChild(a); a.click(); a.remove(); }, i * 400); });
  if (ctSelIds().length > 1) ctToast('Si Chrome demande « télécharger plusieurs fichiers », clique sur Autoriser', 'info');
}
function ctDeleteSel() {
  var ids = ctSelIds(); if (!ids.length || !confirm('Supprimer ' + ids.length + ' fichier(s) ? C\'est définitif.')) return;
  ctApi('POST', '/files/delete', { ids: ids }).then(function() { ctToast('Supprimé', 'success'); ctRefresh(); }).catch(function(e) { ctToast(e.message, 'error'); });
}
function ctRefresh() { ctApi('GET', '/models').then(function(r) { ct.models = r; ctRenderSide(); }); return ctOpenModel(ct.model, ct.folder); }

// ---------- glisser-déposer entre dossiers ----------
function ctDragStart(e, id) {
  if (!ct.sel[id]) { ct.sel = {}; ct.sel[id] = true; }
  e.dataTransfer.setData('text/ct-files', JSON.stringify(ctSelIds()));
  e.dataTransfer.effectAllowed = 'move';
}
function ctDragOver(e, el) { if (Array.prototype.indexOf.call(e.dataTransfer.types || [], 'text/ct-files') < 0 && Array.prototype.indexOf.call(e.dataTransfer.types || [], 'Files') < 0) return; e.preventDefault(); e.stopPropagation(); el.classList.add('ct-over'); }
function ctDropOn(e, folderId, el) {
  e.preventDefault(); e.stopPropagation(); el.classList.remove('ct-over');
  document.getElementById('ct-main').classList.remove('ct-drop');
  var raw = e.dataTransfer.getData('text/ct-files');
  if (raw) return ctMove(JSON.parse(raw), folderId);
  if (e.dataTransfer.files && e.dataTransfer.files.length) ctUpload(e.dataTransfer.files, folderId);
}
function ctMove(ids, folderId) {
  return ctApi('PUT', '/files/move', { ids: ids, folder_id: folderId }).then(function() {
    var f = ctFolder(folderId); ctToast(ids.length + ' fichier(s) rangé(s) dans « ' + (f ? f.name : ctModelName()) + ' »', 'success'); ctRefresh();
  }).catch(function(e) { ctToast(e.message, 'error'); });
}
function ctMovePick() {
  var ids = ctSelIds();
  var opts = function(pid, depth) { return ctChildren(pid).map(function(f) { return '<option value="' + f.id + '">' + '  '.repeat(depth) + (f.private ? '🔒 ' : '📁 ') + ctEsc(f.name) + '</option>' + opts(f.id, depth + 1); }).join(''); };
  ctModal('Déplacer ' + ids.length + ' fichier(s)', '<div class="form-group"><label class="form-label">Vers le dossier</label><select class="form-input" id="ct-move-to" size="12" style="height:auto"><option value="">📂 ' + ctEsc(ctModelName()) + ' (racine)</option>' + opts(null, 1) + '</select></div>',
    '<button class="btn btn-primary" onclick="var v=document.getElementById(\'ct-move-to\').value;ctCloseModal();ctMove(ctSelIds(), v ? Number(v) : null)">Déplacer</button>');
}

// ---------- dossiers ----------
function ctNewFolder() {
  ctModal('Nouveau dossier', '<div class="form-group"><label class="form-label">Nom</label><input class="form-input" id="ct-fn" placeholder="Ex. Script Pyjama" onkeydown="if(event.key===\'Enter\')ctSaveFolder()"></div>'
    + (ct.me.admin ? '<label style="display:flex;gap:8px;align-items:center;font-size:13px"><input type="checkbox" id="ct-fp"> 🔒 Privé (admins et modèle seulement : contrats, papiers…)</label>' : ''),
    '<button class="btn btn-primary" onclick="ctSaveFolder()">Créer</button>');
  setTimeout(function() { var i = document.getElementById('ct-fn'); if (i) i.focus(); }, 50);
}
function ctSaveFolder() {
  var p = document.getElementById('ct-fp');
  ctApi('POST', '/folders', { model_id: ct.model, parent_id: ct.folder, name: document.getElementById('ct-fn').value, private: p ? p.checked : false })
    .then(function() { ctCloseModal(); ctRefresh(); }).catch(function(e) { ctToast(e.message, 'error'); });
}
function ctFolderMenu(id) {
  var f = ctFolder(id); if (!f) return;
  var admin = ct.me.admin;
  ctModal('📁 ' + ctEsc(f.name),
    '<div class="form-group"><label class="form-label">Nom</label><input class="form-input" id="ct-rn" value="' + ctEsc(f.name) + '"></div>'
    + '<div class="form-group"><label class="form-label">Couleur</label><div class="ct-colors" id="ct-colors">'
      + '<button type="button" class="ct-sw' + (!f.color ? ' on' : '') + '" data-c="" title="Automatique" style="background:conic-gradient(#ec4899,#a855f7,#06b6d4,#22c55e,#f59e0b,#ec4899)" onclick="ctPickColor(this)">A</button>'
      + CT_COLORS.map(function(c) { return '<button type="button" class="ct-sw' + (f.color === c ? ' on' : '') + '" data-c="' + c + '" style="background:' + c + '" onclick="ctPickColor(this)"></button>'; }).join('') + '</div></div>'
    + (admin ? '<label style="display:flex;gap:8px;align-items:center;font-size:13px;margin-bottom:10px"><input type="checkbox" id="ct-rp"' + (f.private ? ' checked' : '') + '> 🔒 Privé (admins et modèle seulement)</label>' : ''),
    (admin ? '<button class="btn btn-ghost" style="color:var(--accent-red);margin-right:auto" onclick="ctDeleteFolder(' + id + ')">Supprimer</button>' : '')
    + '<button class="btn btn-primary" onclick="ctSaveFolderEdit(' + id + ')">Enregistrer</button>');
}
function ctPickColor(btn) { document.querySelectorAll('#ct-colors .ct-sw').forEach(function(x) { x.classList.toggle('on', x === btn); }); }
function ctSaveFolderEdit(id) {
  var b = { name: document.getElementById('ct-rn').value }, p = document.getElementById('ct-rp');
  var sw = document.querySelector('#ct-colors .ct-sw.on'); if (sw) b.color = sw.getAttribute('data-c') || null;
  if (p) b.private = p.checked;
  ctApi('PUT', '/folders/' + id, b).then(function() { ctCloseModal(); ctRefresh(); }).catch(function(e) { ctToast(e.message, 'error'); });
}
function ctDeleteFolder(id) {
  var n = ctCountDeep(id), f = ctFolder(id);
  if (!confirm('Supprimer le dossier « ' + f.name + ' »' + (n ? ' et ses ' + n + ' fichier(s)' : '') + ' ? C\'est définitif.')) return;
  ctApi('DELETE', '/folders/' + id).then(function() { ctCloseModal(); ctToast('Dossier supprimé', 'success'); if (ct.folder === id || ctPath(ct.folder).some(function(x) { return x.id === id; })) ct.folder = f.parent_id || null; ctRefresh(); })
    .catch(function(e) { ctToast(e.message, 'error'); });
}
function ctImportDrive() {
  if (!confirm('Recréer dans le CRM les dossiers des modèles tels qu\'ils sont sur le Google Drive (dossiers seulement, sans les fichiers) ? Les dossiers déjà présents sont gardés.')) return;
  ctApi('POST', '/import-drive').then(function(r) {
    var tot = r.done.reduce(function(s, d) { return s + d.created; }, 0);
    ctToast(tot + ' dossier(s) créé(s) : ' + r.done.map(function(d) { return d.model + ' (' + d.created + ')'; }).join(', ') + (r.missing.length ? ' · pas dans le CRM : ' + r.missing.join(', ') : ''), 'success');
    ctRefresh();
  }).catch(function(e) { ctToast(e.message, 'error'); });
}
function ctTemplate() {
  ctApi('POST', '/models/' + ct.model + '/template').then(function(r) { ctToast(r.created + ' dossiers créés', 'success'); ctRefresh(); }).catch(function(e) { ctToast(e.message, 'error'); });
}

// ---------- envoi des fichiers ----------
function ctUpload(fileList, folderId) {
  var files = Array.prototype.slice.call(fileList || []);
  if (!files.length) return;
  var model = ct.model, folder = folderId !== undefined ? folderId : ct.folder;
  var items = files.map(function(f) { return { file: f, pct: 0, state: 'wait', model: model, folder: folder }; });
  ct.uploads = ct.uploads.filter(function(u) { return u.state !== 'done'; }).concat(items);
  ctPaintUploads();
  var queue = items.slice(), done = [], running = 0;
  return new Promise(function(resolve) {
    var next = function() {
      if (!queue.length && !running) return finish();
      while (running < 3 && queue.length) {
        var it = queue.shift(); running++;
        ctSendOne(it).then(function(d) { done.push(d); }, function() {}).then(function() { running--; next(); });
      }
    };
    var finish = function() {
      if (!done.length) { ctPaintUploads(); return resolve(); }
      ctApi('POST', '/files', { model_id: model, folder_id: folder, files: done }).then(function() {
        ctToast(done.length + ' fichier(s) déposé(s)', 'success');
        if (ct.model === model) ctRefresh();
      }).catch(function(e) { ctToast(e.message, 'error'); }).then(function() { setTimeout(function() { ct.uploads = ct.uploads.filter(function(u) { return u.state !== 'done'; }); ctPaintUploads(); }, 4000); resolve(); });
    };
    next();
  });
}
function ctSendOne(it) {
  var f = it.file; it.state = 'run'; ctPaintUploads();
  return ctApi('POST', '/upload-url', { model_id: it.model, folder_id: it.folder, filename: f.name, mime: f.type, size: f.size }).then(function(u) {
    return new Promise(function(res, rej) {
      var x = new XMLHttpRequest();
      x.open('PUT', u.url);
      if (u.mode === 'local') x.withCredentials = true;
      x.setRequestHeader('Content-Type', u.mode === 'local' ? 'application/octet-stream' : (f.type || 'application/octet-stream'));
      x.upload.onprogress = function(e) { if (e.lengthComputable) { it.pct = Math.round(e.loaded / e.total * 100); ctPaintUploads(true); } };
      x.onload = function() { x.status < 300 ? res() : rej(new Error('refusé (' + x.status + ')')); };
      x.onerror = function() { rej(new Error('connexion coupée')); };
      x.send(f);
    }).then(function() { it.state = 'done'; it.pct = 100; ctPaintUploads(); return { key: u.key, filename: f.name, mime: f.type, size: f.size }; });
  }).catch(function(e) { it.state = 'error'; it.err = e.message; ctPaintUploads(); throw e; });
}
var ctPaintT = null;
function ctPaintUploads(throttle) {
  if (throttle) { if (ctPaintT) return; ctPaintT = setTimeout(function() { ctPaintT = null; ctPaintUploads(); }, 200); return; }
  var el = document.getElementById('ct-uploads'); if (!el) return;
  var list = ct.uploads;
  if (!list.length) { el.innerHTML = ''; return; }
  var ok = list.filter(function(u) { return u.state === 'done'; }).length;
  el.innerHTML = '<div class="ct-up"><div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px"><b>Envoi ' + ok + ' / ' + list.length + '</b>'
    + '<button class="btn btn-ghost" style="padding:0 6px" onclick="ct.uploads=ct.uploads.filter(function(u){return u.state===\'run\'||u.state===\'wait\'});ctPaintUploads()">✕</button></div>'
    + list.slice(-8).map(function(u) {
      return '<div class="ct-up-row"><span class="ct-up-name">' + ctEsc(u.file.name) + '</span><span style="font-size:11px;color:' + (u.state === 'error' ? 'var(--accent-red)' : 'var(--text-tertiary)') + '">' + (u.state === 'error' ? '⚠️ ' + ctEsc(u.err) : u.state === 'done' ? '✓' : u.pct + ' %') + '</span>'
        + '<div class="ct-up-bar"><i style="width:' + u.pct + '%;' + (u.state === 'error' ? 'background:var(--accent-red)' : '') + '"></i></div></div>';
    }).join('') + (list.some(function(u) { return u.state === 'run' || u.state === 'wait'; }) ? '<div style="font-size:11px;color:var(--text-tertiary);margin-top:4px">Garde cette page ouverte pendant l\'envoi</div>' : '') + '</div>';
}
window.addEventListener('beforeunload', function(e) { if (ct.uploads.some(function(u) { return u.state === 'run' || u.state === 'wait'; })) { e.preventDefault(); e.returnValue = ''; } });

// ---------- aperçu ----------
function ctPreview(i) {
  var f = ct.view[i]; if (!f) return;
  var k = ctKind(f.mime, f.filename);
  if (k === 'word' || k === 'excel' || k === 'csv' || k === 'text') return ctOpenDoc(i, k);
  var body = k === 'image' ? '<img src="' + ctRaw(f.id) + '" class="ct-pv-media">'
    : k === 'video' ? '<video src="' + ctRaw(f.id) + '" class="ct-pv-media" controls autoplay playsinline></video>'
    : k === 'audio' ? '<audio src="' + ctRaw(f.id) + '" controls autoplay style="width:100%"></audio>'
    : k === 'pdf' ? '<div id="ct-pdf" class="ct-pdf"><div class="ct-doc-loading">Ouverture…</div></div>'
    : '<div style="padding:40px;text-align:center;font-size:48px">' + ctIcon(k) + '<div style="font-size:13px;color:var(--text-tertiary);margin-top:8px">Pas d\'aperçu pour ce type de fichier : télécharge-le</div></div>';
  ctCloseModal();
  var d = document.createElement('div');
  d.id = 'ct-modal'; d.className = 'ct-pv';
  d.innerHTML = '<div class="ct-pv-bar"><span class="ct-pv-title">' + ctEsc(f.filename) + ' <span style="opacity:.6;font-size:12px">' + ctSize(f.size) + '</span></span>'
    + (ct.me.write ? '<button class="btn btn-ghost" onclick="ctRename(' + i + ')">✎ Renommer</button>' : '')
    + '<a class="btn btn-secondary" href="' + ctRaw(f.id, 1) + '" style="text-decoration:none">⬇ Télécharger</a>'
    + '<button class="btn btn-ghost" onclick="ctCloseModal()">✕</button></div>'
    + '<div class="ct-pv-body">' + (i > 0 ? '<button class="ct-pv-nav" style="left:8px" onclick="ctPreview(' + (i - 1) + ')">‹</button>' : '') + body
    + (i < ct.view.length - 1 ? '<button class="ct-pv-nav" style="right:8px" onclick="ctPreview(' + (i + 1) + ')">›</button>' : '') + '</div>';
  d.addEventListener('click', function(e) { if (e.target === d || e.target.classList.contains('ct-pv-body')) ctCloseModal(); });
  document.body.appendChild(d);
  ct.pvIndex = i;
  // PDF : affiché page par page dans le CRM (marche aussi sur téléphone, jamais téléchargé d'office)
  if (k === 'pdf') ctPdfRender(f);
}
document.addEventListener('keydown', function(e) {
  var sec = document.getElementById('section-content');
  if (!document.getElementById('ct-modal') && sec && sec.classList.contains('active') && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a' && ct.view.length) { e.preventDefault(); ctSelectAll(); return; }
    if (e.key === 'Escape' && ctSelIds().length) { ctClearSel(); return; }
    if ((e.key === 'Delete' || e.key === 'Backspace') && ctSelIds().length && ct.me && ct.me.write) { e.preventDefault(); ctDeleteSel(); return; }
  }
  var m = document.getElementById('ct-modal');
  if (!m) return;
  if (e.key === 'Escape') { if (ctDoc) ctDocClose(); else ctCloseModal(); return; }
  if (m.classList.contains('ct-pv') && !ctDoc && document.activeElement.tagName !== 'INPUT') {
    if (e.key === 'ArrowLeft' && ct.pvIndex > 0) ctPreview(ct.pvIndex - 1);
    if (e.key === 'ArrowRight' && ct.pvIndex < ct.view.length - 1) ctPreview(ct.pvIndex + 1);
  }
});
function ctRename(i) {
  var f = ct.view[i]; var n = prompt('Nouveau nom', f.filename); if (!n || n === f.filename) return;
  ctApi('PUT', '/files/' + f.id, { filename: n }).then(function() { f.filename = n; ctPreview(i); ctRefresh(); }).catch(function(e) { ctToast(e.message, 'error'); });
}

// ---------- comptes des modèles ----------
function ctModelUsers() {
  ctApi('GET', '/model-users').then(function(users) {
    ctModal('Comptes des modèles', users.length ? '<div style="font-size:13px;color:var(--text-tertiary);margin-bottom:10px">Relie le compte CRM de chaque modèle à sa fiche : elle verra et remplira seulement sa bibliothèque, et verra ses stats dans « Mes stats ».</div>'
      + users.map(function(u) {
        var mine = (u.models || []).map(Number);
        return '<div style="display:flex;gap:10px;align-items:center;padding:8px 0;border-bottom:1px solid var(--border-default, rgba(255,255,255,.06))"><div style="flex:1"><b>' + ctEsc(u.display_name || u.username) + '</b><div style="font-size:11px;color:var(--text-tertiary)">@' + ctEsc(u.username) + '</div></div>'
          + '<select class="form-input" style="max-width:200px" onchange="ctLinkUser(' + u.id + ',this.value)"><option value="">— pas reliée —</option>' + ct.models.map(function(m) { return '<option value="' + m.id + '"' + (mine.indexOf(m.id) >= 0 ? ' selected' : '') + '>' + ctEsc(m.name) + '</option>'; }).join('') + '</select></div>';
      }).join('')
      : '<div style="color:var(--text-tertiary);font-size:13px">Aucun compte avec le rôle « Modèle ». Crée-les dans Paramètres > Équipe, puis reviens ici pour les relier.</div>',
      '<button class="btn btn-primary" onclick="ctCloseModal()">Fermer</button>');
  }).catch(function(e) { ctToast(e.message, 'error'); });
}
function ctLinkUser(uid, mid) {
  ctApi('PUT', '/model-users/' + uid, { models: mid ? [Number(mid)] : [] }).then(function() { ctToast('Compte relié', 'success'); }).catch(function(e) { ctToast(e.message, 'error'); });
}

function ctModal(title, body, actions) {
  ctCloseModal();
  var d = document.createElement('div');
  d.id = 'ct-modal';
  d.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:2000;display:flex;align-items:center;justify-content:center;padding:16px';
  d.innerHTML = '<div class="panel" style="width:100%;max-width:480px;max-height:90vh;overflow:auto;padding:20px"><div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px"><div style="font-weight:700;font-size:16px">' + title + '</div><button class="btn btn-ghost" style="padding:2px 8px" onclick="ctCloseModal()">✕</button></div>'
    + body + '<div style="display:flex;gap:8px;justify-content:flex-end;margin-top:10px">' + actions + '</div></div>';
  d.addEventListener('click', function(e) { if (e.target === d) ctCloseModal(); });
  document.body.appendChild(d);
}
function ctCloseModal() { var m = document.getElementById('ct-modal'); if (m) { m.querySelectorAll('video,audio').forEach(function(v) { v.pause(); }); m.remove(); } }


// ---------- ouvrir et modifier les documents dans le CRM (Word, Excel, CSV, texte) ----------
var ctScripts = {};
function ctLoadScript(src) {
  if (!ctScripts[src]) ctScripts[src] = new Promise(function(res, rej) { var sc = document.createElement('script'); sc.src = src; sc.onload = res; sc.onerror = function() { delete ctScripts[src]; rej(new Error('Lecteur de document introuvable')); }; document.head.appendChild(sc); });
  return ctScripts[src];
}
function ctFetchBuf(f) { return fetch(ctRaw(f.id), { credentials: 'include', cache: 'no-store' }).then(function(r) { if (!r.ok) throw new Error('Fichier introuvable'); return r.arrayBuffer(); }); }
var ctDoc = null;
function ctOpenDoc(i, k) {
  var f = ct.view[i]; var w = ct.me && ct.me.write;
  ctCloseModal();
  var d = document.createElement('div');
  d.id = 'ct-modal'; d.className = 'ct-pv ct-docv';
  d.innerHTML = '<div class="ct-pv-bar"><span class="ct-pv-title">' + ctIcon(k) + ' ' + ctEsc(f.filename) + ' <span id="ct-doc-state" style="opacity:.6;font-size:12px;font-weight:400">' + (w ? '' : 'lecture seule') + '</span></span>'
    + (w ? '<span style="font-size:11px;color:var(--text-tertiary)">Enregistrement automatique</span>' : '')
    + '<a class="btn btn-secondary" href="' + ctRaw(f.id, 1) + '" style="text-decoration:none">⬇ Télécharger</a>'
    + '<button class="btn btn-ghost" onclick="ctDocClose()">✕</button></div>'
    + '<div id="ct-doc-tools"></div><div class="ct-doc-body" id="ct-doc-body"><div class="ct-doc-loading">Ouverture…</div></div>';
  document.body.appendChild(d);
  ctDoc = { f: f, k: k, i: i, dirty: false, write: w };
  var open = k === 'word' ? ctWordOpen : k === 'excel' ? ctExcelOpen : k === 'csv' ? ctCsvOpen : ctTextOpen;
  open().catch(function(e) { document.getElementById('ct-doc-body').innerHTML = '<div class="ct-doc-loading">⚠️ ' + ctEsc(e.message) + '<br><span style="font-size:12px;opacity:.7">Télécharge le fichier pour l\'ouvrir avec Word / Excel.</span></div>'; });
}
// enregistrement automatique (comme Google Drive) : 1,5 s après la dernière modification
function ctDocDirty() {
  if (!ctDoc || !ctDoc.write) return;
  ctDoc.dirty = true; ctDoc.rev = (ctDoc.rev || 0) + 1;
  var st = document.getElementById('ct-doc-state'); if (st) st.textContent = '· modification…';
  clearTimeout(ctDoc.timer);
  ctDoc.timer = setTimeout(function() { ctDocSave(true); }, 1500);
}
function ctDocClose() {
  var doc = ctDoc; if (!doc) return ctCloseModal();
  // on termine l'enregistrement avant de fermer
  (doc.dirty || doc.saving ? Promise.resolve(doc.saving).then(function() { return ctDocSave(); }) : Promise.resolve()).then(function() {
    if (doc.dirty && !confirm('Les dernières modifications ne sont pas enregistrées. Fermer quand même ?')) return;
    if (ctDoc === doc) { ctDoc = null; ctCloseModal(); }
    var f = (ct.files || []).find(function(x) { return x.id === doc.f.id; }); if (f) { f.updated_at = doc.f.updated_at; f.size = doc.f.size; }
  });
}
function ctDocSave(auto) {
  var doc = ctDoc;
  if (!doc || !doc.save || !doc.dirty) return Promise.resolve();
  if (doc.saving) { doc.again = true; return doc.saving; }
  clearTimeout(doc.timer);
  var st = document.getElementById('ct-doc-state'), rev = doc.rev;
  if (st) st.textContent = '· enregistrement…';
  doc.saving = doc.save().then(function() {
    doc.f.updated_at = new Date().toISOString();
    if (doc.rev === rev) { doc.dirty = false; if (st) st.textContent = '· enregistré ✓'; }
  }).catch(function(e) {
    if (st) st.textContent = '· ⚠️ pas enregistré';
    ctToast('Enregistrement impossible : ' + e.message, 'error');
  }).then(function() {
    doc.saving = null;
    if (doc.again || doc.dirty) { doc.again = false; if (doc.dirty && ctDoc === doc) doc.timer = setTimeout(function() { ctDocSave(true); }, 800); }
  });
  return doc.saving;
}
function ctPutContent(body, type) {
  return fetch('/api/content/files/' + ctDoc.f.id + '/content', { method: 'PUT', credentials: 'include', headers: { 'Content-Type': type }, body: body })
    .then(function(r) { return r.json().then(function(j) { if (!r.ok) throw new Error(j.error || 'Erreur'); return j; }); });
}
document.addEventListener('keydown', function(e) { if (ctDoc && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') { e.preventDefault(); ctDocSave(); } });
window.addEventListener('beforeunload', function(e) { if (ctDoc && ctDoc.dirty) { e.preventDefault(); e.returnValue = ''; } });

// Word (.docx) : affiché en texte mis en forme, modifiable, ré-enregistré en .docx
function ctWordOpen() {
  return Promise.all([ctLoadScript('/vendor/mammoth.browser.min.js'), ctFetchBuf(ctDoc.f)]).then(function(r) {
    return window.mammoth.convertToHtml({ arrayBuffer: r[1] });
  }).then(function(out) {
    var w = ctDoc.write;
    if (w) document.getElementById('ct-doc-tools').innerHTML = '<div class="ct-doc-tools">'
      + [['bold', '<b>G</b>', 'Gras'], ['italic', '<i>I</i>', 'Italique'], ['underline', '<u>S</u>', 'Souligné'], ['|'], ['h1', 'Titre', 'Titre'], ['h2', 'Sous-titre', 'Sous-titre'], ['p', 'Texte', 'Texte normal'], ['|'],
         ['insertUnorderedList', '• Liste', 'Liste à puces'], ['insertOrderedList', '1. Liste', 'Liste numérotée'], ['|'], ['undo', '↶', 'Annuler'], ['redo', '↷', 'Rétablir']].map(function(b) {
        return b[0] === '|' ? '<span class="ct-doc-sep"></span>' : '<button class="ct-doc-btn" title="' + b[2] + '" onmousedown="event.preventDefault()" onclick="ctWordCmd(\'' + b[0] + '\')">' + b[1] + '</button>';
      }).join('') + '<span class="ct-doc-note">Mise en page simplifiée : à l\'enregistrement, polices et marges sont celles du CRM.</span></div>';
    var body = document.getElementById('ct-doc-body');
    body.innerHTML = '<div class="ct-page" id="ct-word"' + (w ? ' contenteditable="true" spellcheck="true"' : '') + '>' + (out.value || '<p><br></p>') + '</div>';
    var ed = document.getElementById('ct-word');
    if (w) ed.addEventListener('input', ctDocDirty);
    ctDoc.save = function() {
      return fetch('/api/content/files/' + ctDoc.f.id + '/save-docx', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ html: ed.innerHTML }) })
        .then(function(r) { return r.json().then(function(j) { if (!r.ok) throw new Error(j.error || 'Erreur'); return j; }); });
    };
  });
}
function ctWordCmd(c) {
  var ed = document.getElementById('ct-word'); if (!ed) return; ed.focus();
  if (c === 'h1' || c === 'h2' || c === 'p') document.execCommand('formatBlock', false, c.toUpperCase());
  else document.execCommand(c, false, null);
  ctDocDirty();
}

// grille de tableur commune (Excel et CSV)
function ctColName(n) { var s = ''; n++; while (n > 0) { var m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); } return s; }
function ctGrid(model) {
  var w = ctDoc.write, sh = model.sheets[model.cur];
  var rows = Math.min(sh.rows(), 3000), cols = Math.min(sh.cols(), 80);
  var html = '<div class="ct-sheet-wrap"><table class="ct-sheet"><thead><tr><th></th>';
  for (var c = 0; c < cols; c++) html += '<th>' + ctColName(c) + '</th>';
  html += '</tr></thead><tbody>';
  for (var r = 0; r < rows; r++) {
    html += '<tr><th>' + (r + 1) + '</th>';
    for (var c2 = 0; c2 < cols; c2++) {
      var cell = sh.get(r, c2);
      html += '<td data-r="' + r + '" data-c="' + c2 + '"' + (cell.style ? ' style="' + cell.style + '"' : '') + (w ? ' contenteditable="true"' : '') + (cell.formula ? ' data-f="1" title="=' + ctEsc(cell.formula) + '"' : '') + '>' + ctEsc(cell.text) + '</td>';
    }
    html += '</tr>';
  }
  html += '</tbody></table></div>';
  var tabs = model.sheets.length > 1 ? '<div class="ct-sheet-tabs">' + model.sheets.map(function(x, j) { return '<button class="' + (j === model.cur ? 'on' : '') + '" onclick="ctDoc.model.cur=' + j + ';ctGrid(ctDoc.model)">' + ctEsc(x.name) + '</button>'; }).join('') + '</div>' : '';
  var body = document.getElementById('ct-doc-body');
  body.innerHTML = html + tabs;
  if (w) document.getElementById('ct-doc-tools').innerHTML = '<div class="ct-doc-tools"><button class="ct-doc-btn" onclick="ctGridAdd(\'row\')">+ Ligne</button><button class="ct-doc-btn" onclick="ctGridAdd(\'col\')">+ Colonne</button>'
    + '<span class="ct-doc-note">Clique sur une case pour l\'écrire · Entrée = case du dessous · une formule commence par =</span></div>';
  var tb = body.querySelector('table');
  tb.addEventListener('focusin', function(e) { var td = e.target.closest('td'); if (td && td.dataset.f && w) td.textContent = '=' + sh.get(+td.dataset.r, +td.dataset.c).formula; });
  tb.addEventListener('focusout', function(e) {
    var td = e.target.closest('td'); if (!td || !w) return;
    var r = +td.dataset.r, c = +td.dataset.c, val = td.textContent;
    if (td.dataset.typed) { delete td.dataset.typed; sh.set(r, c, val); ctDocDirty(); }
    var now = sh.get(r, c); td.textContent = now.text;
    if (now.formula) { td.dataset.f = '1'; td.title = '=' + now.formula; } else { delete td.dataset.f; td.removeAttribute('title'); }
  });
  tb.addEventListener('input', function(e) {
    var td = e.target.closest('td'); if (!td || !w) return;
    // on mémorise la case pendant la frappe, pour l'enregistrement automatique
    sh.set(+td.dataset.r, +td.dataset.c, td.textContent); td.dataset.typed = '1'; ctDocDirty();
  });
  tb.addEventListener('keydown', function(e) {
    var td = e.target.closest('td'); if (!td) return;
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      var r = +td.dataset.r + (e.key === 'Enter' ? (e.shiftKey ? -1 : 1) : 0), c = +td.dataset.c + (e.key === 'Tab' ? (e.shiftKey ? -1 : 1) : 0);
      var nx = tb.querySelector('td[data-r="' + r + '"][data-c="' + c + '"]'); if (nx) { nx.focus(); getSelection().selectAllChildren(nx); }
    }
  });
}
function ctGridAdd(what) { var sh = ctDoc.model.sheets[ctDoc.model.cur]; if (what === 'row') sh.extraRows = (sh.extraRows || 0) + 1; else sh.extraCols = (sh.extraCols || 0) + 1; ctGrid(ctDoc.model); }
function ctParseVal(v) {
  v = String(v);
  if (v === '') return null;
  if (/^=/.test(v)) return { formula: v.slice(1) };
  var n = v.replace(/\s/g, '').replace(',', '.');
  if (/^-?\d+(\.\d+)?$/.test(n)) return Number(n);
  return v;
}

// Excel (.xlsx) : on garde le classeur (styles, formules) et on ne change que les cases modifiées
function ctExcelOpen() {
  return Promise.all([ctLoadScript('/vendor/exceljs.min.js'), ctFetchBuf(ctDoc.f)]).then(function(r) {
    var wb = new window.ExcelJS.Workbook();
    return wb.xlsx.load(r[1]).then(function() { return wb; });
  }).then(function(wb) {
    var argb = function(x) { return x && x.argb && x.argb.length === 8 ? '#' + x.argb.slice(2) : null; };
    var sheets = wb.worksheets.map(function(ws) {
      var sh = { name: ws.name };
      sh.rows = function() { return Math.max(ws.rowCount, 20) + (sh.extraRows || 0); };
      sh.cols = function() { return Math.max(ws.columnCount, 8) + (sh.extraCols || 0); };
      sh.get = function(r, c) {
        var cell = ws.getRow(r + 1).getCell(c + 1), st = [];
        var v = cell.value, formula = v && typeof v === 'object' && (v.formula || v.sharedFormula) ? (v.formula || v.sharedFormula) : null;
        if (cell.font && cell.font.bold) st.push('font-weight:700');
        if (cell.font && cell.font.italic) st.push('font-style:italic');
        var bg = cell.fill && cell.fill.type === 'pattern' && argb(cell.fill.fgColor); if (bg && bg.toUpperCase() !== '#FFFFFF') st.push('background:' + bg + ';color:#111');
        var fc = cell.font && argb(cell.font.color); if (fc && !bg) st.push('color:' + fc);
        var text = '';
        try { text = cell.text; } catch (e) { text = v == null ? '' : String(v.result != null ? v.result : v); }
        if (formula && (text === '' || text === '[object Object]')) text = v.result != null ? String(v.result) : '';
        return { text: text == null ? '' : String(text), formula: formula, style: st.join(';') };
      };
      sh.set = function(r, c, val) {
        var cell = ws.getRow(r + 1).getCell(c + 1), p = ctParseVal(val);
        cell.value = p && typeof p === 'object' ? { formula: p.formula } : p;
      };
      return sh;
    });
    ctDoc.model = { sheets: sheets, cur: 0 };
    ctGrid(ctDoc.model);
    ctDoc.save = function() {
      return wb.xlsx.writeBuffer().then(function(buf) { return ctPutContent(new Blob([buf]), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'); });
    };
  });
}

// CSV
function ctCsvParse(t) {
  var sep = (t.split('\n')[0].match(/;/g) || []).length > (t.split('\n')[0].match(/,/g) || []).length ? ';' : ',';
  var rows = [], row = [], cur = '', q = false;
  for (var i = 0; i < t.length; i++) {
    var ch = t[i];
    if (q) { if (ch === '"') { if (t[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
    else if (ch === '"') q = true;
    else if (ch === sep) { row.push(cur); cur = ''; }
    else if (ch === '\n') { row.push(cur.replace(/\r$/, '')); rows.push(row); row = []; cur = ''; }
    else cur += ch;
  }
  if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
  return { rows: rows, sep: sep };
}
function ctCsvOpen() {
  return ctFetchBuf(ctDoc.f).then(function(buf) {
    var p = ctCsvParse(new TextDecoder('utf-8').decode(buf).replace(/^﻿/, '')), data = p.rows;
    var sh = { name: 'CSV' };
    sh.rows = function() { return Math.max(data.length, 20) + (sh.extraRows || 0); };
    sh.cols = function() { return Math.max(8, data.reduce(function(m, r) { return Math.max(m, r.length); }, 0)) + (sh.extraCols || 0); };
    sh.get = function(r, c) { return { text: (data[r] && data[r][c]) || '' }; };
    sh.set = function(r, c, v) { while (data.length <= r) data.push([]); while (data[r].length <= c) data[r].push(''); data[r][c] = v; };
    ctDoc.model = { sheets: [sh], cur: 0 };
    ctGrid(ctDoc.model);
    ctDoc.save = function() {
      while (data.length && data[data.length - 1].every(function(x) { return x === ''; })) data.pop();
      var txt = data.map(function(r) { return r.map(function(x) { x = String(x == null ? '' : x); return /["\n\r;,]/.test(x) ? '"' + x.replace(/"/g, '""') + '"' : x; }).join(p.sep); }).join('\n') + '\n';
      return ctPutContent(new Blob([txt], { type: 'text/csv' }), 'text/csv; charset=utf-8');
    };
  });
}

// texte
function ctTextOpen() {
  return ctFetchBuf(ctDoc.f).then(function(buf) {
    var body = document.getElementById('ct-doc-body');
    body.innerHTML = '<textarea id="ct-text" class="ct-page ct-text"' + (ctDoc.write ? '' : ' readonly') + '></textarea>';
    var ta = document.getElementById('ct-text'); ta.value = new TextDecoder('utf-8').decode(buf);
    ta.addEventListener('input', ctDocDirty);
    ctDoc.save = function() { return ctPutContent(new Blob([ta.value], { type: 'text/plain' }), 'text/plain; charset=utf-8'); };
  });
}

function ctPdfRender(f) {
  Promise.all([ctLoadScript('/vendor/pdf.min.js'), ctFetchBuf(f)]).then(function(r) {
    var lib = window.pdfjsLib; lib.GlobalWorkerOptions.workerSrc = '/vendor/pdf.worker.min.js';
    return lib.getDocument({ data: new Uint8Array(r[1]), isEvalSupported: false }).promise;
  }).then(function(pdf) {
    var box = document.getElementById('ct-pdf'); if (!box) return;
    box.innerHTML = '';
    var width = Math.min(box.clientWidth || 900, 1000), ratio = window.devicePixelRatio || 1;
    // pages dessinées quand elles arrivent à l'écran (gros PDF fluides)
    var io = new IntersectionObserver(function(entries) {
      entries.forEach(function(en) {
        if (!en.isIntersecting || en.target.dataset.done) return;
        en.target.dataset.done = '1'; io.unobserve(en.target);
        pdf.getPage(+en.target.dataset.p).then(function(page) {
          var vp1 = page.getViewport({ scale: 1 }), scale = width / vp1.width, vp = page.getViewport({ scale: scale * ratio });
          var cv = document.createElement('canvas'); cv.width = vp.width; cv.height = vp.height; cv.style.width = '100%';
          en.target.innerHTML = ''; en.target.style.height = 'auto'; en.target.appendChild(cv);
          page.render({ canvasContext: cv.getContext('2d'), viewport: vp });
        });
      });
    }, { root: box, rootMargin: '800px' });
    pdf.getPage(1).then(function(p1) {
      var vp1 = p1.getViewport({ scale: 1 }), h = Math.round(width * vp1.height / vp1.width);
      for (var i = 1; i <= pdf.numPages; i++) {
        var pg = document.createElement('div'); pg.className = 'ct-pdf-page'; pg.dataset.p = i; pg.style.height = h + 'px'; pg.style.width = width + 'px';
        box.appendChild(pg); io.observe(pg);
      }
      var t = document.querySelector('#ct-modal .ct-pv-title span'); if (t) t.textContent += ' · ' + pdf.numPages + ' page' + (pdf.numPages > 1 ? 's' : '');
    });
  }).catch(function(e) { var box = document.getElementById('ct-pdf'); if (box) box.innerHTML = '<div class="ct-doc-loading">⚠️ PDF illisible : télécharge-le</div>'; });
}
