// MES FINANCES — page des comptes « Modèle » : sa part par plateforme, mois par mois, et ce qui lui a été payé.
// Données : /api/my-stats/finances (filtrées côté serveur). Réutilise finRange, finPeriod, finDiff… (finances.js) et PLAT, rvEur, rvEsc.

var myf = { preset: 'month', from: '', to: '', seq: 0 };

function renderMyFinances() {
  var c = document.getElementById('my-finances-content');
  if (!c) return;
  if (!myf.data) c.innerHTML = '<div class="skeleton-card" style="height:220px"></div>';
  var today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  var r = myf.preset === 'custom' ? [myf.from, myf.to] : finRange(myf.preset, today), seq = ++myf.seq;
  return fetch('/api/my-stats/finances?' + (myf.preset === 'month' ? 'whole=1' : 'from=' + r[0] + '&to=' + r[1]), { credentials: 'include' })
    .then(function(x) { return x.json().catch(function() { return {}; }).then(function(j) { if (!x.ok) throw new Error(j.error || ('Erreur ' + x.status)); return j; }); })
    .then(function(o) {
      if (seq !== myf.seq) return;
      if (!o.linked) { c.innerHTML = mystEmpty('Ton compte n\'est relié à aucune fiche modèle', 'Demande à l\'agence de relier ton compte pour voir tes gains.'); return; }
      myf.data = o; myfRender(c, o);
    }).catch(function(e) { if (seq === myf.seq) c.innerHTML = mystEmpty('Impossible de charger tes finances', rvEsc(e.message)); });
}
function myfPreset(p) { myf.preset = p; renderMyFinances(); }
function myfDates() {
  var f = document.getElementById('myf-from').value, t = document.getElementById('myf-to').value;
  if (!f || !t) return;
  myf.preset = 'custom'; myf.from = f; myf.to = t; renderMyFinances();
}
function myfStatus(o, m) {
  if (m.paid > 0) {
    var part = m.share > 0 && m.paid < m.share * 0.99;
    return finTag(part ? 'Payé en partie' : 'Payé', part ? 'warn' : 'ok');
  }
  if (m.month === o.current) return finTag('En cours', 'info');
  // un vieux mois sans paiement noté a pu être réglé hors du CRM : on n'affirme rien
  return m.pending > 0 || (m.share > 0 && m.month === finShift(o.current, -1)) ? finTag('En attente', 'warn') : '–';
}

function myfRender(c, o) {
  var t = o.total, r = o.range;
  var unset = o.platforms.filter(function(p) { return p.unset > 0; }).map(function(p) { return PLAT[p.platform].label; });
  c.innerHTML = '<div class="plat-periods" style="margin-bottom:16px">' + FIN_PRESETS.map(function(x) { return '<button class="filter-chip' + (myf.preset === x[0] ? ' active' : '') + '" onclick="myfPreset(\'' + x[0] + '\')">' + x[1] + '</button>'; }).join('')
    + '<span class="plat-dates' + (myf.preset === 'custom' ? ' on' : '') + '"><input type="date" id="myf-from" aria-label="Du" value="' + r.from + '" max="' + o.today + '" onchange="myfDates()"><span>→</span><input type="date" id="myf-to" aria-label="Au" value="' + r.to + '" max="' + o.today + '" onchange="myfDates()"></span></div>'
    + (unset.length ? '<div class="fin-warn"><div>Ta part sur ' + unset.join(' et ') + ' n\'est pas encore renseignée par l\'agence : elle n\'est pas comptée ici.</div></div>' : '')
    + '<div class="fin-top"><div class="panel fin-hero"><div class="fin-label">Ta part · ' + finPeriod(r) + '</div><div class="fin-big">' + rvEur(t.share) + '</div><div class="fin-sub">' + finDiff(t.share, o.prev.share, o) + '</div></div>'
    + '<div class="panel fin-hero"><div class="fin-label">Tes ventes nettes</div><div class="fin-big" style="color:var(--text-primary)">' + rvEur(t.net) + '</div><div class="fin-sub">après la commission des plateformes</div></div></div>'
    + '<div class="panel" style="padding:0;overflow:auto"><div class="fin-title" style="padding:18px 18px 8px">Par plateforme</div><table class="table fin-table fin-tight" style="width:100%"><thead><tr><th style="text-align:left">Plateforme</th><th>Net</th><th>Ton %</th><th>Ta part</th></tr></thead><tbody>'
    + (o.platforms.length ? o.platforms.map(function(p) { return '<tr><td style="text-align:left">' + mystPlat(p.platform) + '</td><td>' + rvEur(p.net) + '</td><td>' + (p.pct != null ? String(p.pct).replace('.', ',') + ' %' : '–') + '</td><td><strong>' + (p.pct != null ? rvEur(p.share) : '–') + '</strong></td></tr>'; }).join('')
      : '<tr><td colspan="4" style="text-align:center;color:var(--text-tertiary);padding:24px">Aucune vente sur cette période.</td></tr>') + '</tbody></table></div>'
    + '<div class="panel" style="padding:0;overflow:auto;margin-top:16px"><div class="fin-title" style="padding:18px 18px 8px">Mois par mois</div><table class="table fin-table fin-tight" style="width:100%"><thead><tr><th style="text-align:left">Mois</th><th>Ta part</th><th>Payé</th><th>Statut</th></tr></thead><tbody>'
    + (o.months.length ? o.months.map(function(m) { return '<tr><td style="text-align:left">' + finMonthName(m.month) + '</td><td><strong>' + (m.share == null ? '–' : rvEur(m.share)) + '</strong></td><td>' + (m.paid ? rvEur(m.paid) + (m.paid_at ? '<small>le ' + mystDate(m.paid_at) + '</small>' : '') : '–') + '</td><td>' + myfStatus(o, m) + '</td></tr>'; }).join('')
      : '<tr><td colspan="4" style="text-align:center;color:var(--text-tertiary);padding:24px">Rien pour l\'instant.</td></tr>') + '</tbody></table></div>';
}
