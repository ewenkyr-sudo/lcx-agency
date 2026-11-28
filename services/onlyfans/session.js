// Session OnlyFans : ce qu'il faut pour ouvrir le site comme si on était connecté.
// Accepte :
//  - l'export du favori « Session OnlyFans » {v, site:'onlyfans', cookies:'a=b; …', local:{…}, session:{…}, ua}
//  - un export de cookies au format JSON (extension type Cookie-Editor) : [{name, value, domain, …}, …]
//  - un storageState Playwright {cookies:[…], origins:[…]}
const ORIGIN = 'https://onlyfans.com';
const OF_PERIOD_NET = 0.8;   // OnlyFans garde 20 % : brut = net ÷ 0,8

function cookieObj(c) {
  const sameSite = { lax: 'Lax', strict: 'Strict', none: 'None', no_restriction: 'None', unspecified: 'Lax' }[String(c.sameSite || 'lax').toLowerCase()] || 'Lax';
  const exp = c.expires != null ? Number(c.expires) : c.expirationDate != null ? Number(c.expirationDate) : -1;
  return { name: String(c.name), value: String(c.value), domain: c.domain || '.onlyfans.com', path: c.path || '/', secure: c.secure !== false, httpOnly: !!c.httpOnly, sameSite, expires: Number.isFinite(exp) ? exp : -1 };
}

// navigateur « normal » si on n'a pas celui de la personne (sinon Playwright se présente comme HeadlessChrome)
const DEFAULT_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';

function parseOne(raw) {
  let o = raw;
  if (o == null || (typeof o === 'string' && !o.trim())) return null;
  if (typeof o === 'string') {
    try { o = JSON.parse(o.trim()); } catch (e) { throw new Error('Texte illisible : recopie-le (Cookie-Editor > Export > JSON, ou le favori « Session OnlyFans »)'); }
  }
  if (!o || typeof o !== 'object') return null;
  const part = { cookies: [], local: {}, session: {}, ua: null, browser: false };
  if (Array.isArray(o)) { // export de cookies (extension)
    part.cookies = o.filter(c => c && c.name && /onlyfans\.com$/.test(String(c.domain || '.onlyfans.com').replace(/^\./, ''))).map(cookieObj);
  } else if (o.origins) { // storageState
    part.cookies = (o.cookies || []).map(cookieObj);
    const og = o.origins.find(x => x.origin === ORIGIN) || {};
    (og.localStorage || []).forEach(kv => { part.local[kv.name] = kv.value; });
    part.browser = Object.keys(part.local).length > 0;
  } else {
    if (o.site && o.site !== 'onlyfans') throw new Error('Ce texte ne vient pas d\'OnlyFans');
    part.browser = true;
    part.local = o.local || {}; part.session = o.session || {}; part.ua = typeof o.ua === 'string' ? o.ua.slice(0, 300) : null;
    part.cookies = String(o.cookies || '').split(';').map(x => x.trim()).filter(Boolean).map(x => {
      const i = x.indexOf('=');
      return cookieObj({ name: x.slice(0, i), value: x.slice(i + 1) });
    });
    if (Array.isArray(o.cookieList)) part.cookies = part.cookies.concat(o.cookieList.map(cookieObj));
  }
  return part;
}

// input : export Cookie-Editor (cookies cachés compris) ; extra : texte du favori (jeton du navigateur + navigateur utilisé).
// Les deux peuvent être collés dans n'importe quelle case.
function normalize(input, extra) {
  const parts = [parseOne(input), parseOne(extra)].filter(Boolean);
  if (!parts.length) throw new Error('Colle l\'export Cookie-Editor');
  const byName = new Map();
  // cookies du favori d'abord, puis ceux de Cookie-Editor (plus complets) par-dessus
  parts.slice().sort((a, b) => Number(b.browser) - Number(a.browser)).forEach(p => p.cookies.forEach(c => byName.set(c.name, c)));
  const cookies = [...byName.values()];
  const local = Object.assign({}, ...parts.map(p => p.local));
  const session = Object.assign({}, ...parts.map(p => p.session));
  const ua = (parts.find(p => p.ua) || {}).ua || null;
  const names = new Set(cookies.map(c => c.name));
  if (!names.has('auth_id') || !names.has('sess')) {
    const onlyBrowser = parts.every(p => p.browser && !p.cookies.some(c => c.name === 'sess'));
    throw Object.assign(new Error(onlyBrowser
      ? 'Il manque l\'export Cookie-Editor : sur onlyfans.com (connecté), Cookie-Editor > Export > JSON, puis colle-le dans la 1re case.'
      : 'Pas de connexion OnlyFans dans cet export : fais l\'export Cookie-Editor sur onlyfans.com en étant connecté au compte de la modèle.'), { code: 'NO_SESS' });
  }
  return { cookies, local, session, ua, hasBrowser: parts.some(p => p.browser), savedAt: new Date().toISOString() };
}

function toPlaywright(sess, origin = ORIGIN) {
  return {
    storageState: { cookies: sess.cookies || [], origins: [{ origin, localStorage: Object.entries(sess.local || {}).map(([name, value]) => ({ name, value })) }] },
    initScript: `(() => { try { if (location.origin !== ${JSON.stringify(origin)}) return; const s = ${JSON.stringify(sess.session || {})}; for (const k in s) if (sessionStorage.getItem(k) === null) sessionStorage.setItem(k, s[k]); } catch (e) {} })();`,
  };
}

// Réponse « earnings/chart » : { <type>: { chartAmount:[{date, count}], chartCount:[…], total, gross } }
function parseChart(json) {
  const out = [];
  if (!json || typeof json !== 'object') return out;
  for (const [type, v] of Object.entries(json)) {
    if (!v || !Array.isArray(v.chartAmount)) continue;
    const counts = {};
    (v.chartCount || []).forEach(x => { counts[String(x.date).slice(0, 10)] = Number(x.count) || 0; });
    v.chartAmount.forEach(x => {
      const date = String(x.date).slice(0, 10);   // OnlyFans compte les journées en UTC
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
      out.push({ type, date, net_cents: Math.round((Number(x.count) || 0) * 100), sales: counts[date] || 0 });
    });
  }
  return out;
}

// liste des ventes : { list: [{ id, amount, vatAmount, net, fee, createdAt, currency, descriptionDetails:{type}, user:{id, username, name}, status }], hasMore }
function parseTransactions(json) {
  if (!json || !Array.isArray(json.list)) return [];
  const c = v => Math.round((Number(v) || 0) * 100);
  return json.list.filter(x => x && x.id && x.createdAt && x.net != null && x.amount != null).map(x => ({
    id: String(x.id), created_at: x.createdAt, currency: x.currency || null,
    amount_cents: c(x.amount), vat_cents: c(x.vatAmount), net_cents: c(x.net), fee_cents: c(x.fee),
    type: x.descriptionDetails?.type || null, status: x.status || null,
    fan_id: x.user?.id ?? null, fan_username: x.user?.username || null, fan_name: x.user?.displayName || x.user?.name || null,
  }));
}

// nombre d'abonnés : cherché dans la réponse users/me (le nom exact du champ peut changer)
function findSubscribers(json) {
  if (!json || typeof json !== 'object') return null;
  for (const k of ['subscribersCount', 'subscribers_count', 'subscribersCountActive', 'activeSubscribersCount']) {
    if (Number.isFinite(Number(json[k])) && json[k] !== null && json[k] !== '') return Number(json[k]);
  }
  return null;
}

// favori : copie cookies visibles + localStorage + sessionStorage
const BOOKMARKLET = "javascript:(()=>{if(!/(^|\\.)onlyfans\\.com$/.test(location.hostname)){alert('Ouvre onlyfans.com d\\'abord (connecté au compte de la modèle)');return}const d={v:2,site:'onlyfans',cookies:document.cookie,local:{...localStorage},session:{...sessionStorage},ua:navigator.userAgent};const t=JSON.stringify(d);navigator.clipboard.writeText(t).then(()=>alert('Infos du navigateur copiées ✅ Colle-les dans la 2e case du CRM (Stats OnlyFans > Connexion).'),()=>prompt('Copie ce texte :',t))})()";

module.exports = { DEFAULT_UA, ORIGIN, OF_PERIOD_NET, normalize, toPlaywright, parseChart, parseTransactions, findSubscribers, BOOKMARKLET };
