// Bibliothèque de contenu (remplace le Google Drive) : dossiers + fichiers par modèle
const pool = require('./pool');

async function initContentDB() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS content_folders (
      id SERIAL PRIMARY KEY,
      agency_id INTEGER NOT NULL,
      model_id INTEGER NOT NULL REFERENCES models(id) ON DELETE CASCADE,
      parent_id INTEGER REFERENCES content_folders(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      private BOOLEAN NOT NULL DEFAULT false,          -- visible seulement des admins et de la modèle
      position INTEGER NOT NULL DEFAULT 0,
      created_by INTEGER,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    ALTER TABLE content_folders ADD COLUMN IF NOT EXISTS color TEXT;
    CREATE INDEX IF NOT EXISTS content_folders_model ON content_folders (model_id, parent_id);
    CREATE TABLE IF NOT EXISTS content_files (
      id SERIAL PRIMARY KEY,
      agency_id INTEGER NOT NULL,
      model_id INTEGER NOT NULL REFERENCES models(id) ON DELETE CASCADE,
      folder_id INTEGER REFERENCES content_folders(id) ON DELETE CASCADE,
      key TEXT NOT NULL,
      filename TEXT NOT NULL,
      mime TEXT,
      size BIGINT,
      note TEXT,
      uploaded_by INTEGER,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    ALTER TABLE content_files ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;
    ALTER TABLE content_files ADD COLUMN IF NOT EXISTS updated_by INTEGER;
    CREATE INDEX IF NOT EXISTS content_files_folder ON content_files (folder_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS content_files_model ON content_files (model_id);
    -- comptes « modèle » du CRM reliés à leur fiche modèle
    CREATE TABLE IF NOT EXISTS content_model_users (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      model_id INTEGER NOT NULL REFERENCES models(id) ON DELETE CASCADE,
      PRIMARY KEY (user_id, model_id)
    );
  `);
}

module.exports = { initContentDB };
