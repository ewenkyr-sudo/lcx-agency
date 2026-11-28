// Comptes TikTok de l'agence (lives) : suivi des bans + accès chiffrés
const pool = require('./pool');

async function initTiktokDB() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS tiktok_accounts (
      id SERIAL PRIMARY KEY,
      agency_id INTEGER NOT NULL,
      username TEXT NOT NULL,
      model_id INTEGER REFERENCES models(id) ON DELETE SET NULL,
      status TEXT NOT NULL DEFAULT 'active',             -- active | temp_ban | perm_ban | inactive
      ban_until TIMESTAMPTZ,                              -- fin du ban temporaire
      email TEXT,
      email_provider TEXT,                                -- gmail | outlook | other
      phone TEXT,
      secrets_enc TEXT,                                   -- {password, email_password, email_code} chiffré
      notes TEXT,
      created_by INTEGER,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS tiktok_accounts_agency ON tiktok_accounts (agency_id);
    CREATE TABLE IF NOT EXISTS tiktok_bans (
      id SERIAL PRIMARY KEY,
      account_id INTEGER NOT NULL REFERENCES tiktok_accounts(id) ON DELETE CASCADE,
      type TEXT NOT NULL,                                 -- temp | perm
      started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      ends_at TIMESTAMPTZ,                                -- prévu (temp)
      lifted_at TIMESTAMPTZ,                              -- levé (fin du ban ou débannissement)
      reason TEXT,
      created_by INTEGER
    );
    CREATE INDEX IF NOT EXISTS tiktok_bans_account ON tiktok_bans (account_id, started_at DESC);
  `);
}

module.exports = { initTiktokDB };
