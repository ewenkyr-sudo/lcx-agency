// FINANCES — partage du net entre modèles, agence de chatting, associés et compte principal.
// Le serveur n'envoie à chacun que ses propres chiffres. Réutilise rvEsc, rvEur, rvToast (reveal.js), PLAT (platforms.js).

var fin = { tab: 'month', preset: 'month', from: '', to: '', month: '', data: null, cfg: null, open: {} };
var FIN_COL = { model: '#D61F8C', chatting: '#D97706', partner: '#0D9488', me: '#1449E6', costs: '#71717A', todo: '#DC2626' };
var FIN_PLATS = ['reveal', 'telegram', 'mym', 'onlyfans'];

function finApi(method, url, body) {
  return fetch('/api/finances' + url, { method: method, credentials: 'include', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined })
    .then(function(r) { return r.json().catch(function() { return {}; }).then(function(j) { if (!r.ok) throw new Error(j.error || ('Erreur ' + r.status)); return j; }); });
}
function finMonthName(m, short) { var s = new Date(m + '-15T12:00:00').toLocaleDateString('fr-FR', short ? { month: 'short', year: '2-digit' } : { month: 'long', year: 'numeric' }); return s.charAt(0).toUpperCase() + s.slice(1); }
function finDay(d) { var x = new Date(d + 'T12:00:00'); return (x.getDate() === 1 ? '1er' : x.getDate()) + ' ' + x.toLocaleDateString('fr-FR', { month: 'long' }); }
var FIN_PRESETS = [['today', 'Aujourd\'hui'], ['yesterday', 'Hier'], ['week', 'Cette semaine'], ['7d', '7 jours'], ['30d', '30 jours'], ['month', 'Ce mois'], ['last', 'Mois dernier'], ['year', 'Cette année']];
function finAddDays(d, n) { return new Date(Date.parse(d + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10); }
function finRange(p, t) {
  if (p === 'today') return [t, t];
  if (p === 'yesterday') return [finAddDays(t, -1), finAddDays(t, -1)];
  if (p === 'week') return [finAddDays(t, -((new Date(t + 'T12:00:00Z').getUTCDay() + 6) % 7)), t];   // depuis lundi
  if (p === '7d') return [finAddDays(t, -6), t];
  if (p === '30d') return [finAddDays(t, -29), t];
  if (p === 'last') return [finShift(t.slice(0, 7), -1) + '-01', finAddDays(t.slice(0, 7) + '-01', -1)];
  if (p === 'year') return [t.slice(0, 4) + '-01-01', t];
  return [t.slice(0, 7) + '-01', t];
}
function finSetPreset(p) { fin.preset = p; renderFinance(); }
function finSetDates() {
  var f = document.getElementById('fin-from').value, t = document.getElementById('fin-to').value;
  if (!f || !t) return;
  fin.preset = 'custom'; fin.from = f; fin.to = t; renderFinance();
}
function finPeriod(r, short) {
  if (r.month) return finMonthName(r.month);
  var y = r.from.slice(0, 4) !== r.to.slice(0, 4), f = function(d, wy) { return finDay(d) + (wy ? ' ' + d.slice(0, 4) : ''); };
  return r.from === r.to ? f(r.from, !short) : f(r.from, y) + ' → ' + f(r.to, !short || y);
}
function finShift(m, n) { return new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7) - 1 + n, 1)).toISOString().slice(0, 7); }
function finPct(v, t) { return t ? (v / t * 100).toLocaleString('fr-FR', { maximumFractionDigits: 1 }) + ' %' : '–'; }
function finDot(c) { return '<span class="fin-dot" style="background:' + c + '"></span>'; }
function finTag(txt, kind) { return '<span class="fin-tag ' + kind + '">' + txt + '</span>'; }

function renderFinance() {
  if (!isAdmin()) return;
  var c = document.getElementById('finance-content');
  if (!c) return;
  if (!fin.data) c.innerHTML = '<div class="skeleton-card" style="height:220px"></div>';
  var q = [];
  if (fin.month) q.push('month=' + fin.month);
  if (fin.preset === 'month') q.push('whole=1');
  else {
    var today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    var r = fin.preset === 'custom' ? [fin.from, fin.to] : finRange(fin.preset, today);
    q.push('from=' + r[0], 'to=' + r[1]);
  }
  var seq = fin.seq = (fin.seq || 0) + 1;
  return finApi('GET', '/' + (q.length ? '?' + q.join('&') : '')).then(function(o) {
    if (seq !== fin.seq) return;   // une période plus récente a été demandée
    fin.data = o; fin.month = o.month;
    if (!o.owner && (fin.tab === 'settings' || fin.tab === 'bills')) fin.tab = 'month';
    finRender();
  }).catch(function(e) { c.innerHTML = '<div class="empty-state"><div class="empty-state-title">' + rvEsc(e.message) + '</div></div>'; });
}
function finSetTab(t) { fin.tab = t; finRender(); }
function finGoMonth(n) { fin.month = finShift(fin.month, n); renderFinance(); }

function finRender() {
  var c = document.getElementById('finance-content'), o = fin.data;
  var sub = document.getElementById('finance-sub');
  if (sub) sub.textContent = o.owner ? 'Qui touche quoi, après la commission des plateformes' : 'Tes modèles et ta part, après la commission des plateformes';
  var tabs = [['month', 'Vue d\'ensemble'], ['invoices', 'Factures chatting']].concat(o.owner ? [['bills', 'Factures modèles'], ['settings', 'Réglages']] : []);
  c.innerHTML = '<div class="fin-head"><div class="plat-seg">' + tabs.map(function(t) { return '<button class="' + (fin.tab === t[0] ? 'on' : '') + '" onclick="finSetTab(\'' + t[0] + '\')">' + t[1] + '</button>'; }).join('') + '</div>'
    + (fin.tab !== 'invoices' ? '' : '<div class="fin-month"><button class="btn btn-ghost" aria-label="Mois précédent" onclick="finGoMonth(-1)"' + (o.month <= o.first_month ? ' disabled' : '') + '>‹</button><strong>' + finMonthName(o.month) + '</strong>'
      + '<button class="btn btn-ghost" aria-label="Mois suivant" onclick="finGoMonth(1)"' + (o.month >= o.current ? ' disabled' : '') + '>›</button></div>') + '</div>'
    + (fin.tab === 'month' ? '<div class="plat-periods" style="margin-bottom:16px">' + FIN_PRESETS.map(function(x) { return '<button class="filter-chip' + (fin.preset === x[0] ? ' active' : '') + '" onclick="finSetPreset(\'' + x[0] + '\')">' + x[1] + '</button>'; }).join('')
      + '<span class="plat-dates' + (fin.preset === 'custom' ? ' on' : '') + '"><input type="date" id="fin-from" aria-label="Du" value="' + o.range.from + '" max="' + o.today + '" onchange="finSetDates()"><span>→</span><input type="date" id="fin-to" aria-label="Au" value="' + o.range.to + '" max="' + o.today + '" onchange="finSetDates()"></span></div>' : '')
    + '<div id="fin-body"></div>';
  var b = document.getElementById('fin-body');
  ({ month: finMonth, invoices: finInvoices, bills: finBills, settings: finSettings }[fin.tab] || finMonth)(b);
}

// ---------- mois ----------
function finDiff(cur, prev, o) {
  if (!prev) return '';
  var r = o.range, one = r.from === r.to, p = r.month ? finMonthName(r.prev.from.slice(0, 7)).toLowerCase().split(' ')[0] + (r.month === o.current ? ' au même jour' : '')
    : one ? finDay(r.prev.from) : finPeriod(r.prev, true);
  if (one && r.to === o.today) return 'Hier, journée entière : ' + rvEur(prev);
  var d = (cur - prev) / Math.abs(prev) * 100;
  return '<span style="color:' + (d >= 0 ? 'var(--accent-green)' : 'var(--accent-red)') + ';font-weight:600">' + (d >= 0 ? '+' : '') + d.toLocaleString('fr-FR', { maximumFractionDigits: 0 }) + ' %</span> vs ' + p;
}
function finWarnings(o) {
  var w = [];
  if (o.stale.length) w.push('Chiffres incomplets : ' + o.stale.map(function(s) { return rvEsc(s.name) + ' ' + s.platform + ' (coupé depuis ' + (s.since ? new Date(s.since).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' }) : 'le début') + ')'; }).join(', ') + '.');
  if (o.owner) {
    if (o.total.todo > 0) w.push('<strong>' + rvEur(o.total.todo) + '</strong> pas encore partagés : il manque un pourcentage pour ' + o.models.filter(function(m) { return m.todo > 0; }).map(function(m) { return rvEsc(m.name); }).join(', ') + '. <a href="#" onclick="finSetTab(\'settings\');return false">Compléter</a>');
    o.models.forEach(function(m) {
      if (m.reveal_gap) w.push('Reveal verse <strong>' + String(m.reveal_gap.real).replace('.', ',') + ' %</strong> à ' + rvEsc(m.name) + ' au lieu de ' + String(m.reveal_gap.want).replace('.', ',') + ' % : ' + rvEur(Math.abs(m.reveal_gap.cents)) + (m.reveal_gap.cents > 0 ? ' de trop' : ' en moins') + ' sur la période. À corriger chez Reveal ou dans les Réglages.');
    });
  }
  return w.length ? '<div class="fin-warn">' + w.map(function(x) { return '<div>' + x + '</div>'; }).join('') + '</div>' : '';
}
function finMonth(b) {
  var o = fin.data, t = o.total;
  if (o.owner && !o.models.length) { b.innerHTML = finWarnings(o) + '<div class="panel" style="padding:28px;text-align:center;color:var(--text-tertiary)">Aucune vente sur cette période.</div>'; return; }
  if (!o.owner && !o.models.length) { b.innerHTML = '<div class="panel" style="padding:28px;text-align:center;color:var(--text-tertiary)">Rien pour toi sur cette période.</div>'; return; }
  var chat = rvEsc(o.chatting_name || 'Chatting');
  var parts = o.owner
    ? [['me', 'Toi', t.left]].concat(o.partners.map(function(p) { return ['partner', rvEsc(p.name), p.amount]; }), [['model', 'Modèles', t.model], ['chatting', chat, t.chatting], ['costs', 'Frais', t.costs], ['todo', 'À compléter', t.todo]])
    : [['partner', 'Toi', t.partner], ['model', 'Modèles', t.model], ['chatting', chat, t.chatting]];
  parts = parts.filter(function(p) { return p[2] > 0; });
  var sum = parts.reduce(function(s, p) { return s + p[2]; }, 0);
  var mineVal = o.owner ? t.left : t.partner, minePrev = o.owner ? o.prev.left : o.prev.partner;

  b.innerHTML = finWarnings(o)
    + '<div class="fin-top"><div class="panel fin-hero"><div class="fin-label">Ce qu\'il te reste · ' + finPeriod(o.range) + '</div><div class="fin-big">' + rvEur(mineVal) + '</div><div class="fin-sub">' + finDiff(mineVal, minePrev, o) + '</div></div>'
    + '<div class="panel fin-hero"><div class="fin-label">Net après plateformes</div><div class="fin-big" style="color:var(--text-primary)">' + rvEur(t.net) + '</div><div class="fin-sub">CA hors TVA ' + rvEur(t.ca) + (o.prev.net ? ' · ' + finDiff(t.net, o.prev.net, o) : '') + '</div></div></div>'
    + '<div class="panel fin-pad"><div class="fin-title">' + (o.owner ? 'Le partage' : 'Le partage de tes modèles') + '</div>' + (o.billed.length ? '<div class="fin-sub" style="margin:2px 0 10px">Chatting : montant réel des factures (' + o.billed.map(function(x) { return finDay(x.start) + ' → ' + finDay(x.end); }).join(', ') + '), estimé pour le reste</div>' : '') + '<div class="fin-bar">' + parts.map(function(p) { return '<span style="flex:' + (p[2] / sum) + ' 0 0;background:' + FIN_COL[p[0]] + '" title="' + p[1] + ' : ' + rvEur(p[2]) + '"></span>'; }).join('') + '</div>'
    + '<div class="fin-legend">' + parts.map(function(p) { return '<div>' + finDot(FIN_COL[p[0]]) + '<span>' + p[1] + '</span><strong>' + rvEur(p[2]) + '</strong><em>' + finPct(p[2], t.net) + '</em></div>'; }).join('') + '</div></div>'
    + finTable(o, chat)
    + (o.owner && o.range.month ? finSettleList(o) : '')
    + '<div class="panel fin-pad"><div class="fin-title">Mois par mois</div><div style="position:relative;height:280px;margin-top:10px"><canvas id="fin-chart"></canvas></div></div>';
  finChart(o, chat);
}
function finToggle(k) { fin.open[k] = !fin.open[k]; finRender(); }
function finTable(o, chat) {
  var hasPartner = o.owner && o.partners.length;
  var who = { me: 'Toi seul', shared: 'Toi + ', partner: ' solo' };
  var cells = function(x, m) {
    var v = function(n, c) { return '<td' + (c ? ' style="font-weight:700;color:' + c + '"' : '') + '>' + (n ? rvEur(n) : '<span class="fin-nil">–</span>') + '</td>'; };
    return v(x.net) + v(o.owner ? x.me : x.partner, 'var(--text-primary)') + v(x.model) + v(x.chatting) + (hasPartner ? v(x.partner) : '');
  };
  return '<div class="panel" style="padding:0;overflow:auto;margin-bottom:16px"><div class="fin-title" style="padding:18px 18px 4px">Par modèle</div><table class="table fin-table"><thead><tr><th>Modèle</th><th>Net</th><th>Toi</th><th>Sa part</th><th>' + chat + '</th>' + (hasPartner ? '<th>Associé</th>' : '') + '</tr></thead><tbody>'
    + o.models.map(function(m) {
      var k = m.model_id ? 'm' + m.model_id : 'x' + m.name, op = fin.open[k];
      var tag = !m.manager ? (o.owner ? 'pas réglée' : '') : m.manager === 'me' ? who.me : o.owner ? (m.manager === 'shared' ? who.shared + rvEsc(m.partner_name || 'associé') : rvEsc(m.partner_name || 'Associé') + who.partner) : m.manager === 'shared' ? 'En commun' : 'Solo';
      var id = rvEsc(k).replace(/\\/g, '');
      return '<tr class="fin-row" data-k="' + id + '" onclick="finToggle(this.dataset.k)"><td><button class="fin-exp" aria-expanded="' + !!op + '" aria-label="Détail par plateforme">' + (op ? '▾' : '▸') + '</button>' + finDot(modelColor(m.model_id, m.name)) + '<span><strong>' + rvEsc(m.name) + '</strong><small>' + tag + '</small></span></td>' + cells(m) + '</tr>'
        + (op ? FIN_PLATS.filter(function(p) { return m.platforms[p] && m.platforms[p].net; }).map(function(p) { return '<tr class="fin-detail"><td>' + finDot(PLAT[p].color) + PLAT[p].label + '</td>' + cells(m.platforms[p]) + '</tr>'; }).join('') : '');
    }).join('')
    + (o.owner && o.total.costs ? o.costs.map(function(c) { return '<tr class="fin-detail"><td>Frais : ' + rvEsc(c.label) + '</td><td></td><td>−' + rvEur(c.amount) + '</td><td></td><td></td>' + (hasPartner ? '<td></td>' : '') + '</tr>'; }).join('') : '')
    + '</tbody><tfoot><tr><td>Total</td>' + cells(o.owner ? Object.assign({}, o.total, { me: o.total.left }) : o.total) + '</tr></tfoot></table></div>';
}

// qui a été réglé
function finSettleList(o) {
  var rows = o.models.filter(function(m) { return m.model_id && m.model > 0 && m.manager !== 'partner'; }).map(function(m) { return { kind: 'model', ref: m.model_id, name: m.name, amount: m.model, rv: (m.platforms.reveal || {}).model || 0, done: o.settled_models[m.model_id] }; })
    .concat(o.partners.filter(function(p) { return p.user_id; }).map(function(p) {
      // sur ses solos l'associé encaisse lui-même : ici, seulement les modèles communes
      var amt = o.models.filter(function(m) { return m.manager === 'shared' && m.partner_user_id === p.user_id; }).reduce(function(s, m) { return s + m.partner; }, 0);
      return { kind: 'partner', ref: p.user_id, name: p.name, amount: amt, rv: 0, note: 'modèles en commun', done: p.settled };
    })).filter(function(r) { return r.amount > 0; });
  if (!rows.length) return '';
  return '<div class="panel fin-pad"><div class="fin-title">À régler pour ' + finMonthName(o.range.month).toLowerCase() + '</div><div class="fin-sub" style="margin-bottom:8px">Coche quand c\'est payé. Pour une modèle, le paiement s\'affiche aussi dans ses stats.</div>'
    + rows.map(function(r) {
      var done = r.done != null;
      return '<label class="fin-settle"><input type="checkbox"' + (done ? ' checked' : '') + ' onchange="finSettle(\'' + r.kind + '\',' + r.ref + ',' + r.amount + ',this)"><span class="fin-grow"><strong>' + rvEsc(r.name) + '</strong><small>' + (r.note || (r.rv ? 'dont ' + rvEur(r.rv) + ' sur Reveal' : 'modèle')) + '</small></span>'
        + (done && Math.abs(r.done - r.amount) > 99 ? '<small class="fin-tag warn">réglé ' + rvEur(r.done) + '</small>' : done ? finTag('Réglé', 'ok') : '') + '<strong>' + rvEur(r.amount) + '</strong></label>';
    }).join('') + '</div>';
}
function finSettle(kind, ref, amount, el) {
  el.disabled = true;
  finApi('PUT', '/settle', { month: fin.data.range.month, kind: kind, ref: ref, amount: amount, done: el.checked }).then(function() { rvToast(el.checked ? 'Marqué comme réglé' : 'Remis à régler', 'success'); renderFinance(); })
    .catch(function(e) { el.checked = !el.checked; el.disabled = false; rvToast(e.message, 'error'); });
}

function finChart(o, chat) {
  var cv = document.getElementById('fin-chart');
  if (!cv || typeof Chart === 'undefined') return;
  var old = Chart.getChart(cv); if (old) old.destroy();
  var ev = o.evolution, i = ev.findIndex(function(e) { return e.net; });
  ev = i > 0 ? ev.slice(i) : ev;
  var defs = o.owner ? [['me', 'Toi'], ['partner', 'Associés'], ['model', 'Modèles'], ['chatting', o.chatting_name || 'Chatting'], ['costs', 'Frais'], ['todo', 'À compléter']] : [['partner', 'Ta part']];
  var sets = defs.map(function(d) { return { label: d[1], data: ev.map(function(e) { return (e[d[0]] || 0) / 100; }), backgroundColor: FIN_COL[d[0]], finColor: FIN_COL[d[0]], keepColor: true, borderRadius: 2, maxBarThickness: 34, stack: 's' }; }).filter(function(s) { return s.data.some(function(v) { return v; }); });
  var eur = function(v) { return v.toLocaleString('fr-FR', { maximumFractionDigits: 0 }) + ' €'; };
  new Chart(cv, { type: 'bar', data: { labels: ev.map(function(e) { return finMonthName(e.month, true); }), datasets: sets }, options: {
    noPeak: true, responsive: true, maintainAspectRatio: false,
    onClick: function(e, els) { if (!els.length) return; var m = ev[els[0].index].month; if (m === o.current) return finSetPreset('month'); fin.preset = 'custom'; fin.from = m + '-01'; fin.to = finAddDays(finShift(m, 1) + '-01', -1); renderFinance(); },
    plugins: { legend: { display: sets.length > 1, position: 'bottom', labels: { usePointStyle: true, boxWidth: 8, boxHeight: 8, color: '#A1A1AA', generateLabels: function(ch) { return ch.data.datasets.map(function(d, i) { return { text: d.label, fillStyle: d.finColor, strokeStyle: d.finColor, fontColor: '#A1A1AA', pointStyle: 'circle', datasetIndex: i, hidden: !ch.isDatasetVisible(i) }; }); } } }, tooltip: { mode: 'index', callbacks: { label: function(c) { return ' ' + c.dataset.label + ' : ' + eur(c.parsed.y); } } } },
    scales: { x: { stacked: true, grid: { display: false } }, y: { stacked: true, beginAtZero: true, ticks: { callback: eur } } } } });
}

// ---------- factures de chatting ----------
function finInvoices(b) {
  var o = fin.data, name = rvEsc(o.chatting_name || 'l\'agence de chatting');
  var st = { open: finTag('En cours', 'info'), due: finTag('À payer', 'warn'), paid: finTag('Payée', 'ok') };
  b.innerHTML = '<div class="fin-sub" style="margin-bottom:14px">' + (o.owner ? 'Dépose le PDF de ' + name + ' (la version avec le détail par compte) : le CRM compare chaque compte et calcule ce qu\'on te doit avec les vrais montants.' : 'Ce que tu dois renvoyer pour le chatting de tes modèles.') + '</div>'
    + (o.owner ? '<label class="fin-drop" ondragover="event.preventDefault()" ondrop="event.preventDefault();finUpload(event.dataTransfer.files[0])"><input type="file" accept="application/pdf,.pdf" onchange="finUpload(this.files[0]);this.value=\'\'"><strong>Ajouter une facture PDF</strong><span>La période est reconnue toute seule</span></label>' : '') + '<div class="fin-inv">'
    + o.invoices.map(function(i) {
      var total = o.owner ? i.expected : i.owed, gap = o.owner && i.amount != null ? i.amount - i.expected : null;
      return '<div class="panel fin-pad"><div class="fin-inv-h"><div><div class="fin-title">Du ' + finDay(i.start) + ' au ' + finDay(i.end) + '</div><div class="fin-sub">Facture reçue le ' + finDay(i.due) + '</div></div>' + (o.owner ? st[i.status] : i.paid_back ? finTag('Réglé', 'ok') : i.status === 'open' ? st.open : finTag('À renvoyer', 'warn')) + '</div>'
        + '<div class="fin-label" style="margin-top:14px">' + (o.owner ? (i.status === 'open' ? 'Attendu pour l\'instant' : 'Montant attendu') : i.status === 'open' || i.real ? 'Tu dois' : 'Tu dois (estimation, facture pas encore reçue)') + '</div><div class="fin-big" style="font-size:26px;color:var(--text-primary)">' + rvEur(total) + '</div>'
        + (i.pdf ? '<div class="fin-pdf"><span>Facture ' + rvEsc(i.pdf.number || '') + '<br><strong>' + finMoney(i.pdf.total, i.pdf.currency) + '</strong>' + (i.pdf.currency !== 'EUR' ? ' à 1 € = ' + String(i.pdf.rate).replace('.', ',') + ' $, soit ' + finMoney(i.pdf.amount, 'EUR') : '') + '</span><button class="btn btn-ghost" onclick="finUnpdf(\'' + i.start + '\')">Retirer</button></div>' + finUnmatched(o, i) : '')
        + (o.owner ? '<div class="fin-inv-f"><label>' + (i.pdf ? 'Montant payé, en euros' : 'Montant de la facture, en euros') + '<input class="form-input" inputmode="decimal" placeholder="Ex. 4 250,00" value="' + (i.amount != null ? String((i.amount / 100).toFixed(2)).replace('.', ',') : '') + '" onchange="finInvoice(\'' + i.start + '\',{amount:this.value})"></label>'
          + '<button class="btn ' + (i.status === 'paid' ? 'btn-ghost' : 'btn-primary') + '"' + (i.status === 'open' ? ' disabled title="La période n\'est pas terminée"' : '') + ' onclick="finInvoice(\'' + i.start + '\',{paid:' + (i.status !== 'paid') + '})">' + (i.status === 'paid' ? 'Annuler « payée »' : 'Marquer payée') + '</button></div>'
          + (gap != null ? '<div class="fin-gap ' + (Math.abs(gap) < 100 ? 'ok' : gap > 0 ? 'bad' : 'info') + '">' + (Math.abs(gap) < 100 ? 'La facture correspond.' : gap > 0 ? 'Facturé ' + rvEur(gap) + ' de plus que prévu.' : 'Facturé ' + rvEur(-gap) + ' de moins que prévu.') + '</div>' : '')
          + i.owed.map(function(w) { return '<label class="fin-settle"><input type="checkbox"' + (w.paid ? ' checked' : '') + ' onchange="finInvoice(\'' + i.start + '\',{partner:' + w.user_id + ',partner_paid:this.checked})"><span class="fin-grow"><strong>' + rvEsc(w.name) + ' te doit</strong><small>coche quand c\'est reçu</small></span><strong>' + rvEur(w.amount) + '</strong></label>'; }).join('') : '')
        + (i.pdf && i.pdf.compare.length ? finCompare(i.pdf.compare) : '')
        + (i.models.length ? '<details class="fin-det"><summary>' + (i.real ? 'Coût réel par modèle' : 'Détail par modèle') + '</summary>' + i.models.map(function(m) { return '<div class="fin-line"><span>' + finDot(modelColor(m.model_id, m.name)) + rvEsc(m.name) + '<small>' + FIN_PLATS.filter(function(p) { return m.platforms[p]; }).map(function(p) { return PLAT[p].label + ' ' + rvEur(m.platforms[p]); }).join(' · ') + '</small></span><strong>' + rvEur(m.chatting) + '</strong></div>'; }).join('') + '</details>' : '')
        + '</div>';
    }).join('') + '</div>';
}
function finMoney(c, cur) { return (c / 100).toLocaleString('fr-FR', { style: 'currency', currency: cur === 'USD' ? 'USD' : 'EUR' }).replace('$US', '$'); }
function finCompare(list) {
  return '<details class="fin-det" open><summary>Attendu et facturé, compte par compte</summary><table class="fin-cmp"><thead><tr><th>Compte</th><th>Attendu</th><th>Facturé</th><th>Écart</th></tr></thead><tbody>'
    + list.map(function(c) {
      var d = c.billed - c.expected, big = Math.abs(d) >= 500;
      return '<tr><td>' + rvEsc(c.name) + '<small>' + PLAT[c.platform].label + '</small></td><td>' + rvEur(c.expected) + '</td><td>' + (c.billed ? rvEur(c.billed) : '–') + '</td><td style="' + (big ? 'font-weight:600;color:var(--accent-' + (d > 0 ? 'red' : 'blue-light') + ')' : 'color:var(--text-tertiary)') + '">' + (Math.abs(d) < 100 ? '=' : (d > 0 ? '+' : '−') + rvEur(Math.abs(d))) + '</td></tr>';
    }).join('') + '</tbody></table></details>';
}
function finUnmatched(o, i) {
  if (!i.pdf.unmatched.length) return '';
  return '<div class="fin-warn">Relie ces comptes pour que la facture soit prise en compte :' + i.pdf.unmatched.map(function(u) {
    return '<div class="fin-link" data-account="' + rvEsc(u.account) + '"><strong>' + rvEsc(u.account) + ' · ' + finMoney(u.cents, 'EUR') + '</strong><select class="form-input l-model" aria-label="Modèle"><option value="">Modèle…</option>' + o.crm_models.map(function(m) { return '<option value="' + m.id + '"' + (m.id === u.model_id ? ' selected' : '') + '>' + rvEsc(m.name) + '</option>'; }).join('')
      + '</select><select class="form-input l-plat" aria-label="Plateforme"><option value="">Plateforme…</option>' + FIN_PLATS.map(function(p) { return '<option value="' + p + '"' + (p === u.platform ? ' selected' : '') + '>' + PLAT[p].label + '</option>'; }).join('') + '</select><button class="btn btn-primary" onclick="finLink(this)">Relier</button></div>';
  }).join('') + '</div>';
}
function finLink(btn) {
  var r = btn.closest('.fin-link'), m = r.querySelector('.l-model').value, p = r.querySelector('.l-plat').value;
  if (!m || !p) return rvToast('Choisis le modèle et la plateforme', 'error');
  btn.disabled = true;
  finApi('PUT', '/invoices/account', { account: r.dataset.account, model_id: +m, platform: p }).then(function() { rvToast('Compte relié', 'success'); return renderFinance(); }).catch(function(e) { btn.disabled = false; rvToast(e.message, 'error'); });
}
function finUpload(file) {
  if (!file) return;
  if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') return rvToast('Choisis un fichier PDF', 'error');
  if (file.size > 5e6) return rvToast('Ce PDF dépasse 5 Mo', 'error');
  rvToast('Lecture de la facture…', 'info');
  fetch('/api/finances/invoices/pdf', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/pdf' }, body: file })
    .then(function(r) { return r.json().catch(function() { return {}; }).then(function(j) { if (!r.ok) throw new Error(j.error || ('Erreur ' + r.status)); return j; }); })
    .then(function(j) { fin.month = j.start.slice(0, 7); rvToast('Facture ajoutée', 'success'); return renderFinance(); })
    .catch(function(e) { rvToast(e.message, 'error'); });
}
function finUnpdf(start) {
  if (!confirm('Retirer cette facture ? Le CRM reviendra à son estimation.')) return;
  finApi('DELETE', '/invoices/' + start + '/pdf').then(function() { rvToast('Facture retirée', 'success'); return renderFinance(); }).catch(function(e) { rvToast(e.message, 'error'); });
}
function finInvoice(start, body) {
  finApi('PUT', '/invoices/' + start, body).then(function() { rvToast('Enregistré', 'success'); return renderFinance(); }).catch(function(e) { rvToast(e.message, 'error'); renderFinance(); });
}

// ---------- réglages ----------
function finSettings(b) {
  b.innerHTML = '<div class="skeleton-card" style="height:220px"></div>';
  finApi('GET', '/config').then(function(c) { fin.cfg = c; finSettingsRender(b); }).catch(function(e) { b.innerHTML = '<div class="empty-state"><div class="empty-state-title">' + rvEsc(e.message) + '</div></div>'; });
}
function finManagerValue(m) { return m.manager === 'me' ? 'me' : m.manager + ':' + (m.partner_user_id || ''); }
function finSettingsRender(b) {
  var c = fin.cfg;
  var inp = function(cls, v, p, label) { return '<input class="form-input fin-pct ' + cls + '"' + (p ? ' data-p="' + p + '"' : '') + ' inputmode="decimal" aria-label="' + label + '" value="' + (v == null ? '' : String(v).replace('.', ',')) + '">'; };
  var mgr = function(m) {
    var o = [['me', 'Moi seul']];
    c.people.forEach(function(p) { o.push(['shared:' + p.id, 'Moi + ' + p.display_name]); });
    c.people.forEach(function(p) { o.push(['partner:' + p.id, p.display_name + ' solo']); });
    var v = finManagerValue(m);
    return '<select class="form-input fin-mgr" onchange="finMgr(this)" aria-label="Gérée par">' + o.map(function(x) { return '<option value="' + x[0] + '"' + (x[0] === v ? ' selected' : '') + '>' + rvEsc(x[1]) + '</option>'; }).join('') + '</select>';
  };
  b.innerHTML = '<div class="panel" style="padding:0;overflow:auto;margin-bottom:16px"><div style="padding:18px 18px 6px"><div class="fin-title">Pourcentages par modèle</div><div class="fin-sub">Tout est en % du net, après la commission de la plateforme. Laisse vide si la modèle n\'est pas sur la plateforme. Sur Reveal, le CRM prend ce que la modèle a vraiment touché.</div></div>'
    + '<table class="table fin-table fin-cfg"><thead><tr><th rowspan="2">Modèle</th><th rowspan="2">Gérée par</th><th rowspan="2">% associé</th><th colspan="4">Part de la modèle</th><th colspan="4">Part du chatting</th></tr><tr>' + [0, 1].map(function() { return FIN_PLATS.map(function(p) { return '<th>' + PLAT[p].label + '</th>'; }).join(''); }).join('') + '</tr></thead><tbody>'
    + c.models.map(function(m) {
      return '<tr data-id="' + m.id + '"><td>' + finDot(modelColor(m.id, m.name)) + '<strong>' + rvEsc(m.name) + '</strong></td><td>' + mgr(m) + '</td><td><span' + (m.manager === 'shared' ? '' : ' style="visibility:hidden"') + '>' + inp('fin-pp', m.partner_pct, '', '% associé ' + rvEsc(m.name)) + '</span></td>'
        + FIN_PLATS.map(function(p) { return '<td>' + inp('fin-mp', m.model_pct[p], p, rvEsc(m.name) + ' ' + PLAT[p].label) + '</td>'; }).join('') + FIN_PLATS.map(function(p) { return '<td>' + inp('fin-cp', m.chatting_pct[p], p, 'Chatting ' + rvEsc(m.name) + ' ' + PLAT[p].label) + '</td>'; }).join('') + '</tr>';
    }).join('') + '</tbody></table></div>'
    + '<div class="panel fin-pad"><div class="fin-title">Agence de chatting</div><div class="fin-form"><label>Nom<input class="form-input" id="fin-chat-name" value="' + rvEsc(c.settings.chatting_name || '') + '"></label>'
    + '<label>Sur les modèles en commun, l\'associé te renvoie<select class="form-input" id="fin-payback">' + [[0, 'Rien, c\'est déjà retiré avant le partage'], [50, 'La moitié du chatting'], [100, 'Tout le chatting']].map(function(x) { return '<option value="' + x[0] + '"' + (Number(c.settings.shared_payback) === x[0] ? ' selected' : '') + '>' + x[1] + '</option>'; }).join('') + '</select></label></div>'
    + '<div class="fin-sub">Sur ses modèles solo, il te renvoie toujours tout.</div><label class="fin-check"><input type="checkbox" id="fin-remind"' + (c.settings.remind ? ' checked' : '') + '> Rappel WhatsApp le 15 et le 1er avec le montant attendu</label></div>'
    + '<div class="panel fin-pad"><div class="fin-title">Tes autres frais</div><div class="fin-sub">Outils, pub, abonnements. Retirés de ta part seulement.</div><div id="fin-costs">' + c.costs.map(finCostRow).join('') + '</div><button class="btn btn-ghost" style="margin-top:10px" onclick="finAddCost()">+ Ajouter un frais</button></div>'
    + '<div class="fin-save"><button class="btn btn-primary" onclick="finSave(this)">Enregistrer</button></div>';
}
function finMgr(sel) { sel.closest('tr').querySelector('.fin-pp').parentNode.style.visibility = sel.value.indexOf('shared') === 0 ? '' : 'hidden'; }
function finCostRow(x) {
  x = x || { from_month: fin.data.current };
  return '<div class="fin-cost"><input class="form-input c-label" placeholder="Ex. Wysper" aria-label="Nom du frais" value="' + rvEsc(x.label || '') + '"><label>€ par mois<input class="form-input c-eur" inputmode="decimal" value="' + (x.monthly_cents != null ? String(x.monthly_cents / 100).replace('.', ',') : '') + '"></label><label>ou % du net<input class="form-input c-pct" inputmode="decimal" value="' + (x.pct != null ? String(Number(x.pct)).replace('.', ',') : '') + '"></label>'
    + '<label>Depuis<input type="month" class="form-input c-from" value="' + rvEsc(x.from_month || '') + '"></label><label>Jusqu\'à<input type="month" class="form-input c-to" value="' + rvEsc(x.to_month || '') + '"></label><button class="btn btn-ghost" aria-label="Retirer ce frais" onclick="this.parentNode.remove()">✕</button></div>';
}
function finAddCost() { document.getElementById('fin-costs').insertAdjacentHTML('beforeend', finCostRow()); }
function finSave(btn) {
  var val = function(root, s) { return root.querySelector(s).value.trim(); };
  var models = [].map.call(document.querySelectorAll('.fin-cfg tbody tr'), function(tr) {
    var src = fin.cfg.models.find(function(m) { return m.id === +tr.dataset.id; }), mg = val(tr, '.fin-mgr').split(':'), mp = {}, cp = {};
    tr.querySelectorAll('.fin-mp').forEach(function(i) { mp[i.dataset.p] = i.value.trim(); });
    tr.querySelectorAll('.fin-cp').forEach(function(i) { cp[i.dataset.p] = i.value.trim(); });
    return { id: src.id, name: src.name, manager: mg[0], partner_user_id: mg[1] || null, partner_pct: val(tr, '.fin-pp'), model_pct: mp, chatting_pct: cp };
  });
  var costs = [].map.call(document.querySelectorAll('.fin-cost'), function(r) { return { label: val(r, '.c-label'), monthly: val(r, '.c-eur'), pct: val(r, '.c-pct'), from_month: val(r, '.c-from'), to_month: val(r, '.c-to') }; });
  btn.disabled = true;
  finApi('PUT', '/config', { models: models, costs: costs, settings: { chatting_name: document.getElementById('fin-chat-name').value, shared_payback: document.getElementById('fin-payback').value, remind: document.getElementById('fin-remind').checked } })
    .then(function() { rvToast('Réglages enregistrés', 'success'); fin.tab = 'month'; return renderFinance(); }).catch(function(e) { btn.disabled = false; rvToast(e.message, 'error'); });
}

// ---------- factures aux modèles, créées dans Qonto ----------
var FIN_BILL_ST = { draft: ['Brouillon dans Qonto', 'warn'], unpaid: ['Envoyée, pas payée', 'info'], paid: ['Payée', 'ok'], canceled: ['Annulée', 'warn'] };
function finBills(b) {
  b.innerHTML = '<div class="skeleton-card" style="height:220px"></div>';
  finApi('GET', '/bills' + (fin.billMonth ? '?month=' + fin.billMonth : '')).then(function(d) { fin.bills = d; fin.billMonth = d.month; finBillsRender(b); })
    .catch(function(e) { b.innerHTML = '<div class="empty-state"><div class="empty-state-title">' + rvEsc(e.message) + '</div></div>'; });
}
function finBillGo(n) { fin.billMonth = finShift(fin.billMonth, n); finBills(document.getElementById('fin-body')); }
function finBillsRender(b) {
  var d = fin.bills, q = d.qonto;
  var head = '<div class="fin-month" style="margin:0 0 14px"><button class="btn btn-ghost" aria-label="Mois précédent" onclick="finBillGo(-1)">‹</button><strong>' + finMonthName(d.month) + '</strong>'
    + '<button class="btn btn-ghost" aria-label="Mois suivant" onclick="finBillGo(1)"' + (d.month >= d.current ? ' disabled' : '') + '>›</button></div>';
  if (!q.connected) { b.innerHTML = finQontoConnect(); return; }
  var late = d.waiting.filter(function(w) { return w.status === 'unpaid'; }), drafts = d.waiting.filter(function(w) { return w.status === 'draft'; });
  var owedSum = late.reduce(function(s, w) { return s + w.amount; }, 0);
  b.innerHTML = (q.last_error ? '<div class="fin-warn"><div>Dernière synchro Qonto ratée : ' + rvEsc(q.last_error) + '</div></div>' : '')
    + '<div class="fin-top"><div class="panel fin-hero"><div class="fin-label">Solde Qonto · ' + rvEsc(q.org_name || '') + '</div><div class="fin-big">' + (q.balance != null ? rvEur(q.balance) : '–') + '</div><div class="fin-sub">' + rvEsc(q.iban || '') + (q.last_sync_at ? ' · à jour ' + new Date(q.last_sync_at).toLocaleString('fr-FR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '') + ' · <a href="#" onclick="finQontoSync(this);return false">Actualiser</a></div></div>'
    + '<div class="panel fin-hero"><div class="fin-label">Les modèles te doivent</div><div class="fin-big" style="color:' + (owedSum ? 'var(--accent-yellow-light)' : 'var(--text-primary)') + '">' + rvEur(owedSum) + '</div><div class="fin-sub">' + late.length + ' facture' + (late.length > 1 ? 's' : '') + ' pas encore payée' + (late.length > 1 ? 's' : '') + (drafts.length ? ' · ' + drafts.length + ' brouillon' + (drafts.length > 1 ? 's' : '') + ' à valider dans Qonto' : '') + '</div></div></div>'
    + finOwedList(d)
    + '<div class="panel fin-pad">' + head + '<div class="fin-title">Factures de ' + finMonthName(d.month).toLowerCase() + '</div><div class="fin-sub">OnlyFans, MyM et Telegram : ta part + le chatting, sur le net. Reveal te paie directement, pas de facture.</div>'
    + (d.month >= d.current ? '<div class="fin-sub" style="margin-top:10px">Mois en cours : tu pourras facturer à partir du 1er.</div>' : '')
    + (d.models.length ? d.models.map(function(m) { return finBillRow(m, d); }).join('') : '<div class="fin-sub" style="padding:18px 0">Rien à facturer ce mois-ci.</div>') + '</div>'
    + finQontoSettings(q);
}
function finOwedList(d) {
  if (!d.waiting.length) return '';
  return '<div class="panel fin-pad"><div class="fin-title">Qui te doit quoi</div>' + d.waiting.map(function(w) {
    var st = FIN_BILL_ST[w.status], sub = finMonthName(w.month) + (w.number ? ' · n° ' + rvEsc(w.number) : '') + (w.status === 'draft' ? ' · à valider dans Qonto' : w.late ? ' · <span style="color:var(--accent-red);font-weight:600">' + w.late + ' j de retard</span>' : w.due_date ? ' · à payer avant le ' + finDay(w.due_date) : '');
    var act = '';
    if (w.match) act = '<button class="btn ' + (w.match.sure ? 'btn-primary' : 'btn-ghost') + '" onclick="finBillPaid(' + w.id + ',\'' + rvEsc(w.match.id) + '\',this)">Virement du ' + (w.match.day ? finDay(w.match.day) : '?') + ' : c\'est elle</button>';
    else if (w.status === 'unpaid') act = '<button class="btn btn-ghost" onclick="finBillPaid(' + w.id + ',null,this)">Marquer payée</button>';
    return '<div class="fin-settle" style="cursor:default"><span class="fin-grow"><strong>' + rvEsc(w.name) + '</strong><small>' + sub + (w.match ? ' · reçu « ' + rvEsc(w.match.label || w.match.reference || 'virement') + ' »' : '') + '</small></span>'
      + (w.url ? '<a class="btn btn-ghost" href="' + rvEsc(w.url) + '" target="_blank" rel="noopener">Voir</a>' : '') + act + finTag(st[0], st[1]) + '<strong>' + rvEur(w.amount) + '</strong></div>';
  }).join('') + '</div>';
}
function finBillRow(m, d) {
  var bl = m.bill, open = fin.open['cl' + m.model_id];
  var right;
  if (bl && bl.status !== 'canceled') {
    var st = FIN_BILL_ST[bl.status];
    right = (bl.url ? '<a class="btn btn-ghost" href="' + rvEsc(bl.url) + '" target="_blank" rel="noopener">Voir</a>' : '') + finTag(st[0], st[1]) + '<strong>' + rvEur(bl.amount) + '</strong>';
    if (m.cents && Math.abs(m.cents - bl.amount) > 100) right = '<small style="color:var(--accent-yellow-light)">chiffres changés depuis : ' + rvEur(m.cents) + '</small>' + right;
  } else {
    right = (m.client_ok ? '' : '<small style="color:var(--accent-yellow-light)">infos de facturation manquantes</small>')
      + '<strong>' + rvEur(m.cents) + '</strong>' + (d.month < d.current ? '<button class="btn btn-primary"' + (m.client_ok ? '' : ' disabled') + ' onclick="finBillCreate(' + m.model_id + ',this)">Créer dans Qonto</button>' : '');
  }
  var lines = (bl && bl.status !== 'canceled' ? bl.lines : m.lines).map(function(l) { return '<div class="fin-sub" style="display:flex;justify-content:space-between;gap:10px;padding:2px 0"><span>' + rvEsc(l.description) + '</span><span>' + rvEur(l.cents) + '</span></div>'; }).join('');
  return '<div style="border-top:1px solid var(--border-subtle);padding:12px 0"><div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap">' + finDot(modelColor(m.model_id, m.name)) + '<span class="fin-grow"><strong>' + rvEsc(m.name) + '</strong>'
    + '<small style="display:block;color:var(--text-tertiary)">' + (m.client ? rvEsc(m.client.kind === 'company' ? m.client.company : [m.client.first_name, m.client.last_name].join(' ')) + ' · ' : '') + '<a href="#" onclick="finToggleCl(' + m.model_id + ');return false">' + (m.client_ok ? 'Modifier les infos de facturation' : 'Remplir les infos de facturation') + '</a></small></span>' + right + '</div>'
    + '<div style="margin:6px 0 0 20px">' + lines + '</div>' + (open ? finClientForm(m) : '') + '</div>';
}
function finToggleCl(id) { fin.open['cl' + id] = !fin.open['cl' + id]; finBillsRender(document.getElementById('fin-body')); }
function finClientForm(m) {
  var c = m.client || { kind: 'individual', country: 'FR' }, v = function(k) { return rvEsc(c[k] || ''); };
  var f = function(k, label, ph) { return '<label>' + label + '<input class="form-input" data-k="' + k + '" value="' + v(k) + '"' + (ph ? ' placeholder="' + ph + '"' : '') + '></label>'; };
  return '<div class="fin-client" id="fin-cl-' + m.model_id + '" style="margin:10px 0 0 20px;padding:14px;border:1px solid var(--border-subtle);border-radius:10px">'
    + '<div class="fin-form" style="margin-top:0"><label>C\'est<select class="form-input" data-k="kind" onchange="finClKind(this)"><option value="individual"' + (c.kind !== 'company' ? ' selected' : '') + '>Une personne (auto-entrepreneuse ou particulière)</option><option value="company"' + (c.kind === 'company' ? ' selected' : '') + '>Une société</option></select></label>'
    + '<span class="cl-ind"' + (c.kind === 'company' ? ' style="display:none"' : '') + '>' + f('first_name', 'Prénom') + '</span><span class="cl-ind"' + (c.kind === 'company' ? ' style="display:none"' : '') + '>' + f('last_name', 'Nom') + '</span>'
    + '<span class="cl-co"' + (c.kind === 'company' ? '' : ' style="display:none"') + '>' + f('company', 'Nom de la société') + '</span>'
    + f('siren', 'SIREN ou SIRET (si elle en a un)') + f('email', 'Email (optionnel)') + f('street', 'Adresse', 'N° et rue') + f('zip', 'Code postal') + f('city', 'Ville') + f('country', 'Pays (code à 2 lettres)', 'FR') + '</div>'
    + '<div class="fin-save"><button class="btn btn-primary" onclick="finClSave(' + m.model_id + ',this)">Enregistrer</button></div></div>';
}
function finClKind(sel) { var r = sel.closest('.fin-client'), co = sel.value === 'company'; r.querySelectorAll('.cl-ind').forEach(function(x) { x.style.display = co ? 'none' : ''; }); r.querySelectorAll('.cl-co').forEach(function(x) { x.style.display = co ? '' : 'none'; }); }
function finClSave(id, btn) {
  var body = {}; document.querySelectorAll('#fin-cl-' + id + ' [data-k]').forEach(function(i) { body[i.dataset.k] = i.value.trim(); });
  btn.disabled = true;
  finApi('PUT', '/clients/' + id, body).then(function() { rvToast('Infos enregistrées', 'success'); fin.open['cl' + id] = false; finBills(document.getElementById('fin-body')); })
    .catch(function(e) { btn.disabled = false; rvToast(e.message, 'error'); });
}
function finBillCreate(id, btn) {
  btn.disabled = true; btn.textContent = 'Création…';
  finApi('POST', '/bills', { model_id: id, month: fin.billMonth }).then(function() {
    rvToast(fin.bills.qonto.finalize ? 'Facture créée et validée dans Qonto' : 'Brouillon créé dans Qonto : vérifie-le et valide-le là-bas', 'success'); finBills(document.getElementById('fin-body'));
  }).catch(function(e) { btn.disabled = false; btn.textContent = 'Créer dans Qonto'; rvToast(e.message, 'error'); });
}
function finBillPaid(id, tx, btn) {
  btn.disabled = true;
  finApi('POST', '/bills/' + id + '/paid', { tx_id: tx }).then(function() { rvToast('Facture marquée payée dans Qonto', 'success'); finBills(document.getElementById('fin-body')); })
    .catch(function(e) { btn.disabled = false; rvToast(e.message, 'error'); });
}
function finQontoSync(a) {
  a.textContent = 'Actualisation…';
  finApi('POST', '/qonto/sync').then(function() { finBills(document.getElementById('fin-body')); }).catch(function(e) { rvToast(e.message, 'error'); finBills(document.getElementById('fin-body')); });
}
function finQontoConnect() {
  return '<div class="panel fin-pad" style="max-width:640px"><div class="fin-title">Connecter Qonto</div>'
    + '<div class="fin-sub" style="line-height:1.6">Le CRM lit ton solde et les virements reçus, et crée les factures de tes modèles dans ton Qonto. Il ne peut faire aucun virement.<br>'
    + 'Dans Qonto : <strong>Paramètres › Intégrations et partenaires › Clé API</strong>. Copie l\'<strong>identifiant</strong> et la <strong>clé secrète</strong> et colle-les ici (jamais dans une discussion).</div>'
    + '<div class="fin-form"><label>Identifiant<input class="form-input" id="fin-q-login" autocomplete="off" spellcheck="false"></label><label>Clé secrète<input class="form-input" id="fin-q-secret" type="password" autocomplete="new-password" spellcheck="false"></label></div>'
    + '<div class="fin-save"><button class="btn btn-primary" onclick="finQontoSave(this)">Connecter</button></div></div>';
}
function finQontoSave(btn) {
  btn.disabled = true; btn.textContent = 'Connexion…';
  finApi('PUT', '/qonto', { login: document.getElementById('fin-q-login').value, secret: document.getElementById('fin-q-secret').value })
    .then(function() { rvToast('Qonto connecté', 'success'); finBills(document.getElementById('fin-body')); })
    .catch(function(e) { btn.disabled = false; btn.textContent = 'Connecter'; rvToast(e.message, 'error'); });
}
function finQontoSettings(q) {
  var reasons = [['S293B', 'Franchise en base (art. 293 B du CGI)'], ['S262', 'Exonération art. 262 du CGI'], ['S261', 'Exonération art. 261 du CGI'], ['S259', 'Autoliquidation, client hors de France (art. 259)'], ['S283', 'Autoliquidation (art. 283)']];
  return '<div class="panel fin-pad"><div class="fin-title">Réglages des factures</div><div class="fin-sub">Ta raison sociale, ton SIREN et ton adresse sont ceux de ton Qonto. Fais valider la TVA par ton comptable.</div><div class="fin-form">'
    + '<label>TVA<select class="form-input" id="fin-q-vat" onchange="document.getElementById(\'fin-q-why\').style.display=this.value===\'0\'?\'\':\'none\'">' + [0, 5.5, 10, 20].map(function(r) { return '<option value="' + r + '"' + (q.vat_rate === r ? ' selected' : '') + '>' + (r ? String(r).replace('.', ',') + ' %' : 'Pas de TVA') + '</option>'; }).join('') + '</select></label>'
    + '<label id="fin-q-why"' + (q.vat_rate ? ' style="display:none"' : '') + '>Mention sur la facture<select class="form-input" id="fin-q-reason">' + reasons.map(function(r) { return '<option value="' + r[0] + '"' + (q.vat_reason === r[0] ? ' selected' : '') + '>' + r[1] + '</option>'; }).join('') + '</select></label>'
    + '<label>À payer sous<select class="form-input" id="fin-q-days">' + [0, 7, 15, 30].map(function(n) { return '<option value="' + n + '"' + (q.due_days === n ? ' selected' : '') + '>' + (n ? n + ' jours' : 'À réception') + '</option>'; }).join('') + '</select></label></div>'
    + '<label class="fin-check"><input type="checkbox" id="fin-q-final"' + (q.finalize ? ' checked' : '') + '> Valider les factures tout de suite (sinon : brouillon à vérifier dans Qonto)</label>'
    + '<div class="fin-save" style="gap:10px;margin-top:12px"><button class="btn btn-ghost" onclick="finQontoOff(this)">Déconnecter Qonto</button><button class="btn btn-primary" onclick="finQontoSet(this)">Enregistrer</button></div></div>';
}
function finQontoSet(btn) {
  btn.disabled = true;
  finApi('PUT', '/qonto/settings', { vat_rate: document.getElementById('fin-q-vat').value, vat_reason: document.getElementById('fin-q-reason').value, due_days: document.getElementById('fin-q-days').value, finalize: document.getElementById('fin-q-final').checked })
    .then(function() { rvToast('Réglages enregistrés', 'success'); finBills(document.getElementById('fin-body')); }).catch(function(e) { btn.disabled = false; rvToast(e.message, 'error'); });
}
function finQontoOff(btn) {
  btn.disabled = true;
  finApi('DELETE', '/qonto').then(function() { rvToast('Qonto déconnecté', 'success'); finBills(document.getElementById('fin-body')); }).catch(function(e) { btn.disabled = false; rvToast(e.message, 'error'); });
}
