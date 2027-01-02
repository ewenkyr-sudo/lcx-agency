// Finances : partages par modèle, factures de chatting, frais et règlements
const pool = require('./pool');

async function initFinanceDB() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS finance_models (
      model_id INTEGER PRIMARY KEY REFERENCES models(id) ON DELETE CASCADE,
      agency_id INTEGER NOT NULL,
      manager TEXT NOT NULL DEFAULT 'me',                 -- me | shared (moi + associé) | partner (associé solo)
      partner_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      partner_pct NUMERIC(6,3),                           -- % du net, modèles communes
      model_pct JSONB NOT NULL DEFAULT '{}',              -- { reveal, telegram, mym, onlyfans } en % du net
      chatting_pct JSONB NOT NULL DEFAULT '{}',
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS finance_settings (
      agency_id INTEGER PRIMARY KEY,
      chatting_name TEXT,
      shared_payback NUMERIC(5,2) NOT NULL DEFAULT 0,     -- part du chatting des modèles communes renvoyée par l'associé, en %
      remind BOOLEAN NOT NULL DEFAULT true
    );
    CREATE TABLE IF NOT EXISTS finance_costs (
      id SERIAL PRIMARY KEY,
      agency_id INTEGER NOT NULL,
      label TEXT NOT NULL,
      monthly_cents INTEGER,
      pct NUMERIC(6,3),                                   -- % du net des modèles du compte principal
      from_month TEXT NOT NULL,
      to_month TEXT
    );
    CREATE TABLE IF NOT EXISTS finance_invoices (
      agency_id INTEGER NOT NULL,
      period_start DATE NOT NULL,                         -- le 1er ou le 15
      amount_cents INTEGER,                               -- montant de la facture reçue
      paid_at TIMESTAMPTZ,
      snapshot JSONB,                                     -- montants attendus, figés au paiement
      partners_paid JSONB NOT NULL DEFAULT '{}',          -- { userId: date }
      PRIMARY KEY (agency_id, period_start)
    );
    CREATE TABLE IF NOT EXISTS finance_settlements (
      agency_id INTEGER NOT NULL,
      month TEXT NOT NULL,
      kind TEXT NOT NULL,                                 -- model | partner
      ref INTEGER NOT NULL,
      amount_cents INTEGER NOT NULL,
      settled_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (agency_id, month, kind, ref)
    );
    ALTER TABLE finance_invoices ADD COLUMN IF NOT EXISTS pdf JSONB;                          -- montants lus dans la facture PDF
    ALTER TABLE finance_settings ADD COLUMN IF NOT EXISTS aliases JSONB NOT NULL DEFAULT '{}'; -- { nom du compte sur la facture: { model_id, platform } }
    -- Qonto : connexion (chiffrée), factures aux modèles créées dans Qonto, virements reçus
    CREATE TABLE IF NOT EXISTS finance_qonto (
      agency_id INTEGER PRIMARY KEY,
      creds TEXT,                                         -- { login, secret } chiffré
      org_name TEXT, bank_account_id TEXT, iban TEXT,
      balance_cents BIGINT, balance_at TIMESTAMPTZ,
      vat_rate NUMERIC(5,2) NOT NULL DEFAULT 0,
      vat_reason TEXT DEFAULT 'S293B',                    -- mention d'exonération Qonto quand la TVA est à 0
      due_days INTEGER NOT NULL DEFAULT 7,
      finalize BOOLEAN NOT NULL DEFAULT false,            -- false : brouillon à valider dans Qonto
      last_sync_at TIMESTAMPTZ, last_error TEXT
    );
    CREATE TABLE IF NOT EXISTS finance_clients (
      model_id INTEGER PRIMARY KEY REFERENCES models(id) ON DELETE CASCADE,
      agency_id INTEGER NOT NULL,
      kind TEXT NOT NULL DEFAULT 'individual',            -- individual | company
      first_name TEXT, last_name TEXT, company TEXT, siren TEXT, email TEXT,
      street TEXT, zip TEXT, city TEXT, country TEXT NOT NULL DEFAULT 'FR',
      qonto_client_id TEXT, updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS finance_bills (
      id SERIAL PRIMARY KEY,
      agency_id INTEGER NOT NULL,
      model_id INTEGER NOT NULL REFERENCES models(id) ON DELETE CASCADE,
      month TEXT NOT NULL,
      amount_cents INTEGER NOT NULL,
      lines JSONB NOT NULL DEFAULT '[]',
      qonto_id TEXT, number TEXT, status TEXT NOT NULL DEFAULT 'draft',   -- draft | unpaid | paid | canceled
      invoice_url TEXT, due_date DATE, paid_at DATE, tx_id TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE (agency_id, model_id, month)
    );
    CREATE TABLE IF NOT EXISTS finance_qonto_tx (
      agency_id INTEGER NOT NULL,
      id TEXT NOT NULL,
      amount_cents BIGINT NOT NULL,
      label TEXT, reference TEXT, note TEXT,
      settled_at TIMESTAMPTZ,
      PRIMARY KEY (agency_id, id)
    );
  `);
}
module.exports = { initFinanceDB };
