// MES STATS — page des comptes « Modèle » : ses revenus, ses meilleurs fans, ses liens de tracking et ses paiements.
// Données : /api/my-stats (filtrées côté serveur sur les fiches reliées à son compte).
// Réutilise PLAT, PLAT_PRESETS, platRange (platforms.js) et rvEsc, rvEur, rvNum, rvStat (reveal.js).

var myst = { preset: 'month', tab: 'revenue' };

function mystApi(url) {
  var r = platRange(myst.preset === 'custom' ? 'custom' : myst.preset);
  if (myst.preset === 'custom') r = [myst.from || r[0], myst.to || r[1]];
  return fetch('/api/my-stats' + url + '?from=' + r[0] + '&to=' + r[1], { credentials: 'include' })
    .then(function(x) { return x.json().catch(function() { return {}; }).then(function(j) { if (!x.ok) throw new Error(j.error || ('Erreur ' + x.status)); return j; }); });
}
function mystSetPreset(p) { myst.preset = p; renderMyStats(); }
function mystSetDates() {
  var f = document.getElementById('myst-from').value, t = document.getElementById('myst-to').value;
  if (!f || !t) return;
  myst.preset = 'custom'; myst.from = f; myst.to = t; renderMyStats();
}
function mystTab(t) { myst.tab = t; renderMyStats(); }
function mystEmpty(title, text) {
  return '<div class="empty-state" style="padding:40px 16px"><div class="empty-state-title">' + title + '</div>' + (text ? '<div style="color:var(--text-tertiary);font-size:13px;margin-top:4px">' + text + '</div>' : '') + '</div>';
}
function mystDate(d) { return d ? new Date(d).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', timeZone: 'Europe/Paris' }) : '–'; }
function mystPlat(k) {
  var p = PLAT[k];
  if (!p) return rvEsc(k === 'onlyfans' ? 'OnlyFans' : k || '');
  return '<span style="white-space:nowrap"><span style="display:inline-block;width:7px;height:7px;border-radius:50%;background:' + p.color + ';margin-right:4px"></span>' + p.label + '</span>';
}

function renderMyStats() {
  var box = document.getElementById('my-stats-content');
  if (!box) return;
  var tabs = [['revenue', 'Revenus'], ['fans', 'Meilleurs fans'], ['tracking', 'Liens de tracking'], ['payments', 'Paiements']];
  var r = platRange(myst.preset === 'custom' ? 'custom' : myst.preset);
  if (myst.preset === 'custom') r = [myst.from || r[0], myst.to || r[1]];
  var today = platRange('today')[0];
  box.innerHTML = '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px">' + tabs.map(function(t) {
      return '<button class="filter-chip' + (myst.tab === t[0] ? ' active' : '') + '" onclick="mystTab(\'' + t[0] + '\')">' + t[1] + '</button>';
    }).join('') + '</div>'
    + (myst.tab === 'payments' ? '' : '<div class="plat-periods" style="margin-bottom:14px">' + PLAT_PRESETS.map(function(x) {
      return '<button class="filter-chip' + (myst.preset === x[0] ? ' active' : '') + '" onclick="mystSetPreset(\'' + x[0] + '\')">' + x[1] + '</button>';
    }).join('') + '<span class="plat-dates' + (myst.preset === 'custom' ? ' on' : '') + '"><input type="date" id="myst-from" value="' + r[0] + '" max="' + today + '" onchange="mystSetDates()"><span>→</span><input type="date" id="myst-to" value="' + r[1] + '" max="' + today + '" onchange="mystSetDates()"></span></div>')
    + '<div id="myst-body"><div style="color:var(--text-tertiary);padding:20px">Chargement…</div></div>';
  var b = document.getElementById('myst-body');
  ({ revenue: mystRevenue, fans: mystFans, tracking: mystTracking, payments: mystPayments }[myst.tab] || mystRevenue)(b);
}
function mystErr(b, e) { b.innerHTML = mystEmpty('Impossible de charger tes stats', rvEsc(e.message)); }
function mystNotLinked(b) {
  b.innerHTML = mystEmpty('Ton compte n\'est relié à aucune fiche modèle', 'Demande à l\'agence de relier ton compte pour voir tes stats.');
}

// ---------- revenus ----------
function mystRevenue(b) {
  mystApi('/summary').then(function(o) {
    if (!o.linked) return mystNotLinked(b);
    var p = o.platforms, t = o.total;
    var keys = Object.keys(PLAT).filter(function(k) { return p[k] && (p[k].period.ttc > 0 || p[k].today.ttc > 0 || p[k].subs_period > 0 || p[k].contacts_period > 0); });
    var est = function(k) { return k === 'mym' ? '≈ ' : ''; };
    var split = function(field) {
      return keys.map(function(k) { return mystPlat(k) + ' ' + est(k) + rvEur(p[k][field].ttc); }).join(' · ');
    };
    var subs = ['reveal', 'onlyfans', 'mym'].filter(function(k) { return keys.indexOf(k) >= 0; }).map(function(k) { return PLAT[k].label + ' ' + rvNum(p[k].subs_period); }).join(' · ')
      + (keys.indexOf('telegram') >= 0 ? (keys.length > 1 ? ' · ' : '') + rvNum(p.telegram.contacts_period) + ' nouveaux contacts Telegram' : '');
    var sh = o.reveal_share;
    b.innerHTML = (o.models.length > 1 ? '<div style="font-size:12px;color:var(--text-tertiary);margin-bottom:8px">Fiches : ' + o.models.map(function(m) { return rvEsc(m.name); }).join(', ') + '</div>' : '')
      + '<div class="stats-grid" style="grid-template-columns:repeat(auto-fit,minmax(200px,1fr))">'
      + rvStat('CA de la période', rvEur(t.period.ttc), (split('period') || 'Rien sur cette période') + '<div style="margin-top:3px">Net ' + rvEur(t.period.net) + '</div>', 'var(--accent-green)')
      + rvStat('Aujourd\'hui', rvEur(t.today.ttc), split('today') || null)
      + rvStat('Hier', rvEur(t.yesterday.ttc), split('yesterday') || null)
      + rvStat('Nouveaux abonnés', rvNum(t.subs_period), subs || null)
      + (sh && (sh.model > 0 || p.reveal.period.ttc > 0) ? rvStat('Ta part sur Reveal', rvEur(sh.model), rvNum(sh.ppv) + ' PPV achetés · ' + rvNum(sh.tips) + ' pourboires', 'var(--accent-blue-light)') : '')
      + '</div>'
      + '<div class="panel" style="padding:16px;margin-top:14px"><div style="font-weight:600">CA par ' + platStep(o).name + '</div><div style="font-size:12px;color:var(--text-tertiary);margin:2px 0 8px">Par plateforme, ce que les fans ont payé (TTC)</div><div style="position:relative;height:240px"><canvas id="myst-chart"></canvas></div></div>'
      + '<div style="font-size:11px;color:var(--text-tertiary);margin-top:8px">CA = ce que les fans ont payé, TVA comprise. Net = ce qui reste après la commission des plateformes.'
      + (keys.indexOf('mym') >= 0 ? ' ≈ ' + rvEsc(o.mym_note) : '') + '</div>';
    mystChart(o, keys);
  }).catch(function(e) { mystErr(b, e); });
}
function mystChart(o, keys) {
  var cv = document.getElementById('myst-chart');
  if (!cv || typeof Chart === 'undefined') return;
  var old = Chart.getChart(cv); if (old) old.destroy();
  var step = platStep(o).k;
  var bucket = function(d) {
    if (step === 'day') return d;
    if (step === 'month') return d.slice(0, 7);
    var x = new Date(d + 'T12:00:00'), wd = (x.getDay() + 6) % 7; x.setDate(x.getDate() - wd); return platYmd(x);
  };
  var labels = [], seen = {}, cur = new Date(o.from + 'T12:00:00'), end = new Date(o.to + 'T12:00:00');
  while (cur <= end) { var bk = bucket(platYmd(cur)); if (seen[bk] == null) { seen[bk] = labels.length; labels.push(bk); } cur.setDate(cur.getDate() + 1); }
  var fmtL = function(x) { return step === 'month' ? new Date(x + '-15T12:00:00').toLocaleDateString('fr-FR', { month: 'short', year: '2-digit' }) : new Date(x + 'T12:00:00').toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' }); };
  var sets = keys.map(function(k) {
    var data = labels.map(function() { return 0; });
    o.daily.forEach(function(r) { if (r.platform === k && seen[bucket(r.d)] != null) data[seen[bucket(r.d)]] += Number(r.ttc) / 100; });
    return { label: PLAT[k].label, data: data, backgroundColor: PLAT[k].color, hoverBackgroundColor: PLAT[k].color, keepColor: true, borderRadius: 3, borderSkipped: false, maxBarThickness: 18, stack: 's' };
  }).filter(function(s) { return s.data.some(function(v) { return v > 0; }); });
  new Chart(cv, {
    type: 'bar',
    data: { labels: labels.map(fmtL), datasets: sets },
    options: {
      noPeak: true, responsive: true, maintainAspectRatio: false,
      plugins: { legend: { display: sets.length > 1, position: 'bottom' }, tooltip: { callbacks: { label: function(c) { return c.dataset.label + ' : ' + c.parsed.y.toLocaleString('fr-FR', { maximumFractionDigits: 2 }) + ' €'; } } } },
      scales: { x: { stacked: true, grid: { display: false } }, y: { stacked: true, beginAtZero: true, ticks: { callback: function(v) { return v.toLocaleString('fr-FR') + ' €'; } } } },
    },
  });
}

// ---------- meilleurs fans ----------
function mystFans(b) {
  mystApi('/fans').then(function(o) {
    if (!o.linked) return mystNotLinked(b);
    var row = function(f, i) {
      return '<tr><td style="text-align:left;color:var(--text-tertiary)">' + (i + 1) + '</td><td style="text-align:left;font-weight:600">' + rvEsc(f.fan) + '</td><td style="text-align:left">' + mystPlat(f.platform) + '</td>'
        + '<td>' + (f.n != null ? rvNum(f.n) : '–') + '</td><td>' + mystDate(f.last_at) + '</td><td style="font-weight:700;white-space:nowrap">' + rvEur(f.total) + '</td></tr>';
    };
    var head = '<thead><tr><th style="text-align:left">#</th><th style="text-align:left">Fan</th><th style="text-align:left">Plateforme</th><th>Achats</th><th>Dernier achat</th><th>Dépensé</th></tr></thead>';
    b.innerHTML = '<div class="panel" style="padding:0;overflow:auto"><div style="font-weight:600;padding:16px 16px 6px">Sur la période <span style="font-weight:400;font-size:12px;color:var(--text-tertiary)">Reveal et Telegram</span></div><table class="table" style="width:100%">' + head + '<tbody>'
      + (o.fans.length ? o.fans.map(row).join('') : '<tr><td colspan="6" style="text-align:center;color:var(--text-tertiary);padding:24px">Pas encore d\'achat sur cette période</td></tr>')
      + '</tbody></table></div>'
      + (o.other && o.other.length ? '<div class="panel" style="padding:0;overflow:auto;margin-top:14px"><div style="font-weight:600;padding:16px 16px 6px">Autres plateformes <span style="font-weight:400;font-size:12px;color:var(--text-tertiary)">total depuis le début</span></div><table class="table" style="width:100%">' + head + '<tbody>' + o.other.map(row).join('') + '</tbody></table></div>' : '');
  }).catch(function(e) { mystErr(b, e); });
}

// ---------- liens de tracking ----------
function mystTracking(b) {
  mystApi('/tracking').then(function(o) {
    if (!o.linked) return mystNotLinked(b);
    if (!o.links.length) { b.innerHTML = mystEmpty('Aucun lien de tracking', o.telegram_error ? rvEsc(o.telegram_error) : 'L\'agence n\'a pas encore créé de lien pour toi.'); return; }
    b.innerHTML = '<div class="panel" style="padding:0;overflow:auto"><table class="table" style="width:100%"><thead><tr><th style="text-align:left">Lien</th><th style="text-align:left">Plateforme</th><th title="Clics ou arrivées sur le lien">Arrivées</th><th title="Reveal : nouveaux abonnés · Telegram : fans qui ont écrit">Abonnés / contacts</th><th>Acheteurs</th><th>CA</th></tr></thead><tbody>'
      + o.links.map(function(l) {
        return '<tr' + (l.revoked ? ' style="opacity:.55"' : '') + '><td style="text-align:left;font-weight:600">' + rvEsc(l.name) + '</td><td style="text-align:left">' + mystPlat(l.platform) + '</td>'
          + '<td>' + rvNum(l.arrivals) + '</td><td>' + rvNum(l.contacts) + '</td><td>' + (l.buyers != null ? rvNum(l.buyers) : '–') + '</td><td style="font-weight:700;white-space:nowrap">' + rvEur(l.revenue) + '</td></tr>';
      }).join('') + '</tbody></table></div>'
      + (o.telegram_error ? '<div style="font-size:12px;color:var(--text-tertiary);margin-top:8px">' + rvEsc(o.telegram_error) + '</div>' : '');
  }).catch(function(e) { mystErr(b, e); });
}

// ---------- paiements ----------
var MYST_PAY_STATUS = { paid: ['Payé', 'var(--accent-green)'], pending: ['En attente', 'var(--accent-yellow, #EAB308)'] };
function mystPayments(b) {
  mystApi('/payments').then(function(o) {
    if (!o.linked) return mystNotLinked(b);
    if (!o.payments.length) { b.innerHTML = mystEmpty('Aucun paiement pour l\'instant', 'Tes paiements apparaîtront ici dès que l\'agence les aura enregistrés.'); return; }
    var eur = function(v) { return v == null ? '–' : Number(v).toLocaleString('fr-FR', { style: 'currency', currency: 'EUR' }); };
    var paid = o.payments.filter(function(p) { return p.status === 'paid'; }).reduce(function(s, p) { return s + (p.net_amount != null ? p.net_amount : p.amount || 0); }, 0);
    var wait = o.payments.filter(function(p) { return p.status !== 'paid'; }).reduce(function(s, p) { return s + (p.net_amount != null ? p.net_amount : p.amount || 0); }, 0);
    var hasNet = o.payments.some(function(p) { return p.net_amount != null; });
    b.innerHTML = '<div class="stats-grid" style="grid-template-columns:repeat(auto-fit,minmax(200px,1fr));margin-bottom:14px">'
      + rvStat('Déjà payé', eur(paid), null, 'var(--accent-green)') + rvStat('En attente', eur(wait)) + '</div>'
      + '<div class="panel" style="padding:0;overflow:auto"><table class="table" style="width:100%"><thead><tr><th style="text-align:left">Mois</th><th>Montant</th>' + (hasNet ? '<th>Net</th>' : '') + '<th>Statut</th><th>Payé le</th></tr></thead><tbody>'
      + o.payments.map(function(p) {
        var st = MYST_PAY_STATUS[p.status] || [rvEsc(p.status || ''), 'var(--text-tertiary)'];
        var m = /^\d{4}-\d{2}$/.test(p.month) ? new Date(p.month + '-15T12:00:00').toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' }) : rvEsc(p.month);
        return '<tr><td style="text-align:left;text-transform:capitalize">' + m + (o.payments.some(function(x) { return x.model_name !== p.model_name; }) ? ' <span style="font-size:11px;color:var(--text-tertiary);text-transform:none">' + rvEsc(p.model_name) + '</span>' : '') + '</td>'
          + '<td style="font-weight:600">' + eur(p.amount) + '</td>' + (hasNet ? '<td>' + eur(p.net_amount) + '</td>' : '')
          + '<td style="color:' + st[1] + ';font-weight:600">' + st[0] + '</td><td>' + (p.payment_date ? mystDate(p.payment_date) : '–') + '</td></tr>';
      }).join('') + '</tbody></table></div>';
  }).catch(function(e) { mystErr(b, e); });
}
