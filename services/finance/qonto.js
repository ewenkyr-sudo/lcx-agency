// Qonto (API Business, clé API « identifiant:clé secrète »).
// Le CRM lit le solde et les virements reçus, crée les clients et les factures aux modèles.
// Il ne fait jamais de virement.
const pool = require('../../db/pool');
const { encrypt, decrypt } = require('../autopost/session');

const BASE = process.env.QONTO_API_BASE || 'https://thirdparty.qonto.com/v2';
const fail = (status, msg) => Object.assign(new Error(msg), { status });

async function call(creds, method, path, body) {
  const r = await fetch(BASE + path, {
    method, headers: { Authorization: `${creds.login}:${creds.secret}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (r.status === 401) throw fail(400, 'Qonto refuse la clé : vérifie l\'identifiant et la clé secrète');
  if (!r.ok) {
    const e = (j.errors || [])[0] || {};
    const msg = e.detail || e.message || e.code || j.message || ('erreur ' + r.status);
    throw fail(r.status === 403 ? 403 : 400, 'Qonto : ' + msg + (e.source && e.source.pointer ? ' (' + e.source.pointer.replace('/data/attributes/', '') + ')' : ''));
  }
  return j;
}

async function load(agencyId) {
  const row = (await pool.query('SELECT * FROM finance_qonto WHERE agency_id = $1', [agencyId])).rows[0] || null;
  if (!row || !row.creds) return { row, creds: null };
  try { return { row, creds: decrypt(row.creds) }; } catch (e) { return { row, creds: null }; }
}
async function need(agencyId) {
  const q = await load(agencyId);
  if (!q.creds) throw fail(400, 'Connecte d\'abord ton compte Qonto');
  return q;
}

// vérifie la clé, choisit le compte principal et enregistre le tout (chiffré)
async function connect(agencyId, login, secret) {
  login = String(login || '').trim(); secret = String(secret || '').trim();
  if (!login || !secret) throw fail(400, 'Colle l\'identifiant et la clé secrète');
  const creds = { login, secret };
  const org = (await call(creds, 'GET', '/organization')).organization || {};
  const acc = pickAccount(org.bank_accounts || []);
  if (!acc) throw fail(400, 'Aucun compte trouvé sur ce Qonto');
  await pool.query(`INSERT INTO finance_qonto (agency_id, creds, org_name, bank_account_id, iban, balance_cents, balance_at, last_error)
    VALUES ($1,$2,$3,$4,$5,$6,NOW(),NULL) ON CONFLICT (agency_id) DO UPDATE SET creds=$2, org_name=$3, bank_account_id=$4, iban=$5, balance_cents=$6, balance_at=NOW(), last_error=NULL`,
  [agencyId, encrypt(creds), org.legal_name || org.name || org.slug || login, acc.id, acc.iban, cents(acc, 'balance')]);
}
const pickAccount = list => list.find(a => a.main) || list.find(a => a.status === 'active') || list[0];
const cents = (o, k) => (o[k + '_cents'] != null ? Number(o[k + '_cents']) : Math.round(Number(o[k] || 0) * 100));

// solde + virements reçus (60 derniers jours) + état des factures créées par le CRM
async function sync(agencyId) {
  const { row, creds } = await need(agencyId);
  try {
    const org = (await call(creds, 'GET', '/organization')).organization || {};
    const acc = (org.bank_accounts || []).find(a => a.id === row.bank_account_id) || pickAccount(org.bank_accounts || []);
    const from = new Date(Date.now() - 60 * 864e5).toISOString();
    for (let page = 1; page <= 10; page++) {
      const j = await call(creds, 'GET', `/transactions?bank_account_id=${encodeURIComponent(acc.id)}&side=credit&status[]=completed&settled_at_from=${encodeURIComponent(from)}&per_page=100&current_page=${page}`);
      for (const t of j.transactions || []) await pool.query(
        `INSERT INTO finance_qonto_tx (agency_id, id, amount_cents, label, reference, note, settled_at) VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (agency_id, id) DO UPDATE SET amount_cents=$3, label=$4, reference=$5, note=$6, settled_at=$7`,
        [agencyId, t.id || t.transaction_id, cents(t, 'amount'), t.label || null, t.reference || null, t.note || null, t.settled_at || t.emitted_at || null]);
      if (!j.meta || !j.meta.next_page) break;
    }
    const bills = (await pool.query(`SELECT id, qonto_id FROM finance_bills WHERE agency_id = $1 AND qonto_id IS NOT NULL AND status IN ('draft','unpaid')`, [agencyId])).rows;
    for (const b of bills) {
      try { await saveInvoice(b.id, (await call(creds, 'GET', '/client_invoices/' + b.qonto_id)).client_invoice); }
      catch (e) { if (e.status === 400 && /not.?found/i.test(e.message)) await pool.query(`UPDATE finance_bills SET status = 'canceled' WHERE id = $1`, [b.id]); }
    }
    await pool.query('UPDATE finance_qonto SET balance_cents=$2, balance_at=NOW(), bank_account_id=$3, iban=$4, last_sync_at=NOW(), last_error=NULL WHERE agency_id=$1', [agencyId, cents(acc, 'balance'), acc.id, acc.iban]);
  } catch (e) {
    await pool.query('UPDATE finance_qonto SET last_error=$2 WHERE agency_id=$1', [agencyId, e.message]);
    throw e;
  }
}

async function saveInvoice(billId, inv) {
  if (!inv) return;
  await pool.query(`UPDATE finance_bills SET status=$2, number=COALESCE($3, number), invoice_url=COALESCE($4, invoice_url), due_date=COALESCE($5::date, due_date),
    paid_at=CASE WHEN $2 = 'paid' THEN COALESCE(paid_at, $6::date, CURRENT_DATE) ELSE NULL END WHERE id=$1`,
  [billId, inv.status || 'draft', inv.number || null, inv.invoice_url || null, inv.due_date || null, inv.paid_at ? String(inv.paid_at).slice(0, 10) : null]);
}

// client Qonto de la modèle : créé la première fois, mis à jour ensuite
async function ensureClient(creds, c) {
  const body = {
    kind: c.kind === 'company' ? 'company' : 'individual', currency: 'EUR', locale: 'fr',
    ...(c.kind === 'company' ? { name: c.company } : { first_name: c.first_name, last_name: c.last_name }),
    ...(c.email ? { email: c.email } : {}),
    ...(c.siren ? { tax_identification_number: c.siren } : {}),
    billing_address: { street_address: c.street, zip_code: c.zip, city: c.city, country_code: c.country || 'FR' },
  };
  if (c.qonto_client_id) {
    try { await call(creds, 'PATCH', '/clients/' + c.qonto_client_id, body); return c.qonto_client_id; } catch (e) { if (e.status !== 400 || !/not.?found/i.test(e.message)) throw e; }
  }
  const id = ((await call(creds, 'POST', '/clients', body)).client || {}).id;
  if (!id) throw fail(502, 'Qonto n\'a pas créé le client');
  await pool.query('UPDATE finance_clients SET qonto_client_id = $2 WHERE model_id = $1', [c.model_id, id]);
  return id;
}

const addDays = (d, n) => new Date(Date.parse(d + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const euros = c => (c / 100).toFixed(2);

// crée la facture dans Qonto (brouillon, ou validée si demandé)
async function createInvoice(agencyId, bill, client, today) {
  const { row, creds } = await need(agencyId);
  const clientId = await ensureClient(creds, client);
  const rate = Number(row.vat_rate) || 0;
  const [y, m] = bill.month.split('-');
  const end = new Date(Date.UTC(+y, +m, 0)).toISOString().slice(0, 10);
  const body = {
    client_id: clientId, issue_date: today, due_date: addDays(today, Number(row.due_days) || 7), currency: 'EUR',
    status: row.finalize ? 'unpaid' : 'draft', payment_methods: { iban: row.iban },
    performance_start_date: bill.month + '-01', performance_end_date: end,
    items: bill.lines.map(l => ({
      title: l.title.slice(0, 40), description: l.description, quantity: '1',
      unit_price: { value: euros(rate ? Math.round(l.cents / (1 + rate / 100)) : l.cents), currency: 'EUR' },
      vat_rate: String(rate / 100),
      ...(rate ? {} : row.vat_reason ? { vat_exemption_reason: row.vat_reason } : {}),
    })),
  };
  const inv = (await call(creds, 'POST', '/client_invoices', body)).client_invoice || {};
  await pool.query('UPDATE finance_bills SET qonto_id = $2 WHERE id = $1', [bill.id, inv.id]);
  await saveInvoice(bill.id, inv);
}

async function markPaid(agencyId, qontoId, day) {
  const { creds } = await need(agencyId);
  return (await call(creds, 'POST', `/client_invoices/${qontoId}/mark_as_paid`, day ? { paid_at: day } : {})).client_invoice;
}

module.exports = { connect, sync, load, createInvoice, markPaid, saveInvoice };
