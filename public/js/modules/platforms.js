// DASHBOARD — CA de toutes les plateformes (Reveal, OnlyFans, Telegram, MyM)
// Choix de la mesure (TTC / brut / net) et de la période. Réutilise rvEsc, rvEur, rvNum, rvStat (reveal.js).

var PLAT = {
  reveal: { label: 'Reveal', color: '#1449E6', section: 'reveal' },
  onlyfans: { label: 'OnlyFans', color: '#0EA5E9', section: 'onlyfans' },
  telegram: { label: 'Telegram', color: '#0D9488', section: 'telegram' },
  mym: { label: 'MyM', color: '#EA580C', section: 'mym' },
};
var PLAT_MEAS = {
  ttc: { label: 'TTC', long: 'CA TTC', help: 'Ce que les fans ont payé, TVA comprise' },
  ht: { label: 'Brut', long: 'CA brut', help: 'Hors TVA, avant la commission des plateformes' },
  net: { label: 'Net', long: 'CA net', help: 'Ce qui revient à l\'agence et aux modèles, après la commission des plateformes' },
};
var PLAT_PRESETS = [['today', 'Aujourd\'hui'], ['yesterday', 'Hier'], ['7d', '7 jours'], ['30d', '30 jours'], ['month', 'Ce mois'], ['lastmonth', 'Mois dernier'], ['year', 'Cette année']];
var plat = (function() { try { return JSON.parse(localStorage.getItem('platDash') || '') || {}; } catch (e) { return {}; } })();
plat.mode = PLAT_MEAS[plat.mode] ? plat.mode : 'ttc';
plat.preset = plat.preset || 'month';
plat.cmpView = plat.cmpView === 'daily' ? 'daily' : 'cumul';

function platGo(section) {
  var n = document.querySelector('.nav-item[data-section="' + section + '"]');
  if (n) n.click();
}
function platSave() { try { localStorage.setItem('platDash', JSON.stringify({ mode: plat.mode, preset: plat.preset, from: plat.from, to: plat.to, cmpView: plat.cmpView })); } catch (e) {} }
function platYmd(d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
function platRange(preset) {
  var t = new Date(), d = function(off) { var x = new Date(t); x.setDate(x.getDate() + off); return platYmd(x); };
  switch (preset) {
    case 'today': return [d(0), d(0)];
    case 'yesterday': return [d(-1), d(-1)];
    case '7d': return [d(-6), d(0)];
    case '30d': return [d(-29), d(0)];
    case 'lastmonth': { var a = new Date(t.getFullYear(), t.getMonth() - 1, 1), b = new Date(t.getFullYear(), t.getMonth(), 0); return [platYmd(a), platYmd(b)]; }
    case 'year': return [t.getFullYear() + '-01-01', d(0)];
    case 'custom': return [plat.from || d(-29), plat.to || d(0)];
    default: return [d(0).slice(0, 8) + '01', d(0)];
  }
}
function platSetMode(m) { plat.mode = m; platSave(); platRender(); }
function platSetPreset(p) { plat.preset = p; platSave(); platDashWidget(); }
function platSetDates() {
  var f = document.getElementById('plat-from').value, t = document.getElementById('plat-to').value;
  if (!f || !t) return;
  plat.preset = 'custom'; plat.from = f; plat.to = t; platSave(); platDashWidget();
}
function platPeriodLabel(o) {
  var f = function(x, y) { return new Date(x + 'T12:00:00').toLocaleDateString('fr-FR', y ? { day: 'numeric', month: 'short', year: 'numeric' } : { day: 'numeric', month: 'short' }); };
  var p = PLAT_PRESETS.find(function(x) { return x[0] === plat.preset; });
  if (o.from === o.to) return (p && plat.preset !== 'custom' ? p[1] + ' · ' : '') + f(o.from, true);
  return (p && plat.preset !== 'custom' ? p[1] + ' · ' : '') + f(o.from, o.from.slice(0, 4) !== o.to.slice(0, 4)) + ' → ' + f(o.to, true);
}

function platDashWidget() {
  var box = document.getElementById('dashboard-platforms');
  if (!box) return;
  platCmpLoad();
  var r = platRange(plat.preset);
  if (box.dataset.loaded) box.style.opacity = '.55';
  fetch('/api/platforms/summary?from=' + r[0] + '&to=' + r[1], { credentials: 'include' }).then(function(x) { return x.ok ? x.json() : null; }).then(function(o) {
    box.style.opacity = '';
    if (!o) { box.innerHTML = ''; return; }
    plat.data = o; box.dataset.loaded = '1';
    platRender();
  }).catch(function() { box.style.opacity = ''; });
}

function platRender() {
  var box = document.getElementById('dashboard-platforms'), o = plat.data;
  if (!box || !o) return;
  var keys = Object.keys(PLAT).filter(function(k) { return o.platforms[k] && (o.platforms[k].connected || o.platforms[k].period.ttc > 0); });
  if (!keys.length) { box.innerHTML = ''; return; }
  var M = plat.mode, ML = PLAT_MEAS[M], p = o.platforms, t = o.total;
  var est = function(k) { return k === 'mym' && M !== 'net' ? '≈ ' : ''; };
  var split = function(field) {
    return keys.map(function(k) { return '<span style="white-space:nowrap"><span style="display:inline-block;width:7px;height:7px;border-radius:50%;background:' + PLAT[k].color + ';margin-right:4px"></span>' + PLAT[k].label + ' ' + est(k) + rvEur(p[k][field][M]) + '</span>'; }).join(' · ');
  };
  var subsSub = ['reveal', 'onlyfans', 'mym'].filter(function(k) { return p[k] && p[k].connected; }).map(function(k) { return PLAT[k].label + ' ' + rvNum(p[k].subs_period); }).join(' · ')
    + (p.telegram && p.telegram.connected ? ' · ' + rvNum(p.telegram.contacts_period) + ' nouveaux contacts Telegram' : '');
  var cell = function(v, k) { return '<td style="white-space:nowrap">' + (v ? est(k) + rvEur(v) : '<span style="color:var(--text-tertiary)">–</span>') + '</td>'; };
  var period = platPeriodLabel(o), single = o.from === o.to;
  var others = ['ttc', 'ht', 'net'].filter(function(x) { return x !== M; }).map(function(x) { return PLAT_MEAS[x].label + ' ' + rvEur(t.period[x]); }).join(' · ');

  box.innerHTML = '<div style="margin-bottom:20px">'
    + '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;gap:8px;flex-wrap:wrap">'
    + '<div style="font-weight:700;font-size:15px">Toutes les plateformes <span style="font-weight:400;font-size:12px;color:var(--text-tertiary)">' + ML.long + '</span></div>'
    + '<div class="plat-seg" title="' + rvEsc(ML.help) + '">' + Object.keys(PLAT_MEAS).map(function(k) { return '<button class="' + (k === M ? 'on' : '') + '" onclick="platSetMode(\'' + k + '\')" title="' + rvEsc(PLAT_MEAS[k].help) + '">' + PLAT_MEAS[k].label + '</button>'; }).join('') + '</div></div>'
    + '<div class="plat-periods">' + PLAT_PRESETS.map(function(x) { return '<button class="filter-chip' + (plat.preset === x[0] ? ' active' : '') + '" onclick="platSetPreset(\'' + x[0] + '\')">' + x[1] + '</button>'; }).join('')
    + '<span class="plat-dates' + (plat.preset === 'custom' ? ' on' : '') + '"><input type="date" id="plat-from" value="' + o.from + '" max="' + o.today + '" onchange="platSetDates()"><span>→</span><input type="date" id="plat-to" value="' + o.to + '" max="' + o.today + '" onchange="platSetDates()"></span></div>'
    + '<div class="stats-grid" style="grid-template-columns:repeat(auto-fit,minmax(200px,1fr))">'
    + rvStat(ML.long + ' · ' + rvEsc(period), rvEur(t.period[M]), split('period') + '<div style="margin-top:3px">' + others + '</div>', 'var(--accent-green)')
    + rvStat(ML.long + ' aujourd\'hui', rvEur(t.today[M]), split('today'))
    + rvStat(ML.long + ' hier', rvEur(t.yesterday[M]), 'Journée entière · ' + split('yesterday'))
    + rvStat('Nouveaux abonnés · ' + rvEsc(period), rvNum(t.subs_period), subsSub || null)
    + '</div>'
    + '<div class="panel" style="padding:18px 18px 10px;margin-top:14px">'
    + '<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;flex-wrap:wrap">'
    + '<div><div style="font-weight:700;font-size:15px" id="plat-cmp-title">Volume d\'affaires</div><div style="font-size:12px;color:var(--text-tertiary);margin-top:2px" id="plat-cmp-sub"></div></div>'
    + '<div class="plat-seg soft">' + [['cumul', 'Cumulé'], ['daily', 'Par jour']].map(function(x) { return '<button data-cmp="' + x[0] + '" class="' + (plat.cmpView === x[0] ? 'on' : '') + '" onclick="platSetCmpView(\'' + x[0] + '\')">' + x[1] + '</button>'; }).join('') + '</div></div>'
    + '<div id="plat-cmp-legend" style="display:flex;gap:18px;flex-wrap:wrap;font-size:12px;color:var(--text-secondary);margin:12px 0 2px"></div>'
    + '<div style="position:relative;height:300px"><canvas id="plat-cmp-chart"></canvas></div></div>'
    + '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,340px),1fr));gap:14px;margin-top:14px;align-items:start" class="plat-grid">'
    + '<div class="panel" style="padding:16px"><div style="font-weight:600">' + ML.long + (single ? '' : ' par ' + platStep(o).name) + '</div><div style="font-size:12px;color:var(--text-tertiary);margin:2px 0 8px">' + rvEsc(period) + ' · par plateforme</div><div style="position:relative;height:220px"><canvas id="plat-daily-chart"></canvas></div></div>'
    + '<div class="panel" style="padding:0;overflow:auto"><div style="font-weight:600;padding:16px 16px 6px">Modèles <span style="font-weight:400;font-size:12px;color:var(--text-tertiary)">' + rvEsc(period) + '</span></div><table class="table" style="width:100%"><thead><tr><th style="text-align:left">Modèle</th>'
    + keys.map(function(k) { return '<th>' + PLAT[k].label + '</th>'; }).join('') + '<th>Total ' + ML.label + '</th></tr></thead><tbody>'
    + (o.models.length ? o.models.slice().sort(function(a, b) { return b.total[M] - a.total[M]; }).slice(0, 10).map(function(m) {
      return '<tr><td style="text-align:left"><div style="display:flex;align-items:center;gap:6px"><span style="width:8px;height:8px;border-radius:50%;flex-shrink:0;background:' + modelColor(m.model_id, m.name) + '"></span>' + rvEsc(m.name) + '</div></td>'
        + keys.map(function(k) { return cell(m[k] ? m[k][M] : 0, k); }).join('') + '<td style="font-weight:700;white-space:nowrap">' + rvEur(m.total[M]) + '</td></tr>';
    }).join('') : '<tr><td colspan="' + (keys.length + 2) + '" style="text-align:center;color:var(--text-tertiary);padding:16px">Rien sur cette période</td></tr>')
    + '</tbody></table></div></div>'
    + '<div style="font-size:11px;color:var(--text-tertiary);margin-top:8px">' + rvEsc(ML.help) + '.'
    + (keys.indexOf('onlyfans') >= 0 ? ' OnlyFans converti du dollar au taux du jour (1 $ = ' + String(o.usd_eur).replace('.', ',') + ' €).' : '')
    + (keys.indexOf('telegram') >= 0 && M !== 'net' ? ' Telegram : pas de TVA dans les données, TTC = brut.' : '')
    + (keys.indexOf('mym') >= 0 && M !== 'net' ? ' ≈ ' + rvEsc(o.mym_note) : '') + '</div>'
    + '</div>';
  platChart(o, keys);
  platCmpRender();
}

// ===== Volume d'affaires : mois en cours vs mois dernier (cumulé ou par jour) + projection fin de mois =====
// indépendant de la période choisie : toujours du 1er du mois dernier à aujourd'hui
function platCmpLoad() {
  if (plat.cmp && Date.now() - plat.cmpAt < 5 * 60000) return;
  var t = typeof parisDay === 'function' ? parisDay(0) : platYmd(new Date());
  var pm = new Date(Date.UTC(+t.slice(0, 4), +t.slice(5, 7) - 2, 1)).toISOString().slice(0, 10);
  fetch('/api/platforms/summary?from=' + pm + '&to=' + t, { credentials: 'include' }).then(function(x) { return x.ok ? x.json() : null; }).then(function(o) {
    if (!o) return;
    plat.cmp = o; plat.cmpAt = Date.now();
    platCmpRender();
  }).catch(function() {});
}
function platSetCmpView(v) {
  plat.cmpView = v; platSave();
  document.querySelectorAll('#dashboard-platforms [data-cmp]').forEach(function(b) { b.classList.toggle('on', b.dataset.cmp === v); });
  platCmpRender();
}
function platCmpRender() {
  var cv = document.getElementById('plat-cmp-chart'), o = plat.cmp;
  if (!cv || !o) return;
  var M = plat.mode, sum = {};
  (o.daily || []).forEach(function(r) { sum[r.d] = (sum[r.d] || 0) + Number(r[M] || 0) / 100; });
  var rows = Object.keys(sum).map(function(d) { return { d: d, v: sum[d] }; });
  var color = '#E5484D';
  var r = cumulCompareChart(cv, rows, o.today, { view: plat.cmpView, color: color });
  if (!r) return;
  var cap = function(x) { return x.charAt(0).toUpperCase() + x.slice(1); };
  var cumul = plat.cmpView !== 'daily';
  document.getElementById('plat-cmp-title').textContent = 'Volume d\'affaires ' + (cumul ? 'cumulé' : 'par jour');
  var diff = r.prevSame ? (r.cur - r.prevSame) / r.prevSame * 100 : null;
  var dTxt = diff == null ? '' : ' · <span style="color:' + (diff >= 0 ? 'var(--accent-green)' : 'var(--accent-red)') + ';font-weight:600">' + (diff >= 0 ? '+' : '') + diff.toLocaleString('fr-FR', { maximumFractionDigits: 0 }) + ' %</span> vs ' + r.prevName + ' au même jour';
  document.getElementById('plat-cmp-sub').innerHTML = cap(r.curName) + ' vs ' + r.prevName + ' · ' + PLAT_MEAS[M].label + dTxt;
  var item = function(style, txt) { return '<span style="display:inline-flex;align-items:center;gap:7px"><span style="width:16px;height:0;border-top:' + style + '"></span>' + txt + '</span>'; };
  document.getElementById('plat-cmp-legend').innerHTML = item('2.5px solid ' + color, r.curName) + (cumul ? item('2px dashed ' + color, 'projection') : '') + item('2px solid #8A8A93', r.prevName);
}

// pas du graphique : jour (≤ 62 j), semaine (≤ 190 j), sinon mois
function platStep(o) { return o.days <= 62 ? { k: 'day', name: 'jour' } : o.days <= 190 ? { k: 'week', name: 'semaine' } : { k: 'month', name: 'mois' }; }
function platChart(o, keys) {
  var cv = document.getElementById('plat-daily-chart');
  if (!cv || typeof Chart === 'undefined') return;
  var old = Chart.getChart(cv); if (old) old.destroy();
  var M = plat.mode, step = platStep(o).k;
  var bucket = function(d) {
    if (step === 'day') return d;
    if (step === 'month') return d.slice(0, 7);
    var x = new Date(d + 'T12:00:00'), wd = (x.getDay() + 6) % 7; x.setDate(x.getDate() - wd); return platYmd(x);
  };
  var labels = [], seen = {}, cur = new Date(o.from + 'T12:00:00'), end = new Date(o.to + 'T12:00:00');
  while (cur <= end) { var b = bucket(platYmd(cur)); if (!seen[b]) { seen[b] = labels.length; labels.push(b); } cur.setDate(cur.getDate() + 1); }
  var fmtL = function(b) {
    if (step === 'month') return new Date(b + '-15T12:00:00').toLocaleDateString('fr-FR', { month: 'short', year: '2-digit' });
    var x = new Date(b + 'T12:00:00');
    return x.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' });
  };
  var sets = keys.map(function(k) {
    var data = labels.map(function() { return 0; });
    o.daily.forEach(function(r) { if (r.platform === k && seen[bucket(r.d)] != null) data[seen[bucket(r.d)]] += Number(r[M]) / 100; });
    return { label: PLAT[k].label, data: data, backgroundColor: PLAT[k].color, hoverBackgroundColor: PLAT[k].color, keepColor: true, borderRadius: 3, borderSkipped: false, maxBarThickness: 18, stack: 's' };
  }).filter(function(s) { return s.data.some(function(v) { return v > 0; }); });
  var eur = function(v) { return (Number(v) || 0).toLocaleString('fr-FR', { maximumFractionDigits: Math.abs(v) < 100 ? 2 : 0 }) + ' €'; };
  new Chart(cv, {
    type: 'bar',
    data: { labels: labels.map(fmtL), datasets: sets },
    options: {
      noPeak: true, responsive: true, maintainAspectRatio: false,
      plugins: { legend: { display: sets.length > 1, position: 'bottom', labels: { boxWidth: 8, boxHeight: 8, usePointStyle: true } }, tooltip: {
        filter: function(it) { return it.parsed.y > 0; }, itemSort: function(a, b) { return b.parsed.y - a.parsed.y; },
        callbacks: {
          title: function(items) { if (!items.length) return ''; var b = labels[items[0].dataIndex]; return step === 'week' ? 'Semaine du ' + fmtL(b) : step === 'month' ? fmtL(b) : new Date(b + 'T12:00:00').toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' }); },
          label: function(c) { return ' ' + c.dataset.label + ' : ' + eur(c.parsed.y); },
          footer: function(items) { var s = items.reduce(function(a, x) { return a + (x.parsed.y || 0); }, 0); return items.length > 1 ? 'Total : ' + eur(s) : ''; }
        } } },
      scales: { x: { stacked: true, ticks: { maxTicksLimit: 12, autoSkip: true } }, y: { stacked: true, ticks: { callback: function(v) { return (typeof chartShortNumber === 'function' ? chartShortNumber(v) : v) + ' €'; } } } }
    }
  });
}
