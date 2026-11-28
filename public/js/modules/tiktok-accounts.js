// Accounts > TikTok Live : comptes des lives, modèle qui l'utilise, bans (7 jours / définitif), accès
var tk = { rows: [], status: '', model: '', q: '' };
var TK_STATUS = {
  active: ['Actif', 'var(--accent-green, #22c55e)', 'rgba(34,197,94,.12)'],
  temp_ban: ['Ban temporaire', 'var(--accent-yellow, #eab308)', 'rgba(234,179,8,.12)'],
  perm_ban: ['Ban définitif', 'var(--accent-red, #ef4444)', 'rgba(239,68,68,.12)'],
  inactive: ['Inutilisé', 'var(--text-tertiary)', 'rgba(255,255,255,.06)']
};
var TK_MAIL = { gmail: 'Gmail', outlook: 'Outlook', other: 'Autre' };
var TK_MAIL_URL = { gmail: 'https://mail.google.com/', outlook: 'https://outlook.live.com/mail/' };

function tkEsc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function(c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
function tkApi(method, url, body) {
  return fetch('/api/tiktok-accounts' + url, { method: method, credentials: 'include', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined })
    .then(function(r) { return r.json().catch(function() { return {}; }).then(function(j) { if (!r.ok) throw new Error(j.error || ('Erreur ' + r.status)); return j; }); });
}
function tkToast(m, t) { if (typeof showToast === 'function') showToast(m, t || 'info'); }
function tkDate(d) { return d ? new Date(d).toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: '2-digit' }) : '–'; }
function tkDaysLeft(d) { return Math.max(0, Math.ceil((new Date(d) - Date.now()) / 86400000)); }

function renderTiktokAccounts(container, actions) {
  if (actions) actions.innerHTML = '<button class="btn btn-primary" onclick="tkOpen()">+ Ajouter un compte TikTok</button>';
  container.innerHTML = '<div id="tk-kpis"></div>'
    + '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:4px 0 14px">'
    + '<div id="tk-chips" style="display:flex;gap:4px;flex-wrap:wrap"></div>'
    + '<select class="form-input" id="tk-model" style="max-width:180px;padding:6px 10px;font-size:13px" onchange="tk.model=this.value;tkRender()"></select>'
    + '<input class="form-input" id="tk-q" placeholder="Rechercher un @ ou un mail" style="max-width:220px;padding:6px 10px;font-size:13px" oninput="tk.q=this.value;tkRender()"></div>'
    + '<div id="tk-list"><div class="skeleton-card" style="height:200px"></div></div>';
  tkLoad();
}
function tkLoad() {
  tkApi('GET', '/').then(function(rows) { tk.rows = rows; tkRender(); })
    .catch(function(e) { var el = document.getElementById('tk-list'); if (el) el.innerHTML = '<div class="empty-state">' + tkEsc(e.message) + '</div>'; });
}
function tkRender() {
  var rows = tk.rows, n = function(s) { return rows.filter(function(r) { return r.status === s; }).length; };
  var k = document.getElementById('tk-kpis');
  if (k) k.innerHTML = '<div class="coaching-kpi-bar" style="grid-template-columns:repeat(auto-fit,minmax(110px,1fr));margin-bottom:14px">'
    + [['Comptes', rows.length, ''], ['Actifs', n('active'), TK_STATUS.active[1]], ['Ban 7 jours', n('temp_ban'), TK_STATUS.temp_ban[1]], ['Ban définitif', n('perm_ban'), TK_STATUS.perm_ban[1]], ['Inutilisés', n('inactive'), '']]
      .map(function(x) { return '<div class="coaching-kpi"><div class="coaching-kpi-value"' + (x[2] ? ' style="color:' + x[2] + '"' : '') + '>' + x[1] + '</div><div class="coaching-kpi-label">' + x[0] + '</div></div>'; }).join('') + '</div>';
  var chips = document.getElementById('tk-chips');
  if (chips) chips.innerHTML = [['', 'Tous'], ['active', 'Actifs'], ['temp_ban', 'Ban 7 j'], ['perm_ban', 'Ban définitif'], ['inactive', 'Inutilisés']].map(function(c) {
    return '<button class="filter-chip' + (tk.status === c[0] ? ' active' : '') + '" onclick="tk.status=\'' + c[0] + '\';tkRender()">' + c[1] + '</button>';
  }).join('');
  var sel = document.getElementById('tk-model');
  if (sel) sel.innerHTML = '<option value="">Toutes les modèles</option><option value="none"' + (tk.model === 'none' ? ' selected' : '') + '>Sans modèle</option>'
    + (typeof allModels !== 'undefined' ? allModels : []).map(function(m) { return '<option value="' + m.id + '"' + (String(tk.model) === String(m.id) ? ' selected' : '') + '>' + tkEsc(m.name) + '</option>'; }).join('');
  var q = (tk.q || '').toLowerCase().replace(/^@/, '');
  var list = rows.filter(function(r) {
    return (!tk.status || r.status === tk.status)
      && (!tk.model || (tk.model === 'none' ? !r.model_id : String(r.model_id) === String(tk.model)))
      && (!q || r.username.toLowerCase().indexOf(q) >= 0 || (r.email || '').toLowerCase().indexOf(q) >= 0);
  });
  var el = document.getElementById('tk-list');
  if (!el) return;
  if (!rows.length) { el.innerHTML = '<div style="text-align:center;color:var(--text-tertiary);padding:40px">Aucun compte TikTok. Ajoute le premier avec le bouton en haut à droite.</div>'; return; }
  if (!list.length) { el.innerHTML = '<div style="text-align:center;color:var(--text-tertiary);padding:30px">Aucun compte avec ces filtres.</div>'; return; }
  el.innerHTML = '<div class="panel" style="padding:0;overflow:auto"><table class="table" style="width:100%"><thead><tr>'
    + '<th style="text-align:left">Compte</th><th style="text-align:left">Modèle</th><th style="text-align:left">Statut</th><th>Bans</th><th style="text-align:left">Mail</th><th style="text-align:right">Actions</th></tr></thead><tbody>'
    + list.map(tkRow).join('') + '</tbody></table></div>';
}
function tkBadge(r) {
  var s = TK_STATUS[r.status] || TK_STATUS.active;
  var extra = r.status === 'temp_ban' && r.ban_until ? ' · jusqu\'au ' + new Date(r.ban_until).toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit' }) + ' (J-' + tkDaysLeft(r.ban_until) + ')' : '';
  return '<span style="display:inline-block;padding:2px 8px;border-radius:999px;font-size:12px;font-weight:600;color:' + s[1] + ';background:' + s[2] + ';white-space:nowrap">' + s[0] + extra + '</span>';
}
function tkRow(r) {
  var col = r.model_id && typeof modelColor === 'function' ? modelColor(r.model_id, r.model_name) : 'var(--text-tertiary)';
  var banned = r.status === 'temp_ban' || r.status === 'perm_ban';
  return '<tr' + (r.status === 'perm_ban' ? ' style="opacity:.6"' : '') + '>'
    + '<td style="text-align:left"><a href="https://www.tiktok.com/@' + encodeURIComponent(r.username) + '" target="_blank" rel="noopener" style="font-weight:700;color:inherit;text-decoration:none">🎵 @' + tkEsc(r.username) + '</a>'
      + (r.notes ? '<div style="font-size:11px;color:var(--text-tertiary);max-width:220px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis" title="' + tkEsc(r.notes) + '">' + tkEsc(r.notes) + '</div>' : '') + '</td>'
    + '<td style="text-align:left">' + (r.model_name ? '<span style="display:inline-flex;align-items:center;gap:6px"><span style="width:8px;height:8px;border-radius:50%;background:' + col + '"></span>' + tkEsc(r.model_name) + '</span>' : '<span style="color:var(--text-tertiary)">–</span>') + '</td>'
    + '<td style="text-align:left">' + tkBadge(r) + '</td>'
    + '<td title="' + r.bans_temp + ' ban(s) 7 jours' + (r.last_ban_at ? ' · dernier le ' + tkDate(r.last_ban_at) : '') + '">' + (r.bans_total ? r.bans_total : '<span style="color:var(--text-tertiary)">0</span>') + '</td>'
    + '<td style="text-align:left;font-size:12px">' + (r.email ? tkEsc(r.email) + (r.email_provider ? ' <span style="color:var(--text-tertiary)">· ' + TK_MAIL[r.email_provider] + '</span>' : '') : '<span style="color:var(--text-tertiary)">–</span>') + '</td>'
    + '<td style="text-align:right;white-space:nowrap">'
      + '<button class="btn btn-secondary" style="padding:4px 10px;font-size:12px" onclick="tkAccess(' + r.id + ')">🔑 Accès</button> '
      + (banned ? '<button class="btn btn-secondary" style="padding:4px 10px;font-size:12px" onclick="tkUnban(' + r.id + ')">✓ Débannir</button> '
        : '<button class="btn btn-secondary" style="padding:4px 10px;font-size:12px" onclick="tkBanOpen(' + r.id + ')">⛔ Ban</button> ')
      + '<button class="btn btn-ghost" style="padding:4px 8px" title="Modifier" onclick="tkOpen(' + r.id + ')">✎</button></td></tr>';
}

// ---------- fenêtres ----------
function tkModal(title, body, actions, width) {
  tkClose();
  var d = document.createElement('div');
  d.id = 'tk-modal';
  d.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:2000;display:flex;align-items:center;justify-content:center;padding:16px';
  d.innerHTML = '<div class="panel" style="width:100%;max-width:' + (width || 520) + 'px;max-height:90vh;overflow:auto;padding:20px">'
    + '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px"><div style="font-weight:700;font-size:16px">' + title + '</div>'
    + '<button class="btn btn-ghost" style="padding:2px 8px" onclick="tkClose()">✕</button></div>' + body
    + '<div style="display:flex;gap:8px;justify-content:flex-end;margin-top:8px">' + actions + '</div></div>';
  d.addEventListener('click', function(e) { if (e.target === d) tkClose(); });
  document.body.appendChild(d);
}
function tkClose() { var m = document.getElementById('tk-modal'); if (m) m.remove(); }
function tkSecretInput(id, label, has, ph) {
  return '<div class="form-group"><label class="form-label">' + label + '</label><div style="display:flex;gap:6px">'
    + '<input class="form-input" id="tk-f-' + id + '" type="password" autocomplete="new-password" placeholder="' + (has ? '•••••••• (inchangé)' : (ph || '')) + '">'
    + '<button type="button" class="btn btn-ghost" style="padding:4px 10px" title="Afficher" onclick="var i=document.getElementById(\'tk-f-' + id + '\');i.type=i.type===\'password\'?\'text\':\'password\'">👁</button></div>'
    + (has ? '<label style="display:flex;gap:6px;align-items:center;font-size:11px;color:var(--text-tertiary);margin-top:4px"><input type="checkbox" id="tk-f-' + id + '-clear"> Effacer</label>' : '') + '</div>';
}
function tkOpen(id) {
  var r = id ? tk.rows.find(function(x) { return x.id === id; }) : null;
  var models = typeof allModels !== 'undefined' ? allModels : [];
  tkModal(r ? 'Compte @' + tkEsc(r.username) : 'Ajouter un compte TikTok',
    '<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">'
    + '<div class="form-group"><label class="form-label">Pseudo TikTok *</label><input class="form-input" id="tk-f-username" placeholder="@pseudo" value="' + tkEsc(r ? '@' + r.username : '') + '"></div>'
    + '<div class="form-group"><label class="form-label">Modèle qui l\'utilise</label><select class="form-input" id="tk-f-model"><option value="">—</option>'
      + models.map(function(m) { return '<option value="' + m.id + '"' + (r && r.model_id === m.id ? ' selected' : '') + '>' + tkEsc(m.name) + '</option>'; }).join('') + '</select></div></div>'
    + tkSecretInput('password', 'Mot de passe TikTok', r && r.has_password)
    + '<div style="font-weight:600;font-size:13px;margin:14px 0 8px">Adresse mail du compte</div>'
    + '<div style="display:grid;grid-template-columns:2fr 1fr;gap:10px">'
    + '<div class="form-group"><label class="form-label">Adresse mail</label><input class="form-input" id="tk-f-email" type="email" autocomplete="off" value="' + tkEsc(r ? r.email : '') + '"></div>'
    + '<div class="form-group"><label class="form-label">Messagerie</label><select class="form-input" id="tk-f-provider"><option value="">—</option>'
      + Object.keys(TK_MAIL).map(function(p) { return '<option value="' + p + '"' + (r && r.email_provider === p ? ' selected' : '') + '>' + TK_MAIL[p] + '</option>'; }).join('') + '</select></div></div>'
    + tkSecretInput('email_password', 'Mot de passe du mail', r && r.has_email_password)
    + tkSecretInput('email_code', 'Code du mail (code de secours, 2FA, code de récupération…)', r && r.has_email_code)
    + '<div style="display:grid;grid-template-columns:1fr 2fr;gap:10px">'
    + '<div class="form-group"><label class="form-label">Téléphone lié</label><input class="form-input" id="tk-f-phone" value="' + tkEsc(r ? r.phone : '') + '"></div>'
    + '<div class="form-group"><label class="form-label">Utilisation</label><select class="form-input" id="tk-f-status"' + (r && (r.status === 'temp_ban' || r.status === 'perm_ban') ? ' disabled title="Utilise « Débannir » pour lever le ban"' : '') + '>'
      + [['active', 'Actif'], ['inactive', 'Inutilisé (en réserve)']].map(function(s) { return '<option value="' + s[0] + '"' + (r && r.status === s[0] ? ' selected' : '') + '>' + s[1] + '</option>'; }).join('') + '</select></div></div>'
    + '<div class="form-group"><label class="form-label">Notes</label><textarea class="form-input" id="tk-f-notes" rows="2" placeholder="Ex. téléphone n°3, compte pour les lives du soir…">' + tkEsc(r ? r.notes : '') + '</textarea></div>'
    + '<div style="font-size:11px;color:var(--text-tertiary)">🔒 Les mots de passe et le code sont chiffrés dans la base et ne s\'affichent qu\'en cliquant sur « Accès ».</div>'
    + (r ? '<div id="tk-bans" style="margin-top:14px"></div>' : ''),
    (r ? '<button class="btn btn-ghost" style="color:var(--accent-red);margin-right:auto" onclick="tkDelete(' + r.id + ')">Supprimer</button>' : '')
    + '<button class="btn btn-primary" onclick="tkSave(' + (r ? r.id : 'null') + ')">Enregistrer</button>');
  if (r) tkLoadBans(r.id);
}
function tkLoadBans(id) {
  tkApi('GET', '/' + id + '/bans').then(function(bans) {
    var el = document.getElementById('tk-bans'); if (!el) return;
    el.innerHTML = '<div style="font-weight:600;font-size:13px;margin-bottom:6px">Historique des bans (' + bans.length + ')</div>'
      + (bans.length ? bans.map(function(b) {
        var cur = !b.lifted_at;
        return '<div style="display:flex;justify-content:space-between;gap:8px;font-size:12px;padding:5px 0;border-bottom:1px solid var(--border-default, rgba(255,255,255,.06))"><span>'
          + (b.type === 'perm' ? '⛔ Définitif' : '⏳ 7 jours') + ' · le ' + tkDate(b.started_at)
          + (b.type === 'temp' ? ' → ' + tkDate(b.ends_at) : '') + (b.reason ? ' · <i>' + tkEsc(b.reason) + '</i>' : '') + '</span>'
          + '<span style="color:' + (cur ? 'var(--accent-red)' : 'var(--text-tertiary)') + '">' + (cur ? 'en cours' : 'levé le ' + tkDate(b.lifted_at))
          + (cur ? '' : ' <button class="btn btn-ghost" style="padding:0 4px;font-size:11px" title="Effacer (erreur de saisie)" onclick="tkDeleteBan(' + b.id + ',' + id + ')">✕</button>') + '</span></div>';
      }).join('') : '<div style="font-size:12px;color:var(--text-tertiary)">Jamais banni 👌</div>');
  }).catch(function() {});
}
function tkSave(id) {
  var g = function(k) { var e = document.getElementById('tk-f-' + k); return e ? e.value : undefined; };
  var body = { username: g('username'), model_id: g('model'), email: g('email'), email_provider: g('provider'), phone: g('phone'), notes: g('notes') };
  var st = document.getElementById('tk-f-status'); if (st && !st.disabled) body.status = st.value;
  ['password', 'email_password', 'email_code'].forEach(function(k) {
    var v = g(k), clr = document.getElementById('tk-f-' + k + '-clear');
    if (clr && clr.checked) body[k] = '';
    else if (v) body[k] = v;
  });
  if (!String(body.username || '').replace('@', '').trim()) return tkToast('Mets le pseudo TikTok', 'error');
  tkApi(id ? 'PUT' : 'POST', id ? '/' + id : '/', body).then(function() { tkClose(); tkToast(id ? 'Compte mis à jour' : 'Compte ajouté', 'success'); tkLoad(); })
    .catch(function(e) { tkToast(e.message, 'error'); });
}
function tkDelete(id) {
  if (!confirm('Supprimer ce compte et ses accès ?')) return;
  tkApi('DELETE', '/' + id).then(function() { tkClose(); tkToast('Compte supprimé', 'success'); tkLoad(); }).catch(function(e) { tkToast(e.message, 'error'); });
}
function tkDeleteBan(banId, id) { tkApi('DELETE', '/bans/' + banId).then(function() { tkLoadBans(id); tkLoad(); }).catch(function(e) { tkToast(e.message, 'error'); }); }

// ---------- bans ----------
function tkBanOpen(id) {
  var r = tk.rows.find(function(x) { return x.id === id; }); if (!r) return;
  var today = new Date(); var ymd = today.getFullYear() + '-' + String(today.getMonth() + 1).padStart(2, '0') + '-' + String(today.getDate()).padStart(2, '0');
  tkModal('Ban de @' + tkEsc(r.username),
    '<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:12px">'
    + '<label class="panel tk-ban-opt" style="padding:12px;cursor:pointer;display:flex;gap:8px;align-items:flex-start"><input type="radio" name="tk-ban-type" value="temp" checked onchange="tkBanType()"><span><b>⏳ Ban 7 jours</b><br><span style="font-size:12px;color:var(--text-tertiary)">Le compte repasse actif tout seul à la fin</span></span></label>'
    + '<label class="panel tk-ban-opt" style="padding:12px;cursor:pointer;display:flex;gap:8px;align-items:flex-start"><input type="radio" name="tk-ban-type" value="perm" onchange="tkBanType()"><span><b>⛔ Ban définitif</b><br><span style="font-size:12px;color:var(--text-tertiary)">Compte perdu</span></span></label></div>'
    + '<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px"><div class="form-group"><label class="form-label">Banni le</label><input class="form-input" id="tk-b-date" type="date" value="' + ymd + '"></div>'
    + '<div class="form-group" id="tk-b-days-box"><label class="form-label">Durée (jours)</label><input class="form-input" id="tk-b-days" type="number" min="1" max="365" value="7"></div></div>'
    + '<div class="form-group"><label class="form-label">Raison (facultatif)</label><input class="form-input" id="tk-b-reason" placeholder="Ex. nudité en live, signalement…"></div>',
    '<button class="btn btn-primary" style="background:var(--accent-red, #ef4444);border-color:transparent" onclick="tkBan(' + id + ')">Enregistrer le ban</button>', 460);
}
function tkBanType() {
  var perm = (document.querySelector('input[name=tk-ban-type]:checked') || {}).value === 'perm';
  var b = document.getElementById('tk-b-days-box'); if (b) b.style.visibility = perm ? 'hidden' : '';
}
function tkBan(id) {
  var type = (document.querySelector('input[name=tk-ban-type]:checked') || {}).value;
  var date = document.getElementById('tk-b-date').value;
  var now = new Date(), started = date ? new Date(date + 'T' + String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0') + ':00') : now;
  if (started > now) started = now;
  tkApi('POST', '/' + id + '/ban', { type: type, started_at: started.toISOString(), days: document.getElementById('tk-b-days').value, reason: document.getElementById('tk-b-reason').value })
    .then(function(r) { tkClose(); tkToast(type === 'perm' ? 'Ban définitif enregistré' : 'Ban enregistré : retour prévu le ' + tkDate(r.ban_until), 'success'); tkLoad(); })
    .catch(function(e) { tkToast(e.message, 'error'); });
}
function tkUnban(id) {
  var r = tk.rows.find(function(x) { return x.id === id; });
  if (r && r.status === 'perm_ban' && !confirm('Ce compte est en ban définitif. Le repasser actif ?')) return;
  tkApi('POST', '/' + id + '/unban').then(function() { tkToast('Compte repassé actif', 'success'); tkLoad(); }).catch(function(e) { tkToast(e.message, 'error'); });
}

// ---------- accès ----------
function tkAccess(id) {
  var r = tk.rows.find(function(x) { return x.id === id; }); if (!r) return;
  tkApi('GET', '/' + id + '/secrets').then(function(s) {
    tk.secret = s;
    var line = function(label, val, key, secret) {
      if (!val) return '<div class="tk-acc-line"><span class="tk-acc-l">' + label + '</span><span style="color:var(--text-tertiary)">–</span></div>';
      return '<div class="tk-acc-line"><span class="tk-acc-l">' + label + '</span>'
        + '<span class="tk-acc-v" id="tk-v-' + key + '" data-secret="' + (secret ? 1 : 0) + '">' + (secret ? '••••••••' : tkEsc(val)) + '</span>'
        + (secret ? '<button class="btn btn-ghost" style="padding:2px 8px" title="Afficher" onclick="tkReveal(\'' + key + '\')">👁</button>' : '')
        + '<button class="btn btn-secondary" style="padding:2px 10px;font-size:12px" onclick="tkCopy(\'' + key + '\',this)">📋</button></div>';
    };
    tk.secret.username = '@' + r.username; tk.secret.email = r.email || ''; tk.secret.phone = r.phone || '';
    tkModal('🔑 Accès @' + tkEsc(r.username),
      '<div style="font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:var(--text-tertiary);margin-bottom:4px">TikTok</div>'
      + line('Pseudo', tk.secret.username, 'username') + line('Mot de passe', s.password, 'password', true)
      + '<div style="font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:var(--text-tertiary);margin:14px 0 4px">Mail' + (r.email_provider ? ' · ' + TK_MAIL[r.email_provider] : '') + '</div>'
      + line('Adresse', r.email, 'email') + line('Mot de passe', s.email_password, 'email_password', true) + line('Code', s.email_code, 'email_code', true)
      + (r.phone ? line('Téléphone', r.phone, 'phone') : '')
      + '<div style="font-size:11px;color:var(--text-tertiary);margin-top:12px">Ne partage ces accès que par message privé, jamais dans un groupe.</div>',
      (TK_MAIL_URL[r.email_provider] ? '<a class="btn btn-secondary" href="' + TK_MAIL_URL[r.email_provider] + '" target="_blank" rel="noopener" style="text-decoration:none">Ouvrir ' + TK_MAIL[r.email_provider] + '</a>' : '')
      + '<a class="btn btn-secondary" href="https://www.tiktok.com/login" target="_blank" rel="noopener" style="text-decoration:none">Ouvrir TikTok</a>'
      + '<button class="btn btn-primary" onclick="tkClose()">Fermer</button>', 460);
  }).catch(function(e) { tkToast(e.message, 'error'); });
}
function tkReveal(key) {
  var el = document.getElementById('tk-v-' + key); if (!el) return;
  var hidden = el.textContent === '••••••••';
  el.textContent = hidden ? tk.secret[key] : '••••••••';
}
function tkCopy(key, btn) {
  var v = tk.secret && tk.secret[key]; if (!v) return;
  var ok = function() { if (btn) { btn.textContent = '✓'; setTimeout(function() { btn.textContent = '📋'; }, 1200); } };
  if (navigator.clipboard) navigator.clipboard.writeText(v).then(ok, function() { tkToast('Copie impossible', 'error'); });
}
