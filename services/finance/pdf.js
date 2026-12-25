// Lecture de la facture PDF de l'agence de chatting (version avec le détail par compte).
// On ne garde que les montants : ni le PDF, ni les coordonnées bancaires ne sont enregistrés.
const { periods } = require('./compute');

const bad = msg => Object.assign(new Error(msg), { status: 400 });
const norm = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
// « 24 844.17 », « 24844,17 », « 24,844.17 »
function amount(s) {
  let t = String(s).replace(/[\s\u00a0\u202f]/g, '');
  const d = Math.max(t.lastIndexOf('.'), t.lastIndexOf(','));
  if (d >= 0 && t.length - d - 1 <= 2) t = t.slice(0, d).replace(/[.,]/g, '') + '.' + t.slice(d + 1);
  else if (d >= 0 && t.length - d - 1 === 3) t = t.replace(/[.,]/g, '');
  return Number(t);
}
const rateNum = s => Number(String(s).replace(',', '.'));

async function textLines(buf) {
  const { getDocument, VerbosityLevel } = require('pdfjs-dist/legacy/build/pdf.js');
  let doc;
  try { doc = await getDocument({ data: new Uint8Array(buf), isEvalSupported: false, useSystemFonts: false, disableFontFace: true, verbosity: VerbosityLevel.ERRORS }).promise; }
  catch (e) { throw bad('Ce fichier n\'est pas un PDF lisible'); }
  try {
    if (doc.numPages > 20) throw bad('Ce PDF est trop long pour une facture');
    const out = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const items = (await (await doc.getPage(n)).getTextContent()).items.filter(i => i.str && i.str.trim())
        .map(i => ({ x: i.transform[4], y: i.transform[5], s: i.str }));
      items.sort((a, b) => b.y - a.y);
      const rows = [];
      for (const i of items) { const r = rows[rows.length - 1]; if (r && Math.abs(r.y - i.y) <= 3) r.items.push(i); else rows.push({ y: i.y, items: [i] }); }
      for (const r of rows) out.push(r.items.sort((a, b) => a.x - b.x).map(i => i.s.trim()).join(' ').replace(/[\s\u00a0\u202f]+/g, ' '));
    }
    return out;
  } finally { doc.destroy(); }
}

const PLAT_WORDS = { reveal: ['RV', 'REVEAL'], telegram: ['TLG', 'TG', 'TELEGRAM'], mym: ['MYM'], onlyfans: ['OF', 'ONLYFANS'] };
function platformOf(account) {
  const w = norm(account).split(' ');
  return Object.keys(PLAT_WORDS).find(p => PLAT_WORDS[p].some(x => w.includes(x))) || null;
}
// le modèle dont tous les mots du nom sont dans le nom du compte ; rien si deux modèles conviennent
function modelOf(account, models) {
  const w = norm(account).split(' ');
  const ok = models.map(m => ({ id: m.id, words: norm(m.name).split(' ').filter(Boolean) })).filter(m => m.words.length && m.words.every(x => w.includes(x)));
  const max = Math.max(0, ...ok.map(m => m.words.length)), best = ok.filter(m => m.words.length === max);
  return best.length === 1 ? best[0].id : null;
}

function parseLines(rows) {
  const text = rows.join('\n');
  const day = '(\\d{2})/(\\d{2})/(\\d{4})';
  const d = text.match(new RegExp('(?:Sales|Ventes|Dates)\\s*:\\s*' + day + '\\s*-\\s*' + day, 'i'));
  if (!d) throw bad('Je ne trouve pas la période des ventes dans ce PDF');
  const start = `${d[3]}-${d[2]}-${d[1]}`, end = `${d[6]}-${d[5]}-${d[4]}`;
  if (!periods(start.slice(0, 7)).some(p => p.start === start && p.end === end)) throw bad(`Période inattendue dans la facture : du ${d[1]}/${d[2]} au ${d[4]}/${d[5]}`);

  const list = [];
  for (const r of rows) {
    const m = r.match(/^(.+?) (\d+) ([\d ., ]+?) ?(EUR|USD|€|\$) ([\d.,]+) ?% ([\d ., ]+?) ?(EUR|USD|€|\$)$/);
    if (m && !/^TOTAL\b/i.test(m[1])) list.push({ account: m[1].trim(), sales: +m[2], base: amount(m[3]), base_currency: /EUR|€/.test(m[4]) ? 'EUR' : 'USD', pct: rateNum(m[5]), fee: amount(m[6]), currency: /EUR|€/.test(m[7]) ? 'EUR' : 'USD' });
  }
  if (!list.length) throw bad('Ce PDF ne donne que le total. Envoie la version avec le détail par compte.');
  const t = text.match(/TOTAL [ÀA] PAYER ([\d ., ]+?) ?(EUR|USD|€|\$)/i);
  if (!t) throw bad('Je ne trouve pas le total à payer dans ce PDF');
  const total = amount(t[1]), currency = /EUR|€/.test(t[2]) ? 'EUR' : 'USD';
  if (list.some(l => l.currency !== currency || !Number.isFinite(l.fee) || !Number.isFinite(l.base))) throw bad('Un montant de la facture est illisible');
  const sum = list.reduce((s, l) => s + l.fee, 0);
  if (Math.abs(sum - total) > 0.01 * list.length + 0.01) throw bad(`Le détail (${sum.toFixed(2)}) ne fait pas le total de la facture (${total.toFixed(2)})`);
  const x = text.match(/1 ?EUR ?= ?([\d.,]+) ?USD/i), rate = currency === 'EUR' ? 1 : x ? rateNum(x[1]) : null;
  if (!(rate > 0.5 && rate < 2)) throw bad('Je ne trouve pas le taux euro / dollar dans ce PDF');
  const no = text.match(/N° ?([A-Z0-9][A-Z0-9-]{3,60})/i);
  return { start, end, number: no ? no[1] : null, total_cents: Math.round(total * 100), currency, rate, amount_cents: Math.round(total / rate * 100),
    lines: list.map(l => ({ account: l.account, sales: l.sales, base: l.base, base_currency: l.base_currency, pct: l.pct, fee_cents: Math.round(l.fee * 100) })) };
}

const readInvoice = async buf => parseLines(await textLines(buf));
module.exports = { readInvoice, parseLines, platformOf, modelOf, norm };
