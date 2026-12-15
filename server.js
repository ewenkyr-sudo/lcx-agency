const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cookieParser = require('cookie-parser');
const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');

// Express 4 ne rattrape pas les erreurs des routes async : une requête qui plante
// (ex. date invalide envoyée à Postgres) faisait tomber tout le serveur (502).
// On fait passer ces erreurs au gestionnaire d'erreurs en bas du fichier.
(function patchAsyncErrors() {
  const Layer = require('express/lib/router/layer');
  const orig = Layer.prototype.handle_request;
  Layer.prototype.handle_request = function (req, res, next) {
    const fn = this.handle;
    if (fn.length > 3) return orig.call(this, req, res, next);
    try {
      const r = fn(req, res, next);
      if (r && typeof r.catch === 'function') r.catch(next);
    } catch (e) { next(e); }
  };
})();
process.on('unhandledRejection', e => console.error('[unhandledRejection]', e));

const app = express();
const PORT = process.env.PORT || 3000;
if (!process.env.JWT_SECRET) {
  console.error('FATAL: JWT_SECRET environment variable is not set. Server cannot start.');
  process.exit(1);
}
const JWT_SECRET = process.env.JWT_SECRET;

// Journée de travail commence à 9h (pour les stats "aujourd'hui")
const DAY_START_HOUR = 9;
// Expression SQL pour le début de la journée de travail courante
const SQL_TODAY_START = `(CASE WHEN CURRENT_TIME < '09:00' THEN CURRENT_TIMESTAMP::date - INTERVAL '1 day' ELSE CURRENT_TIMESTAMP::date END + INTERVAL '${DAY_START_HOUR} hours')`;

// ============ RESEND EMAIL ============

const { sendEmail, isValidEmail, APP_URL, EMAIL_FROM } = require('./services/email');

// ============ MIDDLEWARE ============
app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false
}));
// Wysper (Telegram) : événements signés, corps brut nécessaire pour vérifier la signature
app.post('/api/wysper/webhook/:token', express.raw({ type: '*/*', limit: '1mb' }), async (req, res) => {
  try {
    const code = await require('./services/wysper/sync').handleWebhook(req.params.token, req.headers, Buffer.isBuffer(req.body) ? req.body : Buffer.from(''));
    res.status(code).json(code === 200 ? { ok: true } : { error: code === 401 ? 'Signature invalide' : 'Refusé' });
  } catch (e) {
    console.error('[WYSPER] webhook :', e.message);
    res.status(500).json({ error: 'Erreur' });
  }
});

// Stripe webhook needs raw body — must be before express.json
app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  console.log('[STRIPE WEBHOOK] Requête reçue');
  console.log('[STRIPE WEBHOOK] Content-Type:', req.headers['content-type']);
  console.log('[STRIPE WEBHOOK] Body size:', req.body?.length || 0, 'bytes');

  const sig = req.headers['stripe-signature'];
  const endpointSecret = process.env.STRIPE_WEBHOOK_SECRET;
  let event;

  console.log('[STRIPE WEBHOOK] Signature présente:', !!sig);
  console.log('[STRIPE WEBHOOK] Endpoint secret configuré:', !!endpointSecret);

  if (endpointSecret && sig) {
    try {
      const elements = sig.split(',');
      const timestampEl = elements.find(e => e.startsWith('t='));
      const signatureEl = elements.find(e => e.startsWith('v1='));
      if (!timestampEl || !signatureEl) {
        console.error('[STRIPE WEBHOOK] Signature mal formée:', sig);
        return res.status(400).send('Malformed signature');
      }
      const timestamp = timestampEl.slice(2);
      const signature = signatureEl.slice(3);
      const signedPayload = timestamp + '.' + req.body.toString();
      const expected = crypto.createHmac('sha256', endpointSecret).update(signedPayload).digest('hex');
      if (signature !== expected) {
        console.error('[STRIPE WEBHOOK] Signature INVALIDE — rejet de la requête');
        return res.status(400).send('Invalid signature');
      }
      console.log('[STRIPE WEBHOOK] Signature vérifiée OK');
      event = JSON.parse(req.body);
    } catch (sigErr) {
      console.error('[STRIPE WEBHOOK] Erreur vérification signature:', sigErr.message);
      return res.status(400).send('Signature verification failed');
    }
  } else {
    console.log('[STRIPE WEBHOOK] Pas de secret configuré — acceptation sans vérification');
    try {
      event = JSON.parse(req.body);
    } catch (parseErr) {
      console.error('[STRIPE WEBHOOK] Erreur parsing JSON body:', parseErr.message);
      return res.status(400).send('Invalid JSON');
    }
  }

  console.log('[STRIPE WEBHOOK] Event type:', event.type);
  console.log('[STRIPE WEBHOOK] Event ID:', event.id);

  // --- Helper: génère token + envoie emails bienvenue + confirmation ---
  async function handleNewPayment(source, email, planName, amount, stripeCustomerId, stripeSubscriptionId) {
    console.log(`[STRIPE WEBHOOK] ${source}:`);
    console.log('  Email:', email);
    console.log('  Plan:', planName);
    console.log('  Montant:', amount, '€');
    console.log('  Customer ID:', stripeCustomerId);
    console.log('  Subscription ID:', stripeSubscriptionId);

    if (!email) { console.log(`[STRIPE WEBHOOK] ERREUR: pas d'email dans ${source} — abandon`); return; }

    // Anti-doublon: skip seulement si un token a été créé il y a moins de 5 min (checkout+invoice quasi simultanés)
    const existing = await pool.query('SELECT id, created_at FROM invitation_tokens WHERE email = $1 AND used_at IS NULL AND expires_at > NOW() ORDER BY created_at DESC LIMIT 1', [email]);
    if (existing.rows.length > 0) {
      const ageMinutes = (Date.now() - new Date(existing.rows[0].created_at).getTime()) / 60000;
      if (ageMinutes < 5) {
        console.log(`[STRIPE WEBHOOK] Token actif créé il y a ${ageMinutes.toFixed(1)} min pour ${email} — skip (doublon récent)`);
        return;
      }
      console.log(`[STRIPE WEBHOOK] Token existant pour ${email} mais créé il y a ${ageMinutes.toFixed(0)} min — on en crée un nouveau`);
    }

    // Generate invitation token
    const token = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + 48 * 60 * 60 * 1000); // 48h
    console.log('[STRIPE WEBHOOK] Token invitation généré:', token, '| Expire:', expiresAt.toISOString());

    await pool.query(
      'INSERT INTO invitation_tokens (token, email, role, plan, stripe_customer_id, stripe_subscription_id, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [token, email, 'super_admin', planName, stripeCustomerId, stripeSubscriptionId, expiresAt]
    );
    console.log('[STRIPE WEBHOOK] Token inséré en DB OK');

    // Send welcome email
    const inviteUrl = `${APP_URL}/invite.html?token=${token}`;
    console.log('[STRIPE WEBHOOK] Envoi email bienvenue vers', email, '| URL:', inviteUrl);
    await sendEmail(email, 'Bienvenue sur Fuzion Pilot — Activez votre compte', `
      <div style="background:#09090b;color:#f0f0f5;font-family:'Inter',Arial,sans-serif;padding:0;margin:0;">
        <div style="max-width:560px;margin:0 auto;padding:40px 24px;">
          <div style="text-align:center;margin-bottom:32px;">
            <div style="display:inline-block;width:56px;height:56px;background:linear-gradient(135deg,#7c3aed,#22d3ee);border-radius:16px;line-height:56px;font-size:20px;font-weight:800;color:white;text-align:center;font-family:sans-serif;">FP</div>
            <h1 style="font-size:24px;font-weight:800;margin:16px 0 0;color:#ffffff;">Fuzion Pilot</h1>
          </div>
          <div style="background:#111114;border:1px solid rgba(124,58,237,0.2);border-radius:16px;padding:32px;text-align:center;">
            <h2 style="font-size:20px;margin:0 0 12px;color:#ffffff;">Bienvenue ! 🎉</h2>
            <p style="color:#a0a0c0;font-size:15px;line-height:1.6;margin:0 0 24px;">Votre paiement a été confirmé. Cliquez sur le bouton ci-dessous pour créer votre compte et accéder à votre dashboard.</p>
            <a href="${inviteUrl}" style="display:inline-block;background:linear-gradient(135deg,#7c3aed,#06d6a0);color:white;padding:14px 32px;border-radius:12px;font-size:15px;font-weight:700;text-decoration:none;box-shadow:0 4px 20px rgba(124,58,237,0.3);">Activer mon compte</a>
            <p style="color:#5a5a7a;font-size:12px;margin-top:24px;">Ce lien expire dans 48 heures.</p>
          </div>
          <p style="color:#5a5a7a;font-size:12px;text-align:center;margin-top:24px;">© 2026 Fuzion Pilot — contact@fuzionpilot.com</p>
        </div>
      </div>
    `);

    // Send payment confirmation email
    console.log('[STRIPE WEBHOOK] Envoi email confirmation paiement vers', email);
    const renewDate = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toLocaleDateString('fr-FR');
    await sendEmail(email, 'Paiement confirmé — Fuzion Pilot', `
      <div style="background:#09090b;color:#f0f0f5;font-family:'Inter',Arial,sans-serif;padding:0;margin:0;">
        <div style="max-width:560px;margin:0 auto;padding:40px 24px;">
          <div style="text-align:center;margin-bottom:32px;">
            <div style="display:inline-block;width:56px;height:56px;background:linear-gradient(135deg,#7c3aed,#22d3ee);border-radius:16px;line-height:56px;font-size:20px;font-weight:800;color:white;text-align:center;font-family:sans-serif;">FP</div>
            <h1 style="font-size:24px;font-weight:800;margin:16px 0 0;color:#ffffff;">Fuzion Pilot</h1>
          </div>
          <div style="background:#111114;border:1px solid rgba(124,58,237,0.2);border-radius:16px;padding:32px;">
            <h2 style="font-size:18px;margin:0 0 20px;color:#ffffff;text-align:center;">Paiement confirmé ✅</h2>
            <div style="background:#0a0a1a;border-radius:10px;padding:20px;margin-bottom:16px;">
              <p style="margin:0 0 8px;color:#a0a0c0;font-size:14px;"><strong style="color:#fff;">Plan :</strong> ${planName.charAt(0).toUpperCase() + planName.slice(1)}</p>
              <p style="margin:0 0 8px;color:#a0a0c0;font-size:14px;"><strong style="color:#fff;">Montant :</strong> ${amount}€</p>
              <p style="margin:0;color:#a0a0c0;font-size:14px;"><strong style="color:#fff;">Prochain renouvellement :</strong> ${renewDate}</p>
            </div>
            <p style="color:#5a5a7a;font-size:13px;text-align:center;">Gérez votre abonnement depuis votre espace client Stripe.</p>
          </div>
          <p style="color:#5a5a7a;font-size:12px;text-align:center;margin-top:24px;">© 2026 Fuzion Pilot — contact@fuzionpilot.com</p>
        </div>
      </div>
    `);

    console.log(`[STRIPE WEBHOOK] ${source} traité avec succès pour`, email);
  }

  try {
    // --- checkout.session.completed ---
    if (event.type === 'checkout.session.completed') {
      const session = event.data.object;
      await handleNewPayment(
        'checkout.session.completed',
        session.customer_email || session.customer_details?.email,
        session.metadata?.plan || 'pro',
        session.amount_total ? (session.amount_total / 100).toFixed(2) : '39.00',
        session.customer,
        session.subscription
      );
    }

    // --- invoice.payment_succeeded ---
    if (event.type === 'invoice.payment_succeeded') {
      const invoice = event.data.object;
      const billingReason = invoice.billing_reason;
      console.log('[STRIPE WEBHOOK] invoice.payment_succeeded | billing_reason:', billingReason);

      // Seulement sur la première facture (subscription_create), pas les renouvellements
      if (billingReason === 'subscription_create') {
        await handleNewPayment(
          'invoice.payment_succeeded (subscription_create)',
          invoice.customer_email,
          invoice.lines?.data?.[0]?.price?.metadata?.plan || invoice.lines?.data?.[0]?.description || 'pro',
          invoice.amount_paid ? (invoice.amount_paid / 100).toFixed(2) : '39.00',
          invoice.customer,
          invoice.subscription
        );
      } else {
        console.log(`[STRIPE WEBHOOK] invoice.payment_succeeded ignoré (billing_reason: ${billingReason}) — pas une première souscription`);
        // Pour les renouvellements, juste s'assurer que le status est actif
        if (invoice.customer) {
          await pool.query('UPDATE agencies SET subscription_status = $1 WHERE stripe_customer_id = $2', ['active', invoice.customer]);
          console.log('[STRIPE WEBHOOK] subscription_status remis à active pour customer', invoice.customer);
        }
      }
    }

    // --- subscription updated/deleted ---
    if (event.type === 'customer.subscription.updated' || event.type === 'customer.subscription.deleted') {
      const sub = event.data.object;
      const status = sub.status;
      const customerId = sub.customer;
      console.log('[STRIPE WEBHOOK] Subscription event:', event.type);
      console.log('  Customer:', customerId, '| Nouveau status:', status);
      const result = await pool.query('UPDATE agencies SET subscription_status = $1 WHERE stripe_customer_id = $2', [status, customerId]);
      console.log('[STRIPE WEBHOOK] Agences mises à jour:', result.rowCount);
    }

    // --- Event non géré ---
    const handledEvents = ['checkout.session.completed', 'invoice.payment_succeeded', 'customer.subscription.updated', 'customer.subscription.deleted'];
    if (!handledEvents.includes(event.type)) {
      console.log('[STRIPE WEBHOOK] Event type non géré:', event.type, '— ignoré');
    }
  } catch(e) {
    console.error('[STRIPE WEBHOOK] ERREUR traitement:', e.message);
    console.error('[STRIPE WEBHOOK] Stack:', e.stack?.split('\n').slice(0,3).join('\n'));
  }

  console.log('[STRIPE WEBHOOK] Réponse envoyée: { received: true }');
  res.json({ received: true });
});

app.use(express.json({ limit: '15mb' }));
app.use(cookieParser());

// Forcer le navigateur à ne jamais cacher HTML/JS (anti-cache mobile)
app.use((req, res, next) => {
  if (req.path.endsWith('.html') || req.path.endsWith('.js') || req.path === '/') {
    res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
  }
  next();
});

app.use(express.static(path.join(__dirname, 'public')));
// lecteurs / éditeurs de documents du Contenu (Word, Excel) servis depuis les paquets npm
app.get('/vendor/mammoth.browser.min.js', (req, res) => res.sendFile(require.resolve('mammoth/mammoth.browser.min.js'), { maxAge: '7d' }));
app.get('/vendor/pdf.min.js', (req, res) => res.sendFile(require.resolve('pdfjs-dist/build/pdf.min.js'), { maxAge: '7d' }));
app.get('/vendor/pdf.worker.min.js', (req, res) => res.sendFile(require.resolve('pdfjs-dist/build/pdf.worker.min.js'), { maxAge: '7d' }));
app.get('/vendor/exceljs.min.js', (req, res) => res.sendFile(path.join(path.dirname(require.resolve('exceljs/package.json')), 'dist', 'exceljs.min.js'), { maxAge: '7d' }));

// ============ DATABASE ============
const pool = require('./db/pool');

// DB init, seed, migration → db/init.js
const { initDB, seedData, migrateToMultiAgency, migrateToMultiMembership } = require('./db/init');
const { sensitiveRL, passwordRL, loginLimiter, forgotPasswordRL } = require('./middlewares/rateLimit');
const { createNotification, notifyAdmins, setBroadcast: setNotifBroadcast } = require('./services/notifications');
const modelScope = require('./services/scope');

const { authMiddleware, adminOnly, platformAdminOnly } = require('./middlewares/auth');
const { sendWhatsApp, getNotifSetting, isNotifEnabled } = require('./services/whatsapp');

// ============ REGISTRATION ============
app.get('/register', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'register.html'));
});

// Public registration disabled — use invitation tokens via Stripe checkout
app.post('/api/register', (req, res) => {
  return res.status(403).json({ error: 'L\'inscription publique est désactivée. Souscrivez un abonnement sur fuzionpilot.com pour recevoir votre lien d\'activation.' });
});

// ============ INVITATION-BASED REGISTRATION ============
app.post('/api/invite/register', rateLimit({
  windowMs: 15 * 60 * 1000, max: 10,
  message: { error: 'Trop de tentatives, réessayez dans 15 minutes' }
}), async (req, res) => {
  const { token, display_name, username, password } = req.body;
  if (!token || !display_name || !username || !password) {
    return res.status(400).json({ error: 'Tous les champs sont requis' });
  }
  if (password.length < 8) return res.status(400).json({ error: 'Mot de passe trop court (min 8 caractères)' });

  // Verify token
  const { rows: tokenRows } = await pool.query('SELECT * FROM invitation_tokens WHERE token = $1', [token]);
  if (tokenRows.length === 0) return res.status(400).json({ error: 'Lien d\'invitation invalide.' });
  const invite = tokenRows[0];
  if (invite.used_at) return res.status(400).json({ error: 'Ce lien a déjà été utilisé.' });
  if (new Date(invite.expires_at) < new Date()) return res.status(400).json({ error: 'Ce lien a expiré. Contactez contact@fuzionpilot.com pour en obtenir un nouveau.' });

  // Check username uniqueness
  const exists = await pool.query('SELECT id FROM users WHERE LOWER(username) = LOWER($1)', [username]);
  if (exists.rows.length > 0) return res.status(400).json({ error: 'Ce nom d\'utilisateur existe déjà' });

  try {
    // Create agency — onboarding_completed = FALSE so new clients must complete onboarding
    const agencyName = display_name.trim() + ' Agency';
    const { rows: agencyRows } = await pool.query(
      'INSERT INTO agencies (name, stripe_customer_id, stripe_subscription_id, subscription_status, subscription_plan, onboarding_completed) VALUES ($1, $2, $3, $4, $5, FALSE) RETURNING id',
      [agencyName, invite.stripe_customer_id, invite.stripe_subscription_id, 'active', invite.plan]
    );
    const agencyId = agencyRows[0].id;

    // Create owner user (with email from invitation token)
    const hash = bcrypt.hashSync(password, 10);
    const { rows: userRows } = await pool.query(
      'INSERT INTO users (username, password, display_name, role, agency_id, email) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id',
      [username.trim(), hash, display_name.trim(), 'super_admin', agencyId, invite.email || null]
    );
    const userId = userRows[0].id;

    // Update agency owner + token
    await pool.query('UPDATE agencies SET owner_id = $1 WHERE id = $2', [userId, agencyId]);
    await pool.query('UPDATE invitation_tokens SET used_at = NOW(), agency_id = $1 WHERE id = $2', [agencyId, invite.id]);

    // Create default settings
    const defaultSettings = [
      ['agency_name', agencyName],
      ['agency_subtitle', 'Fuzion Pilot'],
      ['agency_logo', 'FP']
    ];
    for (const [key, value] of defaultSettings) {
      await pool.query('INSERT INTO settings (key, value, agency_id) VALUES ($1, $2, $3)', [key, value, agencyId]);
    }

    // Auto-login
    const jwtToken = jwt.sign({ id: userId, username: username.trim(), display_name: display_name.trim(), role: 'super_admin', agency_id: agencyId }, JWT_SECRET, { expiresIn: '30d' });
    res.cookie('token', jwtToken, { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', maxAge: 30 * 24 * 60 * 60 * 1000 });
    res.json({ ok: true, token: jwtToken });
  } catch(e) {
    console.error('Invite registration error:', e);
    res.status(500).json({ error: 'Erreur lors de la création du compte' });
  }
});

// Legacy register route — kept for old form compatibility (now just redirects to invite flow)
app.post('/api/register-legacy-disabled', rateLimit({
  windowMs: 15 * 60 * 1000, max: 10,
  message: { error: 'Trop de tentatives, réessayez dans 15 minutes' }
}), async (req, res) => {
  const { agency_name, display_name, username, password } = req.body;
  if (!agency_name || !display_name || !username || !password) {
    return res.status(400).json({ error: 'Tous les champs sont requis' });
  }
  if (password.length < 8) return res.status(400).json({ error: 'Mot de passe trop court (min 8 caractères)' });

  // Check username uniqueness
  const exists = await pool.query('SELECT id FROM users WHERE LOWER(username) = LOWER($1)', [username]);
  if (exists.rows.length > 0) return res.status(400).json({ error: 'Ce nom d\'utilisateur existe déjà' });

  try {
    // Create agency
    const { rows: agencyRows } = await pool.query(
      'INSERT INTO agencies (name) VALUES ($1) RETURNING id',
      [agency_name.trim()]
    );
    const agencyId = agencyRows[0].id;

    // Create owner user
    const hash = bcrypt.hashSync(password, 10);
    const { rows: userRows } = await pool.query(
      'INSERT INTO users (username, password, display_name, role, agency_id) VALUES ($1, $2, $3, $4, $5) RETURNING id',
      [username.trim(), hash, display_name.trim(), 'super_admin', agencyId]
    );
    const userId = userRows[0].id;

    // Update agency owner
    await pool.query('UPDATE agencies SET owner_id = $1 WHERE id = $2', [userId, agencyId]);

    // Create default settings for this agency
    const defaultSettings = [
      ['agency_name', agency_name.trim()],
      ['agency_subtitle', 'Fuzion Pilot'],
      ['agency_logo', 'FP']
    ];
    for (const [key, value] of defaultSettings) {
      await pool.query('INSERT INTO settings (key, value, agency_id) VALUES ($1, $2, $3)', [key, value, agencyId]);
    }

    // Auto-login
    const token = jwt.sign({ id: userId, username: username.trim(), display_name: display_name.trim(), role: 'super_admin', agency_id: agencyId }, JWT_SECRET, { expiresIn: '30d' });
    res.cookie('token', token, { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', maxAge: 30 * 24 * 60 * 60 * 1000 });
    res.json({ ok: true, token });
  } catch(e) {
    console.error('Registration error:', e);
    res.status(500).json({ error: 'Erreur lors de l\'inscription' });
  }
});

// ============ AUTH ROUTES ============

app.post('/api/login', loginLimiter, async (req, res) => {
  const { username, password } = req.body;
  const { rows } = await pool.query('SELECT * FROM users WHERE LOWER(username) = LOWER($1)', [username]);
  const user = rows[0];
  if (!user || !bcrypt.compareSync(password, user.password)) {
    return res.status(401).json({ error: 'Identifiants incorrects' });
  }
  // Auto-créer l'entrée student si elle manque
  if (user.role === 'student') {
    const studentExists = await pool.query('SELECT id FROM students WHERE user_id = $1', [user.id]);
    if (studentExists.rows.length === 0) {
      await pool.query('INSERT INTO students (user_id, name, program, start_date, status) VALUES ($1, $2, $3, $4, $5)', [user.id, user.display_name, 'starter', new Date().toISOString().split('T')[0], 'active']);
    }
  }
  const token = jwt.sign({ id: user.id, username: user.username, display_name: user.display_name, role: user.role, agency_id: user.agency_id || 1 }, JWT_SECRET, { expiresIn: '30d' });
  res.cookie('token', token, { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', maxAge: 30 * 24 * 60 * 60 * 1000 });
  res.json({ token, user: { id: user.id, username: user.username, display_name: user.display_name, role: user.role, agency_id: user.agency_id } });
});

app.post('/api/logout', (req, res) => {
  res.clearCookie('token');
  res.json({ ok: true });
});

// ============ PASSWORD RESET ============
// forgotPasswordRL → middlewares/rateLimit.js

app.post('/api/forgot-password', forgotPasswordRL, async (req, res) => {
  const { username } = req.body;
  // Always return success to prevent user enumeration
  if (!username) return res.json({ ok: true, message: 'Si ce compte existe, un email a été envoyé.' });

  try {
    // Search by username OR email
    const input = username.trim();
    const user = (await pool.query('SELECT id, email, display_name, agency_id FROM users WHERE LOWER(username) = LOWER($1) OR LOWER(email) = LOWER($1)', [input])).rows[0];
    if (!user || !user.email) {
      // Try to get email from agency contact_email
      let email = null;
      if (user && user.agency_id) {
        const agency = (await pool.query('SELECT contact_email FROM agencies WHERE id = $1', [user.agency_id])).rows[0];
        email = agency?.contact_email;
      }
      if (!email) return res.json({ ok: true, message: 'Si ce compte existe, un email a été envoyé.' });
      // Use agency email as fallback
      user.email = email;
    }

    // Generate secure token
    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

    // Invalidate previous tokens for this user
    await pool.query('UPDATE password_reset_tokens SET used_at = NOW() WHERE user_id = $1 AND used_at IS NULL', [user.id]);

    // Store hashed token
    await pool.query('INSERT INTO password_reset_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, $3)', [user.id, tokenHash, expiresAt]);

    // Send email
    const resetLink = APP_URL + '/reset-password.html?token=' + rawToken;
    await sendEmail(user.email, 'Réinitialisation de votre mot de passe — Fuzion Pilot', `
      <div style="max-width:500px;margin:0 auto;font-family:sans-serif;background:#0A0615;color:#EDE4FF;padding:40px;border-radius:16px;">
        <div style="text-align:center;margin-bottom:24px;">
          <div style="display:inline-block;width:56px;height:56px;background:linear-gradient(135deg,#7c3aed,#22d3ee);border-radius:16px;line-height:56px;font-size:20px;font-weight:800;color:white;text-align:center;font-family:sans-serif;">FP</div>
        </div>
        <h2 style="text-align:center;font-size:20px;margin-bottom:16px;">Réinitialisation de mot de passe</h2>
        <p style="color:#9585B0;font-size:14px;line-height:1.6;">Bonjour ${user.display_name || username},</p>
        <p style="color:#9585B0;font-size:14px;line-height:1.6;">Vous avez demandé la réinitialisation de votre mot de passe. Cliquez sur le bouton ci-dessous pour en choisir un nouveau :</p>
        <div style="text-align:center;margin:24px 0;">
          <a href="${resetLink}" style="display:inline-block;background:linear-gradient(135deg,#A855F7,#7C3AED);color:white;padding:14px 32px;border-radius:12px;font-size:15px;font-weight:700;text-decoration:none;">Réinitialiser mon mot de passe</a>
        </div>
        <p style="color:#6B5A84;font-size:12px;line-height:1.5;">Ce lien expire dans <strong>1 heure</strong>.</p>
        <p style="color:#6B5A84;font-size:12px;line-height:1.5;">Si vous n'avez pas demandé ce changement, ignorez simplement cet email. Votre mot de passe ne sera pas modifié.</p>
        <hr style="border:none;border-top:1px solid #1C1333;margin:24px 0;">
        <p style="color:#6B5A84;font-size:11px;text-align:center;">Fuzion Pilot — contact@fuzionpilot.com</p>
      </div>
    `);
    console.log('[PASSWORD RESET] Email envoyé à', user.email.substring(0, 3) + '***');
  } catch(e) {
    console.error('[PASSWORD RESET] Erreur:', e.message);
  }

  res.json({ ok: true, message: 'Si ce compte existe, un email a été envoyé.' });
});

app.post('/api/reset-password', async (req, res) => {
  const { token, newPassword } = req.body;
  if (!token || !newPassword) return res.status(400).json({ error: 'Token et mot de passe requis' });
  if (newPassword.length < 8) return res.status(400).json({ error: 'Le mot de passe doit faire au moins 8 caractères' });

  try {
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const result = (await pool.query(
      'SELECT * FROM password_reset_tokens WHERE token_hash = $1 AND used_at IS NULL AND expires_at > NOW()',
      [tokenHash]
    )).rows[0];

    if (!result) return res.status(400).json({ error: 'Lien invalide ou expiré. Demandez un nouveau lien.' });

    // Hash new password
    const hash = bcrypt.hashSync(newPassword, 10);
    await pool.query('UPDATE users SET password = $1 WHERE id = $2', [hash, result.user_id]);

    // Invalidate all tokens for this user
    await pool.query('UPDATE password_reset_tokens SET used_at = NOW() WHERE user_id = $1 AND used_at IS NULL', [result.user_id]);

    // Clear auth cookie so user must re-login with new password
    res.clearCookie('token');

    console.log('[PASSWORD RESET] Mot de passe réinitialisé pour user_id:', result.user_id);
    res.json({ ok: true });
  } catch(e) {
    console.error('[PASSWORD RESET] Erreur reset:', e.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

app.get('/api/me/email', authMiddleware, async (req, res) => {
  const { rows } = await pool.query('SELECT email FROM users WHERE id = $1', [req.user.id]);
  res.json({ email: rows[0]?.email || '' });
});

app.put('/api/me/email', authMiddleware, async (req, res) => {
  const { email } = req.body;
  if (!isValidEmail(email)) return res.status(400).json({ error: 'Email invalide' });
  const exists = (await pool.query('SELECT id FROM users WHERE email = $1 AND agency_id = $2 AND id != $3', [email.trim(), req.agencyId, req.user.id])).rows[0];
  if (exists) return res.status(409).json({ error: 'Email déjà utilisé par un autre membre' });
  await pool.query('UPDATE users SET email = $1 WHERE id = $2', [email.trim(), req.user.id]);
  res.json({ ok: true });
});

app.get('/api/me', authMiddleware, async (req, res) => {
  const activeAgencyId = req.agencyId;
  const { rows } = await pool.query(
    'SELECT u.id, u.username, u.display_name, u.avatar_url, u.agency_id, u.current_agency_id, a.name as agency_name, a.primary_color as agency_color, a.logo_url as agency_logo, a.onboarding_completed, a.language FROM users u LEFT JOIN agencies a ON $2 = a.id WHERE u.id = $1',
    [req.user.id, activeAgencyId]
  );
  const user = rows[0];
  if (!user) return res.status(404).json({ error: 'User not found' });

  // Get role from membership for active agency
  user.role = req.user.role;
  user.model_scope = req.modelScope || null;
  user.no_settings = !!req.noSettings;
  user.agency_id = activeAgencyId;

  // Get all agencies this user belongs to
  try {
    const { rows: agencies } = await pool.query(
      'SELECT am.agency_id, am.role, a.name as agency_name, a.primary_color, a.logo_url, am2.agency_type FROM agency_memberships am JOIN agencies a ON am.agency_id = a.id LEFT JOIN agency_metadata am2 ON am.agency_id = am2.agency_id WHERE am.user_id = $1 AND am.is_active = true ORDER BY am.joined_at',
      [req.user.id]
    );
    user.agencies = agencies;
  } catch(e) {
    // agency_memberships may not exist yet — return single agency
    user.agencies = [{ agency_id: user.agency_id, role: user.role, agency_name: user.agency_name, primary_color: user.agency_color, agency_type: 'paying' }];
  }

  res.json(user);
});

// ============ AGENCY CONTEXT SWITCH ============
app.post('/api/agency-context/switch', authMiddleware, async (req, res) => {
  const { agency_id } = req.body;
  if (!agency_id) return res.status(400).json({ error: 'agency_id required' });

  // Verify user has active membership in target agency
  try {
    const { rows } = await pool.query(
      'SELECT role FROM agency_memberships WHERE user_id = $1 AND agency_id = $2 AND is_active = true',
      [req.user.id, agency_id]
    );
    if (rows.length === 0) return res.status(403).json({ error: 'Not a member of this agency' });

    // Update current_agency_id
    await pool.query('UPDATE users SET current_agency_id = $1 WHERE id = $2', [agency_id, req.user.id]);

    // Return new context
    const { rows: agencyRows } = await pool.query('SELECT name, primary_color, logo_url, language FROM agencies WHERE id = $1', [agency_id]);
    const agency = agencyRows[0] || {};

    res.json({
      ok: true,
      agency_id: agency_id,
      role: rows[0].role,
      agency_name: agency.name,
      agency_color: agency.primary_color,
      language: agency.language
    });
  } catch(e) {
    console.error('Agency switch error:', e.message);
    res.status(500).json({ error: 'Server error' });
  }
});

app.patch('/api/agency/language', authMiddleware, async (req, res) => {
  const { language } = req.body;
  if (language !== 'fr' && language !== 'en') return res.status(400).json({ error: 'Language must be fr or en' });
  try {
    await pool.query('UPDATE agencies SET language = $1 WHERE id = $2', [language, req.agencyId]);
    res.json({ ok: true });
  } catch(e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// ============ USERS CRUD (Admin only) ============
app.get('/api/users', authMiddleware, adminOnly, async (req, res) => {
  const { rows } = await pool.query('SELECT id, username, display_name, role, avatar_url, read_only, expires_at, agency_id, email, created_at, model_scope, no_settings FROM users WHERE (agency_id = $1 OR agency_id IS NULL) ORDER BY role, display_name', [req.agencyId]);
  res.json(rows);
});

// Associé : modèles visibles par un admin (null = toutes)
app.put('/api/users/:id/model-scope', authMiddleware, adminOnly, async (req, res) => {
  if (req.modelScope) return res.status(403).json({ error: 'Accès refusé' });
  const ids = req.body?.model_ids;
  let val = null;
  if (Array.isArray(ids)) {
    const clean = ids.map(Number).filter(n => Number.isInteger(n));
    const { rows } = await pool.query('SELECT id FROM models WHERE id = ANY($1::int[]) AND (agency_id = $2 OR agency_id IS NULL)', [clean, req.agencyId]);
    val = JSON.stringify(rows.map(r => r.id));
  }
  const noSettings = !val && !!req.body?.no_settings;
  if (Number(req.params.id) === req.user.id && (val || noSettings)) return res.status(400).json({ error: 'Tu ne peux pas limiter ton propre compte' });
  const { rowCount } = await pool.query('UPDATE users SET model_scope = $1::jsonb, no_settings = $4 WHERE id = $2 AND (agency_id = $3 OR agency_id IS NULL)', [val, req.params.id, req.agencyId, noSettings]);
  if (!rowCount) return res.status(404).json({ error: 'Utilisateur introuvable' });
  res.json({ ok: true });
});

app.post('/api/users', authMiddleware, adminOnly, sensitiveRL, async (req, res) => {
  const { username, password, display_name, role } = req.body;
  if (!username || !password || !display_name || !role) return res.status(400).json({ error: 'Champs requis manquants' });
  const hash = bcrypt.hashSync(password, 10);
  try {
    const { rows } = await pool.query('INSERT INTO users (username, password, display_name, role, agency_id) VALUES ($1, $2, $3, $4, $5) RETURNING id', [username, hash, display_name, role, req.agencyId]);
    const newId = rows[0].id;
    // membre de l'agence (le rôle lu à la connexion et les listes viennent de agency_memberships)
    await pool.query('INSERT INTO agency_memberships (user_id, agency_id, role, is_active, created_by_user_id) VALUES ($1, $2, $3, true, $4) ON CONFLICT (user_id, agency_id) DO UPDATE SET role = $3, is_active = true',
      [newId, req.agencyId, role, req.user.id]).catch(e => console.error('membership:', e.message));
    // Auto-créer l'entrée student si rôle élève
    if (role === 'student') {
      await pool.query('INSERT INTO students (user_id, name, program, start_date, status, agency_id) VALUES ($1, $2, $3, $4, $5, $6)', [newId, display_name, 'starter', new Date().toISOString().split('T')[0], 'active', req.agencyId]);
    }
    // Auto-créer l'entrée team_member si rôle team
    if (['chatter', 'outreach', 'va'].includes(role)) {
      await pool.query('INSERT INTO team_members (user_id, name, role, status, agency_id) VALUES ($1, $2, $3, $4, $5)', [newId, display_name, role, 'offline', req.agencyId]);
    }
    // Send email to new team member if email-like username or if agency has email
    const agencyInfo = (await pool.query('SELECT name FROM agencies WHERE id = $1', [req.agencyId])).rows[0];
    const agencyName = agencyInfo?.name || 'Votre agence';
    if (username.includes('@')) {
      sendEmail(username, `Votre accès Fuzion Pilot — ${agencyName}`, `
        <div style="background:#09090b;color:#f0f0f5;font-family:'Inter',Arial,sans-serif;padding:0;margin:0;">
          <div style="max-width:560px;margin:0 auto;padding:40px 24px;">
            <div style="text-align:center;margin-bottom:32px;">
              <div style="display:inline-block;width:56px;height:56px;background:linear-gradient(135deg,#7c3aed,#22d3ee);border-radius:16px;line-height:56px;font-size:20px;font-weight:800;color:white;text-align:center;font-family:sans-serif;">FP</div>
              <h1 style="font-size:24px;font-weight:800;margin:16px 0 0;color:#ffffff;">Fuzion Pilot</h1>
            </div>
            <div style="background:#111114;border:1px solid rgba(124,58,237,0.2);border-radius:16px;padding:32px;">
              <h2 style="font-size:18px;margin:0 0 16px;color:#ffffff;text-align:center;">Bienvenue dans l'équipe ! 🎉</h2>
              <p style="color:#a0a0c0;font-size:14px;line-height:1.6;margin:0 0 20px;text-align:center;">Votre compte a été créé sur <strong style="color:#fff;">${agencyName}</strong>.</p>
              <div style="background:#0a0a1a;border-radius:10px;padding:20px;margin-bottom:20px;">
                <p style="margin:0 0 8px;color:#a0a0c0;font-size:14px;"><strong style="color:#fff;">Identifiant :</strong> ${username}</p>
                <p style="margin:0 0 8px;color:#a0a0c0;font-size:14px;"><strong style="color:#fff;">Mot de passe :</strong> ${password}</p>
                <p style="margin:0;color:#a0a0c0;font-size:14px;"><strong style="color:#fff;">Rôle :</strong> ${role}</p>
              </div>
              <div style="text-align:center;">
                <a href="${APP_URL}" style="display:inline-block;background:linear-gradient(135deg,#7c3aed,#06d6a0);color:white;padding:14px 32px;border-radius:12px;font-size:15px;font-weight:700;text-decoration:none;">Se connecter</a>
              </div>
              <p style="color:#5a5a7a;font-size:12px;text-align:center;margin-top:16px;">Changez votre mot de passe dès votre première connexion.</p>
            </div>
            <p style="color:#5a5a7a;font-size:12px;text-align:center;margin-top:24px;">© 2026 Fuzion Pilot</p>
          </div>
        </div>
      `);
    }

    try { await notifyAdmins(req.agencyId, 'team_added', 'Nouveau membre', display_name + ' a rejoint en tant que ' + role, '/settings', null, req.user.id); } catch(e2) {}
    res.json({ id: newId, username, display_name, role });
  } catch (e) {
    res.status(400).json({ error: 'Ce nom d\'utilisateur existe déjà' });
  }
});

app.put('/api/users/:id/password', authMiddleware, adminOnly, passwordRL, async (req, res) => {
  const { password } = req.body;
  const hash = bcrypt.hashSync(password, 10);
  await pool.query('UPDATE users SET password = $1 WHERE id = $2 AND agency_id = $3', [hash, req.params.id, req.agencyId]);
  res.json({ ok: true });
});

app.delete('/api/users/:id', authMiddleware, adminOnly, sensitiveRL, async (req, res) => {
  if (parseInt(req.params.id) === req.user.id) return res.status(400).json({ error: 'Tu ne peux pas supprimer ton propre compte' });
  await pool.query('DELETE FROM users WHERE id = $1 AND agency_id = $2', [req.params.id, req.agencyId]);
  res.json({ ok: true });
});

// ============ STUDENTS CRUD ============
app.get('/api/students', authMiddleware, async (req, res) => {
  if (req.user.role === 'student') {
    const { rows } = await pool.query('SELECT * FROM students WHERE user_id = $1', [req.user.id]);
    return res.json(rows);
  }
  const { rows } = await pool.query('SELECT s.*, u.username FROM students s LEFT JOIN users u ON s.user_id = u.id WHERE (s.agency_id = $1 OR s.agency_id IS NULL) ORDER BY s.name', [req.agencyId]);
  res.json(rows);
});

app.post('/api/students', authMiddleware, adminOnly, async (req, res) => {
  const { name, program, start_date, contact, user_id } = req.body;
  const { rows } = await pool.query('INSERT INTO students (user_id, name, program, start_date, contact, agency_id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id', [user_id || null, name, program || 'starter', start_date, contact, req.agencyId]);
  res.json({ id: rows[0].id });
});

app.put('/api/students/:id', authMiddleware, adminOnly, async (req, res) => {
  const { name, program, models_signed, active_discussions, progression, contact, status, drive_folder } = req.body;
  await pool.query(`UPDATE students SET
    name = COALESCE($1, name), program = COALESCE($2, program), models_signed = COALESCE($3, models_signed),
    active_discussions = COALESCE($4, active_discussions), progression = COALESCE($5, progression),
    contact = COALESCE($6, contact), status = COALESCE($7, status), drive_folder = COALESCE($8, drive_folder) WHERE id = $9 AND agency_id = $10`,
    [name, program, models_signed, active_discussions, progression, contact, status, drive_folder, req.params.id, req.agencyId]);
  res.json({ ok: true });
});

app.delete('/api/students/:id', authMiddleware, adminOnly, async (req, res) => {
  await pool.query('DELETE FROM students WHERE id = $1 AND agency_id = $2', [req.params.id, req.agencyId]);
  res.json({ ok: true });
});

// ============ TEAM MEMBERS CRUD ============
app.get('/api/team', authMiddleware, async (req, res) => {
  const role = req.query.role;
  let query = `SELECT tm.*, u.avatar_url FROM team_members tm LEFT JOIN users u ON tm.user_id = u.id WHERE (tm.agency_id = $1 OR tm.agency_id IS NULL)`;
  if (role) {
    query += ` AND tm.role = $2 ORDER BY tm.name`;
    const { rows } = await pool.query(query, [req.agencyId, role]);
    res.json(rows);
  } else {
    query += ` ORDER BY tm.name`;
    const { rows } = await pool.query(query, [req.agencyId]);
    res.json(rows);
  }
});

app.post('/api/team', authMiddleware, adminOnly, async (req, res) => {
  const { name, role, shift, models_assigned, platform, contact, user_id } = req.body;
  const { rows } = await pool.query('INSERT INTO team_members (user_id, name, role, shift, models_assigned, platform, contact, agency_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id',
    [user_id || null, name, role, shift, JSON.stringify(models_assigned || []), platform, contact, req.agencyId]);
  res.json({ id: rows[0].id });
});

app.put('/api/team/:id', authMiddleware, adminOnly, async (req, res) => {
  const { name, role, shift, models_assigned, platform, contact, status } = req.body;
  await pool.query(`UPDATE team_members SET
    name = COALESCE($1, name), role = COALESCE($2, role), shift = COALESCE($3, shift),
    models_assigned = COALESCE($4, models_assigned), platform = COALESCE($5, platform),
    contact = COALESCE($6, contact), status = COALESCE($7, status) WHERE id = $8 AND agency_id = $9`,
    [name, role, shift, models_assigned ? JSON.stringify(models_assigned) : null, platform, contact, status, req.params.id, req.agencyId]);
  res.json({ ok: true });
});

app.delete('/api/team/:id', authMiddleware, adminOnly, async (req, res) => {
  await pool.query('DELETE FROM team_members WHERE id = $1 AND agency_id = $2', [req.params.id, req.agencyId]);
  res.json({ ok: true });
});

// ============ MODELS CRUD ============
app.get('/api/models', authMiddleware, async (req, res) => {
  const { rows } = await pool.query(
    `SELECT m.*, s.reveal_model_id AS autopost_reveal_id,
            (SELECT rm.avatar_url FROM reveal_models rm WHERE rm.crm_model_id = m.id AND rm.avatar_url IS NOT NULL LIMIT 1) AS reveal_avatar_url
     FROM models m
     LEFT JOIN autopost_settings s ON s.model_id = m.id
     WHERE (m.agency_id = $1 OR m.agency_id IS NULL) AND ($2::int[] IS NULL OR m.id = ANY($2::int[])) ORDER BY m.name`, [req.agencyId, req.modelScope || null]);
  res.json(rows.map(m => ({ ...m, platforms: JSON.parse(m.platforms || '[]') })));
});

// Photo de profil d'une modèle (image redimensionnée côté navigateur, envoyée en data URL)
app.put('/api/models/:id/avatar', authMiddleware, adminOnly, async (req, res) => {
  const url = String(req.body?.avatar_url || '');
  if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(url) || url.length > 400000) return res.status(400).json({ error: 'Image invalide ou trop lourde' });
  const { rowCount } = await pool.query('UPDATE models SET photo_url = $1 WHERE id = $2 AND (agency_id = $3 OR agency_id IS NULL)', [url, req.params.id, req.agencyId]);
  if (!rowCount) return res.status(404).json({ error: 'Modèle introuvable' });
  res.json({ ok: true });
});

// Couleur de la modèle dans les graphiques
app.put('/api/models/:id/color', authMiddleware, adminOnly, async (req, res) => {
  const c = req.body?.color ? String(req.body.color) : null;
  if (c && !/^#[0-9a-fA-F]{6}$/.test(c)) return res.status(400).json({ error: 'Couleur invalide' });
  const { rowCount } = await pool.query('UPDATE models SET chart_color = $1 WHERE id = $2 AND (agency_id = $3 OR agency_id IS NULL)', [c, req.params.id, req.agencyId]);
  if (!rowCount) return res.status(404).json({ error: 'Modèle introuvable' });
  res.json({ ok: true });
});

app.delete('/api/models/:id/avatar', authMiddleware, adminOnly, async (req, res) => {
  await pool.query('UPDATE models SET photo_url = NULL WHERE id = $1 AND (agency_id = $2 OR agency_id IS NULL)', [req.params.id, req.agencyId]);
  res.json({ ok: true });
});

app.post('/api/models', authMiddleware, adminOnly, async (req, res) => {
  const b = req.body;
  if (!b.name) return res.status(400).json({ error: 'Nom requis' });
  try {
    const { rows } = await pool.query(
      `INSERT INTO models (name, platforms, status, agency_id, stage_name, birth_date, nationality, city, country, photo_url,
        ig_handle, ig_followers, tiktok_handle, tiktok_followers, twitter_handle, snapchat_handle, other_socials,
        has_of_account, of_link, of_subscribers, of_revenue_monthly, of_launch_date,
        has_fansly_account, fansly_link, fansly_subscribers, fansly_revenue_monthly,
        has_fanvue_account, fanvue_link, fanvue_subscribers, fanvue_revenue_monthly,
        has_mym_account, mym_link, mym_subscribers, mym_revenue_monthly,
        has_reveal_account, reveal_link, reveal_subscribers, reveal_revenue_monthly,
        content_types, post_frequency, has_photographer, content_stock,
        revenue_goal, availability_hours, languages, target_markets,
        contract_link, gdpr_accepted, internal_notes, onboarding_completed)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40,$41,$42,$43,$44,$45,$46,$47,$48,$49,$50) RETURNING id`,
      [b.name, JSON.stringify(b.platforms || []), b.status || 'onboarding', req.agencyId,
       b.stage_name || null, b.birth_date || null, b.nationality || null, b.city || null, b.country || null, b.photo_url || null,
       b.ig_handle || null, b.ig_followers || 0, b.tiktok_handle || null, b.tiktok_followers || 0, b.twitter_handle || null, b.snapchat_handle || null, b.other_socials || null,
       b.has_of_account || false, b.of_link || null, b.of_subscribers || 0, b.of_revenue_monthly || 0, b.of_launch_date || null,
       b.has_fansly_account || false, b.fansly_link || null, b.fansly_subscribers || 0, b.fansly_revenue_monthly || 0,
       b.has_fanvue_account || false, b.fanvue_link || null, b.fanvue_subscribers || 0, b.fanvue_revenue_monthly || 0,
       b.has_mym_account || false, b.mym_link || null, b.mym_subscribers || 0, b.mym_revenue_monthly || 0,
       b.has_reveal_account || false, b.reveal_link || null, b.reveal_subscribers || 0, b.reveal_revenue_monthly || 0,
       JSON.stringify(b.content_types || []), b.post_frequency || null, b.has_photographer || false, b.content_stock || 0,
       b.revenue_goal || 0, b.availability_hours || 0, JSON.stringify(b.languages || []), JSON.stringify(b.target_markets || []),
       b.contract_link || null, b.gdpr_accepted || false, b.internal_notes || null, true]
    );
    // Reveal : si la page dashboard de la modèle est donnée, on prépare l'auto-post (désactivé par défaut)
    const revealId = String(b.reveal_dashboard_url || '').match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    if (b.has_reveal_account && revealId) {
      await pool.query(
        `INSERT INTO autopost_settings (model_id, agency_id, reveal_model_id) VALUES ($1, $2, $3)
         ON CONFLICT (model_id) DO UPDATE SET reveal_model_id = $3`, [rows[0].id, req.agencyId, revealId[0]]
      ).catch(e => console.log('[AUTOPOST] lien Reveal non enregistré :', e.message));
    }
    res.json({ id: rows[0].id });
  } catch(e) { res.status(500).json({ error: 'Erreur serveur' }); }
});

// Modification complète d'une modèle (assistant en mode « Modifier »)
app.put('/api/models/:id/full', authMiddleware, adminOnly, async (req, res) => {
  const b = req.body;
  if (!b.name) return res.status(400).json({ error: 'Nom requis' });
  try {
    const r = await pool.query(
      `UPDATE models SET name=$1, platforms=$2, stage_name=$3, birth_date=$4, nationality=$5, city=$6, country=$7, photo_url=$8,
        ig_handle=$9, ig_followers=$10, tiktok_handle=$11, tiktok_followers=$12, twitter_handle=$13, snapchat_handle=$14, other_socials=$15,
        has_of_account=$16, of_link=$17, of_subscribers=$18, of_revenue_monthly=$19,
        has_fansly_account=$20, fansly_link=$21, fansly_subscribers=$22, fansly_revenue_monthly=$23,
        has_fanvue_account=$24, fanvue_link=$25, fanvue_subscribers=$26, fanvue_revenue_monthly=$27,
        has_mym_account=$28, mym_link=$29, mym_subscribers=$30, mym_revenue_monthly=$31,
        has_reveal_account=$32, reveal_link=$33, reveal_subscribers=$34, reveal_revenue_monthly=$35,
        content_types=$36, post_frequency=$37, has_photographer=$38, content_stock=$39,
        revenue_goal=$40, availability_hours=$41, languages=$42, target_markets=$43,
        contract_link=$44, gdpr_accepted=$45, internal_notes=$46
       WHERE id=$47 AND agency_id=$48`,
      [b.name, JSON.stringify(b.platforms || []), b.stage_name || null, b.birth_date || null, b.nationality || null, b.city || null, b.country || null, b.photo_url || null,
       b.ig_handle || null, b.ig_followers || 0, b.tiktok_handle || null, b.tiktok_followers || 0, b.twitter_handle || null, b.snapchat_handle || null, b.other_socials || null,
       !!b.has_of_account, b.of_link || null, b.of_subscribers || 0, b.of_revenue_monthly || 0,
       !!b.has_fansly_account, b.fansly_link || null, b.fansly_subscribers || 0, b.fansly_revenue_monthly || 0,
       !!b.has_fanvue_account, b.fanvue_link || null, b.fanvue_subscribers || 0, b.fanvue_revenue_monthly || 0,
       !!b.has_mym_account, b.mym_link || null, b.mym_subscribers || 0, b.mym_revenue_monthly || 0,
       !!b.has_reveal_account, b.reveal_link || null, b.reveal_subscribers || 0, b.reveal_revenue_monthly || 0,
       JSON.stringify(b.content_types || []), b.post_frequency || null, !!b.has_photographer, b.content_stock || 0,
       b.revenue_goal || 0, b.availability_hours || 0, JSON.stringify(b.languages || []), JSON.stringify(b.target_markets || []),
       b.contract_link || null, !!b.gdpr_accepted, b.internal_notes || null,
       req.params.id, req.agencyId]
    );
    if (!r.rowCount) return res.status(404).json({ error: 'Modèle introuvable' });
    const revealId = String(b.reveal_dashboard_url || '').match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    if (b.has_reveal_account && revealId) {
      await pool.query(
        `INSERT INTO autopost_settings (model_id, agency_id, reveal_model_id) VALUES ($1, $2, $3)
         ON CONFLICT (model_id) DO UPDATE SET reveal_model_id = $3`, [req.params.id, req.agencyId, revealId[0]]
      ).catch(e => console.log('[AUTOPOST] lien Reveal non enregistré :', e.message));
    }
    res.json({ ok: true });
  } catch (e) { console.error('[MODELS] update', e); res.status(500).json({ error: 'Erreur serveur' }); }
});

app.delete('/api/models/:id', authMiddleware, adminOnly, async (req, res) => {
  await pool.query('DELETE FROM models WHERE id = $1 AND agency_id = $2', [req.params.id, req.agencyId]);
  res.json({ ok: true });
});

// ============ ACCOUNTS CRUD ============
app.get('/api/accounts', authMiddleware, async (req, res) => {
  const { rows } = await pool.query(`
    SELECT a.*, m.name as model_name FROM accounts a
    JOIN models m ON a.model_id = m.id WHERE (m.agency_id = $1 OR m.agency_id IS NULL) AND ($2::int[] IS NULL OR m.id = ANY($2::int[])) ORDER BY m.name, a.platform
  `, [req.agencyId, req.modelScope || null]);
  res.json(rows);
});

app.post('/api/accounts', authMiddleware, adminOnly, async (req, res) => {
  const { model_id, platform, handle, current_followers } = req.body;
  const { rows } = await pool.query('INSERT INTO accounts (model_id, platform, handle, current_followers) VALUES ($1, $2, $3, $4) RETURNING id', [model_id, platform, handle, current_followers || 0]);
  res.json({ id: rows[0].id });
});

app.delete('/api/accounts/:id', authMiddleware, adminOnly, async (req, res) => {
  await pool.query('DELETE FROM accounts WHERE id = $1 AND id IN (SELECT a.id FROM accounts a JOIN models m ON a.model_id = m.id WHERE m.agency_id = $2)', [req.params.id, req.agencyId]);
  res.json({ ok: true });
});

// ============ DAILY STATS ============
app.get('/api/stats', authMiddleware, async (req, res) => {
  const days = parseInt(req.query.days) || 7;
  const { rows } = await pool.query(`
    SELECT ds.*, a.handle, a.platform, a.current_followers, m.name as model_name
    FROM daily_stats ds
    JOIN accounts a ON ds.account_id = a.id
    JOIN models m ON a.model_id = m.id
    WHERE ds.date >= (CURRENT_DATE - $1 * INTERVAL '1 day')::date::text AND (m.agency_id = $2 OR m.agency_id IS NULL)
    ORDER BY ds.date DESC, m.name, a.platform
  `, [days, req.agencyId]);
  res.json(rows);
});

app.post('/api/stats', authMiddleware, adminOnly, async (req, res) => {
  const { account_id, date, new_followers } = req.body;
  const dateStr = date || new Date().toISOString().split('T')[0];
  await pool.query(`INSERT INTO daily_stats (account_id, date, new_followers) VALUES ($1, $2, $3)
    ON CONFLICT (account_id, date) DO UPDATE SET new_followers = $3`, [account_id, dateStr, new_followers]);
  await pool.query('UPDATE accounts SET current_followers = current_followers + $1 WHERE id = $2', [new_followers, account_id]);
  res.json({ ok: true });
});

// ============ TASKS CRUD ============
app.get('/api/tasks', authMiddleware, async (req, res) => {
  let query, params = [];
  const filterUserId = req.query.student_user_id || req.query.user_id;
  const aid = req.agencyId;
  const orderBy = `ORDER BY CASE t.priority WHEN 'urgent' THEN 0 ELSE 1 END, CASE t.status WHEN 'pending' THEN 0 WHEN 'in_progress' THEN 1 ELSE 2 END, t.deadline ASC NULLS LAST`;
  if (req.user.role === 'admin' || req.user.role === 'super_admin' || req.user.role === 'platform_admin') {
    if (filterUserId) {
      query = `SELECT t.*, u.display_name as assigned_name, c.display_name as creator_name
        FROM tasks t LEFT JOIN users u ON t.assigned_to_id = u.id LEFT JOIN users c ON t.created_by = c.id
        WHERE (t.assigned_to_id = $1 OR t.created_by = $1) AND (t.agency_id = $2 OR t.agency_id IS NULL) ${orderBy}`;
      params = [filterUserId, aid];
    } else {
      query = `SELECT t.*, u.display_name as assigned_name, c.display_name as creator_name
        FROM tasks t LEFT JOIN users u ON t.assigned_to_id = u.id LEFT JOIN users c ON t.created_by = c.id
        WHERE (t.agency_id = $1 OR t.agency_id IS NULL) ${orderBy}`;
      params = [aid];
    }
  } else if (req.user.role === 'student') {
    const sharedIds = await getSharedOutreachIds(req.user.id);
    query = `SELECT t.*, u.display_name as assigned_name, c.display_name as creator_name
      FROM tasks t LEFT JOIN users u ON t.assigned_to_id = u.id LEFT JOIN users c ON t.created_by = c.id
      WHERE (t.assigned_to_id = ANY($1) OR t.created_by = ANY($1)) AND (t.agency_id = $2 OR t.agency_id IS NULL) ${orderBy}`;
    params = [sharedIds, aid];
  } else {
    query = `SELECT t.*, u.display_name as assigned_name, c.display_name as creator_name
      FROM tasks t LEFT JOIN users u ON t.assigned_to_id = u.id LEFT JOIN users c ON t.created_by = c.id
      WHERE (t.assigned_to_id = $1 OR t.created_by = $1) AND (t.agency_id = $2 OR t.agency_id IS NULL) ${orderBy}`;
    params = [req.user.id, aid];
  }
  const { rows } = await pool.query(query, params);
  res.json(rows);
});

app.post('/api/tasks', authMiddleware, async (req, res) => {
  const { title, description, assigned_to_id, priority, deadline, notes } = req.body;
  if (!title) return res.status(400).json({ error: 'Titre requis' });
  // Non-admin ne peut assigner qu'à soi-même
  const assignTo = (req.user.role === 'admin' || req.user.role === 'super_admin' || req.user.role === 'platform_admin') ? (assigned_to_id || req.user.id) : req.user.id;
  const { rows } = await pool.query(
    'INSERT INTO tasks (title, description, created_by, assigned_to_id, priority, deadline, notes, agency_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *',
    [title, description, req.user.id, assignTo, priority || 'normal', deadline, notes, req.agencyId]);
  broadcast('task-new', rows[0]);
  if (assignTo && assignTo !== req.user.id) { try { await createNotification(assignTo, req.agencyId, 'task_assigned', 'Nouvelle tâche', title, '/tasks', { task_id: rows[0].id }); } catch(e) {} }
  res.json(rows[0]);
});

app.put('/api/tasks/:id', authMiddleware, async (req, res) => {
  const { status, title, description, priority, deadline, assigned_to_id, notes } = req.body;
  // Non-admin ne peut modifier que ses propres tâches
  if (req.user.role !== 'admin' && req.user.role !== 'super_admin' && req.user.role !== 'platform_admin') {
    const check = await pool.query('SELECT id FROM tasks WHERE id = $1 AND (assigned_to_id = $2 OR created_by = $2)', [req.params.id, req.user.id]);
    if (check.rows.length === 0) return res.status(403).json({ error: 'Accès refusé' });
  }
  await pool.query(`UPDATE tasks SET status = COALESCE($1, status), title = COALESCE($2, title),
    description = COALESCE($3, description), priority = COALESCE($4, priority),
    deadline = COALESCE($5, deadline), assigned_to_id = COALESCE($6, assigned_to_id),
    notes = COALESCE($7, notes) WHERE id = $8 AND agency_id = $9`,
    [status, title, description, priority, deadline, assigned_to_id, notes, req.params.id, req.agencyId]);
  broadcast('task-updated', { id: parseInt(req.params.id) });
  res.json({ ok: true });
});

app.delete('/api/tasks/:id', authMiddleware, async (req, res) => {
  if (req.user.role !== 'admin' && req.user.role !== 'super_admin' && req.user.role !== 'platform_admin') {
    const check = await pool.query('SELECT id FROM tasks WHERE id = $1 AND created_by = $2', [req.params.id, req.user.id]);
    if (check.rows.length === 0) return res.status(403).json({ error: 'Accès refusé' });
  }
  await pool.query('DELETE FROM tasks WHERE id = $1 AND agency_id = $2', [req.params.id, req.agencyId]);
  broadcast('task-deleted', { id: parseInt(req.params.id) });
  res.json({ ok: true });
});

// ============ CALLS CRUD ============
app.get('/api/calls', authMiddleware, adminOnly, async (req, res) => {
  const { rows } = await pool.query(`
    SELECT c.*, s.name as student_name FROM calls c
    JOIN students s ON c.student_id = s.id
    ORDER BY c.scheduled_at ASC
  `);
  res.json(rows);
});

app.post('/api/calls', authMiddleware, adminOnly, async (req, res) => {
  const { student_id, type, scheduled_at, notes } = req.body;
  const { rows } = await pool.query('INSERT INTO calls (student_id, type, scheduled_at, notes) VALUES ($1, $2, $3, $4) RETURNING id', [student_id, type, scheduled_at, notes]);
  res.json({ id: rows[0].id });
});

app.delete('/api/calls/:id', authMiddleware, adminOnly, async (req, res) => {
  await pool.query('DELETE FROM calls WHERE id = $1 AND agency_id = $2', [req.params.id, req.agencyId]);
  res.json({ ok: true });
});

// ============ DASHBOARD STATS ============
app.get('/api/dashboard', authMiddleware, async (req, res) => {
  const aid = req.agencyId;
  const totalFollowers = (await pool.query('SELECT COALESCE(SUM(a.current_followers), 0) as total FROM accounts a JOIN models m ON a.model_id = m.id WHERE (m.agency_id = $1 OR m.agency_id IS NULL)', [aid])).rows[0].total;
  const modelsCount = (await pool.query("SELECT COUNT(*) as count FROM models m WHERE m.status = 'active' AND (m.agency_id = $1 OR m.agency_id IS NULL)", [aid])).rows[0].count;
  const teamCount = (await pool.query('SELECT COUNT(*) as count FROM team_members WHERE (agency_id = $1 OR agency_id IS NULL)', [aid])).rows[0].count;
  const studentsCount = (await pool.query("SELECT COUNT(*) as count FROM students WHERE status = 'active' AND (agency_id = $1 OR agency_id IS NULL)", [aid])).rows[0].count;
  const todayStats = (await pool.query("SELECT COALESCE(SUM(ds.new_followers), 0) as today FROM daily_stats ds JOIN accounts a ON ds.account_id = a.id JOIN models m ON a.model_id = m.id WHERE ds.date = CURRENT_DATE::text AND (m.agency_id = $1 OR m.agency_id IS NULL)", [aid])).rows[0].today;
  const weekStats = (await pool.query("SELECT COALESCE(SUM(ds.new_followers), 0) as week FROM daily_stats ds JOIN accounts a ON ds.account_id = a.id JOIN models m ON a.model_id = m.id WHERE ds.date >= (CURRENT_DATE - INTERVAL '7 days')::date::text AND (m.agency_id = $1 OR m.agency_id IS NULL)", [aid])).rows[0].week;

  res.json({
    totalFollowers: parseInt(totalFollowers),
    modelsCount: parseInt(modelsCount),
    teamCount: parseInt(teamCount),
    studentsCount: parseInt(studentsCount),
    todayStats: parseInt(todayStats),
    weekStats: parseInt(weekStats)
  });
});

// ============ ADMIN SETTINGS ============
app.get('/api/settings', authMiddleware, adminOnly, async (req, res) => {
  const { rows } = await pool.query('SELECT key, value FROM settings WHERE agency_id = $1 OR agency_id IS NULL', [req.agencyId]);
  const settings = {};
  rows.forEach(r => settings[r.key] = r.value);
  res.json(settings);
});

app.put('/api/settings', authMiddleware, adminOnly, async (req, res) => {
  const entries = Object.entries(req.body);
  for (const [key, value] of entries) {
    // Try to update existing setting for this agency first
    const existing = await pool.query('SELECT key FROM settings WHERE key = $1 AND agency_id = $2', [key, req.agencyId]);
    if (existing.rows.length > 0) {
      await pool.query('UPDATE settings SET value = $1 WHERE key = $2 AND agency_id = $3', [String(value), key, req.agencyId]);
    } else {
      await pool.query('INSERT INTO settings (key, value, agency_id) VALUES ($1, $2, $3)', [key, String(value), req.agencyId]);
    }
  }
  res.json({ ok: true });
});

app.put('/api/users/:id/role', authMiddleware, adminOnly, async (req, res) => {
  const { role } = req.body;
  if (parseInt(req.params.id) === req.user.id) return res.status(400).json({ error: 'Tu ne peux pas changer ton propre rôle' });
  const { rowCount } = await pool.query('UPDATE users SET role = $1 WHERE id = $2 AND agency_id = $3', [role, req.params.id, req.agencyId]);
  // le rôle lu à la connexion vient de agency_memberships : on le garde aligné
  if (rowCount) await pool.query('UPDATE agency_memberships SET role = $1 WHERE user_id = $2 AND agency_id = $3', [role, req.params.id, req.agencyId]).catch(() => {});
  res.json({ ok: true });
});

app.put('/api/users/:id/display_name', authMiddleware, adminOnly, async (req, res) => {
  const { display_name } = req.body;
  await pool.query('UPDATE users SET display_name = $1 WHERE id = $2 AND agency_id = $3', [display_name, req.params.id, req.agencyId]);
  res.json({ ok: true });
});

app.put('/api/users/:id/email', authMiddleware, adminOnly, async (req, res) => {
  const { email } = req.body;
  if (!isValidEmail(email)) return res.status(400).json({ error: 'Email invalide' });
  // Check uniqueness within agency
  const exists = (await pool.query('SELECT id FROM users WHERE email = $1 AND agency_id = $2 AND id != $3', [email, req.agencyId, req.params.id])).rows[0];
  if (exists) return res.status(409).json({ error: 'Email déjà utilisé par un autre membre' });
  await pool.query('UPDATE users SET email = $1 WHERE id = $2 AND agency_id = $3', [email, req.params.id, req.agencyId]);
  res.json({ ok: true });
});

app.put('/api/users/:id/avatar', authMiddleware, adminOnly, async (req, res) => {
  const { avatar_url } = req.body;
  await pool.query('UPDATE users SET avatar_url = $1 WHERE id = $2 AND agency_id = $3', [avatar_url, req.params.id, req.agencyId]);
  res.json({ ok: true });
});

app.delete('/api/users/:id/avatar', authMiddleware, adminOnly, async (req, res) => {
  await pool.query('UPDATE users SET avatar_url = NULL WHERE id = $1 AND agency_id = $2', [req.params.id, req.agencyId]);
  res.json({ ok: true });
});

app.put('/api/models/:id', authMiddleware, adminOnly, async (req, res) => {
  const { name, platforms, status, drive_folder, drive_contract, lifecycle_status } = req.body;
  await pool.query(`UPDATE models SET
    name = COALESCE($1, name), platforms = COALESCE($2, platforms), status = COALESCE($3, status),
    drive_folder = COALESCE($4, drive_folder), drive_contract = COALESCE($5, drive_contract),
    lifecycle_status = COALESCE($7, lifecycle_status) WHERE id = $6 AND agency_id = $8`,
    [name, platforms ? JSON.stringify(platforms) : null, status, drive_folder, drive_contract, req.params.id, lifecycle_status, req.agencyId]);
  res.json({ ok: true });
});

// ============ MODEL CONTENT PLANNING ============
app.get('/api/models/:id/planning', authMiddleware, async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM model_content_planning WHERE model_id = $1 ORDER BY created_at DESC', [req.params.id]);
  res.json(rows);
});

app.post('/api/models/:id/planning', authMiddleware, adminOnly, async (req, res) => {
  const { label, drive_link } = req.body;
  if (!label || !drive_link) return res.status(400).json({ error: 'Label et lien requis' });
  const { rows } = await pool.query('INSERT INTO model_content_planning (model_id, label, drive_link) VALUES ($1, $2, $3) RETURNING *', [req.params.id, label, drive_link]);
  res.json(rows[0]);
});

app.delete('/api/model-planning/:id', authMiddleware, adminOnly, async (req, res) => {
  await pool.query('DELETE FROM model_content_planning WHERE id = $1', [req.params.id]);
  res.json({ ok: true });
});

app.put('/api/accounts/:id', authMiddleware, adminOnly, async (req, res) => {
  const { handle, current_followers } = req.body;
  if (current_followers !== undefined) {
    await pool.query(`UPDATE accounts SET previous_followers = current_followers, current_followers = $1, handle = COALESCE($2, handle) WHERE id = $3 AND id IN (SELECT a.id FROM accounts a JOIN models m ON a.model_id = m.id WHERE m.agency_id = $4)`,
      [current_followers, handle, req.params.id, req.agencyId]);
  } else {
    await pool.query(`UPDATE accounts SET handle = COALESCE($1, handle) WHERE id = $2 AND id IN (SELECT a.id FROM accounts a JOIN models m ON a.model_id = m.id WHERE m.agency_id = $3)`,
      [handle, req.params.id, req.agencyId]);
  }
  res.json({ ok: true });
});

// Reset all passwords for a role
app.post('/api/admin/reset-passwords', authMiddleware, adminOnly, async (req, res) => {
  const { role, new_password } = req.body;
  if (!new_password || new_password.length < 8) return res.status(400).json({ error: 'Mot de passe trop court (min 8 caractères)' });
  const hash = bcrypt.hashSync(new_password, 10);
  const result = await pool.query('UPDATE users SET password = $1 WHERE role = $2 AND id != $3', [hash, role, req.user.id]);
  res.json({ ok: true, updated: result.rowCount });
});

// Import CSV leads
app.post('/api/admin/import-csv', authMiddleware, adminOnly, async (req, res) => {
  try {
    // Créer Gaby si elle n'existe pas
    let gaby = (await pool.query("SELECT id FROM users WHERE username = 'gaby'")).rows[0];
    if (!gaby) {
      const gabyPwd = crypto.randomBytes(12).toString('base64url').substring(0, 16);
      const hash = bcrypt.hashSync(gabyPwd, 10);
      console.log('[IMPORT CSV] User "gaby" créé avec mdp:', gabyPwd);
      gaby = (await pool.query(
        "INSERT INTO users (username, password, display_name, role) VALUES ('gaby', $1, 'Gaby', 'outreach') RETURNING id", [hash]
      )).rows[0];
      // Créer aussi comme team member
      await pool.query(
        "INSERT INTO team_members (user_id, name, role, shift, models_assigned, platform, contact, status) VALUES ($1, 'Gaby', 'outreach', '09h-17h', '[]', 'Instagram', null, 'online')",
        [gaby.id]
      );
    }

    // Lire le CSV
    const csvPath = path.join(__dirname, 'public', 'data.csv');
    if (!fs.existsSync(csvPath)) return res.status(404).json({ error: 'Fichier data.csv introuvable' });

    const content = fs.readFileSync(csvPath, 'utf8');
    const lines = content.split('\n').filter(l => l.trim());

    // Mapping des statuts CSV → app
    const statusMap = {
      'sent': 'sent',
      'to send': 'to-send',
      'talking - cold': 'talking-cold',
      'talking - warm': 'talking-warm',
      'call booked': 'call-booked',
      'signed': 'signed'
    };

    // Colonnes: Username, link, Type, Status, Script, Account, Notes, (vides...), reply rate, %
    // Le lien IG peut contenir "==" donc on parse intelligemment les 7 premières colonnes
    let imported = 0;
    let updated = 0;
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      // Extraire username (avant la première virgule)
      const firstComma = line.indexOf(',');
      if (firstComma === -1) continue;
      const username = line.substring(0, firstComma).replace(/"/g, '').trim();
      if (!username) continue;

      // Extraire le lien (entre première et deuxième virgule — peut contenir ==)
      const afterUsername = line.substring(firstComma + 1);
      // Le lien finit avant ",Type" — chercher le pattern après le lien IG
      const linkMatch = afterUsername.match(/^(https?:\/\/[^,]*(?:={0,2})),(.*)/);
      let igLink = '', rest = afterUsername;
      if (linkMatch) {
        igLink = linkMatch[1].replace(/"/g, '').trim();
        rest = linkMatch[2];
      } else {
        // Pas de lien, tout est dans rest
        rest = afterUsername;
      }

      // Parser le reste : Type, Status, Script, Account, Notes
      const restCols = rest.split(',');
      const leadType = (restCols[0] || '').replace(/"/g, '').trim().toLowerCase() || 'model';
      const rawStatus = (restCols[1] || '').replace(/"/g, '').trim().toLowerCase();
      const script = (restCols[2] || '').replace(/"/g, '').trim();
      const account = (restCols[3] || '').replace(/"/g, '').trim();
      const notes = (restCols[4] || '').replace(/"/g, '').trim();

      const status = statusMap[rawStatus] || 'sent';

      // Vérifier si le lead existe déjà
      const exists = await pool.query(
        'SELECT id FROM outreach_leads WHERE username = $1 AND user_id = $2', [username, gaby.id]
      );

      if (exists.rows.length > 0) {
        // Mettre à jour le lead existant avec les bonnes données
        await pool.query(
          `UPDATE outreach_leads SET ig_link = $1, lead_type = $2, status = $3, script_used = $4, ig_account_used = $5, notes = $6, updated_at = NOW() WHERE id = $7`,
          [igLink, leadType, status, script, account, notes, exists.rows[0].id]
        );
        updated++;
      } else {
        await pool.query(
          'INSERT INTO outreach_leads (user_id, username, ig_link, lead_type, script_used, ig_account_used, notes, status) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
          [gaby.id, username, igLink, leadType, script, account, notes, status]
        );
        imported++;
      }
    }

    broadcast('lead-added', { bulk: true });
    res.json({ ok: true, imported, updated, total: lines.length - 1, user: 'Gaby' });
  } catch (e) {
    console.error('Import error:', e);
    res.status(500).json({ error: 'Erreur lors de l\'import' });
  }
});

// ============ CHATTER SHIFTS ============

// Get shifts — chatter voit ses propres shifts, admin voit tout
app.get('/api/shifts', authMiddleware, async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 25));
  const offset = (page - 1) * limit;
  if (req.user.role === 'chatter') {
    const { rows: countRows } = await pool.query('SELECT COUNT(*) as total FROM chatter_shifts WHERE user_id = $1 AND (agency_id = $2 OR agency_id IS NULL)', [req.user.id, req.agencyId]);
    const total = parseInt(countRows[0].total);
    const { rows } = await pool.query('SELECT * FROM chatter_shifts WHERE user_id = $1 AND (agency_id = $2 OR agency_id IS NULL) ORDER BY date DESC, created_at DESC LIMIT $3 OFFSET $4', [req.user.id, req.agencyId, limit, offset]);
    return res.json({ data: rows, page, limit, total, totalPages: Math.ceil(total / limit) });
  }
  if (req.user.role === 'admin' || req.user.role === 'super_admin' || req.user.role === 'platform_admin' || req.user.role === 'platform_admin') {
    const sc = await finScope(req);
    const { rows: countRows } = await pool.query(`SELECT COUNT(*) as total FROM chatter_shifts WHERE (agency_id = $1 OR agency_id IS NULL) AND ${sc.shifts}`, [req.agencyId]);
    const total = parseInt(countRows[0].total);
    const { rows } = await pool.query(`
      SELECT cs.*, u.display_name as chatter_name
      FROM chatter_shifts cs
      JOIN users u ON cs.user_id = u.id
      WHERE (cs.agency_id = $3 OR cs.agency_id IS NULL) AND ${sc.shifts.replace(/model_name/g, 'cs.model_name')}
      ORDER BY cs.date DESC, cs.created_at DESC
      LIMIT $1 OFFSET $2
    `, [limit, offset, req.agencyId]);
    return res.json({ data: rows, page, limit, total, totalPages: Math.ceil(total / limit) });
  }
  res.status(403).json({ error: 'Accès refusé' });
});

// Add shift report
app.post('/api/shifts', authMiddleware, async (req, res) => {
  if (req.user.role !== 'chatter' && req.user.role !== 'admin' && req.user.role !== 'super_admin' && req.user.role !== 'platform_admin') return res.status(403).json({ error: 'Accès refusé' });
  let { date, model_name, ppv_total, tips_total, shift_notes } = req.body;
  if (!model_name) return res.status(400).json({ error: 'Modèle requis' });
  // chatteur suivi par l'API Reveal : ses ventes arrivent toutes seules, on ignore la saisie (évite le double comptage)
  if (await require('./routes/reveal').revealManagesUser(req.user.id, req.agencyId)) { ppv_total = 0; tips_total = 0; }
  const shiftDate = date || new Date().toISOString().split('T')[0];
  const { rows } = await pool.query(
    'INSERT INTO chatter_shifts (user_id, date, model_name, ppv_total, tips_total, shift_notes, agency_id) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *',
    [req.user.id, shiftDate, model_name, ppv_total || 0, tips_total || 0, shift_notes, req.agencyId]
  );
  broadcast('shift-added', rows[0]);
  // Check revenue objective alert
  checkRevenueObjectiveAlert(model_name, shiftDate).catch(e => console.log('Revenue alert error:', e.message));
  res.json(rows[0]);
});

// Delete shift
app.delete('/api/shifts/:id', authMiddleware, async (req, res) => {
  if (req.user.role === 'chatter') {
    const check = await pool.query('SELECT id FROM chatter_shifts WHERE id = $1 AND user_id = $2', [req.params.id, req.user.id]);
    if (check.rows.length === 0) return res.status(403).json({ error: 'Ce shift ne t\'appartient pas' });
  } else if (req.user.role !== 'admin' && req.user.role !== 'super_admin' && req.user.role !== 'platform_admin') {
    return res.status(403).json({ error: 'Accès refusé' });
  }
  await pool.query('DELETE FROM chatter_shifts WHERE id = $1', [req.params.id]);
  broadcast('shift-deleted', { id: parseInt(req.params.id) });
  res.json({ ok: true });
});

// Stats chatter perso
app.get('/api/shifts/my-stats', authMiddleware, async (req, res) => {
  if (req.user.role !== 'chatter' && req.user.role !== 'admin' && req.user.role !== 'super_admin' && req.user.role !== 'platform_admin') return res.status(403).json({ error: 'Accès refusé' });
  const uid = req.user.id;
  const today = (await pool.query("SELECT COALESCE(SUM(ppv_total), 0) as ppv, COALESCE(SUM(tips_total), 0) as tips, COUNT(*) as shifts FROM chatter_shifts WHERE user_id = $1 AND date = CURRENT_DATE::text", [uid])).rows[0];
  const week = (await pool.query("SELECT COALESCE(SUM(ppv_total), 0) as ppv, COALESCE(SUM(tips_total), 0) as tips, COUNT(*) as shifts FROM chatter_shifts WHERE user_id = $1 AND date >= (CURRENT_DATE - INTERVAL '7 days')::date::text", [uid])).rows[0];
  const total = (await pool.query("SELECT COALESCE(SUM(ppv_total), 0) as ppv, COALESCE(SUM(tips_total), 0) as tips, COUNT(*) as shifts FROM chatter_shifts WHERE user_id = $1", [uid])).rows[0];
  res.json({
    today: { ppv: parseFloat(today.ppv), tips: parseFloat(today.tips), revenue: parseFloat(today.ppv) + parseFloat(today.tips), shifts: parseInt(today.shifts) },
    week: { ppv: parseFloat(week.ppv), tips: parseFloat(week.tips), revenue: parseFloat(week.ppv) + parseFloat(week.tips), shifts: parseInt(week.shifts) },
    total: { ppv: parseFloat(total.ppv), tips: parseFloat(total.tips), revenue: parseFloat(total.ppv) + parseFloat(total.tips), shifts: parseInt(total.shifts) }
  });
});

// Stats admin globales chatters
app.get('/api/shifts/admin-stats', authMiddleware, adminOnly, async (req, res) => {
  const sc = await finScope(req);
  const { rows } = await pool.query(`
    SELECT
      u.id as user_id,
      u.display_name as chatter_name,
      COALESCE(SUM(cs.ppv_total), 0) as total_ppv,
      COALESCE(SUM(cs.tips_total), 0) as total_tips,
      COALESCE(SUM(cs.ppv_total) + SUM(cs.tips_total), 0) as total_revenue,
      COUNT(cs.id) as total_shifts,
      COALESCE(SUM(CASE WHEN cs.date = CURRENT_DATE::text THEN cs.ppv_total ELSE 0 END), 0) as today_ppv,
      COALESCE(SUM(CASE WHEN cs.date = CURRENT_DATE::text THEN cs.tips_total ELSE 0 END), 0) as today_tips,
      COALESCE(SUM(CASE WHEN cs.date >= (CURRENT_DATE - INTERVAL '7 days')::date::text THEN cs.ppv_total ELSE 0 END), 0) as week_ppv,
      COALESCE(SUM(CASE WHEN cs.date >= (CURRENT_DATE - INTERVAL '7 days')::date::text THEN cs.tips_total ELSE 0 END), 0) as week_tips
    FROM users u
    LEFT JOIN chatter_shifts cs ON cs.user_id = u.id AND ${sc.shifts.replace(/model_name/g, 'cs.model_name')}
    WHERE u.role = 'chatter' AND (u.agency_id = $1 OR u.agency_id IS NULL)
    GROUP BY u.id, u.display_name
    ${req.modelScope ? 'HAVING COUNT(cs.id) > 0' : ''}
    ORDER BY total_revenue DESC
  `, [req.agencyId]);
  res.json(rows);
});

// ============ VA SECTION ============

// Recurring tasks — list for current user (VA sees own, admin sees all)
app.get('/api/recurring-tasks', authMiddleware, async (req, res) => {
  try {
    var aid = req.agencyId;
    var isAdm = ['admin','super_admin','platform_admin'].includes(req.user.role);
    var where = isAdm ? '(rt.agency_id = $1 OR rt.agency_id IS NULL)' : '(rt.agency_id = $1 OR rt.agency_id IS NULL) AND (rt.assigned_to_id = $2 OR rt.assigned_to_id IS NULL AND rt.assigned_role = $3)';
    var params = isAdm ? [aid] : [aid, req.user.id, req.user.role];
    var result = await pool.query('SELECT rt.*, u.display_name as assigned_name FROM recurring_tasks rt LEFT JOIN users u ON rt.assigned_to_id = u.id WHERE ' + where + ' AND rt.active = true ORDER BY rt.frequency, rt.title', params);
    // Get today's completions
    var completions = await pool.query('SELECT task_id FROM recurring_task_completions WHERE user_id = $1 AND completed_date = CURRENT_DATE', [req.user.id]);
    var completedIds = completions.rows.map(function(r) { return r.task_id; });
    res.json(result.rows.map(function(r) { r.completed_today = completedIds.indexOf(r.id) !== -1; return r; }));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Admin: create recurring task
app.post('/api/recurring-tasks', authMiddleware, adminOnly, async (req, res) => {
  try {
    var { title, description, frequency, assigned_to_id, assigned_role, day_of_week, day_of_month } = req.body;
    var result = await pool.query(
      'INSERT INTO recurring_tasks (agency_id, title, description, frequency, assigned_to_id, assigned_role, day_of_week, day_of_month) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *',
      [req.agencyId, title, description || null, frequency || 'daily', assigned_to_id || null, assigned_role || 'va', day_of_week || null, day_of_month || null]
    );
    res.json(result.rows[0]);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Admin: delete recurring task
app.delete('/api/recurring-tasks/:id', authMiddleware, adminOnly, async (req, res) => {
  await pool.query('DELETE FROM recurring_tasks WHERE id = $1 AND agency_id = $2', [req.params.id, req.agencyId]);
  res.json({ ok: true });
});

// Complete a recurring task for today
app.post('/api/recurring-tasks/:id/complete', authMiddleware, async (req, res) => {
  try {
    await pool.query('INSERT INTO recurring_task_completions (task_id, user_id) VALUES ($1, $2) ON CONFLICT (task_id, user_id, completed_date) DO NOTHING', [req.params.id, req.user.id]);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Uncomplete a recurring task
app.delete('/api/recurring-tasks/:id/complete', authMiddleware, async (req, res) => {
  await pool.query('DELETE FROM recurring_task_completions WHERE task_id = $1 AND user_id = $2 AND completed_date = CURRENT_DATE', [req.params.id, req.user.id]);
  res.json({ ok: true });
});

// Content library — list with filters
app.get('/api/content-library', authMiddleware, async (req, res) => {
  try {
    var aid = req.agencyId;
    var where = '(cl.agency_id = $1 OR cl.agency_id IS NULL)';
    var params = [aid];
    var idx = 2;
    if (req.query.model_id) { where += ' AND cl.model_id = $' + idx; params.push(req.query.model_id); idx++; }
    if (req.query.status) { where += ' AND cl.status = $' + idx; params.push(req.query.status); idx++; }
    var result = await pool.query('SELECT cl.*, m.name as model_name, u.display_name as added_by_name FROM content_library cl LEFT JOIN models m ON cl.model_id = m.id LEFT JOIN users u ON cl.added_by = u.id WHERE ' + where + ' ORDER BY cl.created_at DESC', params);
    res.json(result.rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Content library — add item (link)
app.post('/api/content-library', authMiddleware, async (req, res) => {
  try {
    var { model_id, title, external_url, content_type, platforms, status, caption, tags } = req.body;
    if (!title || !external_url) return res.status(400).json({ error: 'Title and URL required' });
    var result = await pool.query(
      'INSERT INTO content_library (agency_id, model_id, added_by, title, external_url, content_type, platforms, status, caption, tags) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *',
      [req.agencyId, model_id || null, req.user.id, title, external_url, content_type || 'image', JSON.stringify(platforms || []), status || 'to_sort', caption || null, JSON.stringify(tags || [])]
    );
    res.json(result.rows[0]);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Content library — update
app.put('/api/content-library/:id', authMiddleware, async (req, res) => {
  try {
    var { title, external_url, content_type, platforms, status, caption, tags } = req.body;
    await pool.query(
      'UPDATE content_library SET title=COALESCE($1,title), external_url=COALESCE($2,external_url), content_type=COALESCE($3,content_type), platforms=COALESCE($4,platforms), status=COALESCE($5,status), caption=COALESCE($6,caption), tags=COALESCE($7,tags), updated_at=NOW() WHERE id=$8 AND agency_id=$9',
      [title, external_url, content_type, platforms ? JSON.stringify(platforms) : null, status, caption, tags ? JSON.stringify(tags) : null, req.params.id, req.agencyId]
    );
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Content library — delete (archive)
app.delete('/api/content-library/:id', authMiddleware, async (req, res) => {
  var isAdm = ['admin','super_admin','platform_admin'].includes(req.user.role);
  if (isAdm) {
    await pool.query('DELETE FROM content_library WHERE id = $1 AND agency_id = $2', [req.params.id, req.agencyId]);
  } else {
    await pool.query("UPDATE content_library SET status = 'archived' WHERE id = $1 AND agency_id = $2", [req.params.id, req.agencyId]);
  }
  res.json({ ok: true });
});

// VA compensation — get config + current month calculation
app.get('/api/va/compensation', authMiddleware, async (req, res) => {
  try {
    var uid = req.query.user_id || req.user.id;
    var aid = req.agencyId;
    var config = await pool.query('SELECT * FROM va_compensation WHERE user_id = $1 AND agency_id = $2', [uid, aid]);
    var comp = config.rows[0] || { comp_type: 'hourly', hourly_rate: 0, fixed_monthly: 0, bonuses: [] };
    // Calculate hours worked this month from shift_clocks
    var monthStart = new Date().toISOString().slice(0, 7) + '-01';
    var hours = await pool.query("SELECT COALESCE(SUM(duration_minutes), 0) as total_minutes FROM shift_clocks WHERE user_id = $1 AND clock_in >= $2::date", [uid, monthStart]);
    var totalMinutes = parseInt(hours.rows[0].total_minutes);
    var totalHours = Math.round(totalMinutes / 60 * 100) / 100;
    var due = 0;
    if (comp.comp_type === 'hourly' || comp.comp_type === 'hourly_plus_bonus') due = totalHours * parseFloat(comp.hourly_rate);
    else if (comp.comp_type === 'fixed_monthly') due = parseFloat(comp.fixed_monthly);
    res.json({ config: comp, hoursWorked: totalHours, minutesWorked: totalMinutes, amountDue: Math.round(due * 100) / 100 });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// VA compensation — save config (admin)
app.put('/api/va/compensation/:userId', authMiddleware, adminOnly, async (req, res) => {
  try {
    var { comp_type, hourly_rate, fixed_monthly, bonuses, custom_description } = req.body;
    await pool.query(
      `INSERT INTO va_compensation (agency_id, user_id, comp_type, hourly_rate, fixed_monthly, bonuses, custom_description)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (user_id) DO UPDATE SET comp_type=EXCLUDED.comp_type, hourly_rate=EXCLUDED.hourly_rate, fixed_monthly=EXCLUDED.fixed_monthly, bonuses=EXCLUDED.bonuses, custom_description=EXCLUDED.custom_description, updated_at=NOW()`,
      [req.agencyId, req.params.userId, comp_type || 'hourly', hourly_rate || 0, fixed_monthly || 0, JSON.stringify(bonuses || []), custom_description || null]
    );
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// VA payments — history
app.get('/api/va/payments', authMiddleware, async (req, res) => {
  try {
    var uid = req.query.user_id || req.user.id;
    var result = await pool.query('SELECT * FROM va_payments WHERE user_id = $1 AND agency_id = $2 ORDER BY month DESC', [uid, req.agencyId]);
    res.json(result.rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// VA payments — create/mark paid (admin)
app.post('/api/va/payments', authMiddleware, adminOnly, async (req, res) => {
  try {
    var { user_id, month, amount, hours_worked, bonus_amount, status, notes } = req.body;
    var result = await pool.query(
      'INSERT INTO va_payments (agency_id, user_id, month, amount, hours_worked, bonus_amount, status, notes, paid_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *',
      [req.agencyId, user_id, month, amount || 0, hours_worked || 0, bonus_amount || 0, status || 'paid', notes || null, status === 'paid' ? new Date() : null]
    );
    res.json(result.rows[0]);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// VA planning — weekly clock data
app.get('/api/va/weekly-clocks', authMiddleware, async (req, res) => {
  try {
    var uid = req.query.user_id || req.user.id;
    var offset = parseInt(req.query.offset) || 0;
    var result = await pool.query(
      `SELECT id, clock_in, clock_out, duration_minutes FROM shift_clocks
       WHERE user_id = $1 AND clock_in >= (CURRENT_DATE - INTERVAL '` + (7 * offset + 6) + ` days')::date
       AND clock_in < (CURRENT_DATE - INTERVAL '` + (7 * (offset - 1) - 1) + ` days')::date
       ORDER BY clock_in ASC`,
      [uid]
    );
    res.json(result.rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ============ REAL-TIME CHATTER SHIFTS ============

// Start a new shift
app.post('/api/chatter-shifts/start', authMiddleware, async (req, res) => {
  try {
    var { model_ids, planned_duration_hours } = req.body;
    var uid = req.user.id;
    var aid = req.agencyId;

    // Check no active shift for this user
    var active = await pool.query("SELECT id FROM chatter_shifts WHERE user_id = $1 AND shift_status = 'active'", [uid]);
    if (active.rows.length > 0) return res.status(400).json({ error: 'A shift is already active' });

    var duration = parseFloat(planned_duration_hours) || 4;
    var now = new Date();
    var plannedEnd = new Date(now.getTime() + duration * 3600000);
    var modelNames = [];
    if (model_ids && model_ids.length > 0) {
      var mRes = await pool.query('SELECT name FROM models WHERE id = ANY($1)', [model_ids]);
      modelNames = mRes.rows.map(function(r) { return r.name; });
    }

    var result = await pool.query(
      `INSERT INTO chatter_shifts (user_id, date, model_name, start_time, planned_end_time, model_ids, shift_status, agency_id)
       VALUES ($1, $2, $3, $4, $5, $6, 'active', $7) RETURNING *`,
      [uid, now.toISOString().slice(0, 10), modelNames.join(', ') || '-', now, plannedEnd, JSON.stringify(model_ids || []), aid]
    );

    broadcast('shift-started', { shift: result.rows[0], user_name: req.user.display_name });
    logActivity(uid, req.user.display_name, 'clock-in', null, null, 'Shift started — ' + (modelNames.join(', ') || 'No model'), aid);
    res.json(result.rows[0]);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Update shift in progress (live revenue updates)
app.post('/api/chatter-shifts/:id/update', authMiddleware, async (req, res) => {
  try {
    var { ppv_total, tips_total, ppv_count, ppv_sold, shift_notes } = req.body;
    if (await require('./routes/reveal').revealManagesUser(req.user.id, req.agencyId)) { ppv_total = null; tips_total = null; ppv_count = null; ppv_sold = null; }
    await pool.query(
      `UPDATE chatter_shifts SET ppv_total = COALESCE($1, ppv_total), tips_total = COALESCE($2, tips_total),
       ppv_count = COALESCE($3, ppv_count), ppv_sold = COALESCE($4, ppv_sold), shift_notes = COALESCE($5, shift_notes)
       WHERE id = $6 AND user_id = $7 AND shift_status = 'active'`,
      [ppv_total, tips_total, ppv_count, ppv_sold, shift_notes, req.params.id, req.user.id]
    );
    var updated = await pool.query('SELECT * FROM chatter_shifts WHERE id = $1', [req.params.id]);
    if (updated.rows.length > 0) broadcast('shift-updated', { shift: updated.rows[0], user_name: req.user.display_name });
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// End shift
app.post('/api/chatter-shifts/:id/end', authMiddleware, async (req, res) => {
  try {
    var { handover_notes } = req.body;
    var now = new Date();
    var result = await pool.query(
      `UPDATE chatter_shifts SET end_time = $1, shift_status = 'completed', handover_notes = $2
       WHERE id = $3 AND user_id = $4 AND shift_status = 'active' RETURNING *`,
      [now, handover_notes || null, req.params.id, req.user.id]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'No active shift found' });
    var shift = result.rows[0];
    var duration = Math.round((now - new Date(shift.start_time)) / 60000);
    broadcast('shift-ended', { shift: shift, user_name: req.user.display_name, duration: duration });
    logActivity(req.user.id, req.user.display_name, 'clock-out', null, null, 'Shift ended — ' + duration + 'min — $' + (parseFloat(shift.ppv_total) + parseFloat(shift.tips_total)).toFixed(2), req.agencyId);
    res.json({ shift: shift, duration: duration });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Get all active shifts (admin dashboard)
app.get('/api/chatter-shifts/active', authMiddleware, async (req, res) => {
  try {
    var sc = await finScope(req);
    var result = await pool.query(
      `SELECT cs.*, u.display_name as chatter_name, u.avatar_url
       FROM chatter_shifts cs JOIN users u ON cs.user_id = u.id
       WHERE cs.shift_status = 'active' AND (cs.agency_id = $1 OR cs.agency_id IS NULL) AND ${sc.shifts.replace(/model_name/g, 'cs.model_name')}
       ORDER BY cs.start_time ASC`,
      [req.agencyId]
    );
    res.json(result.rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Get my current active shift
app.get('/api/chatter-shifts/mine/current', authMiddleware, async (req, res) => {
  try {
    var result = await pool.query("SELECT * FROM chatter_shifts WHERE user_id = $1 AND shift_status = 'active' LIMIT 1", [req.user.id]);
    res.json(result.rows[0] || null);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Chatter detailed stats (for chatter profile card)
app.get('/api/chatter-shifts/stats/:userId', authMiddleware, async (req, res) => {
  try {
    var uid = req.params.userId;
    var aid = req.agencyId;
    var [total, monthly, recent] = await Promise.all([
      pool.query('SELECT COALESCE(SUM(ppv_total + tips_total), 0) as revenue, COALESCE(SUM(ppv_total), 0) as ppv, COALESCE(SUM(tips_total), 0) as tips, COUNT(*) as shifts, COALESCE(SUM(ppv_count), 0) as ppv_sent, COALESCE(SUM(ppv_sold), 0) as ppv_sold FROM chatter_shifts WHERE user_id = $1 AND (agency_id = $2 OR agency_id IS NULL)', [uid, aid]),
      pool.query("SELECT TO_CHAR(date::date, 'YYYY-MM-DD') as day, SUM(ppv_total + tips_total) as revenue FROM chatter_shifts WHERE user_id = $1 AND date >= (CURRENT_DATE - INTERVAL '30 days')::date::text AND (agency_id = $2 OR agency_id IS NULL) GROUP BY day ORDER BY day", [uid, aid]),
      pool.query('SELECT * FROM chatter_shifts WHERE user_id = $1 AND (agency_id = $2 OR agency_id IS NULL) ORDER BY created_at DESC LIMIT 10', [uid, aid])
    ]);
    res.json({ totals: total.rows[0], monthly: monthly.rows, recent: recent.rows });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ============ OUTREACH LEADS ============

// Get leads — outreach voit ses propres leads, admin voit tout
app.get('/api/leads', authMiddleware, async (req, res) => {
  if (req.user.role !== 'outreach' && req.user.role !== 'admin' && req.user.role !== 'super_admin' && req.user.role !== 'platform_admin') return res.status(403).json({ error: 'Accès refusé' });
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 25));
  const offset = (page - 1) * limit;
  const aid = req.agencyId;
  const { rows } = await pool.query(`
    SELECT ol.*, u.display_name as agent_name
    FROM outreach_leads ol
    JOIN users u ON ol.user_id = u.id
    WHERE (ol.agency_id = $1 OR ol.agency_id IS NULL)
    ORDER BY ol.created_at DESC
  `, [aid]);
  res.json(rows);
});

// Add lead
app.post('/api/leads', authMiddleware, async (req, res) => {
  if (req.user.role !== 'outreach' && req.user.role !== 'admin' && req.user.role !== 'super_admin' && req.user.role !== 'platform_admin') return res.status(403).json({ error: 'Accès refusé' });
  const { username, ig_link, lead_type, script_used, ig_account_used, notes, status } = req.body;
  if (!username) return res.status(400).json({ error: 'Username requis' });
  const cleanUsername = username.replace(/^@/, '');
  const exists = await pool.query("SELECT id, status FROM outreach_leads WHERE LOWER(REPLACE(username, '@', '')) = LOWER($1) AND (agency_id = $2 OR agency_id IS NULL)", [cleanUsername, req.agencyId]);
  if (exists.rows.length > 0) return res.status(409).json({ error: `Ce lead existe déjà (statut : ${exists.rows[0].status})` });
  const { rows } = await pool.query(
    'INSERT INTO outreach_leads (user_id, username, ig_link, lead_type, script_used, ig_account_used, notes, status, agency_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *',
    [req.user.id, username, ig_link, lead_type || 'model', script_used, ig_account_used, notes, status || 'to-send', req.agencyId]
  );
  broadcast('lead-added', { ...rows[0], by: req.user.id });
  res.json(rows[0]);
});

// Bulk update leads (MUST be before /:id to avoid Express matching "bulk-update" as an id)
app.put('/api/leads/bulk-update', authMiddleware, async (req, res) => {
  if (req.user.role !== 'outreach' && req.user.role !== 'admin' && req.user.role !== 'super_admin' && req.user.role !== 'platform_admin') return res.status(403).json({ error: 'Accès refusé' });
  const { ids, script_used, ig_account_used } = req.body;
  if (!ids || !Array.isArray(ids) || ids.length === 0) return res.status(400).json({ error: 'ids requis' });
  const sets = [];
  const params = [];
  let pi = 1;
  if (script_used !== undefined) { sets.push(`script_used = $${pi++}`); params.push(script_used); }
  if (ig_account_used !== undefined) { sets.push(`ig_account_used = $${pi++}`); params.push(ig_account_used); }
  if (sets.length === 0) return res.status(400).json({ error: 'Rien à modifier' });
  sets.push('updated_at = NOW()');
  params.push(ids);
  pi++;
  params.push(req.agencyId);
  await pool.query(`UPDATE outreach_leads SET ${sets.join(', ')} WHERE id = ANY($${pi - 1}) AND agency_id = $${pi}`, params);
  broadcast('leads-bulk-updated', { ids, script_used, ig_account_used, by: req.user.id });
  res.json({ ok: true, updated: ids.length });
});

// Update lead
app.put('/api/leads/:id', authMiddleware, async (req, res) => {
  if (req.user.role !== 'outreach' && req.user.role !== 'admin' && req.user.role !== 'super_admin' && req.user.role !== 'platform_admin') return res.status(403).json({ error: 'Accès refusé' });
  const { status, notes, lead_type, script_used, ig_account_used } = req.body;
  await pool.query(`UPDATE outreach_leads SET status = COALESCE($1, status), notes = COALESCE($2, notes),
    lead_type = COALESCE($3, lead_type), script_used = COALESCE($4, script_used),
    ig_account_used = COALESCE($5, ig_account_used), updated_at = NOW(),
    sent_at = CASE WHEN $1 = 'sent' AND (sent_at IS NULL) THEN NOW() ELSE sent_at END WHERE id = $6 AND agency_id = $7`,
    [status, notes, lead_type, script_used, ig_account_used, req.params.id, req.agencyId]);
  // Inclure le username dans le broadcast pour les notifications
  let username = '';
  if (status === 'talking-warm' || status === 'call-booked' || status === 'signed') {
    const leadRow = (await pool.query('SELECT username FROM outreach_leads WHERE id = $1', [req.params.id])).rows[0];
    username = leadRow?.username || '';
  }
  broadcast('lead-updated', { id: parseInt(req.params.id), status, notes, username, by: req.user.id });
  res.json({ ok: true });
});

// Delete lead
app.delete('/api/leads/:id', authMiddleware, async (req, res) => {
  if (req.user.role !== 'outreach' && req.user.role !== 'admin' && req.user.role !== 'super_admin' && req.user.role !== 'platform_admin') return res.status(403).json({ error: 'Accès refusé' });
  await pool.query('DELETE FROM outreach_leads WHERE id = $1 AND agency_id = $2', [req.params.id, req.agencyId]);
  broadcast('lead-deleted', { id: parseInt(req.params.id), by: req.user.id });
  res.json({ ok: true });
});

// Stats outreach personnelles (pour l'assistante connectée)
app.get('/api/leads/my-stats', authMiddleware, async (req, res) => {
  if (req.user.role !== 'outreach' && req.user.role !== 'admin' && req.user.role !== 'super_admin' && req.user.role !== 'platform_admin') return res.status(403).json({ error: 'Accès refusé' });
  const uid = req.user.id;
  const today = (await pool.query(`SELECT COALESCE(COUNT(*), 0) as count FROM outreach_leads WHERE user_id = $1 AND created_at >= ${SQL_TODAY_START}`, [uid])).rows[0].count;
  const dmSentToday = (await pool.query(`SELECT COALESCE(COUNT(*), 0) as count FROM outreach_leads WHERE user_id = $1 AND sent_at >= ${SQL_TODAY_START}`, [uid])).rows[0].count;
  const dmSent = (await pool.query("SELECT COALESCE(COUNT(*), 0) as count FROM outreach_leads WHERE user_id = $1 AND status != 'to-send'", [uid])).rows[0].count;
  const warm = (await pool.query("SELECT COALESCE(COUNT(*), 0) as count FROM outreach_leads WHERE user_id = $1 AND status = 'talking-warm'", [uid])).rows[0].count;
  const booked = (await pool.query("SELECT COALESCE(COUNT(*), 0) as count FROM outreach_leads WHERE user_id = $1 AND status = 'call-booked'", [uid])).rows[0].count;
  const cold = (await pool.query("SELECT COALESCE(COUNT(*), 0) as count FROM outreach_leads WHERE user_id = $1 AND status = 'talking-cold'", [uid])).rows[0].count;
  const signed = (await pool.query("SELECT COALESCE(COUNT(*), 0) as count FROM outreach_leads WHERE user_id = $1 AND status = 'signed'", [uid])).rows[0].count;
  const replies = parseInt(cold) + parseInt(warm) + parseInt(booked) + parseInt(signed);
  const replyRate = parseInt(dmSent) > 0 ? ((replies / parseInt(dmSent)) * 100).toFixed(1) : '0';
  res.json({
    leads_today: parseInt(today),
    dm_sent_today: parseInt(dmSentToday),
    dm_sent: parseInt(dmSent),
    talking_warm: parseInt(warm),
    call_booked: parseInt(booked),
    reply_rate: replyRate
  });
});

// Stats outreach globales (pour l'admin)
app.get('/api/leads/admin-stats', authMiddleware, adminOnly, async (req, res) => {
  const { rows } = await pool.query(`
    SELECT
      u.id as user_id,
      u.display_name as agent_name,
      COALESCE(COUNT(*), 0) as total_leads,
      COALESCE(SUM(CASE WHEN ol.created_at >= ${SQL_TODAY_START} THEN 1 ELSE 0 END), 0) as leads_today,
      COALESCE(SUM(CASE WHEN ol.status != 'to-send' THEN 1 ELSE 0 END), 0) as dm_sent,
      COALESCE(SUM(CASE WHEN ol.sent_at >= ${SQL_TODAY_START} THEN 1 ELSE 0 END), 0) as dm_sent_today,
      COALESCE(SUM(CASE WHEN ol.status = 'talking-cold' THEN 1 ELSE 0 END), 0) as talking_cold,
      COALESCE(SUM(CASE WHEN ol.status = 'talking-warm' THEN 1 ELSE 0 END), 0) as talking_warm,
      COALESCE(SUM(CASE WHEN ol.status = 'call-booked' THEN 1 ELSE 0 END), 0) as call_booked,
      COALESCE(SUM(CASE WHEN ol.status = 'signed' THEN 1 ELSE 0 END), 0) as signed
    FROM users u
    LEFT JOIN outreach_leads ol ON ol.user_id = u.id
    WHERE u.role = 'outreach' AND (u.agency_id = $1 OR u.agency_id IS NULL)
    GROUP BY u.id, u.display_name
    ORDER BY u.display_name
  `, [req.agencyId]);
  res.json(rows);
});

// ============ PERFORMANCE CHARTS DATA ============

// Followers evolution par jour
// Période des pages Performances : ?from=YYYY-MM-DD&to=YYYY-MM-DD, ou ?days=N (N derniers jours)
function perfRange(req) {
  const isD = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
  const shift = (d, n) => new Date(Date.parse(d + 'T12:00:00Z') + n * 86400000).toISOString().slice(0, 10);
  const today = new Date().toISOString().slice(0, 10);
  let to = isD(req.query.to) ? req.query.to : today;
  let from = isD(req.query.from) ? req.query.from : shift(to, -(parseInt(req.query.days) || 30));
  if (from > to) [from, to] = [to, from];
  const days = Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1;
  const prevFrom = shift(from, -days);
  // dates validées par l'expression régulière : sûres à insérer dans le SQL
  return { from, to, days, prevFrom, F: `'${from}'`, T: `'${to}'`, P: `'${prevFrom}'` };
}

app.get('/api/charts/followers', authMiddleware, async (req, res) => {
  const r = perfRange(req);
  const { rows } = await pool.query(`
    SELECT ds.date, m.name as model_name, a.platform, SUM(ds.new_followers) as new_followers
    FROM daily_stats ds
    JOIN accounts a ON ds.account_id = a.id
    JOIN models m ON a.model_id = m.id
    WHERE ds.date >= $1 AND ds.date <= $3 AND (m.agency_id = $2 OR m.agency_id IS NULL)
    GROUP BY ds.date, m.name, a.platform
    ORDER BY ds.date ASC
  `, [r.from, req.agencyId, r.to]);
  res.json(rows);
});

// Revenue chatters par jour
app.get('/api/charts/revenue', authMiddleware, async (req, res) => {
  const r = perfRange(req);
  const { rows } = await pool.query(`
    SELECT cs.date,
      SUM(cs.ppv_total) as ppv,
      SUM(cs.tips_total) as tips,
      SUM(cs.ppv_total) + SUM(cs.tips_total) as revenue
    FROM chatter_shifts cs
    WHERE cs.date >= $1 AND cs.date <= $3 AND (cs.agency_id = $2 OR cs.agency_id IS NULL)
    GROUP BY cs.date
    ORDER BY cs.date ASC
  `, [r.from, req.agencyId, r.to]);
  res.json(rows);
});

// Revenue chatters par jour par chatter
app.get('/api/charts/revenue-by-chatter', authMiddleware, async (req, res) => {
  const r = perfRange(req);
  const { rows } = await pool.query(`
    SELECT cs.date, u.display_name as chatter_name,
      SUM(cs.ppv_total) + SUM(cs.tips_total) as revenue
    FROM chatter_shifts cs
    JOIN users u ON cs.user_id = u.id
    WHERE cs.date >= $1 AND cs.date <= $3 AND (cs.agency_id = $2 OR cs.agency_id IS NULL)
    GROUP BY cs.date, u.display_name
    ORDER BY cs.date ASC
  `, [r.from, req.agencyId, r.to]);
  res.json(rows);
});

// Leads outreach par jour
app.get('/api/charts/leads', authMiddleware, async (req, res) => {
  const r = perfRange(req);
  const { rows } = await pool.query(`
    SELECT created_at::date::text as date,
      COUNT(*) as total,
      SUM(CASE WHEN status != 'to-send' THEN 1 ELSE 0 END) as dm_sent,
      SUM(CASE WHEN status IN ('talking-cold','talking-warm','call-booked','signed') THEN 1 ELSE 0 END) as replies
    FROM outreach_leads
    WHERE created_at::date BETWEEN $1::date AND $3::date AND (agency_id = $2 OR agency_id IS NULL)
    GROUP BY created_at::date
    ORDER BY date ASC
  `, [r.from, req.agencyId, r.to]);
  res.json(rows);
});

// ============ STUDENT PROGRESSION ============
app.put('/api/students/:id/progression', authMiddleware, adminOnly, async (req, res) => {
  const { progression_step } = req.body;
  const steps = ['onboarding', 'accounts-setup', 'outreach', 'model-setup', 'traffic'];
  if (!steps.includes(progression_step)) return res.status(400).json({ error: 'Étape invalide' });
  const progression = Math.round(((steps.indexOf(progression_step) + 1) / steps.length) * 100);
  await pool.query('UPDATE students SET progression_step = $1, progression = $2 WHERE id = $3', [progression_step, progression, req.params.id]);
  res.json({ ok: true });
});

app.put('/api/students/:id/outreach-us', authMiddleware, adminOnly, async (req, res) => {
  const { enabled } = req.body;
  await pool.query('UPDATE students SET outreach_us_enabled = $1 WHERE id = $2', [!!enabled, req.params.id]);
  res.json({ ok: true });
});

// ============ CALL REQUESTS ============
app.get('/api/call-requests', authMiddleware, async (req, res) => {
  if (req.user.role === 'student') {
    const { rows } = await pool.query('SELECT * FROM call_requests WHERE user_id = $1 ORDER BY created_at DESC', [req.user.id]);
    return res.json(rows);
  }
  if (req.user.role === 'admin' || req.user.role === 'super_admin' || req.user.role === 'platform_admin') {
    const { rows } = await pool.query(`SELECT cr.*, u.display_name as student_name FROM call_requests cr JOIN users u ON cr.user_id = u.id ORDER BY CASE cr.status WHEN 'pending' THEN 0 ELSE 1 END, cr.created_at DESC`);
    return res.json(rows);
  }
  res.status(403).json({ error: 'Accès refusé' });
});

app.post('/api/call-requests', authMiddleware, async (req, res) => {
  if (req.user.role !== 'student') return res.status(403).json({ error: 'Réservé aux élèves' });
  const { message, availabilities } = req.body;
  const { rows } = await pool.query('INSERT INTO call_requests (user_id, message, availabilities) VALUES ($1, $2, $3) RETURNING *', [req.user.id, message, availabilities]);
  broadcast('call-request-new', rows[0]);
  await logActivity(req.user.id, req.user.display_name, 'call-request', 'call', rows[0].id, null);
  sendWhatsApp('📞 Demande de call de ' + req.user.display_name);
  try { await notifyAdmins(req.agencyId, 'call_request', 'Nouvelle demande de call', (req.user.display_name || 'Un élève') + ' demande un call', '/coaching', null, req.user.id); } catch(e) {}
  res.json(rows[0]);
});

app.put('/api/call-requests/:id', authMiddleware, adminOnly, async (req, res) => {
  const { status, scheduled_at, admin_notes } = req.body;
  await pool.query('UPDATE call_requests SET status = COALESCE($1, status), scheduled_at = COALESCE($2, scheduled_at), admin_notes = COALESCE($3, admin_notes) WHERE id = $4', [status, scheduled_at, admin_notes, req.params.id]);
  broadcast('call-request-updated', { id: parseInt(req.params.id), status });
  res.json({ ok: true });
});

app.delete('/api/call-requests/:id', authMiddleware, async (req, res) => {
  if (req.user.role === 'student') {
    const check = await pool.query('SELECT id FROM call_requests WHERE id = $1 AND user_id = $2', [req.params.id, req.user.id]);
    if (check.rows.length === 0) return res.status(403).json({ error: 'Accès refusé' });
  } else if (req.user.role !== 'admin' && req.user.role !== 'super_admin' && req.user.role !== 'platform_admin') return res.status(403).json({ error: 'Accès refusé' });
  await pool.query('DELETE FROM call_requests WHERE id = $1', [req.params.id]);
  res.json({ ok: true });
});

// ============ STUDENT RECRUITS (modèles recrutées) ============
app.get('/api/student-recruits', authMiddleware, async (req, res) => {
  var _asR = await isActingAsStudent(req);
  if (_asR) {
    const sharedIds = await getSharedOutreachIds(req.user.id);
    const { rows } = await pool.query('SELECT * FROM student_recruits WHERE user_id = ANY($1) ORDER BY created_at DESC', [sharedIds]);
    return res.json(rows);
  }
  if (req.user.role === 'admin' || req.user.role === 'super_admin' || req.user.role === 'platform_admin') {
    const { rows } = await pool.query('SELECT sr.*, u.display_name as student_name FROM student_recruits sr JOIN users u ON sr.user_id = u.id ORDER BY sr.created_at DESC');
    return res.json(rows);
  }
  res.status(403).json({ error: 'Accès refusé' });
});

app.post('/api/student-recruits', authMiddleware, async (req, res) => {
  if (req.user.role !== 'student' && req.user.role !== 'admin' && req.user.role !== 'super_admin' && req.user.role !== 'platform_admin') return res.status(403).json({ error: 'Accès refusé' });
  const { ig_name, ig_link, notes } = req.body;
  if (!ig_name) return res.status(400).json({ error: 'Nom Instagram requis' });
  const uid = req.body.user_id || req.user.id;
  const { rows } = await pool.query('INSERT INTO student_recruits (user_id, ig_name, ig_link, notes) VALUES ($1, $2, $3, $4) RETURNING *', [uid, ig_name, ig_link, notes]);
  res.json(rows[0]);
});

app.put('/api/student-recruits/:id', authMiddleware, async (req, res) => {
  const { status, notes } = req.body;
  if (req.user.role === 'student') {
    const check = await pool.query('SELECT id FROM student_recruits WHERE id = $1 AND user_id = $2', [req.params.id, req.user.id]);
    if (check.rows.length === 0) return res.status(403).json({ error: 'Accès refusé' });
  } else if (req.user.role !== 'admin' && req.user.role !== 'super_admin' && req.user.role !== 'platform_admin') return res.status(403).json({ error: 'Accès refusé' });
  await pool.query('UPDATE student_recruits SET status = COALESCE($1, status), notes = COALESCE($2, notes) WHERE id = $3', [status, notes, req.params.id]);
  res.json({ ok: true });
});

app.delete('/api/student-recruits/:id', authMiddleware, async (req, res) => {
  if (req.user.role === 'student') {
    const check = await pool.query('SELECT id FROM student_recruits WHERE id = $1 AND user_id = $2', [req.params.id, req.user.id]);
    if (check.rows.length === 0) return res.status(403).json({ error: 'Accès refusé' });
  } else if (req.user.role !== 'admin' && req.user.role !== 'super_admin' && req.user.role !== 'platform_admin') return res.status(403).json({ error: 'Accès refusé' });
  await pool.query('DELETE FROM student_recruits WHERE id = $1', [req.params.id]);
  res.json({ ok: true });
});

// ============ STUDENT OUTREACH ASSIGNMENTS ============
app.get('/api/student-outreach-assignments', authMiddleware, async (req, res) => {
  if (req.user.role === 'admin' || req.user.role === 'super_admin' || req.user.role === 'platform_admin') {
    const { rows } = await pool.query(`SELECT soa.*, s.display_name as student_name, o.display_name as outreach_name
      FROM student_outreach_assignments soa
      JOIN users s ON soa.student_user_id = s.id JOIN users o ON soa.outreach_user_id = o.id
      ORDER BY s.display_name`);
    return res.json(rows);
  }
  if (req.user.role === 'outreach') {
    const { rows } = await pool.query(`SELECT soa.*, s.display_name as student_name
      FROM student_outreach_assignments soa JOIN users s ON soa.student_user_id = s.id
      WHERE soa.outreach_user_id = $1 ORDER BY s.display_name`, [req.user.id]);
    return res.json(rows);
  }
  res.json([]);
});

app.post('/api/student-outreach-assignments', authMiddleware, adminOnly, async (req, res) => {
  const { student_user_id, outreach_user_id } = req.body;
  if (!student_user_id || !outreach_user_id) return res.status(400).json({ error: 'IDs requis' });
  try {
    const { rows } = await pool.query('INSERT INTO student_outreach_assignments (student_user_id, outreach_user_id) VALUES ($1, $2) RETURNING *', [student_user_id, outreach_user_id]);
    res.json(rows[0]);
  } catch(e) { res.status(409).json({ error: 'Assignation déjà existante' }); }
});

app.delete('/api/student-outreach-assignments/:id', authMiddleware, adminOnly, async (req, res) => {
  await pool.query('DELETE FROM student_outreach_assignments WHERE id = $1', [req.params.id]);
  res.json({ ok: true });
});

// Helper: check if user can access student outreach
async function canAccessStudentOutreach(userId, userRole, studentUserId) {
  if (userRole === 'admin' || userRole === 'super_admin' || userRole === 'platform_admin') return true;
  if (userRole === 'student') {
    if (userId === parseInt(studentUserId)) return true;
    // Vérifier si pairés
    const sharedIds = await getSharedOutreachIds(userId);
    if (sharedIds.includes(parseInt(studentUserId))) return true;
  }
  if (userRole === 'outreach') {
    // Vérifier assignation directe ou via un partenaire
    const sharedIds = await getSharedOutreachIds(studentUserId);
    const check = await pool.query('SELECT id FROM student_outreach_assignments WHERE student_user_id = ANY($1) AND outreach_user_id = $2', [sharedIds, userId]);
    return check.rows.length > 0;
  }
  return false;
}

// ============ STUDENT OUTREACH ADMIN STATS ============
app.get('/api/student-outreach-admin-stats', authMiddleware, adminOnly, async (req, res) => {
  // Pour chaque élève qui a des assignations outreach, retourner les stats par assistante
  const { rows: allAssignments } = await pool.query(`
    SELECT soa.student_user_id, s.display_name as student_name, soa.outreach_user_id, o.display_name as outreach_name
    FROM student_outreach_assignments soa
    JOIN users s ON soa.student_user_id = s.id
    JOIN users o ON soa.outreach_user_id = o.id
    ORDER BY s.display_name, o.display_name
  `);

  const results = [];
  const studentIds = [...new Set(allAssignments.map(a => a.student_user_id))];

  for (const studentId of studentIds) {
    const studentName = allAssignments.find(a => a.student_user_id === studentId).student_name;
    const sharedIds = await getSharedOutreachIds(studentId);
    const assistants = allAssignments.filter(a => a.student_user_id === studentId);

    // Stats globales du pool de cet élève
    const totalLeads = (await pool.query('SELECT COUNT(*) as c FROM student_leads WHERE user_id = ANY($1)', [sharedIds])).rows[0].c;
    const dmSent = (await pool.query("SELECT COUNT(*) as c FROM student_leads WHERE user_id = ANY($1) AND status != 'to-send'", [sharedIds])).rows[0].c;
    const dmSentToday = (await pool.query(`SELECT COUNT(*) as c FROM student_leads WHERE user_id = ANY($1) AND sent_at >= ${SQL_TODAY_START}`, [sharedIds])).rows[0].c;
    const leadsToday = (await pool.query(`SELECT COUNT(*) as c FROM student_leads WHERE user_id = ANY($1) AND created_at >= ${SQL_TODAY_START}`, [sharedIds])).rows[0].c;

    // Stats par assistante
    const assistantStats = [];
    for (const a of assistants) {
      const aLeadsToday = (await pool.query(`SELECT COUNT(*) as c FROM student_leads WHERE added_by = $1 AND user_id = ANY($2) AND created_at >= ${SQL_TODAY_START}`, [a.outreach_user_id, sharedIds])).rows[0].c;
      const aDmsToday = (await pool.query(`SELECT COUNT(*) as c FROM student_leads WHERE last_modified_by = $1 AND user_id = ANY($2) AND sent_at >= ${SQL_TODAY_START}`, [a.outreach_user_id, sharedIds])).rows[0].c;
      const aDmsTotal = (await pool.query("SELECT COUNT(*) as c FROM student_leads WHERE last_modified_by = $1 AND user_id = ANY($2) AND status != 'to-send'", [a.outreach_user_id, sharedIds])).rows[0].c;
      assistantStats.push({
        name: a.outreach_name,
        user_id: a.outreach_user_id,
        leads_today: parseInt(aLeadsToday),
        dms_today: parseInt(aDmsToday),
        dms_total: parseInt(aDmsTotal)
      });
    }

    results.push({
      student_user_id: studentId,
      student_name: studentName,
      total_leads: parseInt(totalLeads),
      dm_sent: parseInt(dmSent),
      dm_sent_today: parseInt(dmSentToday),
      leads_today: parseInt(leadsToday),
      assistants: assistantStats
    });
  }

  res.json(results);
});

// ============ COACHING OUTREACH OVERVIEW (admin) ============
app.get('/api/student-leads/coaching-overview', authMiddleware, adminOnly, async (req, res) => {
  // Tous les élèves avec user_id
  const { rows: students } = await pool.query(`
    SELECT s.id, s.user_id, u.display_name as name
    FROM students s JOIN users u ON s.user_id = u.id ORDER BY u.display_name
  `);

  const results = [];
  for (const student of students) {
    const sharedIds = await getSharedOutreachIds(student.user_id);

    // Pipeline counts par marché (fr + us combinés)
    const { rows: pipeline } = await pool.query(`
      SELECT status, COUNT(*) as count FROM student_leads
      WHERE user_id = ANY($1) GROUP BY status
    `, [sharedIds]);

    const counts = {};
    pipeline.forEach(r => { counts[r.status] = parseInt(r.count); });

    // Total et DMs envoyés
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    const dmSent = total - (counts['to-send'] || 0);

    // Leads ajoutés aujourd'hui
    const { rows: todayRow } = await pool.query(
      `SELECT COUNT(*) as c FROM student_leads WHERE user_id = ANY($1) AND created_at >= ${SQL_TODAY_START}`, [sharedIds]
    );

    // Derniers leads actifs (talking/call-booked/signed) — les plus récents
    const { rows: recentLeads } = await pool.query(`
      SELECT sl.id, sl.username, sl.ig_link, sl.status, sl.lead_type, sl.notes, sl.updated_at, sl.sent_at,
        COALESCE(sl.market, 'fr') as market
      FROM student_leads sl
      WHERE sl.user_id = ANY($1) AND sl.status NOT IN ('to-send')
      ORDER BY sl.updated_at DESC NULLS LAST LIMIT 50
    `, [sharedIds]);

    results.push({
      student_id: student.id,
      student_user_id: student.user_id,
      student_name: student.name,
      total_leads: total,
      dm_sent: dmSent,
      leads_today: parseInt(todayRow[0].c),
      pipeline: {
        'to-send': counts['to-send'] || 0,
        'sent': counts['sent'] || 0,
        'talking-cold': counts['talking-cold'] || 0,
        'talking-warm': counts['talking-warm'] || 0,
        'call-booked': counts['call-booked'] || 0,
        'signed': counts['signed'] || 0
      },
      leads: recentLeads
    });
  }

  res.json(results);
});

// Helper: check if user acts as student in a student_owned agency
async function isActingAsStudent(req) {
  if (req.user.role === 'student') return true;
  if (req.user.role === 'super_admin' || req.user.role === 'admin') {
    try {
      const r = await pool.query('SELECT agency_type FROM agency_metadata WHERE agency_id = $1', [req.agencyId]);
      return r.rows[0]?.agency_type === 'student_owned';
    } catch(e) { return false; }
  }
  return false;
}

// ============ STUDENT OUTREACH PAIRS ============
// Helper: get all user IDs sharing outreach with this student
async function getSharedOutreachIds(studentUserId) {
  const { rows } = await pool.query(
    `SELECT student_b_id as partner_id FROM student_outreach_pairs WHERE student_a_id = $1
     UNION SELECT student_a_id as partner_id FROM student_outreach_pairs WHERE student_b_id = $1`, [studentUserId]);
  const ids = [parseInt(studentUserId)];
  rows.forEach(r => ids.push(r.partner_id));
  return ids;
}

async function logActivity(userId, userName, action, targetType, targetId, details) {
  try {
    await pool.query('INSERT INTO activity_log (user_id, user_name, action, target_type, target_id, details) VALUES ($1,$2,$3,$4,$5,$6)',
      [userId, userName, action, targetType, targetId, details]);
  } catch(e) {}
}

app.get('/api/student-outreach-pairs', authMiddleware, async (req, res) => {
  if (req.user.role !== 'admin' && req.user.role !== 'super_admin' && req.user.role !== 'platform_admin') return res.status(403).json({ error: 'Accès refusé' });
  const { rows } = await pool.query(`SELECT sop.*, a.display_name as student_a_name, b.display_name as student_b_name
    FROM student_outreach_pairs sop JOIN users a ON sop.student_a_id = a.id JOIN users b ON sop.student_b_id = b.id ORDER BY a.display_name`);
  res.json(rows);
});

app.post('/api/student-outreach-pairs', authMiddleware, adminOnly, async (req, res) => {
  const { student_a_id, student_b_id } = req.body;
  if (!student_a_id || !student_b_id) return res.status(400).json({ error: 'Deux élèves requis' });
  if (student_a_id === student_b_id) return res.status(400).json({ error: 'Impossible de pairer un élève avec lui-même' });
  // Toujours stocker le plus petit ID en A pour éviter les doublons inversés
  const a = Math.min(student_a_id, student_b_id);
  const b = Math.max(student_a_id, student_b_id);
  try {
    const { rows } = await pool.query('INSERT INTO student_outreach_pairs (student_a_id, student_b_id) VALUES ($1, $2) RETURNING *', [a, b]);
    res.json(rows[0]);
  } catch(e) { res.status(409).json({ error: 'Cette paire existe déjà' }); }
});

app.delete('/api/student-outreach-pairs/:id', authMiddleware, adminOnly, async (req, res) => {
  await pool.query('DELETE FROM student_outreach_pairs WHERE id = $1', [req.params.id]);
  res.json({ ok: true });
});

// ============ STUDENT LEADS BULK IMPORT ============
app.post('/api/student-leads/import-csv', authMiddleware, async (req, res) => {
  const { csv_content, student_user_id, market } = req.body;
  const importMarket = market === 'us' ? 'us' : 'fr';
  if (!csv_content) return res.status(400).json({ error: 'Contenu CSV requis' });

  // Déterminer le propriétaire
  let ownerId;
  if (req.user.role === 'student') {
    ownerId = req.user.id;
  } else if (req.user.role === 'outreach' && student_user_id) {
    const allowed = await canAccessStudentOutreach(req.user.id, req.user.role, student_user_id);
    if (!allowed) return res.status(403).json({ error: 'Pas assignée à cet élève' });
    ownerId = student_user_id;
  } else if ((req.user.role === 'admin' || req.user.role === 'super_admin' || req.user.role === 'platform_admin') && student_user_id) {
    ownerId = student_user_id;
  } else {
    ownerId = req.user.id;
  }

  const statusMap = {
    'sent': 'sent', 'to send': 'to-send', 'to-send': 'to-send',
    'talking - cold': 'talking-cold', 'talking-cold': 'talking-cold', 'talking cold': 'talking-cold',
    'talking - warm': 'talking-warm', 'talking-warm': 'talking-warm', 'talking warm': 'talking-warm',
    'call booked': 'call-booked', 'call-booked': 'call-booked',
    'signed': 'signed'
  };

  // Parser CSV avec gestion des guillemets
  function parseCSVLine(line) {
    const result = [];
    let current = '';
    let inQuotes = false;
    for (let j = 0; j < line.length; j++) {
      const ch = line[j];
      if (ch === '"') { inQuotes = !inQuotes; continue; }
      if (ch === ',' && !inQuotes) { result.push(current.trim()); current = ''; continue; }
      current += ch;
    }
    result.push(current.trim());
    return result;
  }

  const lines = csv_content.split('\n').filter(l => l.trim());
  let imported = 0, updated = 0, skipped = 0;

  for (let i = 1; i < lines.length; i++) {
    const cols = parseCSVLine(lines[i]);
    let username = (cols[0] || '').trim();
    if (!username) continue;

    let igLink = (cols[1] || '').trim();
    const leadType = (cols[2] || '').trim().toLowerCase() || '';
    const rawStatus = (cols[3] || '').trim().toLowerCase();
    const script = (cols[4] || '').trim();
    const account = (cols[5] || '').trim();
    const notes = (cols[6] || '').trim();
    const status = statusMap[rawStatus] || 'sent';

    // Si le username est un lien Instagram, extraire le vrai username
    if (username.includes('instagram.com')) {
      const match = username.match(/instagram\.com\/([a-zA-Z0-9_.]+)/);
      if (match) { if (!igLink) igLink = username; username = match[1]; }
    }

    // Vérifier doublon dans le pool
    const cleanUsername = username.replace(/^@/, '');
    const sharedIds = await getSharedOutreachIds(ownerId);
    const exists = await pool.query("SELECT id FROM student_leads WHERE LOWER(REPLACE(username, '@', '')) = LOWER($1) AND user_id = ANY($2) AND COALESCE(market,'fr') = $3", [cleanUsername, sharedIds, importMarket]);

    if (exists.rows.length > 0) {
      // Mettre à jour le lead existant
      await pool.query(`UPDATE student_leads SET ig_link = COALESCE(NULLIF($1,''), ig_link), lead_type = COALESCE(NULLIF($2,''), lead_type),
        status = COALESCE(NULLIF($3,''), status), script_used = COALESCE(NULLIF($4,''), script_used),
        ig_account_used = COALESCE(NULLIF($5,''), ig_account_used), notes = COALESCE(NULLIF($6,''), notes), updated_at = NOW() WHERE id = $7`,
        [igLink, leadType, status, script, account, notes, exists.rows[0].id]);
      updated++;
    } else {
      await pool.query('INSERT INTO student_leads (user_id, username, ig_link, lead_type, script_used, ig_account_used, notes, status, added_by, market) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
        [ownerId, username, igLink, leadType, script, account, notes, status, req.user.id, importMarket]);
      imported++;
    }
  }

  res.json({ ok: true, imported, updated, skipped: lines.length - 1 - imported - updated, total: lines.length - 1 });
});

// ============ STUDENT LEADS (outreach élèves) ============
// GET: student voit les siens, outreach voit ceux de l'élève assigné (via ?student_user_id=), admin voit tout
app.get('/api/student-leads', authMiddleware, async (req, res) => {
  const studentUserId = req.query.student_user_id;
  const market = req.query.market || 'fr';
  const marketFilter = " AND COALESCE(sl.market, 'fr') = '" + (market === 'us' ? 'us' : 'fr') + "'";

  // In student_owned agencies, super_admin acts as student for their own data
  var isStudentOwned = false;
  try { var metaCheck = await pool.query('SELECT agency_type FROM agency_metadata WHERE agency_id = $1', [req.agencyId]); isStudentOwned = metaCheck.rows[0]?.agency_type === 'student_owned'; } catch(e) {}
  var actAsStudent = req.user.role === 'student' || (isStudentOwned && (req.user.role === 'super_admin' || req.user.role === 'admin'));

  if (actAsStudent && !studentUserId) {
    const sharedIds = await getSharedOutreachIds(req.user.id);
    const { rows } = await pool.query('SELECT sl.*, ab.display_name as added_by_name, lm.display_name as modified_by_name FROM student_leads sl LEFT JOIN users ab ON sl.added_by = ab.id LEFT JOIN users lm ON sl.last_modified_by = lm.id WHERE sl.user_id = ANY($1)' + marketFilter + ' ORDER BY sl.created_at DESC', [sharedIds]);
    return res.json(rows);
  }
  if (req.user.role === 'outreach' && studentUserId) {
    if (market === 'us') return res.status(403).json({ error: 'Outreach US réservé aux élèves' });
    const allowed = await canAccessStudentOutreach(req.user.id, req.user.role, studentUserId);
    if (!allowed) return res.status(403).json({ error: 'Pas assignée à cet élève' });
    const sharedIds = await getSharedOutreachIds(studentUserId);
    const { rows } = await pool.query('SELECT sl.*, ab.display_name as added_by_name, lm.display_name as modified_by_name FROM student_leads sl LEFT JOIN users ab ON sl.added_by = ab.id LEFT JOIN users lm ON sl.last_modified_by = lm.id WHERE sl.user_id = ANY($1)' + marketFilter + ' ORDER BY sl.created_at DESC', [sharedIds]);
    return res.json(rows);
  }
  if (req.user.role === 'admin' || req.user.role === 'super_admin' || req.user.role === 'platform_admin') {
    if (studentUserId) {
      const { rows } = await pool.query('SELECT sl.*, u.display_name as student_name, ab.display_name as added_by_name, lm.display_name as modified_by_name FROM student_leads sl JOIN users u ON sl.user_id = u.id LEFT JOIN users ab ON sl.added_by = ab.id LEFT JOIN users lm ON sl.last_modified_by = lm.id WHERE sl.user_id = $1' + marketFilter + ' ORDER BY sl.created_at DESC', [studentUserId]);
      return res.json(rows);
    }
    const { rows } = await pool.query("SELECT sl.*, u.display_name as student_name, ab.display_name as added_by_name, lm.display_name as modified_by_name FROM student_leads sl JOIN users u ON sl.user_id = u.id LEFT JOIN users ab ON sl.added_by = ab.id LEFT JOIN users lm ON sl.last_modified_by = lm.id WHERE COALESCE(sl.market, 'fr') = '" + (market === 'us' ? 'us' : 'fr') + "' ORDER BY sl.created_at DESC");
    return res.json(rows);
  }
  res.status(403).json({ error: 'Accès refusé' });
});

// POST: student ajoute pour soi, outreach ajoute pour l'élève assigné (via student_user_id), admin pour tout le monde
app.post('/api/student-leads', authMiddleware, async (req, res) => {
  const { username, ig_link, lead_type, script_used, ig_account_used, notes, status, student_user_id, market } = req.body;
  const leadMarket = market === 'us' ? 'us' : 'fr';
  if (!username) return res.status(400).json({ error: 'Username requis' });

  // Déterminer le propriétaire du lead
  let ownerId;
  var _actStudent = await isActingAsStudent(req);
  if (_actStudent && !student_user_id) {
    ownerId = req.user.id;
  } else if (req.user.role === 'outreach' && student_user_id) {
    if (leadMarket === 'us') return res.status(403).json({ error: 'Outreach US réservé aux élèves' });
    const allowed = await canAccessStudentOutreach(req.user.id, req.user.role, student_user_id);
    if (!allowed) return res.status(403).json({ error: 'Pas assignée à cet élève' });
    ownerId = student_user_id;
  } else if ((req.user.role === 'admin' || req.user.role === 'super_admin' || req.user.role === 'platform_admin') && student_user_id) {
    ownerId = student_user_id;
  } else {
    return res.status(400).json({ error: 'student_user_id requis' });
  }

  const cleanUsername = username.replace(/^@/, '');
  const checkIds = await getSharedOutreachIds(ownerId);
  const exists = await pool.query("SELECT id FROM student_leads WHERE LOWER(REPLACE(username, '@', '')) = LOWER($1) AND user_id = ANY($2) AND COALESCE(market,'fr') = $3", [cleanUsername, checkIds, leadMarket]);
  if (exists.rows.length > 0) return res.status(409).json({ error: 'Ce lead existe déjà' });
  const { rows } = await pool.query('INSERT INTO student_leads (user_id, username, ig_link, lead_type, script_used, ig_account_used, notes, status, added_by, market) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *',
    [ownerId, username, ig_link, lead_type || '', script_used, ig_account_used, notes, status || 'to-send', req.user.id, leadMarket]);
  res.json(rows[0]);
});

// Bulk update student leads (MUST be before /:id)
app.put('/api/student-leads/bulk-update', authMiddleware, async (req, res) => {
  const { ids, script_used, ig_account_used } = req.body;
  if (!ids || !Array.isArray(ids) || ids.length === 0) return res.status(400).json({ error: 'ids requis' });
  const sets = [];
  const params = [];
  let pi = 1;
  if (script_used !== undefined) { sets.push(`script_used = $${pi++}`); params.push(script_used); }
  if (ig_account_used !== undefined) { sets.push(`ig_account_used = $${pi++}`); params.push(ig_account_used); }
  if (sets.length === 0) return res.status(400).json({ error: 'Rien à modifier' });
  sets.push(`updated_at = NOW()`);
  sets.push(`last_modified_by = $${pi++}`);
  params.push(req.user.id);
  params.push(ids);
  await pool.query(`UPDATE student_leads SET ${sets.join(', ')} WHERE id = ANY($${pi})`, params);
  res.json({ ok: true, updated: ids.length });
});

app.put('/api/student-leads/:id', authMiddleware, async (req, res) => {
  const { status, notes, lead_type, script_used, ig_account_used } = req.body;
  // Vérifier l'accès
  const lead = (await pool.query('SELECT user_id FROM student_leads WHERE id = $1', [req.params.id])).rows[0];
  if (!lead) return res.status(404).json({ error: 'Lead introuvable' });
  const allowed = await canAccessStudentOutreach(req.user.id, req.user.role, lead.user_id);
  if (!allowed) return res.status(403).json({ error: 'Accès refusé' });
  await pool.query(`UPDATE student_leads SET
    status = COALESCE($1, status), notes = COALESCE($2, notes),
    lead_type = COALESCE($3, lead_type), script_used = COALESCE($4, script_used),
    ig_account_used = COALESCE($5, ig_account_used), updated_at = NOW(),
    last_modified_by = $7,
    sent_at = CASE WHEN $1 = 'sent' AND (sent_at IS NULL) THEN NOW() ELSE sent_at END WHERE id = $6`,
    [status, notes, lead_type, script_used, ig_account_used, req.params.id, req.user.id]);
  // Activity log + WhatsApp for important status changes
  if (status === 'talking-warm' || status === 'call-booked' || status === 'signed') {
    const leadInfo = (await pool.query('SELECT sl.username, u.display_name as student_name FROM student_leads sl JOIN users u ON sl.user_id = u.id WHERE sl.id = $1', [req.params.id])).rows[0];
    const labels = {'talking-warm': 'Discussion chaude', 'call-booked': 'Call prévu', 'signed': 'Signé'};
    await logActivity(req.user.id, req.user.display_name, 'lead-' + status, 'lead', parseInt(req.params.id), leadInfo?.username + ' (' + leadInfo?.student_name + ')');
    if ((status === 'talking-warm' || status === 'call-booked') && await isNotifEnabled('notif_alert_lead_warm')) {
      sendWhatsApp('🔥 ' + (leadInfo?.username || '?') + ' est passé en ' + labels[status] + ' (élève: ' + (leadInfo?.student_name || '?') + ')');
    }
    if (status === 'signed' && await isNotifEnabled('notif_alert_lead_signed')) {
      sendWhatsApp('🎉 LEAD SIGNÉ !\n\n👤 ' + (leadInfo?.username || '?') + '\n🎓 Élève: ' + (leadInfo?.student_name || '?') + '\n📅 ' + new Date().toLocaleDateString('fr-FR') + '\n\nBravo à toute l\'équipe !');
    }
  }
  res.json({ ok: true });
});

app.delete('/api/student-leads/all', authMiddleware, async (req, res) => {
  const market = req.query.market || 'fr';
  const mf = market === 'us' ? 'us' : 'fr';
  let uid;
  var _as = await isActingAsStudent(req);
  if (_as) uid = req.user.id;
  else if ((req.user.role === 'admin' || req.user.role === 'super_admin' || req.user.role === 'platform_admin') && req.query.student_user_id) uid = req.query.student_user_id;
  else return res.status(400).json({ error: 'Accès refusé' });
  const sharedIds = await getSharedOutreachIds(uid);
  const result = await pool.query("DELETE FROM student_leads WHERE user_id = ANY($1) AND COALESCE(market, 'fr') = $2", [sharedIds, mf]);
  res.json({ ok: true, deleted: result.rowCount });
});


app.delete('/api/student-leads/:id', authMiddleware, async (req, res) => {
  const lead = (await pool.query('SELECT user_id FROM student_leads WHERE id = $1', [req.params.id])).rows[0];
  if (!lead) return res.status(404).json({ error: 'Lead introuvable' });
  const allowed = await canAccessStudentOutreach(req.user.id, req.user.role, lead.user_id);
  if (!allowed) return res.status(403).json({ error: 'Accès refusé' });
  await pool.query('DELETE FROM student_leads WHERE id = $1', [req.params.id]);
  res.json({ ok: true });
});

app.get('/api/student-leads/stats', authMiddleware, async (req, res) => {
  let uid = req.query.student_user_id || req.query.user_id;
  var _asS = await isActingAsStudent(req);
  if (_asS && !uid) uid = req.user.id;
  if (uid && req.user.role === 'outreach') {
    const allowed = await canAccessStudentOutreach(req.user.id, req.user.role, uid);
    if (!allowed) return res.status(403).json({ error: 'Accès refusé' });
  }
  if (!uid) return res.status(400).json({ error: 'user_id requis' });
  const market = req.query.market || 'fr';
  const mf = " AND COALESCE(market, 'fr') = '" + (market === 'us' ? 'us' : 'fr') + "'";
  const sharedIds = await getSharedOutreachIds(uid);

  // Stats globales du pool
  const total = (await pool.query('SELECT COUNT(*) as c FROM student_leads WHERE user_id = ANY($1)' + mf, [sharedIds])).rows[0].c;
  const leadsToday = (await pool.query(`SELECT COUNT(*) as c FROM student_leads WHERE user_id = ANY($1)${mf} AND created_at >= ${SQL_TODAY_START}`, [sharedIds])).rows[0].c;
  const dmSentToday = (await pool.query(`SELECT COUNT(*) as c FROM student_leads WHERE user_id = ANY($1)${mf} AND sent_at >= ${SQL_TODAY_START}`, [sharedIds])).rows[0].c;
  const dmSent = (await pool.query("SELECT COUNT(*) as c FROM student_leads WHERE user_id = ANY($1)" + mf + " AND status != 'to-send'", [sharedIds])).rows[0].c;
  const cold = (await pool.query("SELECT COUNT(*) as c FROM student_leads WHERE user_id = ANY($1)" + mf + " AND status = 'talking-cold'", [sharedIds])).rows[0].c;
  const warm = (await pool.query("SELECT COUNT(*) as c FROM student_leads WHERE user_id = ANY($1)" + mf + " AND status = 'talking-warm'", [sharedIds])).rows[0].c;
  const booked = (await pool.query("SELECT COUNT(*) as c FROM student_leads WHERE user_id = ANY($1)" + mf + " AND status = 'call-booked'", [sharedIds])).rows[0].c;
  const signed = (await pool.query("SELECT COUNT(*) as c FROM student_leads WHERE user_id = ANY($1)" + mf + " AND status = 'signed'", [sharedIds])).rows[0].c;
  const replies = parseInt(cold) + parseInt(warm) + parseInt(booked) + parseInt(signed);
  const rate = parseInt(dmSent) > 0 ? ((replies / parseInt(dmSent)) * 100).toFixed(1) : '0';

  // Stats individuelles par membre du pool
  const contributions = [];
  for (const memberId of sharedIds) {
    const memberName = (await pool.query('SELECT display_name FROM users WHERE id = $1', [memberId])).rows[0]?.display_name || '?';
    const mLeads = (await pool.query('SELECT COUNT(*) as c FROM student_leads WHERE added_by = $1 AND user_id = ANY($2)' + mf, [memberId, sharedIds])).rows[0].c;
    const mDms = (await pool.query(`SELECT COUNT(*) as c FROM student_leads WHERE added_by = $1 AND user_id = ANY($2)${mf} AND sent_at >= ${SQL_TODAY_START}`, [memberId, sharedIds])).rows[0].c;
    const mTotal = (await pool.query("SELECT COUNT(*) as c FROM student_leads WHERE added_by = $1 AND user_id = ANY($2)" + mf + " AND status != 'to-send'", [memberId, sharedIds])).rows[0].c;
    contributions.push({ user_id: memberId, name: memberName, leads_added: parseInt(mLeads), dms_today: parseInt(mDms), dms_total: parseInt(mTotal) });
  }

  res.json({ total: parseInt(total), leads_today: parseInt(leadsToday), dm_sent_today: parseInt(dmSentToday), dm_sent: parseInt(dmSent), talking_cold: parseInt(cold), talking_warm: parseInt(warm), call_booked: parseInt(booked), signed: parseInt(signed), reply_rate: rate, contributions, shared: sharedIds.length > 1 });
});

// ============ STUDENT MODELS ============
app.get('/api/student-models', authMiddleware, async (req, res) => {
  if (req.user.role === 'student') {
    const sharedIds = await getSharedOutreachIds(req.user.id);
    const { rows } = await pool.query('SELECT * FROM student_models WHERE user_id = ANY($1) ORDER BY name', [sharedIds]);
    return res.json(rows);
  }
  if (req.user.role === 'admin' || req.user.role === 'super_admin' || req.user.role === 'platform_admin') {
    const userId = req.query.user_id;
    const query = userId
      ? 'SELECT sm.*, u.display_name as student_name FROM student_models sm JOIN users u ON sm.user_id = u.id WHERE sm.user_id = $1 ORDER BY sm.name'
      : 'SELECT sm.*, u.display_name as student_name FROM student_models sm JOIN users u ON sm.user_id = u.id ORDER BY u.display_name, sm.name';
    const { rows } = await pool.query(query, userId ? [userId] : []);
    return res.json(rows);
  }
  res.status(403).json({ error: 'Accès refusé' });
});

app.post('/api/student-models', authMiddleware, async (req, res) => {
  if (req.user.role !== 'student' && req.user.role !== 'admin' && req.user.role !== 'super_admin' && req.user.role !== 'platform_admin') return res.status(403).json({ error: 'Accès refusé' });
  const { name, of_handle, fans_count, commission_rate, status } = req.body;
  if (!name) return res.status(400).json({ error: 'Nom requis' });
  const uid = req.body.user_id || req.user.id;
  const { rows } = await pool.query('INSERT INTO student_models (user_id, name, of_handle, fans_count, commission_rate, status) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *',
    [uid, name, of_handle, fans_count || 0, commission_rate || 0, status || 'onboarding']);
  res.json(rows[0]);
});

app.put('/api/student-models/:id', authMiddleware, async (req, res) => {
  const { name, of_handle, fans_count, commission_rate, status } = req.body;
  if (req.user.role === 'student') {
    const check = await pool.query('SELECT id FROM student_models WHERE id = $1 AND user_id = $2', [req.params.id, req.user.id]);
    if (check.rows.length === 0) return res.status(403).json({ error: 'Accès refusé' });
  } else if (req.user.role !== 'admin' && req.user.role !== 'super_admin' && req.user.role !== 'platform_admin') return res.status(403).json({ error: 'Accès refusé' });
  await pool.query('UPDATE student_models SET name=COALESCE($1,name), of_handle=COALESCE($2,of_handle), fans_count=COALESCE($3,fans_count), commission_rate=COALESCE($4,commission_rate), status=COALESCE($5,status) WHERE id=$6',
    [name, of_handle, fans_count, commission_rate, status, req.params.id]);
  res.json({ ok: true });
});

app.delete('/api/student-models/:id', authMiddleware, async (req, res) => {
  if (req.user.role === 'student') {
    const check = await pool.query('SELECT id FROM student_models WHERE id = $1 AND user_id = $2', [req.params.id, req.user.id]);
    if (check.rows.length === 0) return res.status(403).json({ error: 'Accès refusé' });
  } else if (req.user.role !== 'admin' && req.user.role !== 'super_admin' && req.user.role !== 'platform_admin') return res.status(403).json({ error: 'Accès refusé' });
  await pool.query('DELETE FROM student_models WHERE id = $1', [req.params.id]);
  res.json({ ok: true });
});

// ============ STUDENT REVENUE ============
app.get('/api/student-revenue', authMiddleware, async (req, res) => {
  if (req.user.role === 'student') {
    const sharedIds = await getSharedOutreachIds(req.user.id);
    const { rows } = await pool.query(`SELECT sr.*, sm.name as model_name, sm.commission_rate
      FROM student_revenue sr JOIN student_models sm ON sr.student_model_id = sm.id WHERE sr.user_id = ANY($1) ORDER BY sr.month DESC`, [sharedIds]);
    return res.json(rows);
  }
  const uid = req.query.user_id;
  if (!uid && (req.user.role === 'admin' || req.user.role === 'super_admin' || req.user.role === 'platform_admin')) {
    const { rows } = await pool.query(`SELECT sr.*, sm.name as model_name, sm.commission_rate, u.display_name as student_name
      FROM student_revenue sr JOIN student_models sm ON sr.student_model_id = sm.id JOIN users u ON sr.user_id = u.id ORDER BY sr.month DESC, u.display_name`);
    return res.json(rows);
  }
  if (!uid) return res.status(400).json({ error: 'user_id requis' });
  const { rows } = await pool.query(`SELECT sr.*, sm.name as model_name, sm.commission_rate
    FROM student_revenue sr JOIN student_models sm ON sr.student_model_id = sm.id WHERE sr.user_id = $1 ORDER BY sr.month DESC`, [uid]);
  res.json(rows);
});

app.post('/api/student-revenue', authMiddleware, async (req, res) => {
  if (req.user.role !== 'student' && req.user.role !== 'admin' && req.user.role !== 'super_admin' && req.user.role !== 'platform_admin') return res.status(403).json({ error: 'Accès refusé' });
  const { student_model_id, month, revenue } = req.body;
  if (!student_model_id || !month) return res.status(400).json({ error: 'Modèle et mois requis' });
  const uid = req.body.user_id || req.user.id;
  const { rows } = await pool.query(`INSERT INTO student_revenue (user_id, student_model_id, month, revenue) VALUES ($1, $2, $3, $4)
    ON CONFLICT (student_model_id, month) DO UPDATE SET revenue = EXCLUDED.revenue RETURNING *`, [uid, student_model_id, month, revenue || 0]);
  res.json(rows[0]);
});

// ============ MESSAGES (chat temps réel) ============
app.get('/api/messages/:userId', authMiddleware, async (req, res) => {
  const otherId = parseInt(req.params.userId);
  const myId = req.user.id;
  if (req.user.role !== 'admin' && req.user.role !== 'super_admin' && req.user.role !== 'student') return res.status(403).json({ error: 'Accès refusé' });
  if (req.user.role === 'student' && otherId !== myId) {
    const isAdmin = await pool.query('SELECT id FROM users WHERE id = $1 AND role = $2', [otherId, 'admin']);
    if (isAdmin.rows.length === 0) return res.status(403).json({ error: 'Accès refusé' });
  }
  const { rows } = await pool.query(`SELECT * FROM messages WHERE (from_user_id = $1 AND to_user_id = $2) OR (from_user_id = $2 AND to_user_id = $1) ORDER BY created_at ASC`, [myId, otherId]);
  // Mark as read
  await pool.query('UPDATE messages SET read = true WHERE to_user_id = $1 AND from_user_id = $2 AND read = false', [myId, otherId]);
  res.json(rows);
});

app.post('/api/messages', authMiddleware, async (req, res) => {
  const { to_user_id, content } = req.body;
  if (!content || !to_user_id) return res.status(400).json({ error: 'Destinataire et message requis' });
  const { rows } = await pool.query('INSERT INTO messages (from_user_id, to_user_id, content) VALUES ($1, $2, $3) RETURNING *', [req.user.id, to_user_id, content]);
  broadcast('new-message', { ...rows[0], from_name: req.user.display_name });
  res.json(rows[0]);
});

app.get('/api/messages-unread', authMiddleware, async (req, res) => {
  const { rows } = await pool.query(`SELECT from_user_id, COUNT(*) as unread FROM messages WHERE to_user_id = $1 AND read = false GROUP BY from_user_id`, [req.user.id]);
  res.json(rows);
});

// Conversations list (admin voit tous les étudiants, étudiant voit juste l'admin)
app.get('/api/conversations', authMiddleware, async (req, res) => {
  if (req.user.role === 'admin' || req.user.role === 'super_admin' || req.user.role === 'platform_admin') {
    const { rows } = await pool.query(`SELECT u.id, u.display_name, u.avatar_url, (SELECT COUNT(*) FROM messages WHERE to_user_id = $1 AND from_user_id = u.id AND read = false) as unread,
      (SELECT content FROM messages WHERE (from_user_id = u.id AND to_user_id = $1) OR (from_user_id = $1 AND to_user_id = u.id) ORDER BY created_at DESC LIMIT 1) as last_message
      FROM users u WHERE u.role = 'student' ORDER BY unread DESC, u.display_name`, [req.user.id]);
    return res.json(rows);
  }
  // Student: find admin
  const { rows } = await pool.query(`SELECT u.id, u.display_name, u.avatar_url, (SELECT COUNT(*) FROM messages WHERE to_user_id = $1 AND from_user_id = u.id AND read = false) as unread,
    (SELECT content FROM messages WHERE (from_user_id = u.id AND to_user_id = $1) OR (from_user_id = $1 AND to_user_id = u.id) ORDER BY created_at DESC LIMIT 1) as last_message
    FROM users u WHERE u.role = 'admin' LIMIT 1`, [req.user.id]);
  res.json(rows);
});

// ============ RESOURCES ============
app.get('/api/resources', authMiddleware, async (req, res) => {
  if (req.user.role !== 'admin' && req.user.role !== 'super_admin' && req.user.role !== 'student' && req.user.role !== 'platform_admin') return res.status(403).json({ error: 'Accès refusé' });
  const { rows } = await pool.query('SELECT id, title, category, res_type, url, file_name, description, created_at FROM resources WHERE (agency_id = $1 OR agency_id IS NULL) ORDER BY category, created_at DESC', [req.agencyId]);
  res.json(rows);
});

app.post('/api/resources', authMiddleware, adminOnly, async (req, res) => {
  const { title, category, res_type, url, file_data, file_name, file_mime, description } = req.body;
  if (!title) return res.status(400).json({ error: 'Titre requis' });
  let fileBuffer = null;
  if (file_data) fileBuffer = Buffer.from(file_data.split(',')[1] || file_data, 'base64');
  const { rows } = await pool.query('INSERT INTO resources (title, category, res_type, url, file_data, file_name, file_mime, description, agency_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id, title, category, res_type, url, file_name, description',
    [title, category || 'general', res_type || 'link', url, fileBuffer, file_name, file_mime, description, req.agencyId]);
  res.json(rows[0]);
});

app.get('/api/resources/:id/download', authMiddleware, async (req, res) => {
  const { rows } = await pool.query('SELECT file_data, file_name, file_mime FROM resources WHERE id = $1 AND agency_id = $2', [req.params.id, req.agencyId]);
  if (!rows[0] || !rows[0].file_data) return res.status(404).json({ error: 'Fichier introuvable' });
  res.set('Content-Type', rows[0].file_mime || 'application/octet-stream');
  res.set('Content-Disposition', 'attachment; filename="' + (rows[0].file_name || 'file') + '"');
  res.send(rows[0].file_data);
});

app.delete('/api/resources/:id', authMiddleware, adminOnly, async (req, res) => {
  await pool.query('DELETE FROM resources WHERE id = $1 AND agency_id = $2', [req.params.id, req.agencyId]);
  res.json({ ok: true });
});

// ============ USER OPTIONS (scripts, comptes, types) ============
// student_user_id param: pour outreach qui gère l'outreach d'un élève, utilise les options de l'élève
app.get('/api/user-options', authMiddleware, async (req, res) => {
  let uid = req.user.id;
  if (req.query.student_user_id) {
    const sid = req.query.student_user_id;
    const allowed = await canAccessStudentOutreach(req.user.id, req.user.role, sid);
    if (allowed) uid = sid;
  } else if (req.query.user_id && (req.user.role === 'admin' || req.user.role === 'super_admin' || req.user.role === 'platform_admin')) {
    uid = req.query.user_id;
  }
  const { rows } = await pool.query('SELECT * FROM user_options WHERE user_id = $1 ORDER BY option_type, value', [uid]);
  const grouped = { script: [], account: [], type: [] };
  rows.forEach(r => { if (grouped[r.option_type]) grouped[r.option_type].push(r); });
  res.json(grouped);
});

app.post('/api/user-options', authMiddleware, async (req, res) => {
  const { option_type, value, student_user_id } = req.body;
  if (!option_type || !value) return res.status(400).json({ error: 'Type et valeur requis' });
  if (!['script', 'account', 'type'].includes(option_type)) return res.status(400).json({ error: 'Type invalide' });
  // Si outreach travaille pour un élève, les options sont créées sous l'ID de l'élève
  let uid = req.user.id;
  if (student_user_id) {
    const allowed = await canAccessStudentOutreach(req.user.id, req.user.role, student_user_id);
    if (allowed) uid = student_user_id;
  }
  try {
    const { rows } = await pool.query('INSERT INTO user_options (user_id, option_type, value) VALUES ($1, $2, $3) RETURNING *', [uid, option_type, value.trim()]);
    res.json(rows[0]);
  } catch (e) {
    res.status(409).json({ error: 'Cette option existe déjà' });
  }
});

app.delete('/api/user-options/:id', authMiddleware, async (req, res) => {
  // Vérifier si l'option appartient à l'utilisateur ou à un élève assigné
  const opt = (await pool.query('SELECT user_id FROM user_options WHERE id = $1', [req.params.id])).rows[0];
  if (!opt) return res.status(404).json({ error: 'Option introuvable' });
  const allowed = opt.user_id === req.user.id || req.user.role === 'admin' || req.user.role === 'super_admin' || req.user.role === 'platform_admin' || await canAccessStudentOutreach(req.user.id, req.user.role, opt.user_id);
  if (!allowed) return res.status(403).json({ error: 'Accès refusé' });
  await pool.query('DELETE FROM user_options WHERE id = $1', [req.params.id]);
  res.json({ ok: true });
});

// ============ WEEKLY OBJECTIVES ============
app.get('/api/objectives', authMiddleware, async (req, res) => {
  if (req.user.role === 'student') {
    const { rows } = await pool.query('SELECT * FROM weekly_objectives WHERE user_id = $1 ORDER BY week_start DESC, obj_type', [req.user.id]);
    return res.json(rows);
  }
  if (req.user.role === 'admin' || req.user.role === 'super_admin' || req.user.role === 'platform_admin') {
    const userId = req.query.user_id;
    const query = userId
      ? 'SELECT wo.*, u.display_name as student_name FROM weekly_objectives wo JOIN users u ON wo.user_id = u.id WHERE wo.user_id = $1 ORDER BY wo.week_start DESC, wo.obj_type'
      : 'SELECT wo.*, u.display_name as student_name FROM weekly_objectives wo JOIN users u ON wo.user_id = u.id ORDER BY wo.week_start DESC, u.display_name, wo.obj_type';
    const { rows } = await pool.query(query, userId ? [userId] : []);
    return res.json(rows);
  }
  res.status(403).json({ error: 'Accès refusé' });
});

app.post('/api/objectives', authMiddleware, adminOnly, async (req, res) => {
  const { user_id, week_start, obj_type, description, target } = req.body;
  if (!user_id || !week_start || !obj_type) return res.status(400).json({ error: 'Champs requis manquants' });
  const { rows } = await pool.query('INSERT INTO weekly_objectives (user_id, week_start, obj_type, description, target) VALUES ($1,$2,$3,$4,$5) RETURNING *',
    [user_id, week_start, obj_type, description, target || 0]);
  res.json(rows[0]);
});

app.put('/api/objectives/:id', authMiddleware, async (req, res) => {
  const { current, target, description } = req.body;
  if (req.user.role === 'student') {
    const check = await pool.query('SELECT id FROM weekly_objectives WHERE id = $1 AND user_id = $2', [req.params.id, req.user.id]);
    if (check.rows.length === 0) return res.status(403).json({ error: 'Accès refusé' });
    // Élèves ne peuvent que mettre à jour le current
    await pool.query('UPDATE weekly_objectives SET current = COALESCE($1, current) WHERE id = $2', [current, req.params.id]);
  } else if (req.user.role === 'admin' || req.user.role === 'super_admin' || req.user.role === 'platform_admin') {
    await pool.query('UPDATE weekly_objectives SET current=COALESCE($1,current), target=COALESCE($2,target), description=COALESCE($3,description) WHERE id=$4',
      [current, target, description, req.params.id]);
  } else return res.status(403).json({ error: 'Accès refusé' });
  res.json({ ok: true });
});

app.delete('/api/objectives/:id', authMiddleware, adminOnly, async (req, res) => {
  await pool.query('DELETE FROM weekly_objectives WHERE id = $1 AND agency_id = $2', [req.params.id, req.agencyId]);
  res.json({ ok: true });
});

// ============ SERVE FRONTEND ============
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

app.get('/dashboard', (req, res) => {
  const token = req.cookies.token;
  if (!token) return res.redirect('/');
  try {
    jwt.verify(token, JWT_SECRET);
    res.sendFile(path.join(__dirname, 'public', 'dashboard.html'));
  } catch {
    res.clearCookie('token');
    res.redirect('/');
  }
});

app.get('/platform', authMiddleware, (req, res) => {
  if (req.user.role !== 'platform_admin') return res.redirect('/dashboard');
  res.sendFile(path.join(__dirname, 'public', 'platform.html'));
});

// ============ ACTIVITY LOG ============
// ============ ONLINE PRESENCE ============
app.get('/api/online-users', authMiddleware, async (req, res) => {
  const { rows } = await pool.query(`
    SELECT a.user_id, u.display_name, COALESCE(am.role, u.role) AS role, u.avatar_url, a.connected_at, a.last_ping
    FROM active_sessions a JOIN users u ON a.user_id = u.id
    LEFT JOIN agency_memberships am ON am.user_id = u.id AND am.agency_id = $1 AND am.is_active = true
    WHERE a.last_ping > NOW() - INTERVAL '5 minutes' AND (a.agency_id = $1 OR (a.agency_id IS NULL AND (u.agency_id = $1 OR u.agency_id IS NULL)))
    ORDER BY u.display_name
  `, [req.agencyId]);
  if (!req.query.recent) return res.json(rows);
  // personnes vues récemment (hors ligne), pour « vu il y a … »
  const { rows: recent } = await pool.query(`
    SELECT u.id AS user_id, u.display_name, COALESCE(am.role, u.role) AS role, u.avatar_url, u.last_seen_at
    FROM users u LEFT JOIN agency_memberships am ON am.user_id = u.id AND am.agency_id = $1 AND am.is_active = true
    WHERE u.last_seen_at > NOW() - INTERVAL '7 days' AND (am.user_id IS NOT NULL OR u.agency_id = $1 OR u.current_agency_id = $1)
      AND NOT (u.id = ANY($2::int[]))
    ORDER BY u.last_seen_at DESC LIMIT 12`, [req.agencyId, rows.map(r => r.user_id)]);
  res.json({ online: rows, recent });
});

app.get('/api/activity-log', authMiddleware, adminOnly, async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const limit = Math.min(200, Math.max(1, parseInt(req.query.limit) || 25));
  const offset = (page - 1) * limit;
  const { rows: countRows } = await pool.query('SELECT COUNT(*) as total FROM activity_log WHERE (agency_id = $1 OR agency_id IS NULL)', [req.agencyId]);
  const total = parseInt(countRows[0].total);
  const { rows } = await pool.query('SELECT * FROM activity_log WHERE (agency_id = $3 OR agency_id IS NULL) ORDER BY created_at DESC LIMIT $1 OFFSET $2', [limit, offset, req.agencyId]);
  res.json({ data: rows, page, limit, total, totalPages: Math.ceil(total / limit) });
});

// Save notification settings & reschedule crons
app.post('/api/admin/save-notif-settings', authMiddleware, adminOnly, async (req, res) => {
  const keys = ['notif_daily_report', 'notif_weekly_report', 'notif_alert_lead_signed', 'notif_alert_lead_warm', 'notif_alert_revenue_objective', 'notif_alert_inactive_chatter', 'notif_daily_hour', 'whatsapp_extra_recipients'];
  for (const key of keys) {
    if (req.body[key] !== undefined) {
      const existing = await pool.query('SELECT id FROM settings WHERE key = $1 AND agency_id = $2', [key, req.agencyId]);
      if (existing.rows.length > 0) {
        await pool.query('UPDATE settings SET value = $1 WHERE key = $2 AND agency_id = $3', [String(req.body[key]), key, req.agencyId]);
      } else {
        await pool.query('INSERT INTO settings (key, value, agency_id) VALUES ($1, $2, $3)', [key, String(req.body[key]), req.agencyId]);
      }
    }
  }
  // Reschedule cron jobs with new settings
  await setupCronJobs();
  res.json({ ok: true });
});

// Test daily report
app.post('/api/admin/test-daily-report', authMiddleware, adminOnly, async (req, res) => {
  await sendDailyReport();
  res.json({ ok: true });
});

// Test weekly report
app.post('/api/admin/test-weekly-report', authMiddleware, adminOnly, async (req, res) => {
  await sendWeeklyReport();
  res.json({ ok: true });
});

// Test WhatsApp
app.post('/api/admin/test-whatsapp', authMiddleware, adminOnly, async (req, res) => {
  const r = await sendWhatsApp('Test notification Fuzion Pilot - tout fonctionne !', req.agencyId);
  if (!r.sent) return res.status(502).json({ error: r.errors.join(' · ') || 'Message pas envoyé' });
  res.json({ ok: true, sent: r.sent, errors: r.errors });
});

// ============ SHIFT CLOCK (POINTAGE) ============
app.get('/api/shift-clock', authMiddleware, async (req, res) => {
  const userId = req.query.user_id || req.user.id;
  if (req.user.role !== 'admin' && req.user.role !== 'super_admin' && parseInt(userId) !== req.user.id) return res.status(403).json({ error: 'Accès refusé' });
  const { rows } = await pool.query('SELECT * FROM shift_clocks WHERE user_id = $1 ORDER BY clock_in DESC LIMIT 50', [userId]);
  res.json(rows);
});

app.get('/api/shift-clock/all', authMiddleware, adminOnly, async (req, res) => {
  const { rows } = await pool.query(`
    SELECT sc.*, u.display_name as user_name FROM shift_clocks sc
    JOIN users u ON sc.user_id = u.id ORDER BY sc.clock_in DESC LIMIT 200
  `);
  res.json(rows);
});

app.post('/api/shift-clock/in', authMiddleware, async (req, res) => {
  // Check if already clocked in
  const { rows: open } = await pool.query('SELECT id FROM shift_clocks WHERE user_id = $1 AND clock_out IS NULL', [req.user.id]);
  if (open.length > 0) return res.status(400).json({ error: 'Déjà pointé' });
  const { rows } = await pool.query('INSERT INTO shift_clocks (user_id, clock_in) VALUES ($1, NOW()) RETURNING *', [req.user.id]);
  await logActivity(req.user.id, req.user.display_name, 'clock-in', 'shift', rows[0].id, null);
  res.json(rows[0]);
});

app.post('/api/shift-clock/out', authMiddleware, async (req, res) => {
  const { rows: open } = await pool.query('SELECT id, clock_in FROM shift_clocks WHERE user_id = $1 AND clock_out IS NULL ORDER BY clock_in DESC LIMIT 1', [req.user.id]);
  if (open.length === 0) return res.status(400).json({ error: 'Pas de pointage en cours' });
  const duration = Math.round((Date.now() - new Date(open[0].clock_in).getTime()) / 60000);
  await pool.query('UPDATE shift_clocks SET clock_out = NOW(), duration_minutes = $1 WHERE id = $2', [duration, open[0].id]);
  await logActivity(req.user.id, req.user.display_name, 'clock-out', 'shift', open[0].id, duration + ' min');
  res.json({ ok: true, duration });
});

app.get('/api/shift-clock/status', authMiddleware, async (req, res) => {
  const { rows } = await pool.query('SELECT id, clock_in FROM shift_clocks WHERE user_id = $1 AND clock_out IS NULL LIMIT 1', [req.user.id]);
  res.json({ clocked_in: rows.length > 0, since: rows[0]?.clock_in || null });
});

// ============ MODEL REVENUE OBJECTIVES ============
app.get('/api/model-revenue-objectives', authMiddleware, async (req, res) => {
  const { rows } = await pool.query('SELECT mro.*, m.name as model_name FROM model_revenue_objectives mro JOIN models m ON mro.model_id = m.id WHERE (mro.agency_id = $1 OR mro.agency_id IS NULL) AND ($2::int[] IS NULL OR m.id = ANY($2::int[])) ORDER BY mro.month DESC, m.name', [req.agencyId, req.modelScope || null]);
  res.json(rows);
});

app.post('/api/model-revenue-objectives', authMiddleware, adminOnly, async (req, res) => {
  const { model_id, month, target } = req.body;
  const { rows } = await pool.query('INSERT INTO model_revenue_objectives (model_id, month, target, agency_id) VALUES ($1,$2,$3,$4) ON CONFLICT (model_id, month) DO UPDATE SET target = EXCLUDED.target RETURNING *', [model_id, month, target || 0, req.agencyId]);
  res.json(rows[0]);
});

app.put('/api/model-revenue-objectives/:id', authMiddleware, adminOnly, async (req, res) => {
  const { current, target } = req.body;
  await pool.query('UPDATE model_revenue_objectives SET current = COALESCE($1, current), target = COALESCE($2, target) WHERE id = $3', [current, target, req.params.id]);
  res.json({ ok: true });
});

// ============ MODEL COCKPIT ============
app.get('/api/model-cockpit/:id', authMiddleware, async (req, res) => {
  try {
    const modelId = parseInt(req.params.id);
    const { rows: modelRows } = await pool.query('SELECT * FROM models WHERE id = $1', [modelId]);
    if (modelRows.length === 0) return res.status(404).json({ error: 'Modèle introuvable' });
    const model = modelRows[0];
    const todayStr = new Date().toISOString().split('T')[0];
    const currentMonth = todayStr.slice(0, 7);

    // Accounts & followers
    const { rows: accounts } = await pool.query('SELECT * FROM accounts WHERE model_id = $1 ORDER BY platform', [modelId]);
    const totalFollowers = accounts.reduce((s, a) => s + (a.current_followers || 0), 0);

    // Revenue today
    const { rows: revToday } = await pool.query(
      "SELECT COALESCE(SUM(ppv_total),0) as ppv, COALESCE(SUM(tips_total),0) as tips FROM chatter_shifts WHERE model_name = $1 AND date = $2",
      [model.name, todayStr]
    );
    const revenueToday = parseFloat(revToday[0].ppv) + parseFloat(revToday[0].tips);

    // Revenue this month
    const { rows: revMonth } = await pool.query(
      "SELECT COALESCE(SUM(ppv_total),0) as ppv, COALESCE(SUM(tips_total),0) as tips FROM chatter_shifts WHERE model_name = $1 AND date >= $2",
      [model.name, currentMonth + '-01']
    );
    const revenueMonth = parseFloat(revMonth[0].ppv) + parseFloat(revMonth[0].tips);
    const ppvMonth = parseFloat(revMonth[0].ppv);
    const tipsMonth = parseFloat(revMonth[0].tips);

    // Revenue objective this month
    const { rows: objRows } = await pool.query(
      'SELECT * FROM model_revenue_objectives WHERE model_id = $1 AND month = $2', [modelId, currentMonth]
    );
    const objective = objRows[0] || { target: 0, current: 0 };

    // Revenue last 30 days (daily)
    const { rows: rev30 } = await pool.query(
      "SELECT date, SUM(ppv_total) as ppv, SUM(tips_total) as tips FROM chatter_shifts WHERE model_name = $1 AND date >= (CURRENT_DATE - INTERVAL '30 days')::date::text GROUP BY date ORDER BY date",
      [model.name]
    );

    // Revenue last 3 months (weekly)
    const { rows: revWeekly } = await pool.query(
      "SELECT date_trunc('week', date::date)::date::text as week, SUM(ppv_total) as ppv, SUM(tips_total) as tips FROM chatter_shifts WHERE model_name = $1 AND date >= (CURRENT_DATE - INTERVAL '3 months')::date::text GROUP BY week ORDER BY week",
      [model.name]
    );

    // Assigned team members
    const { rows: team } = await pool.query(
      "SELECT tm.*, u.id as user_id FROM team_members tm LEFT JOIN users u ON tm.user_id = u.id WHERE tm.role = 'chatter' ORDER BY tm.name"
    );
    const assignedTeam = team.filter(t => {
      try { return JSON.parse(t.models_assigned || '[]').includes(model.name); } catch { return false; }
    });

    // Online status
    const { rows: online } = await pool.query("SELECT user_id FROM active_sessions WHERE last_ping > NOW() - INTERVAL '5 minutes'");
    const onlineIds = online.map(o => o.user_id);

    // Team member revenue this month on this model
    const { rows: teamRev } = await pool.query(
      "SELECT user_id, SUM(ppv_total + tips_total) as revenue, COUNT(*) as shifts FROM chatter_shifts WHERE model_name = $1 AND date >= $2 GROUP BY user_id",
      [model.name, currentMonth + '-01']
    );
    const teamRevMap = {};
    teamRev.forEach(r => { teamRevMap[r.user_id] = { revenue: parseFloat(r.revenue), shifts: parseInt(r.shifts) }; });

    // Today's shift clocks for assigned chatters
    const { rows: todayClocks } = await pool.query(
      "SELECT user_id, clock_in, clock_out, duration_minutes FROM shift_clocks WHERE clock_in::date = CURRENT_DATE ORDER BY clock_in"
    );

    // Chiffres officiels Reveal (nets, en €) quand la modèle est reliée à l'API Reveal
    let revealSource = null;
    try {
      const { rows: rvIds } = await pool.query(
        `SELECT rm.reveal_model_id FROM reveal_models rm JOIN reveal_api_state st ON st.agency_id = rm.agency_id AND st.key_enc IS NOT NULL
         WHERE rm.crm_model_id = $1`, [modelId]);
      if (rvIds.length) {
        const ids = rvIds.map(r => r.reveal_model_id);
        const today = require('./services/reveal-api/sync').parisDate(0);
        const { rows: days } = await pool.query(
          `SELECT to_char(date,'YYYY-MM-DD') AS date, SUM(ppv_net)/100.0 AS ppv, SUM(tips_net)/100.0 AS tips, SUM(agency_revenue + model_revenue)/100.0 AS net, SUM(revenue_ht)/100.0 AS ht
           FROM reveal_stats_daily WHERE reveal_model_id = ANY($1) AND date > $2::date - 92 GROUP BY date ORDER BY date`, [ids, today]);
        const { rows: weeks } = await pool.query(
          `SELECT date_trunc('week', date)::date::text AS week, SUM(ppv_net)/100.0 AS ppv, SUM(tips_net)/100.0 AS tips
           FROM reveal_stats_daily WHERE reveal_model_id = ANY($1) AND date > $2::date - 92 GROUP BY week ORDER BY week`, [ids, today]);
        const sum = (list, k) => list.reduce((s, r) => s + Number(r[k] || 0), 0);
        const td = days.filter(r => r.date === today), mo = days.filter(r => r.date.slice(0, 7) === today.slice(0, 7));
        const d30 = days.filter(r => r.date > new Date(Date.parse(today) - 30 * 86400000).toISOString().slice(0, 10));
        revealSource = {
          revenueToday: sum(td, 'net'), ppvToday: sum(td, 'ppv'), tipsToday: sum(td, 'tips'),
          revenueMonth: sum(mo, 'net'), ppvMonth: sum(mo, 'ppv'), tipsMonth: sum(mo, 'tips'),
          rev30: d30.map(r => ({ date: r.date, ppv: Number(r.ppv), tips: Number(r.tips), net: Number(r.net) })),
          daily: days.map(r => ({ d: r.date, v: Number(r.ht) })),
          today,
          revWeekly: weeks.map(r => ({ week: r.week, ppv: Number(r.ppv), tips: Number(r.tips) })),
        };
      }
    } catch (e) { revealSource = null; }

    // Recent activity (last 20 related to this model)
    const { rows: activity } = await pool.query(
      "SELECT * FROM activity_log WHERE details ILIKE $1 ORDER BY created_at DESC LIMIT 20",
      ['%' + model.name + '%']
    );

    // Also get recent shifts as activity
    const { rows: recentShifts } = await pool.query(
      "SELECT cs.*, u.display_name as chatter_name FROM chatter_shifts cs JOIN users u ON cs.user_id = u.id WHERE cs.model_name = $1 ORDER BY cs.created_at DESC LIMIT 10",
      [model.name]
    );

    res.json({
      model, accounts, totalFollowers,
      revenueToday, ppvToday: parseFloat(revToday[0].ppv), tipsToday: parseFloat(revToday[0].tips),
      revenueMonth, ppvMonth, tipsMonth,
      objective: { target: parseFloat(objective.target), current: parseFloat(objective.current) },
      rev30, revWeekly,
      daily: (await pool.query(
        `SELECT date AS d, SUM(ppv_total + tips_total) AS v FROM chatter_shifts WHERE model_name = $1
         AND date >= to_char(date_trunc('month', CURRENT_DATE) - INTERVAL '1 month', 'YYYY-MM-DD') GROUP BY date`, [model.name])).rows,
      today: todayStr,
      ...(revealSource ? { ...revealSource, source: 'reveal', currency: '€' } : { currency: '$' }),
      assignedTeam: assignedTeam.map(t => ({
        ...t,
        online: onlineIds.includes(t.user_id),
        monthRevenue: teamRevMap[t.user_id]?.revenue || 0,
        monthShifts: teamRevMap[t.user_id]?.shifts || 0,
        todayClocks: todayClocks.filter(c => c.user_id === t.user_id)
      })),
      activity, recentShifts
    });
  } catch(e) {
    console.error('Cockpit error:', e);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ============ PAYMENTS ============
app.get('/api/payments', authMiddleware, adminOnly, async (req, res) => {
  const { rows } = await pool.query('SELECT p.*, m.name as model_name FROM payments p JOIN models m ON p.model_id = m.id WHERE (p.agency_id = $1 OR p.agency_id IS NULL) AND ($2::int[] IS NULL OR m.id = ANY($2::int[])) ORDER BY p.month DESC, m.name', [req.agencyId, req.modelScope || null]);
  res.json(rows);
});

app.post('/api/payments', authMiddleware, adminOnly, async (req, res) => {
  const { model_id, month, amount, status, notes } = req.body;
  const { rows } = await pool.query('INSERT INTO payments (model_id, month, amount, status, notes, agency_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *', [model_id, month, amount || 0, status || 'pending', notes, req.agencyId]);
  try { await notifyAdmins(req.agencyId, 'payment_added', 'Nouveau paiement', '$' + (amount || 0) + ' — ' + month, '/finance', null, req.user.id); } catch(e) {}
  res.json(rows[0]);
});

app.put('/api/payments/:id', authMiddleware, adminOnly, async (req, res) => {
  const { amount, status, notes } = req.body;
  await pool.query('UPDATE payments SET amount = COALESCE($1, amount), status = COALESCE($2, status), notes = COALESCE($3, notes) WHERE id = $4 AND agency_id = $5', [amount, status, notes, req.params.id, req.agencyId]);
  res.json({ ok: true });
});

app.delete('/api/payments/:id', authMiddleware, adminOnly, async (req, res) => {
  await pool.query('DELETE FROM payments WHERE id = $1 AND agency_id = $2', [req.params.id, req.agencyId]);
  res.json({ ok: true });
});

// ============ FINANCE V2 ============

// Filtres SQL pour un associé (accès limité à certaines modèles). Valeurs échappées : ids entiers, textes entre quotes doublées.
async function finScope(req) {
  if (!req.modelScope) return { rv: 'TRUE', shifts: 'TRUE', model: () => 'TRUE' };
  const q = v => "'" + String(v).replace(/'/g, "''") + "'";
  const like = v => q('%' + String(v).replace(/[%_\\]/g, ch => '\\' + ch) + '%');
  const ids = req.modelScope.length ? req.modelScope.join(',') : 'NULL';
  const rvIds = await modelScope.scopeRevealIds(req);
  const names = await modelScope.scopeNames(req);
  return {
    rv: rvIds.length ? `s.reveal_model_id IN (${rvIds.map(q).join(',')})` : 'FALSE',
    shifts: names.length ? '(' + names.map(n => `model_name ILIKE ${like(n)}`).join(' OR ') + ')' : 'FALSE',
    model: col => `${col} IN (${ids})`,
  };
}

// L'agence a-t-elle les chiffres officiels Reveal ? (dans ce cas Finances les utilise, en € nets)
async function revealFinance(agencyId) {
  try {
    const { rows } = await pool.query(
      `SELECT to_char(MIN(s.date),'YYYY-MM-DD') AS first_day FROM reveal_stats_daily s JOIN reveal_api_state st ON st.agency_id = s.agency_id
       WHERE s.agency_id = $1 AND st.key_enc IS NOT NULL`, [agencyId]);
    return rows[0]?.first_day ? { firstDay: rows[0].first_day, today: require('./services/reveal-api/sync').parisDate(0) } : null;
  } catch (e) { return null; }
}
const RV_NET = '(s.agency_revenue + s.model_revenue)';

// Finance summary — KPIs for current month vs previous
app.get('/api/finance/summary', authMiddleware, adminOnly, async (req, res) => {
  try {
    const aid = req.agencyId;
    const sc = await finScope(req);
    const rv = await revealFinance(aid);
    if (rv) {
      const curMonth = rv.today.slice(0, 7);
      const p = new Date(Date.UTC(+curMonth.slice(0, 4), +curMonth.slice(5, 7) - 2, 1));
      const prevMonth = p.toISOString().slice(0, 7);
      const { rows } = await pool.query(
        `SELECT to_char(s.date,'YYYY-MM') AS m, SUM(${RV_NET})/100.0 AS revenue, SUM(s.ppv_net)/100.0 AS ppv, SUM(s.tips_net)/100.0 AS tips
         FROM reveal_stats_daily s WHERE s.agency_id = $1 AND ${sc.rv} AND to_char(s.date,'YYYY-MM') IN ($2, $3) GROUP BY m`, [aid, curMonth, prevMonth]);
      const c = rows.find(r => r.m === curMonth) || {}, pr = rows.find(r => r.m === prevMonth) || {};
      // mois précédent comparé à la même date pour ne pas comparer un mois entamé à un mois complet
      const day = +rv.today.slice(8, 10);
      const { rows: prevSame } = await pool.query(
        `SELECT SUM(${RV_NET})/100.0 AS revenue FROM reveal_stats_daily s WHERE s.agency_id = $1 AND ${sc.rv} AND to_char(s.date,'YYYY-MM') = $2 AND EXTRACT(DAY FROM s.date) <= $3`,
        [aid, prevMonth, day]);
      const [objective, dueCount] = await Promise.all([
        pool.query(`SELECT COALESCE(SUM(target), 0) as target, COALESCE(SUM(current), 0) as current FROM model_revenue_objectives WHERE month = $1 AND (agency_id = $2 OR agency_id IS NULL) AND ${sc.model('model_id')}`, [curMonth, aid]),
        pool.query(`SELECT COUNT(*) as count, COALESCE(SUM(amount), 0) as total FROM payments WHERE status = 'pending' AND month = $1 AND (agency_id = $2 OR agency_id IS NULL) AND ${sc.model('model_id')}`, [curMonth, aid]),
      ]);
      const cur = Number(c.revenue || 0), prevSameVal = Number(prevSame[0]?.revenue || 0);
      const variation = prevSameVal > 0 ? ((cur - prevSameVal) / prevSameVal * 100) : (cur > 0 ? 100 : 0);
      return res.json({
        source: 'reveal', currency: '€',
        currentMonth: { revenue: cur, ppv: Number(c.ppv || 0), tips: Number(c.tips || 0), month: curMonth },
        previousMonth: { revenue: Number(pr.revenue || 0), month: prevMonth, complete: rv.firstDay <= prevMonth + '-01' },
        variation: Math.round(variation * 10) / 10,
        objective: { target: parseFloat(objective.rows[0].target), current: parseFloat(objective.rows[0].current) },
        due: { count: parseInt(dueCount.rows[0].count), total: parseFloat(dueCount.rows[0].total) }
      });
    }
    const now = new Date();
    const curMonth = now.toISOString().slice(0, 7);
    const prevDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const prevMonth = prevDate.toISOString().slice(0, 7);
    const monthStart = curMonth + '-01';
    const prevMonthStart = prevMonth + '-01';

    const [curRev, prevRev, objective, dueCount] = await Promise.all([
      pool.query(`SELECT COALESCE(SUM(ppv_total + tips_total), 0) as revenue,
        COALESCE(SUM(ppv_total), 0) as ppv, COALESCE(SUM(tips_total), 0) as tips
        FROM chatter_shifts WHERE date >= $1 AND (agency_id = $2 OR agency_id IS NULL) AND ${sc.shifts}`, [monthStart, aid]),
      pool.query(`SELECT COALESCE(SUM(ppv_total + tips_total), 0) as revenue
        FROM chatter_shifts WHERE date >= $1 AND date < $2 AND (agency_id = $3 OR agency_id IS NULL) AND ${sc.shifts}`, [prevMonthStart, monthStart, aid]),
      pool.query(`SELECT COALESCE(SUM(target), 0) as target, COALESCE(SUM(current), 0) as current
        FROM model_revenue_objectives WHERE month = $1 AND (agency_id = $2 OR agency_id IS NULL) AND ${sc.model('model_id')}`, [curMonth, aid]),
      pool.query(`SELECT COUNT(*) as count, COALESCE(SUM(amount), 0) as total
        FROM payments WHERE status = 'pending' AND month = $1 AND (agency_id = $2 OR agency_id IS NULL) AND ${sc.model('model_id')}`, [curMonth, aid])
    ]);

    const cur = parseFloat(curRev.rows[0].revenue);
    const prev = parseFloat(prevRev.rows[0].revenue);
    const variation = prev > 0 ? ((cur - prev) / prev * 100) : (cur > 0 ? 100 : 0);

    res.json({
      currentMonth: { revenue: cur, ppv: parseFloat(curRev.rows[0].ppv), tips: parseFloat(curRev.rows[0].tips), month: curMonth },
      previousMonth: { revenue: prev, month: prevMonth },
      variation: Math.round(variation * 10) / 10,
      objective: { target: parseFloat(objective.rows[0].target), current: parseFloat(objective.rows[0].current) },
      due: { count: parseInt(dueCount.rows[0].count), total: parseFloat(dueCount.rows[0].total) }
    });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Finance monthly — 12 months revenue stacked by model
app.get('/api/finance/monthly', authMiddleware, adminOnly, async (req, res) => {
  try {
    const aid = req.agencyId;
    const sc = await finScope(req);
    const rv = await revealFinance(aid);
    if (rv) {
      // mois couverts par Reveal : chiffres officiels ; mois plus anciens : shifts saisis à la main
      const firstMonth = rv.firstDay.slice(0, 7);
      const { rows: rvRows } = await pool.query(
        `SELECT to_char(s.date,'YYYY-MM') AS month, COALESCE(m.name, rm.display_name) AS model_name,
                SUM(${RV_NET})/100.0 AS revenue, SUM(s.ppv_net)/100.0 AS ppv, SUM(s.tips_net)/100.0 AS tips
         FROM reveal_stats_daily s JOIN reveal_models rm ON rm.reveal_model_id = s.reveal_model_id LEFT JOIN models m ON m.id = rm.crm_model_id
         WHERE s.agency_id = $1 AND ${sc.rv} AND s.date > $2::date - 366
         GROUP BY 1, 2 HAVING SUM(${RV_NET}) > 0 ORDER BY 1`, [aid, rv.today]);
      const { rows: old } = await pool.query(`
        SELECT TO_CHAR(date::date, 'YYYY-MM') as month, model_name, SUM(ppv_total + tips_total) as revenue, SUM(ppv_total) as ppv, SUM(tips_total) as tips
        FROM chatter_shifts WHERE date >= (CURRENT_DATE - INTERVAL '12 months')::date::text AND TO_CHAR(date::date, 'YYYY-MM') < $2
          AND reveal_key IS NULL AND (agency_id = $1 OR agency_id IS NULL) AND ${sc.shifts}
        GROUP BY month, model_name`, [aid, firstMonth]);
      return res.json(old.concat(rvRows).sort((a, b) => a.month.localeCompare(b.month)));
    }
    const result = await pool.query(`
      SELECT TO_CHAR(date::date, 'YYYY-MM') as month, model_name,
        SUM(ppv_total + tips_total) as revenue, SUM(ppv_total) as ppv, SUM(tips_total) as tips
      FROM chatter_shifts
      WHERE date >= (CURRENT_DATE - INTERVAL '12 months')::date::text
        AND (agency_id = $1 OR agency_id IS NULL) AND ${sc.shifts}
      GROUP BY month, model_name ORDER BY month ASC
    `, [aid]);
    res.json(result.rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Finance breakdown — by model and by source for current month
app.get('/api/finance/breakdown', authMiddleware, adminOnly, async (req, res) => {
  try {
    const aid = req.agencyId;
    const sc = await finScope(req);
    const rv = await revealFinance(aid);
    if (rv) {
      const month = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : rv.today.slice(0, 7);
      const { rows: byModel } = await pool.query(
        `SELECT COALESCE(m.name, rm.display_name) AS model_name, SUM(${RV_NET})/100.0 AS revenue, SUM(s.ppv_net)/100.0 AS ppv, SUM(s.tips_net)/100.0 AS tips
         FROM reveal_stats_daily s JOIN reveal_models rm ON rm.reveal_model_id = s.reveal_model_id LEFT JOIN models m ON m.id = rm.crm_model_id
         WHERE s.agency_id = $1 AND ${sc.rv} AND to_char(s.date,'YYYY-MM') = $2 GROUP BY 1 HAVING SUM(${RV_NET}) > 0 ORDER BY revenue DESC`, [aid, month]);
      const { rows: src } = await pool.query(
        `SELECT COALESCE(SUM(ppv_net),0)/100.0 AS ppv, COALESCE(SUM(tips_net),0)/100.0 AS tips,
                COALESCE(SUM(subscriptions_net + renewals_net),0)/100.0 AS subs,
                COALESCE(SUM(payment_links_net + boudoir_net + paid_messages_net + other_net),0)/100.0 AS other
         FROM reveal_stats_daily s WHERE s.agency_id = $1 AND ${sc.rv} AND to_char(s.date,'YYYY-MM') = $2`, [aid, month]);
      return res.json({ source: 'reveal', byModel, bySource: src[0] });
    }
    const month = req.query.month || new Date().toISOString().slice(0, 7);
    const monthStart = month + '-01';
    const nextMonth = new Date(parseInt(month.slice(0,4)), parseInt(month.slice(5,7)), 1).toISOString().slice(0,10);

    const [byModel, bySource] = await Promise.all([
      pool.query(`SELECT model_name, SUM(ppv_total + tips_total) as revenue, SUM(ppv_total) as ppv, SUM(tips_total) as tips
        FROM chatter_shifts WHERE date >= $1 AND date < $2 AND (agency_id = $3 OR agency_id IS NULL) AND ${sc.shifts}
        GROUP BY model_name ORDER BY revenue DESC`, [monthStart, nextMonth, aid]),
      pool.query(`SELECT COALESCE(SUM(ppv_total), 0) as ppv, COALESCE(SUM(tips_total), 0) as tips
        FROM chatter_shifts WHERE date >= $1 AND date < $2 AND (agency_id = $3 OR agency_id IS NULL) AND ${sc.shifts}`, [monthStart, nextMonth, aid])
    ]);

    res.json({ byModel: byModel.rows, bySource: bySource.rows[0] });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Finance due — models with pending payments this month
app.get('/api/finance/due', authMiddleware, adminOnly, async (req, res) => {
  try {
    const aid = req.agencyId;
    const sc = await finScope(req);
    const month = req.query.month || new Date().toISOString().slice(0, 7);

    const result = await pool.query(`
      SELECT p.id, p.model_id, m.name as model_name, p.amount, p.commission_rate, p.commission_amount, p.net_amount, p.notes, p.status
      FROM payments p JOIN models m ON p.model_id = m.id
      WHERE p.month = $1 AND p.status = 'pending' AND (p.agency_id = $2 OR p.agency_id IS NULL) AND ${sc.model('p.model_id')}
      ORDER BY m.name
    `, [month, aid]);
    res.json(result.rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Finance commissions — agency earnings recap
app.get('/api/finance/commissions', authMiddleware, adminOnly, async (req, res) => {
  try {
    const aid = req.agencyId;
    const sc = await finScope(req);
    const curMonth = new Date().toISOString().slice(0, 7);
    const yearStart = new Date().getFullYear() + '-01-01';

    const [monthly, yearly, byModel] = await Promise.all([
      pool.query(`SELECT COALESCE(SUM(commission_amount), 0) as total
        FROM payments WHERE month = $1 AND status = 'paid' AND (agency_id = $2 OR agency_id IS NULL) AND ${sc.model('model_id')}`, [curMonth, aid]),
      pool.query(`SELECT COALESCE(SUM(commission_amount), 0) as total
        FROM payments WHERE month >= $1 AND status = 'paid' AND (agency_id = $2 OR agency_id IS NULL) AND ${sc.model('model_id')}`, [curMonth.slice(0,4) + '-01', aid]),
      pool.query(`SELECT m.name as model_name, COALESCE(SUM(p.commission_amount), 0) as commission, COALESCE(SUM(p.amount), 0) as revenue
        FROM payments p JOIN models m ON p.model_id = m.id
        WHERE p.month >= $1 AND p.status = 'paid' AND (p.agency_id = $2 OR p.agency_id IS NULL) AND ${sc.model('p.model_id')}
        GROUP BY m.name ORDER BY commission DESC`, [curMonth.slice(0,4) + '-01', aid])
    ]);

    res.json({
      monthlyCommission: parseFloat(monthly.rows[0].total),
      yearlyCommission: parseFloat(yearly.rows[0].total),
      byModel: byModel.rows
    });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Export payments CSV
app.get('/api/export/payments', authMiddleware, adminOnly, async (req, res) => {
  try {
    const aid = req.agencyId;
    const result = await pool.query(`
      SELECT m.name as model, p.month, p.amount, p.commission_rate, p.commission_amount, p.net_amount, p.status, p.notes, p.payment_date, p.created_at
      FROM payments p JOIN models m ON p.model_id = m.id
      WHERE (p.agency_id = $1 OR p.agency_id IS NULL) ORDER BY p.month DESC, m.name
    `, [aid]);

    var csv = 'Model,Month,Amount,Commission %,Commission,Net,Status,Notes,Payment Date,Created\n';
    result.rows.forEach(function(r) {
      csv += [r.model, r.month, r.amount, r.commission_rate || '', r.commission_amount || '', r.net_amount || '', r.status, (r.notes || '').replace(/,/g, ';'), r.payment_date || '', r.created_at].join(',') + '\n';
    });

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="payments-export.csv"');
    res.send(csv);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ============ PERFORMANCES V2 ============

// Performance KPIs — revenue, PPV conversion, fan metrics
app.get('/api/performance/kpis', authMiddleware, adminOnly, async (req, res) => {
  try {
    const aid = req.agencyId;
    const r = perfRange(req);
    const curStart = r.F, prevStart = r.P, curEnd = ' AND date <= ' + r.T;

    const [curRev, prevRev, ppvStats, fanStats] = await Promise.all([
      pool.query('SELECT COALESCE(SUM(ppv_total + tips_total), 0) as revenue, COALESCE(SUM(ppv_total), 0) as ppv, COALESCE(SUM(tips_total), 0) as tips, COUNT(*) as shifts FROM chatter_shifts WHERE date >= ' + curStart + curEnd + ' AND (agency_id = $1 OR agency_id IS NULL)', [aid]),
      pool.query('SELECT COALESCE(SUM(ppv_total + tips_total), 0) as revenue FROM chatter_shifts WHERE date >= ' + prevStart + ' AND date < ' + curStart + ' AND (agency_id = $1 OR agency_id IS NULL)', [aid]),
      pool.query('SELECT COALESCE(SUM(ppv_count), 0) as sent, COALESCE(SUM(ppv_sold), 0) as sold FROM chatter_shifts WHERE date >= ' + curStart + curEnd + ' AND (agency_id = $1 OR agency_id IS NULL)', [aid]),
      pool.query('SELECT COUNT(*) as total, COUNT(CASE WHEN first_seen_at >= ' + r.F + '::date AND first_seen_at < ' + r.T + '::date + 1 THEN 1 END) as new_fans FROM fans WHERE (agency_id = $1 OR agency_id IS NULL)', [aid])
    ]);

    const cur = parseFloat(curRev.rows[0].revenue);
    const prev = parseFloat(prevRev.rows[0].revenue);
    const ppvSent = parseInt(ppvStats.rows[0].sent);
    const ppvSold = parseInt(ppvStats.rows[0].sold);

    res.json({
      revenue: cur,
      previousRevenue: prev,
      variation: prev > 0 ? Math.round((cur - prev) / prev * 1000) / 10 : 0,
      ppv: parseFloat(curRev.rows[0].ppv),
      tips: parseFloat(curRev.rows[0].tips),
      shifts: parseInt(curRev.rows[0].shifts),
      ppvSent: ppvSent,
      ppvSold: ppvSold,
      ppvConversion: ppvSent > 0 ? Math.round(ppvSold / ppvSent * 1000) / 10 : 0,
      totalFans: parseInt(fanStats.rows[0].total),
      newFans: parseInt(fanStats.rows[0].new_fans)
    });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Top performers — models, chatters, whales
app.get('/api/performance/top', authMiddleware, adminOnly, async (req, res) => {
  try {
    const aid = req.agencyId;
    const r = perfRange(req);
    const dateFilter = r.F + ' AND date <= ' + r.T;

    const [topModels, topChatters, topFans] = await Promise.all([
      pool.query('SELECT model_name, SUM(ppv_total + tips_total) as revenue, SUM(ppv_total) as ppv, SUM(tips_total) as tips, COUNT(*) as shifts FROM chatter_shifts WHERE date >= ' + dateFilter + ' AND (agency_id = $1 OR agency_id IS NULL) GROUP BY model_name ORDER BY revenue DESC LIMIT 5', [aid]),
      pool.query('SELECT u.display_name, SUM(cs.ppv_total + cs.tips_total) as revenue, SUM(cs.ppv_total) as ppv, SUM(cs.tips_total) as tips, COUNT(*) as shifts FROM chatter_shifts cs JOIN users u ON cs.user_id = u.id WHERE cs.date >= ' + r.F + ' AND cs.date <= ' + r.T + ' AND (cs.agency_id = $1 OR cs.agency_id IS NULL) GROUP BY u.display_name ORDER BY revenue DESC LIMIT 5', [aid]),
      pool.query('SELECT f.display_name, f.username, f.total_spent, m.name as model_name FROM fans f LEFT JOIN models m ON f.model_id = m.id WHERE (f.agency_id = $1 OR f.agency_id IS NULL) ORDER BY f.total_spent DESC LIMIT 10', [aid])
    ]);

    res.json({
      models: topModels.rows,
      chatters: topChatters.rows,
      fans: topFans.rows
    });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Heatmap — revenue by day of week × hour
app.get('/api/performance/heatmap', authMiddleware, adminOnly, async (req, res) => {
  try {
    const aid = req.agencyId;
    const r = perfRange(req);
    // Use created_at for hourly resolution since date is just a date string
    const result = await pool.query(`
      SELECT EXTRACT(DOW FROM created_at) as dow, EXTRACT(HOUR FROM created_at) as hour,
        SUM(ppv_total + tips_total) as revenue, COUNT(*) as count
      FROM chatter_shifts
      WHERE created_at >= ` + r.F + `::date AND created_at < ` + r.T + `::date + 1
        AND (agency_id = $1 OR agency_id IS NULL)
      GROUP BY dow, hour ORDER BY dow, hour
    `, [aid]);
    res.json(result.rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Model comparison table
app.get('/api/performance/models', authMiddleware, adminOnly, async (req, res) => {
  try {
    const aid = req.agencyId;
    const r = perfRange(req);
    const dateFilter = r.F, prevFilter = r.P;

    const result = await pool.query(`
      SELECT m.id, m.name,
        COALESCE(SUM(CASE WHEN cs.date >= ` + dateFilter + ` AND cs.date <= ` + r.T + ` THEN cs.ppv_total + cs.tips_total ELSE 0 END), 0) as revenue,
        COALESCE(SUM(CASE WHEN cs.date >= ` + prevFilter + ` AND cs.date < ` + dateFilter + ` THEN cs.ppv_total + cs.tips_total ELSE 0 END), 0) as prev_revenue,
        COUNT(CASE WHEN cs.date >= ` + dateFilter + ` AND cs.date <= ` + r.T + ` THEN 1 END) as shifts,
        (SELECT COUNT(*) FROM fans f WHERE f.model_id = m.id) as fans
      FROM models m LEFT JOIN chatter_shifts cs ON cs.model_name = m.name
      WHERE (m.agency_id = $1 OR m.agency_id IS NULL) AND m.status = 'active'
      GROUP BY m.id, m.name ORDER BY revenue DESC
    `, [aid]);

    res.json(result.rows.map(function(r) {
      var rev = parseFloat(r.revenue);
      var prev = parseFloat(r.prev_revenue);
      return { id: r.id, name: r.name, revenue: rev, prevRevenue: prev, variation: prev > 0 ? Math.round((rev - prev) / prev * 1000) / 10 : 0, shifts: parseInt(r.shifts), fans: parseInt(r.fans) };
    }));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ============ ANALYTICS ============
app.get('/api/analytics/daily', authMiddleware, async (req, res) => {
  try {
    const days = parseInt(req.query.days) || 30;
    const isOwner = req.user.role === 'admin' || req.user.role === 'super_admin' || req.user.role === 'platform_admin';
    let userFilter, params;

    if (isOwner) {
      // Admin: query outreach_leads table (their own outreach page)
      const aid = req.agencyId;
      const { rows: daily } = await pool.query(`
        SELECT ol.created_at::date as day, COUNT(*) as leads,
          COUNT(*) FILTER (WHERE ol.status != 'to-send') as dms
        FROM outreach_leads ol WHERE (ol.agency_id = $1 OR ol.agency_id IS NULL)
          AND ol.created_at > NOW() - INTERVAL '${days} days'
        GROUP BY day ORDER BY day
      `, [aid]);

      const { rows: hourly } = await pool.query(`
        SELECT EXTRACT(HOUR FROM ol.created_at) as hour, COUNT(*) as leads,
          COUNT(*) FILTER (WHERE ol.status != 'to-send') as dms
        FROM outreach_leads ol WHERE (ol.agency_id = $1 OR ol.agency_id IS NULL)
          AND ol.created_at > NOW() - INTERVAL '${days} days'
        GROUP BY hour ORDER BY hour
      `, [aid]);

      const { rows: byPerson } = await pool.query(`
        SELECT u.display_name as name, ol.user_id,
          COUNT(*) as leads, COUNT(*) FILTER (WHERE ol.status != 'to-send') as dms
        FROM outreach_leads ol LEFT JOIN users u ON ol.user_id = u.id
        WHERE (ol.agency_id = $1 OR ol.agency_id IS NULL)
          AND ol.created_at > NOW() - INTERVAL '${days} days'
        GROUP BY u.display_name, ol.user_id ORDER BY leads DESC
      `, [aid]);

      const { rows: todayByPerson } = await pool.query(`
        SELECT u.display_name as name, ol.user_id,
          COUNT(*) as leads, COUNT(*) FILTER (WHERE ol.status != 'to-send') as dms
        FROM outreach_leads ol LEFT JOIN users u ON ol.user_id = u.id
        WHERE (ol.agency_id = $1 OR ol.agency_id IS NULL)
          AND ol.created_at::date = CURRENT_DATE
        GROUP BY u.display_name, ol.user_id ORDER BY leads DESC
      `, [aid]);

      return res.json({ daily, hourly, byPerson, todayByPerson });
    }

    // Students: query student_leads table (their own outreach)
    var sIds = await getSharedOutreachIds(req.user.id);
    var sParams = [req.agencyId, sIds];
    var sFilter = 'u.agency_id = $1 AND sl.user_id = ANY($2)';

    var sDaily = (await pool.query(`
      SELECT sl.created_at::date as day, COUNT(*) as leads,
        COUNT(*) FILTER (WHERE sl.status != 'to-send') as dms
      FROM student_leads sl JOIN users u ON sl.user_id = u.id
      WHERE ${sFilter} AND sl.created_at > NOW() - INTERVAL '${days} days'
      GROUP BY day ORDER BY day
    `, sParams)).rows;

    var sHourly = (await pool.query(`
      SELECT EXTRACT(HOUR FROM sl.created_at) as hour, COUNT(*) as leads,
        COUNT(*) FILTER (WHERE sl.status != 'to-send') as dms
      FROM student_leads sl JOIN users u ON sl.user_id = u.id
      WHERE ${sFilter} AND sl.created_at > NOW() - INTERVAL '${days} days'
      GROUP BY hour ORDER BY hour
    `, sParams)).rows;

    var sByPerson = (await pool.query(`
      SELECT ab.display_name as name, sl.added_by as user_id,
        COUNT(*) as leads, COUNT(*) FILTER (WHERE sl.status != 'to-send') as dms
      FROM student_leads sl JOIN users u ON sl.user_id = u.id
      LEFT JOIN users ab ON sl.added_by = ab.id
      WHERE ${sFilter} AND sl.created_at > NOW() - INTERVAL '${days} days'
      GROUP BY ab.display_name, sl.added_by ORDER BY leads DESC
    `, sParams)).rows;

    var sTodayByPerson = (await pool.query(`
      SELECT ab.display_name as name, sl.added_by as user_id,
        COUNT(*) as leads, COUNT(*) FILTER (WHERE sl.status != 'to-send') as dms
      FROM student_leads sl JOIN users u ON sl.user_id = u.id
      LEFT JOIN users ab ON sl.added_by = ab.id
      WHERE ${sFilter} AND sl.created_at::date = CURRENT_DATE
      GROUP BY ab.display_name, sl.added_by ORDER BY leads DESC
    `, sParams)).rows;

    res.json({ daily: sDaily, hourly: sHourly, byPerson: sByPerson, todayByPerson: sTodayByPerson });
  } catch(e) { res.json({ daily: [], hourly: [], byPerson: [] }); }
});

app.get('/api/analytics/reply-rate-weekly', authMiddleware, adminOnly, async (req, res) => {
  const { rows } = await pool.query(`
    SELECT date_trunc('week', sl.created_at)::date as week,
      COUNT(*) FILTER (WHERE sl.status != 'to-send') as dm_sent,
      COUNT(*) FILTER (WHERE sl.status IN ('talking-cold','talking-warm','call-booked','signed')) as replies
    FROM student_leads sl JOIN users u ON sl.user_id = u.id
    WHERE u.agency_id = $1 AND sl.created_at > NOW() - INTERVAL '12 weeks'
    GROUP BY week ORDER BY week
  `, [req.agencyId]);
  res.json(rows);
});

app.get('/api/analytics/assistant-ranking', authMiddleware, adminOnly, async (req, res) => {
  const { rows } = await pool.query(`
    SELECT u.display_name as name, u.id,
      COUNT(*) as total_leads,
      COUNT(*) FILTER (WHERE sl.status != 'to-send') as dms_sent,
      COUNT(*) FILTER (WHERE sl.status IN ('talking-cold','talking-warm','call-booked','signed')) as replies,
      COUNT(*) FILTER (WHERE sl.status = 'signed') as signed
    FROM student_leads sl JOIN users u ON sl.added_by = u.id
    WHERE u.role = 'outreach' AND u.agency_id = $1
    GROUP BY u.id, u.display_name ORDER BY signed DESC, replies DESC
  `, [req.agencyId]);
  res.json(rows);
});

app.get('/api/analytics/hourly', authMiddleware, adminOnly, async (req, res) => {
  const { rows } = await pool.query(`
    SELECT EXTRACT(HOUR FROM sl.sent_at) as hour, COUNT(*) as count
    FROM student_leads sl JOIN users u ON sl.user_id = u.id
    WHERE sl.sent_at IS NOT NULL AND sl.sent_at > NOW() - INTERVAL '30 days' AND u.agency_id = $1
    GROUP BY hour ORDER BY hour
  `, [req.agencyId]);
  res.json(rows);
});

app.get('/api/analytics/fr-vs-us', authMiddleware, adminOnly, async (req, res) => {
  const { rows } = await pool.query(`
    SELECT COALESCE(sl.market, 'fr') as market,
      COUNT(*) as total,
      COUNT(*) FILTER (WHERE sl.status != 'to-send') as dm_sent,
      COUNT(*) FILTER (WHERE sl.status IN ('talking-cold','talking-warm','call-booked','signed')) as replies,
      COUNT(*) FILTER (WHERE sl.status = 'signed') as signed
    FROM student_leads sl JOIN users u ON sl.user_id = u.id
    WHERE u.agency_id = $1
    GROUP BY sl.market
  `, [req.agencyId]);
  res.json(rows);
});

// ============ EXPORT CSV ============
app.get('/api/export/leads', authMiddleware, adminOnly, async (req, res) => {
  const { rows } = await pool.query(`
    SELECT sl.username, sl.ig_link, sl.lead_type, sl.status, sl.script_used, sl.ig_account_used,
      sl.notes, sl.market, sl.created_at, sl.sent_at, u.display_name as student_name,
      ab.display_name as added_by_name
    FROM student_leads sl JOIN users u ON sl.user_id = u.id
    LEFT JOIN users ab ON sl.added_by = ab.id
    WHERE u.agency_id = $1
    ORDER BY sl.created_at DESC
  `, [req.agencyId]);
  let csv = 'Username,Lien IG,Type,Statut,Script,Compte,Notes,Marché,Date,Envoyé,Élève,Ajouté par\n';
  rows.forEach(r => {
    csv += [r.username, r.ig_link||'', r.lead_type||'', r.status, r.script_used||'', r.ig_account_used||'',
      (r.notes||'').replace(/,/g,';'), r.market||'fr', r.created_at, r.sent_at||'', r.student_name, r.added_by_name||''].map(v => '"'+v+'"').join(',') + '\n';
  });
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', 'attachment; filename="leads_export.csv"');
  res.send('\uFEFF' + csv);
});

app.get('/api/export/team', authMiddleware, adminOnly, async (req, res) => {
  const { rows } = await pool.query('SELECT display_name, username, role FROM users ORDER BY role, display_name');
  let csv = 'Nom,Identifiant,Rôle\n';
  rows.forEach(r => { csv += '"' + r.display_name + '","' + r.username + '","' + r.role + '"\n'; });
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', 'attachment; filename="equipe_export.csv"');
  res.send('\uFEFF' + csv);
});

app.get('/api/export/students', authMiddleware, adminOnly, async (req, res) => {
  const { rows } = await pool.query('SELECT s.name, s.program, s.progression_step, s.models_signed, s.start_date, u.username FROM students s LEFT JOIN users u ON s.user_id = u.id ORDER BY s.name');
  let csv = 'Nom,Programme,Étape,Modèles signés,Date début,Identifiant\n';
  rows.forEach(r => { csv += '"' + r.name + '","' + r.program + '","' + (r.progression_step||'') + '",' + (r.models_signed||0) + ',"' + (r.start_date||'') + '","' + (r.username||'') + '"\n'; });
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', 'attachment; filename="eleves_export.csv"');
  res.send('\uFEFF' + csv);
});

app.get('/api/export/revenue', authMiddleware, adminOnly, async (req, res) => {
  const { rows } = await pool.query(`
    SELECT p.month, m.name as model_name, p.amount, p.status, p.notes
    FROM payments p JOIN models m ON p.model_id = m.id ORDER BY p.month DESC, m.name
  `);
  let csv = 'Mois,Modèle,Montant,Statut,Notes\n';
  rows.forEach(r => { csv += '"' + r.month + '","' + r.model_name + '",' + r.amount + ',"' + r.status + '","' + (r.notes||'') + '"\n'; });
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', 'attachment; filename="revenus_export.csv"');
  res.send('\uFEFF' + csv);
});

// ============ DB STORAGE INFO ============
app.get('/api/admin/db-size', authMiddleware, adminOnly, async (req, res) => {
  try {
    const { rows } = await pool.query("SELECT pg_database_size(current_database()) as size");
    const { rows: tables } = await pool.query(`
      SELECT relname as table_name, n_live_tup as row_count
      FROM pg_stat_user_tables ORDER BY n_live_tup DESC
    `);
    res.json({ total_bytes: parseInt(rows[0].size), tables });
  } catch(e) { res.json({ total_bytes: 0, tables: [] }); }
});

// ============ DB DIAGNOSTIC ============
app.get('/api/admin/db-check', authMiddleware, adminOnly, async (req, res) => {
  try {
    const checks = {};
    const tables = ['users', 'models', 'outreach_leads', 'tasks', 'chatter_shifts', 'students', 'team_members', 'settings', 'resources', 'planning_shifts'];
    for (const t of tables) {
      try {
        const { rows } = await pool.query(`SELECT COUNT(*) as total, COUNT(agency_id) as with_agency, COUNT(*) - COUNT(agency_id) as without_agency FROM ${t}`);
        checks[t] = rows[0];
      } catch(e) { checks[t] = { error: e.message }; }
    }
    const { rows: agencyList } = await pool.query('SELECT id, name, active FROM agencies ORDER BY id');
    res.json({ tables: checks, agencies: agencyList, your_agency_id: req.agencyId });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ============ USER ACCESS MANAGEMENT ============
app.put('/api/users/:id/access', authMiddleware, adminOnly, async (req, res) => {
  const { read_only, expires_at } = req.body;
  await pool.query('UPDATE users SET read_only = COALESCE($1, read_only), expires_at = $2 WHERE id = $3',
    [read_only, expires_at || null, req.params.id]);
  res.json({ ok: true });
});

// ============ DUPLICATE CHECK ============
app.post('/api/student-leads/check-duplicates', authMiddleware, async (req, res) => {
  const { usernames, student_user_id, market } = req.body;
  if (!usernames || !Array.isArray(usernames)) return res.status(400).json({ error: 'Liste de usernames requise' });
  const uid = student_user_id || req.user.id;
  const sharedIds = await getSharedOutreachIds(uid);
  const mkt = market === 'us' ? 'us' : 'fr';
  const { rows } = await pool.query(
    "SELECT LOWER(REPLACE(username, '@', '')) as clean FROM student_leads WHERE user_id = ANY($1) AND COALESCE(market,'fr') = $2",
    [sharedIds, mkt]
  );
  const existing = new Set(rows.map(r => r.clean.toLowerCase()));
  const duplicates = usernames.filter(u => existing.has(u.replace(/^@/, '').toLowerCase()));
  res.json({ duplicates, total: usernames.length, duplicate_count: duplicates.length });
});

// ============ PLANNING SHIFTS ============
app.get('/api/planning-shifts', authMiddleware, async (req, res) => {
  const { start, end, user_id } = req.query;
  let query = `SELECT ps.*, u.display_name as user_name, u.role as user_role
    FROM planning_shifts ps JOIN users u ON ps.user_id = u.id WHERE 1=1`;
  const params = [];

  if (req.user.role === 'student') {
    const sharedIds = await getSharedOutreachIds(req.user.id);
    params.push(sharedIds);
    query += ` AND ps.user_id = ANY($${params.length})`;
  } else if (req.user.role !== 'admin' && req.user.role !== 'super_admin' && req.user.role !== 'platform_admin') {
    params.push(req.user.id);
    query += ` AND ps.user_id = $${params.length}`;
  } else if (user_id) {
    params.push(user_id);
    query += ` AND ps.user_id = $${params.length}`;
  }
  params.push(req.agencyId);
  query += ` AND (ps.agency_id = $${params.length} OR ps.agency_id IS NULL)`;
  if (start) { params.push(start); query += ` AND ps.shift_date >= $${params.length}`; }
  if (end) { params.push(end); query += ` AND ps.shift_date <= $${params.length}`; }
  query += ' ORDER BY ps.shift_date, ps.start_time';

  const { rows } = await pool.query(query, params);
  res.json(rows);
});

app.post('/api/planning-shifts', authMiddleware, async (req, res) => {
  const { shift_date, shift_type, start_time, end_time, model_ids, notes, user_id, entry_type, priority, description } = req.body;
  if (!shift_date) return res.status(400).json({ error: 'Date requise' });

  let ownerId = req.user.id;
  if ((req.user.role === 'admin' || req.user.role === 'super_admin' || req.user.role === 'platform_admin') && user_id) ownerId = user_id;

  const { rows } = await pool.query(
    'INSERT INTO planning_shifts (user_id, shift_date, shift_type, start_time, end_time, model_ids, notes, entry_type, priority, description, agency_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *',
    [ownerId, shift_date, shift_type || 'custom', start_time, end_time, JSON.stringify(model_ids || []), notes, entry_type || 'shift', priority || 'normal', description, req.agencyId]
  );
  broadcast('planning-updated', {});
  res.json(rows[0]);
});

app.put('/api/planning-shifts/:id', authMiddleware, async (req, res) => {
  const { shift_type, start_time, end_time, model_ids, notes, entry_type, priority, description } = req.body;
  const shift = (await pool.query('SELECT user_id FROM planning_shifts WHERE id = $1', [req.params.id])).rows[0];
  if (!shift) return res.status(404).json({ error: 'Shift introuvable' });
  if (req.user.role !== 'admin' && req.user.role !== 'super_admin' && req.user.role !== 'platform_admin' && shift.user_id !== req.user.id) return res.status(403).json({ error: 'Accès refusé' });

  await pool.query(`UPDATE planning_shifts SET
    shift_type = COALESCE($1, shift_type), start_time = COALESCE($2, start_time),
    end_time = COALESCE($3, end_time), model_ids = COALESCE($4, model_ids),
    notes = COALESCE($5, notes), entry_type = COALESCE($7, entry_type),
    priority = COALESCE($8, priority), description = COALESCE($9, description) WHERE id = $6 AND agency_id = $10`,
    [shift_type, start_time, end_time, model_ids ? JSON.stringify(model_ids) : null, notes, req.params.id, entry_type, priority, description, req.agencyId]);
  broadcast('planning-updated', {});
  res.json({ ok: true });
});

app.delete('/api/planning-shifts/:id', authMiddleware, async (req, res) => {
  const shift = (await pool.query('SELECT user_id FROM planning_shifts WHERE id = $1', [req.params.id])).rows[0];
  if (!shift) return res.status(404).json({ error: 'Shift introuvable' });
  if (req.user.role !== 'admin' && req.user.role !== 'super_admin' && req.user.role !== 'platform_admin' && shift.user_id !== req.user.id) return res.status(403).json({ error: 'Accès refusé' });
  await pool.query('DELETE FROM planning_shifts WHERE id = $1', [req.params.id]);
  broadcast('planning-updated', {});
  res.json({ ok: true });
});

// ============ LEAVE REQUESTS (CONGÉS) ============
app.get('/api/leave-requests', authMiddleware, async (req, res) => {
  let query, params;
  if (req.user.role === 'admin' || req.user.role === 'super_admin' || req.user.role === 'platform_admin' || req.user.role === 'platform_admin') {
    query = `SELECT lr.*, u.display_name as user_name, u.role as user_role
      FROM leave_requests lr JOIN users u ON lr.user_id = u.id WHERE (lr.agency_id = $1 OR lr.agency_id IS NULL) ORDER BY lr.created_at DESC`;
    params = [req.agencyId];
  } else {
    query = `SELECT lr.*, u.display_name as user_name, u.role as user_role
      FROM leave_requests lr JOIN users u ON lr.user_id = u.id WHERE lr.user_id = $1 ORDER BY lr.created_at DESC`;
    params = [req.user.id];
  }
  const { rows } = await pool.query(query, params);
  res.json(rows);
});

app.post('/api/leave-requests', authMiddleware, async (req, res) => {
  const { start_date, end_date, reason } = req.body;
  if (!start_date || !end_date) return res.status(400).json({ error: 'Dates requises' });
  const { rows } = await pool.query(
    'INSERT INTO leave_requests (user_id, start_date, end_date, reason, agency_id) VALUES ($1,$2,$3,$4,$5) RETURNING *',
    [req.user.id, start_date, end_date, reason, req.agencyId]
  );
  // WhatsApp notification
  sendWhatsApp('🏖️ Demande de congé de ' + req.user.display_name + ' du ' + start_date + ' au ' + end_date);
  await logActivity(req.user.id, req.user.display_name, 'leave-request', 'leave', rows[0].id, start_date + ' → ' + end_date);
  broadcast('leave-request-new', rows[0]);
  try { await notifyAdmins(req.agencyId, 'leave_request', 'Demande de congé', (req.user.display_name || 'Un membre') + ' demande un congé du ' + start_date + ' au ' + end_date, '/planning', null, req.user.id); } catch(e) {}
  res.json(rows[0]);
});

app.put('/api/leave-requests/:id', authMiddleware, adminOnly, async (req, res) => {
  const { status, admin_notes } = req.body;
  await pool.query('UPDATE leave_requests SET status = COALESCE($1, status), admin_notes = COALESCE($2, admin_notes) WHERE id = $3 AND agency_id = $4',
    [status, admin_notes, req.params.id, req.agencyId]);
  const lr = (await pool.query('SELECT lr.*, u.display_name as user_name FROM leave_requests lr JOIN users u ON lr.user_id = u.id WHERE lr.id = $1', [req.params.id])).rows[0];
  if (lr) {
    broadcast('leave-request-updated', { id: parseInt(req.params.id), status });
    await logActivity(req.user.id, req.user.display_name, 'leave-' + status, 'leave', parseInt(req.params.id), lr.user_name);
  }
  res.json({ ok: true });
});

app.delete('/api/leave-requests/:id', authMiddleware, async (req, res) => {
  const lr = (await pool.query('SELECT user_id FROM leave_requests WHERE id = $1', [req.params.id])).rows[0];
  if (!lr) return res.status(404).json({ error: 'Introuvable' });
  if (req.user.role !== 'admin' && req.user.role !== 'super_admin' && req.user.role !== 'platform_admin' && lr.user_id !== req.user.id) return res.status(403).json({ error: 'Accès refusé' });
  await pool.query('DELETE FROM leave_requests WHERE id = $1', [req.params.id]);
  res.json({ ok: true });
});

// ============ PLANNING STATS ============
app.get('/api/planning-stats', authMiddleware, adminOnly, async (req, res) => {
  const { start, end } = req.query;
  // Hours planned from planning_shifts
  const { rows: planned } = await pool.query(`
    SELECT ps.user_id, u.display_name as user_name, u.role as user_role,
      COUNT(*) as shift_count,
      SUM(
        CASE WHEN ps.start_time IS NOT NULL AND ps.end_time IS NOT NULL THEN
          EXTRACT(EPOCH FROM (ps.end_time::time - ps.start_time::time)) / 3600
        ELSE 8 END
      ) as planned_hours
    FROM planning_shifts ps JOIN users u ON ps.user_id = u.id
    WHERE ($1::date IS NULL OR ps.shift_date >= $1::date)
      AND ($2::date IS NULL OR ps.shift_date <= $2::date)
      AND ps.shift_type != 'off'
    GROUP BY ps.user_id, u.display_name, u.role
    ORDER BY u.display_name
  `, [start || null, end || null]);

  // Hours actually worked from shift_clocks
  const { rows: actual } = await pool.query(`
    SELECT sc.user_id, SUM(sc.duration_minutes) as total_minutes
    FROM shift_clocks sc
    WHERE sc.clock_out IS NOT NULL
      AND ($1::date IS NULL OR sc.clock_in::date >= $1::date)
      AND ($2::date IS NULL OR sc.clock_in::date <= $2::date)
    GROUP BY sc.user_id
  `, [start || null, end || null]);

  const actualMap = {};
  actual.forEach(a => { actualMap[a.user_id] = parseInt(a.total_minutes || 0); });

  const result = planned.map(p => ({
    ...p,
    planned_hours: parseFloat(p.planned_hours || 0).toFixed(1),
    actual_hours: ((actualMap[p.user_id] || 0) / 60).toFixed(1),
    actual_minutes: actualMap[p.user_id] || 0
  }));

  // Add users with clock data but no planning
  actual.forEach(a => {
    if (!result.find(r => r.user_id === a.user_id)) {
      result.push({ user_id: a.user_id, user_name: 'Utilisateur #' + a.user_id, shift_count: 0, planned_hours: '0.0', actual_hours: (parseInt(a.total_minutes) / 60).toFixed(1), actual_minutes: parseInt(a.total_minutes) });
    }
  });

  res.json(result);
});

// ============ AGENCY SETTINGS ============
app.get('/api/agency', authMiddleware, async (req, res) => {
  if (!req.agencyId) return res.status(400).json({ error: 'Pas d\'agence associée' });
  const { rows } = await pool.query('SELECT * FROM agencies WHERE id = $1', [req.agencyId]);
  if (rows.length === 0) return res.status(404).json({ error: 'Agence introuvable' });
  const agency = rows[0];
  // Get counts
  const users = (await pool.query('SELECT COUNT(*) as count FROM users WHERE (agency_id = $1 OR agency_id IS NULL)', [req.agencyId])).rows[0].count;
  const models = (await pool.query('SELECT COUNT(*) as count FROM models WHERE (agency_id = $1 OR agency_id IS NULL)', [req.agencyId])).rows[0].count;
  const leads = (await pool.query('SELECT COUNT(*) as count FROM outreach_leads WHERE (agency_id = $1 OR agency_id IS NULL)', [req.agencyId])).rows[0].count;
  res.json({ ...agency, user_count: parseInt(users), model_count: parseInt(models), lead_count: parseInt(leads) });
});

app.put('/api/agency', authMiddleware, async (req, res) => {
  if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'platform_admin') {
    return res.status(403).json({ error: 'Accès refusé' });
  }
  const { name, logo_url, primary_color } = req.body;
  await pool.query('UPDATE agencies SET name = COALESCE($1, name), logo_url = COALESCE($2, logo_url), primary_color = COALESCE($3, primary_color) WHERE id = $4',
    [name, logo_url, primary_color, req.agencyId]);
  res.json({ ok: true });
});

// ============ RECRUITMENT MODULE ============

// Settings
app.get('/api/recruitment/settings', authMiddleware, async (req, res) => {
  try {
    let { rows } = await pool.query('SELECT * FROM recruitment_settings WHERE agency_id = $1', [req.agencyId]);
    if (rows.length === 0) {
      await pool.query('INSERT INTO recruitment_settings (agency_id) VALUES ($1) ON CONFLICT (agency_id) DO NOTHING', [req.agencyId]);
      rows = (await pool.query('SELECT * FROM recruitment_settings WHERE agency_id = $1', [req.agencyId])).rows;
    }
    res.json(rows[0] || { enabled: false, coaching_price: 1500 });
  } catch(e) { res.json({ enabled: false, coaching_price: 1500 }); }
});

app.patch('/api/recruitment/settings', authMiddleware, adminOnly, async (req, res) => {
  const { enabled, coaching_price } = req.body;
  try {
    await pool.query(
      `INSERT INTO recruitment_settings (agency_id, enabled, coaching_price) VALUES ($1, $2, $3)
       ON CONFLICT (agency_id) DO UPDATE SET enabled = COALESCE($2, recruitment_settings.enabled), coaching_price = COALESCE($3, recruitment_settings.coaching_price), updated_at = NOW()`,
      [req.agencyId, enabled, coaching_price]
    );
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: 'Server error' }); }
});

// Recruiters
app.get('/api/recruitment/recruiters', authMiddleware, async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT r.*, u.display_name, u.username,
        (SELECT COUNT(*) FROM recruitment_leads WHERE recruiter_id = r.id) as lead_count,
        (SELECT COUNT(*) FROM recruitment_leads WHERE recruiter_id = r.id AND status = 'paye') as paid_count
      FROM recruiters r JOIN users u ON r.user_id = u.id
      WHERE r.agency_id = $1 ORDER BY r.created_at DESC
    `, [req.agencyId]);
    res.json(rows);
  } catch(e) { res.status(500).json({ error: 'Server error' }); }
});

app.post('/api/recruitment/recruiters', authMiddleware, adminOnly, async (req, res) => {
  const { user_id, commission_percentage } = req.body;
  if (!user_id) return res.status(400).json({ error: 'user_id required' });
  try {
    const { rows } = await pool.query(
      'INSERT INTO recruiters (agency_id, user_id, commission_percentage) VALUES ($1, $2, $3) RETURNING *',
      [req.agencyId, user_id, commission_percentage || 10]
    );
    res.json(rows[0]);
  } catch(e) { res.status(500).json({ error: 'Server error' }); }
});

app.patch('/api/recruitment/recruiters/:id', authMiddleware, adminOnly, async (req, res) => {
  const { commission_percentage, is_active } = req.body;
  try {
    await pool.query(
      'UPDATE recruiters SET commission_percentage = COALESCE($1, commission_percentage), is_active = COALESCE($2, is_active), updated_at = NOW() WHERE id = $3 AND agency_id = $4',
      [commission_percentage, is_active, req.params.id, req.agencyId]
    );
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: 'Server error' }); }
});

app.delete('/api/recruitment/recruiters/:id', authMiddleware, adminOnly, async (req, res) => {
  await pool.query('DELETE FROM recruiters WHERE id = $1 AND agency_id = $2', [req.params.id, req.agencyId]);
  res.json({ ok: true });
});

// Leads
app.get('/api/recruitment/leads', authMiddleware, async (req, res) => {
  try {
    const isOwner = req.user.role === 'admin' || req.user.role === 'super_admin' || req.user.role === 'platform_admin';
    let query = `SELECT rl.*, r.commission_percentage, u.display_name as recruiter_name
      FROM recruitment_leads rl
      JOIN recruiters r ON rl.recruiter_id = r.id
      JOIN users u ON r.user_id = u.id
      WHERE rl.agency_id = $1`;
    const params = [req.agencyId];
    if (!isOwner) {
      // Get paired user IDs then find all their recruiter IDs
      const sharedIds = await getSharedOutreachIds(req.user.id);
      const recruiterRows = (await pool.query('SELECT id FROM recruiters WHERE user_id = ANY($1) AND agency_id = $2', [sharedIds, req.agencyId])).rows;
      if (recruiterRows.length === 0) return res.json([]);
      const recruiterIds = recruiterRows.map(r => r.id);
      params.push(recruiterIds);
      query += ' AND rl.recruiter_id = ANY($2)';
    }
    query += ' ORDER BY rl.created_at DESC';
    const { rows } = await pool.query(query, params);
    res.json(rows);
  } catch(e) { res.status(500).json({ error: 'Server error' }); }
});

app.post('/api/recruitment/leads', authMiddleware, async (req, res) => {
  const { prospect_name, prospect_pseudo, platform, notes } = req.body;
  if (!prospect_pseudo) return res.status(400).json({ error: 'Pseudo requis' });
  try {
    const isOwner = req.user.role === 'admin' || req.user.role === 'super_admin' || req.user.role === 'platform_admin';
    // Find recruiter_id: explicit body param > user's own recruiter row > first active recruiter (admin only)
    let recruiterId = null;
    if (req.body.recruiter_id) {
      // Verify the recruiter belongs to this agency
      const check = (await pool.query('SELECT id FROM recruiters WHERE id = $1 AND agency_id = $2', [req.body.recruiter_id, req.agencyId])).rows[0];
      if (check) recruiterId = check.id;
    }
    if (!recruiterId) {
      const ownRecruiter = (await pool.query('SELECT id FROM recruiters WHERE user_id = $1 AND agency_id = $2 AND is_active = true', [req.user.id, req.agencyId])).rows[0];
      recruiterId = ownRecruiter?.id;
    }
    if (!recruiterId && isOwner) {
      const first = (await pool.query('SELECT id FROM recruiters WHERE agency_id = $1 AND is_active = true ORDER BY id LIMIT 1', [req.agencyId])).rows[0];
      recruiterId = first?.id;
    }
    if (!recruiterId) return res.status(403).json({ error: isOwner ? 'Ajoutez d\'abord un recruteur' : 'Not a recruiter' });
    const { rows } = await pool.query(
      'INSERT INTO recruitment_leads (agency_id, recruiter_id, prospect_name, prospect_pseudo, platform, notes) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *',
      [req.agencyId, recruiterId, prospect_name || '', prospect_pseudo, platform || 'instagram', notes || '']
    );
    res.json(rows[0]);
  } catch(e) { res.status(500).json({ error: 'Server error' }); }
});

app.patch('/api/recruitment/leads/:id', authMiddleware, async (req, res) => {
  const { status, call_recruiter, call_owner, notes } = req.body;
  const isOwner = req.user.role === 'admin' || req.user.role === 'super_admin' || req.user.role === 'platform_admin';
  try {
    // Verify ownership
    const lead = (await pool.query('SELECT rl.*, r.user_id as recruiter_user_id FROM recruitment_leads rl JOIN recruiters r ON rl.recruiter_id = r.id WHERE rl.id = $1 AND rl.agency_id = $2', [req.params.id, req.agencyId])).rows[0];
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    if (!isOwner && lead.recruiter_user_id !== req.user.id) return res.status(403).json({ error: 'Access denied' });
    // Recruiters cannot set call_owner
    const updates = ['updated_at = NOW()'];
    const vals = [];
    let idx = 1;
    if (status !== undefined) { updates.push('status = $' + idx); vals.push(status); idx++; }
    if (call_recruiter !== undefined) { updates.push('call_recruiter = $' + idx); vals.push(call_recruiter); idx++; }
    if (isOwner && call_owner !== undefined) { updates.push('call_owner = $' + idx); vals.push(call_owner); idx++; }
    if (notes !== undefined) { updates.push('notes = $' + idx); vals.push(notes); idx++; }
    vals.push(req.params.id);
    await pool.query('UPDATE recruitment_leads SET ' + updates.join(', ') + ' WHERE id = $' + idx, vals);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: 'Server error' }); }
});

app.delete('/api/recruitment/leads/:id', authMiddleware, async (req, res) => {
  const isOwner = req.user.role === 'admin' || req.user.role === 'super_admin' || req.user.role === 'platform_admin';
  if (isOwner) {
    await pool.query('DELETE FROM recruitment_leads WHERE id = $1 AND agency_id = $2', [req.params.id, req.agencyId]);
  } else {
    await pool.query('DELETE FROM recruitment_leads WHERE id = $1 AND agency_id = $2 AND recruiter_id IN (SELECT id FROM recruiters WHERE user_id = $3)', [req.params.id, req.agencyId, req.user.id]);
  }
  res.json({ ok: true });
});

// Stats
app.get('/api/recruitment/stats', authMiddleware, async (req, res) => {
  try {
    const settings = (await pool.query('SELECT coaching_price FROM recruitment_settings WHERE agency_id = $1', [req.agencyId])).rows[0];
    const price = parseFloat(settings?.coaching_price || 1500);
    const { rows } = await pool.query(`
      SELECT status, COUNT(*) as count FROM recruitment_leads WHERE agency_id = $1 GROUP BY status
    `, [req.agencyId]);
    const byStatus = {};
    let total = 0;
    rows.forEach(r => { byStatus[r.status] = parseInt(r.count); total += parseInt(r.count); });
    const paid = byStatus['paye'] || 0;
    const revenue = paid * price;
    // Commission totals
    const commResult = await pool.query(`
      SELECT SUM(r.commission_percentage) as total_comm_pct, COUNT(*) as paid_count
      FROM recruitment_leads rl JOIN recruiters r ON rl.recruiter_id = r.id
      WHERE rl.agency_id = $1 AND rl.status = 'paye'
    `, [req.agencyId]);
    const commissions = commResult.rows[0]?.paid_count > 0
      ? (await pool.query(`SELECT SUM(r.commission_percentage * $2 / 100) as total FROM recruitment_leads rl JOIN recruiters r ON rl.recruiter_id = r.id WHERE rl.agency_id = $1 AND rl.status = 'paye'`, [req.agencyId, price])).rows[0]?.total || 0
      : 0;
    res.json({ total, byStatus, paid, revenue, commissions: parseFloat(commissions), coaching_price: price });
  } catch(e) { res.json({ total: 0, byStatus: {}, paid: 0, revenue: 0, commissions: 0, coaching_price: 1500 }); }
});

// ============ AGENCY ONBOARDING ============
app.get('/api/agency/onboarding-status', authMiddleware, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT name, onboarding_completed, country, timezone, currency, service_type,
        models_count, chatters_count, target_markets, founded_at, contact_email, phone,
        legal_name, address_street, address_city, address_zip, address_country, vat_number,
        default_work_start, default_work_end, work_days, language, email_notifications_enabled,
        logo_url, primary_color
      FROM agencies WHERE id = $1`, [req.agencyId]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Agence introuvable' });
    res.json(rows[0]);
  } catch(e) {
    console.error('Onboarding status error:', e);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

app.put('/api/agency/onboarding/draft', authMiddleware, async (req, res) => {
  if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'platform_admin') {
    return res.status(403).json({ error: 'Accès refusé' });
  }
  const fields = ['name', 'logo_url', 'primary_color', 'country', 'timezone', 'currency',
    'service_type', 'models_count', 'chatters_count', 'target_markets', 'founded_at',
    'contact_email', 'phone', 'legal_name', 'address_street', 'address_city',
    'address_zip', 'address_country', 'vat_number', 'default_work_start', 'default_work_end',
    'work_days', 'language', 'email_notifications_enabled'];
  const updates = [];
  const values = [];
  let idx = 1;
  for (const f of fields) {
    if (req.body[f] !== undefined) {
      updates.push(`${f} = $${idx}`);
      values.push(req.body[f]);
      idx++;
    }
  }
  if (updates.length === 0) return res.json({ ok: true });
  values.push(req.agencyId);
  try {
    await pool.query(`UPDATE agencies SET ${updates.join(', ')} WHERE id = $${idx}`, values);
    res.json({ ok: true });
  } catch(e) {
    console.error('Onboarding draft error:', e);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

app.post('/api/agency/onboarding/complete', authMiddleware, async (req, res) => {
  if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'platform_admin') {
    return res.status(403).json({ error: 'Accès refusé' });
  }
  // Validate required fields
  const required = ['name', 'country', 'timezone', 'currency', 'service_type',
    'models_count', 'chatters_count', 'target_markets', 'contact_email'];
  const agency = (await pool.query('SELECT * FROM agencies WHERE id = $1', [req.agencyId])).rows[0];
  if (!agency) return res.status(404).json({ error: 'Agence introuvable' });

  const missing = required.filter(f => !agency[f] && !req.body[f]);
  if (missing.length > 0) {
    return res.status(400).json({ error: `Champs obligatoires manquants: ${missing.join(', ')}` });
  }

  // Apply any final fields from the request body
  const fields = ['name', 'logo_url', 'primary_color', 'country', 'timezone', 'currency',
    'service_type', 'models_count', 'chatters_count', 'target_markets', 'founded_at',
    'contact_email', 'phone', 'legal_name', 'address_street', 'address_city',
    'address_zip', 'address_country', 'vat_number', 'default_work_start', 'default_work_end',
    'work_days', 'language', 'email_notifications_enabled'];
  const updates = ['onboarding_completed = TRUE', 'onboarding_completed_at = NOW()'];
  const values = [];
  let idx = 1;
  for (const f of fields) {
    if (req.body[f] !== undefined) {
      updates.push(`${f} = $${idx}`);
      values.push(req.body[f]);
      idx++;
    }
  }
  values.push(req.agencyId);

  try {
    await pool.query(`UPDATE agencies SET ${updates.join(', ')} WHERE id = $${idx}`, values);

    // Update settings table too (agency_name sync)
    if (req.body.name) {
      await pool.query("UPDATE settings SET value = $1 WHERE key = 'agency_name' AND agency_id = $2", [req.body.name, req.agencyId]);
    }

    // Log activity
    try {
      await pool.query(
        "INSERT INTO activity_log (user_id, agency_id, action, details) VALUES ($1, $2, 'onboarding_completed', $3)",
        [req.user.id, req.agencyId, JSON.stringify({ completed_by: req.user.display_name || req.user.username })]
      );
    } catch(e) { /* activity_log may not exist */ }

    // TODO: Send welcome email hook here
    // await sendWelcomeEmail(agency.contact_email || req.body.contact_email);

    res.json({ ok: true });
  } catch(e) {
    console.error('Onboarding complete error:', e);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ============ PLATFORM ADMIN ============
app.get('/api/platform/agencies', authMiddleware, platformAdminOnly, async (req, res) => {
  const { rows } = await pool.query(`
    SELECT a.*,
      (SELECT COUNT(*) FROM users WHERE agency_id = a.id) as user_count,
      (SELECT COUNT(*) FROM models WHERE agency_id = a.id) as model_count,
      (SELECT COUNT(*) FROM outreach_leads WHERE agency_id = a.id) as lead_count,
      u.display_name as owner_name
    FROM agencies a
    LEFT JOIN users u ON a.owner_id = u.id
    ORDER BY a.created_at DESC
  `);
  res.json(rows);
});

app.put('/api/platform/agencies/:id', authMiddleware, platformAdminOnly, async (req, res) => {
  const { active } = req.body;
  await pool.query('UPDATE agencies SET active = $1 WHERE id = $2', [active, req.params.id]);
  res.json({ ok: true });
});

app.delete('/api/platform/agencies/:id', authMiddleware, platformAdminOnly, async (req, res) => {
  const agencyId = parseInt(req.params.id);
  try {
    // Delete all agency data in order (respect foreign keys)
    await pool.query('DELETE FROM recruitment_leads WHERE agency_id = $1', [agencyId]).catch(() => {});
    await pool.query('DELETE FROM recruiters WHERE agency_id = $1', [agencyId]).catch(() => {});
    await pool.query('DELETE FROM recruitment_settings WHERE agency_id = $1', [agencyId]).catch(() => {});
    await pool.query('DELETE FROM student_revenue WHERE user_id IN (SELECT id FROM users WHERE agency_id = $1)', [agencyId]).catch(() => {});
    await pool.query('DELETE FROM student_models WHERE user_id IN (SELECT id FROM users WHERE agency_id = $1)', [agencyId]).catch(() => {});
    await pool.query('DELETE FROM student_recruits WHERE user_id IN (SELECT id FROM users WHERE agency_id = $1)', [agencyId]).catch(() => {});
    await pool.query('DELETE FROM student_leads WHERE user_id IN (SELECT id FROM users WHERE agency_id = $1)', [agencyId]).catch(() => {});
    await pool.query('DELETE FROM call_requests WHERE user_id IN (SELECT id FROM users WHERE agency_id = $1)', [agencyId]).catch(() => {});
    await pool.query('DELETE FROM activity_log WHERE agency_id = $1', [agencyId]).catch(() => {});
    await pool.query('DELETE FROM planning_shifts WHERE agency_id = $1', [agencyId]).catch(() => {});
    await pool.query('DELETE FROM tasks WHERE agency_id = $1', [agencyId]).catch(() => {});
    await pool.query('DELETE FROM chatter_shifts WHERE agency_id = $1', [agencyId]).catch(() => {});
    await pool.query('DELETE FROM outreach_leads WHERE agency_id = $1', [agencyId]).catch(() => {});
    await pool.query('DELETE FROM settings WHERE agency_id = $1', [agencyId]).catch(() => {});
    await pool.query('DELETE FROM team_members WHERE agency_id = $1', [agencyId]).catch(() => {});
    await pool.query('DELETE FROM students WHERE agency_id = $1', [agencyId]).catch(() => {});
    await pool.query('DELETE FROM models WHERE agency_id = $1', [agencyId]).catch(() => {});
    await pool.query('DELETE FROM objectives WHERE agency_id = $1', [agencyId]).catch(() => {});
    await pool.query('DELETE FROM messages WHERE sender_id IN (SELECT id FROM users WHERE agency_id = $1) OR receiver_id IN (SELECT id FROM users WHERE agency_id = $1)', [agencyId]).catch(() => {});
    await pool.query('DELETE FROM invitation_tokens WHERE agency_id = $1', [agencyId]).catch(() => {});
    await pool.query('UPDATE agencies SET owner_id = NULL WHERE id = $1', [agencyId]).catch(() => {});
    await pool.query('DELETE FROM users WHERE agency_id = $1', [agencyId]).catch(() => {});
    await pool.query('DELETE FROM agencies WHERE id = $1', [agencyId]);
    res.json({ ok: true });
  } catch(e) {
    console.error('Delete agency error:', e);
    res.status(500).json({ error: 'Erreur lors de la suppression' });
  }
});

app.get('/api/platform/stats', authMiddleware, platformAdminOnly, async (req, res) => {
  const agencies = (await pool.query('SELECT COUNT(*) as count FROM agencies')).rows[0].count;
  const users = (await pool.query('SELECT COUNT(*) as count FROM users')).rows[0].count;
  const models = (await pool.query('SELECT COUNT(*) as count FROM models')).rows[0].count;
  res.json({ agencies: parseInt(agencies), users: parseInt(users), models: parseInt(models) });
});

// ============ WEBSOCKET ============
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

function broadcast(event, data) {
  const message = JSON.stringify({ event, data });
  wss.clients.forEach((client) => {
    if (client.readyState === 1) client.send(message);
  });
}

// Présence en ligne via WebSocket : l'utilisateur est reconnu par son cookie de connexion
// (le cookie est protégé, la page ne peut pas le lire elle-même). Plusieurs onglets = une seule présence.
const presence = new Map(); // userId -> nombre d'onglets ouverts
function broadcastAgency(agencyId, event, data) {
  const message = JSON.stringify({ event, data });
  wss.clients.forEach((client) => { if (client.readyState === 1 && client._agencyId === agencyId) client.send(message); });
}
function cookieToken(req) {
  const m = String((req && req.headers && req.headers.cookie) || '').match(/(?:^|;\s*)token=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : null;
}
async function presenceJoin(ws, token) {
  if (ws._userId || !token) return;
  const decoded = jwt.verify(token, JWT_SECRET);
  const { rows } = await pool.query('SELECT id, display_name, role, avatar_url, agency_id, current_agency_id FROM users WHERE id = $1', [decoded.id]);
  const u = rows[0];
  if (!u || ws._userId) return;
  const agencyId = u.current_agency_id || u.agency_id || 1;
  let role = u.role;
  try { const r = await pool.query('SELECT role FROM agency_memberships WHERE user_id = $1 AND agency_id = $2 AND is_active = true', [u.id, agencyId]); if (r.rows[0]) role = r.rows[0].role; } catch (e) {}
  Object.assign(ws, { _userId: u.id, _userName: u.display_name, _userRole: role, _userAvatar: u.avatar_url, _agencyId: agencyId });
  const n = (presence.get(u.id) || 0) + 1;
  presence.set(u.id, n);
  const { rows: s } = await pool.query(`INSERT INTO active_sessions (user_id, agency_id, last_ping, connected_at) VALUES ($1, $2, NOW(), NOW())
    ON CONFLICT (user_id) DO UPDATE SET last_ping = NOW(), agency_id = $2,
      connected_at = CASE WHEN active_sessions.last_ping < NOW() - INTERVAL '5 minutes' THEN NOW() ELSE active_sessions.connected_at END
    RETURNING connected_at`, [u.id, agencyId]);
  await pool.query('UPDATE users SET last_seen_at = NOW() WHERE id = $1', [u.id]).catch(() => {});
  if (n === 1) broadcastAgency(agencyId, 'user-online', { user_id: u.id, display_name: u.display_name, role, avatar_url: u.avatar_url, connected_at: s[0] && s[0].connected_at });
}
wss.on('connection', (ws, req) => {
  ws._userId = null;
  presenceJoin(ws, cookieToken(req)).catch(() => {});

  ws.on('message', async (raw) => {
    try {
      const msg = JSON.parse(raw);
      // ancien client : il s'identifie lui-même
      if (msg.type === 'auth' && msg.token) await presenceJoin(ws, msg.token);
      // ping de présence (toutes les minutes)
      if (msg.type === 'ping' && ws._userId) {
        await pool.query('UPDATE active_sessions SET last_ping = NOW() WHERE user_id = $1', [ws._userId]);
        await pool.query('UPDATE users SET last_seen_at = NOW() WHERE id = $1', [ws._userId]).catch(() => {});
      }
    } catch(e) {}
  });

  ws.on('close', async () => {
    if (!ws._userId) return;
    const n = (presence.get(ws._userId) || 1) - 1;
    if (n > 0) { presence.set(ws._userId, n); return; }
    presence.delete(ws._userId);
    await pool.query('UPDATE users SET last_seen_at = NOW() WHERE id = $1', [ws._userId]).catch(() => {});
    // petit délai : un rechargement de page ne doit pas faire « hors ligne / en ligne »
    setTimeout(async () => {
      if (presence.get(ws._userId)) return;
      await pool.query('DELETE FROM active_sessions WHERE user_id = $1', [ws._userId]).catch(() => {});
      broadcastAgency(ws._agencyId, 'user-offline', { user_id: ws._userId, last_seen_at: new Date().toISOString() });
    }, 8000);
  });
});

const { updateAllFollowers, setBroadcast } = require('./services/scraping');
const { setupCronJobs } = require('./services/cron');
// Route for manual follower refresh (was in services/scraping.js)
app.post('/api/admin/refresh-followers', authMiddleware, adminOnly, async (req, res) => {
  updateAllFollowers();
  res.json({ ok: true, message: 'Mise à jour lancée en arrière-plan' });
});

// ============ MODEL PROFILE (FICHE PERSONNELLE) ============
app.get('/api/model-profile/:modelId', authMiddleware, async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM model_profiles WHERE model_id = $1', [req.params.modelId]);
    res.json(rows[0] || {});
  } catch(e) { res.json({}); }
});

app.put('/api/model-profile/:modelId', authMiddleware, async (req, res) => {
  const b = req.body;
  try {
    await pool.query(`
      INSERT INTO model_profiles (model_id, online_name, age, birth_date, zodiac_sign, sexual_orientation, ethnicity,
        height, shoe_size, bra_size, location, hometown, spoken_languages, english_level,
        about, personality, hobbies, fav_color, fav_food, fav_music, fav_singer, sports, pets,
        university, specialty, other_job, content_prefs, custom_requests, video_calls, live_of, other_people,
        relationship_status, travel_experience, sexiest_body_part, physical_appearance, work_availability,
        of_experience, current_revenue, equipment, current_situation, blocked_notes, updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40,$41,NOW())
      ON CONFLICT (model_id) DO UPDATE SET
        online_name=EXCLUDED.online_name, age=EXCLUDED.age, birth_date=EXCLUDED.birth_date, zodiac_sign=EXCLUDED.zodiac_sign,
        sexual_orientation=EXCLUDED.sexual_orientation, ethnicity=EXCLUDED.ethnicity, height=EXCLUDED.height,
        shoe_size=EXCLUDED.shoe_size, bra_size=EXCLUDED.bra_size, location=EXCLUDED.location, hometown=EXCLUDED.hometown,
        spoken_languages=EXCLUDED.spoken_languages, english_level=EXCLUDED.english_level,
        about=EXCLUDED.about, personality=EXCLUDED.personality, hobbies=EXCLUDED.hobbies,
        fav_color=EXCLUDED.fav_color, fav_food=EXCLUDED.fav_food, fav_music=EXCLUDED.fav_music, fav_singer=EXCLUDED.fav_singer,
        sports=EXCLUDED.sports, pets=EXCLUDED.pets, university=EXCLUDED.university, specialty=EXCLUDED.specialty, other_job=EXCLUDED.other_job,
        content_prefs=EXCLUDED.content_prefs, custom_requests=EXCLUDED.custom_requests, video_calls=EXCLUDED.video_calls,
        live_of=EXCLUDED.live_of, other_people=EXCLUDED.other_people,
        relationship_status=EXCLUDED.relationship_status, travel_experience=EXCLUDED.travel_experience,
        sexiest_body_part=EXCLUDED.sexiest_body_part, physical_appearance=EXCLUDED.physical_appearance,
        work_availability=EXCLUDED.work_availability, of_experience=EXCLUDED.of_experience,
        current_revenue=EXCLUDED.current_revenue, equipment=EXCLUDED.equipment,
        current_situation=EXCLUDED.current_situation, blocked_notes=EXCLUDED.blocked_notes, updated_at=NOW()`,
      [req.params.modelId, b.online_name, b.age, b.birth_date||null, b.zodiac_sign, b.sexual_orientation, b.ethnicity,
       b.height, b.shoe_size, b.bra_size, b.location, b.hometown, b.spoken_languages, b.english_level,
       b.about, b.personality, b.hobbies, b.fav_color, b.fav_food, b.fav_music, b.fav_singer, b.sports, b.pets,
       b.university, b.specialty, b.other_job, JSON.stringify(b.content_prefs||{}), b.custom_requests||false, b.video_calls||false, b.live_of||false, b.other_people||false,
       b.relationship_status, b.travel_experience, b.sexiest_body_part, b.physical_appearance, b.work_availability,
       b.of_experience, b.current_revenue, b.equipment, b.current_situation, b.blocked_notes]);
    res.json({ ok: true });
  } catch(e) { console.error('Profile save error:', e.message); res.status(500).json({ error: 'Erreur serveur' }); }
});

// ============ MODEL SCHEDULE (PLANNING MODÈLE) ============
// planning de toutes les modèles de l'agence sur une période (vue « Tout le monde » du Planning)
app.get('/api/model-schedule-all', authMiddleware, adminOnly, async (req, res) => {
  const { start, end } = req.query;
  if (!start || !end) return res.status(400).json({ error: 'start et end requis' });
  const { rows } = await pool.query(
    `SELECT ms.id, ms.model_id, to_char(ms.day_date, 'YYYY-MM-DD') AS day_date, ms.time_slot, ms.end_time, ms.title, ms.category, ms.color, ms.notes, m.name AS model_name
     FROM model_schedule ms JOIN models m ON m.id = ms.model_id
     WHERE (m.agency_id = $1 OR m.agency_id IS NULL) AND ($4::int[] IS NULL OR m.id = ANY($4::int[]))
       AND COALESCE(m.status, 'active') <> 'archived'
       AND ms.day_date >= $2 AND ms.day_date <= $3
     ORDER BY ms.day_date, ms.time_slot NULLS FIRST`, [req.agencyId, start, end, req.modelScope || null]);
  res.json(rows);
});
app.get('/api/model-schedule/:modelId', authMiddleware, async (req, res) => {
  const { start, end } = req.query;
  // date renvoyée en texte (AAAA-MM-JJ) pour éviter tout décalage de fuseau horaire
  let query = "SELECT *, to_char(day_date, 'YYYY-MM-DD') AS day_date FROM model_schedule WHERE model_id = $1";
  const params = [req.params.modelId];
  if (start) { params.push(start); query += ' AND day_date >= $' + params.length; }
  if (end) { params.push(end); query += ' AND day_date <= $' + params.length; }
  query += ' ORDER BY model_schedule.day_date, model_schedule.time_slot';
  const { rows } = await pool.query(query, params);
  res.json(rows);
});

app.post('/api/model-schedule', authMiddleware, adminOnly, async (req, res) => {
  const { model_id, day_date, time_slot, end_time, title, category, color, notes } = req.body;
  if (!model_id || !day_date || !title) return res.status(400).json({ error: 'Champs requis manquants' });
  const { rows } = await pool.query(
    'INSERT INTO model_schedule (agency_id, model_id, day_date, time_slot, end_time, title, category, color, notes, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *',
    [req.agencyId, model_id, day_date, time_slot||null, end_time||null, title, category||'task', color||'#22D3EE', notes, req.user.id]);
  res.json(rows[0]);
});

app.put('/api/model-schedule/:id', authMiddleware, adminOnly, async (req, res) => {
  const { day_date, time_slot, title, category, color, notes } = req.body;
  await pool.query('UPDATE model_schedule SET day_date=COALESCE($1,day_date), time_slot=COALESCE($2,time_slot), title=COALESCE($3,title), category=COALESCE($4,category), color=COALESCE($5,color), notes=COALESCE($6,notes) WHERE id=$7',
    [day_date, time_slot, title, category, color, notes, req.params.id]);
  // heure de fin : peut aussi être effacée
  if (req.body && 'end_time' in req.body) await pool.query('UPDATE model_schedule SET end_time = $1 WHERE id = $2', [req.body.end_time || null, req.params.id]);
  res.json({ ok: true });
});

app.delete('/api/model-schedule/:id', authMiddleware, adminOnly, async (req, res) => {
  await pool.query('DELETE FROM model_schedule WHERE id = $1', [req.params.id]);
  res.json({ ok: true });
});

// ============ MODEL TRACKLINKS ============
app.get('/api/model-tracklinks/:modelId', authMiddleware, async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM model_tracklinks WHERE model_id = $1 ORDER BY created_at', [req.params.modelId]);
  res.json(rows);
});

app.post('/api/model-tracklinks', authMiddleware, adminOnly, async (req, res) => {
  const { model_id, platform, account_name, link } = req.body;
  if (!model_id || !platform) return res.status(400).json({ error: 'Plateforme requise' });
  const { rows } = await pool.query('INSERT INTO model_tracklinks (model_id, agency_id, platform, account_name, link) VALUES ($1,$2,$3,$4,$5) RETURNING *',
    [model_id, req.agencyId, platform, account_name, link]);
  res.json(rows[0]);
});

app.put('/api/model-tracklinks/:id', authMiddleware, adminOnly, async (req, res) => {
  const { platform, account_name, link } = req.body;
  await pool.query('UPDATE model_tracklinks SET platform=COALESCE($1,platform), account_name=COALESCE($2,account_name), link=COALESCE($3,link) WHERE id=$4',
    [platform, account_name, link, req.params.id]);
  res.json({ ok: true });
});

app.delete('/api/model-tracklinks/:id', authMiddleware, adminOnly, async (req, res) => {
  await pool.query('DELETE FROM model_tracklinks WHERE id = $1', [req.params.id]);
  res.json({ ok: true });
});

// ============ AGENCY ACCOUNTS ============
app.get('/api/agency-accounts', authMiddleware, async (req, res) => {
  var { category } = req.query;
  var query = 'SELECT aa.*, u.display_name as assigned_name FROM agency_accounts aa LEFT JOIN users u ON aa.assigned_to_id = u.id WHERE aa.agency_id = $1';
  var params = [req.agencyId];
  if (category) { params.push(category); query += ' AND aa.category = $' + params.length; }
  query += ' ORDER BY aa.category, aa.handle';
  var { rows } = await pool.query(query, params);
  res.json(rows);
});

app.post('/api/agency-accounts', authMiddleware, adminOnly, async (req, res) => {
  var { handle, platform, category, assigned_to_id, purpose } = req.body;
  if (!handle) return res.status(400).json({ error: 'Handle requis' });
  var cleanHandle = handle.trim().replace(/^@/, '');
  var { rows } = await pool.query(
    'INSERT INTO agency_accounts (agency_id, handle, platform, category, assigned_to_id, purpose) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *',
    [req.agencyId, '@' + cleanHandle, platform || 'instagram', category || 'agency', assigned_to_id || null, purpose || null]);
  // Scrape followers + avatar immediately in background
  (async function() {
    try {
      var acc = rows[0];
      var { scrapeInstagramFollowers, scrapeTikTokFollowers, scrapeOgImage, downloadImage } = require('./services/scraping');
      var newCount = null;
      if ((platform || 'instagram') === 'instagram') newCount = await scrapeInstagramFollowers(cleanHandle);
      else if (platform === 'tiktok') newCount = await scrapeTikTokFollowers(cleanHandle);
      if (newCount !== null) await pool.query('UPDATE agency_accounts SET current_followers = $1, last_scraped = NOW() WHERE id = $2', [newCount, acc.id]);
      // Avatar
      var https = require('https');
      var url = (platform || 'instagram') === 'instagram' ? 'https://www.instagram.com/' + cleanHandle + '/' : 'https://www.tiktok.com/@' + cleanHandle;
      var htmlRes = await new Promise(function(resolve, reject) {
        var req2 = https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, function(res2) {
          if (res2.statusCode >= 300 && res2.statusCode < 400 && res2.headers.location) { resolve(''); return; }
          var data = ''; res2.on('data', function(c) { data += c; }); res2.on('end', function() { resolve(data); });
        }); req2.on('error', function() { resolve(''); }); req2.setTimeout(10000, function() { req2.destroy(); resolve(''); });
      });
      if (htmlRes) {
        var ogMatch = htmlRes.match(/property="og:image"\s+content="([^"]+)"/) || htmlRes.match(/content="([^"]+)"\s+property="og:image"/);
        if (ogMatch) {
          var imgData = await downloadImage(ogMatch[1]).catch(function() { return null; });
          if (imgData) await pool.query('UPDATE agency_accounts SET profile_picture_data = $1, profile_picture_url = $2, profile_picture_updated_at = NOW() WHERE id = $3', [imgData, ogMatch[1], acc.id]);
        }
      }
    } catch(e) { console.log('[AGENCY ACCOUNT] Scrape on create failed:', e.message); }
  })();
  res.json(rows[0]);
});

app.put('/api/agency-accounts/:id', authMiddleware, adminOnly, async (req, res) => {
  var { handle, platform, category, assigned_to_id, purpose, status } = req.body;
  await pool.query('UPDATE agency_accounts SET handle=COALESCE($1,handle), platform=COALESCE($2,platform), category=COALESCE($3,category), assigned_to_id=$4, purpose=COALESCE($5,purpose), status=COALESCE($6,status) WHERE id=$7 AND agency_id=$8',
    [handle, platform, category, assigned_to_id||null, purpose, status, req.params.id, req.agencyId]);
  res.json({ ok: true });
});

app.delete('/api/agency-accounts/:id', authMiddleware, adminOnly, async (req, res) => {
  await pool.query('DELETE FROM agency_accounts WHERE id = $1 AND agency_id = $2', [req.params.id, req.agencyId]);
  res.json({ ok: true });
});

app.get('/api/agency-accounts/:id/avatar', authMiddleware, async (req, res) => {
  try {
    var { rows } = await pool.query('SELECT profile_picture_data, handle, platform FROM agency_accounts WHERE id = $1', [req.params.id]);
    if (rows.length === 0) return res.status(404).send('Not found');
    var acc = rows[0];
    if (acc.profile_picture_data) {
      var buf = Buffer.from(acc.profile_picture_data, 'base64');
      res.set('Content-Type', 'image/jpeg');
      res.set('Cache-Control', 'public, max-age=86400');
      return res.send(buf);
    }
    var initial = (acc.handle || '?').replace(/^@/, '').charAt(0).toUpperCase();
    var colors = { instagram: '#E4405F', tiktok: '#00f2ea' };
    var color = colors[acc.platform] || '#A855F7';
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><rect width="80" height="80" rx="40" fill="' + color + '"/><text x="40" y="52" text-anchor="middle" fill="white" font-family="sans-serif" font-size="32" font-weight="700">' + initial + '</text></svg>';
    res.set('Content-Type', 'image/svg+xml');
    res.set('Cache-Control', 'public, max-age=3600');
    res.send(svg);
  } catch(e) { res.status(500).send('Error'); }
});

// ============ ACCOUNT AVATAR ============
app.get('/api/accounts/:id/avatar', authMiddleware, async (req, res) => {
  try {
    var { rows } = await pool.query('SELECT profile_picture_data, handle, platform FROM accounts WHERE id = $1', [req.params.id]);
    if (rows.length === 0) return res.status(404).send('Not found');
    var acc = rows[0];
    if (acc.profile_picture_data) {
      var buf = Buffer.from(acc.profile_picture_data, 'base64');
      res.set('Content-Type', 'image/jpeg');
      res.set('Cache-Control', 'public, max-age=86400');
      return res.send(buf);
    }
    // Placeholder SVG
    var initial = (acc.handle || '?').replace(/^@/, '').charAt(0).toUpperCase();
    var colors = { instagram: '#E4405F', tiktok: '#00f2ea', onlyfans: '#0080FF', fansly: '#E040FB', fanvue: '#10B981', mym: '#F97316', twitter: '#1DA1F2', telegram: '#229ED9' };
    var color = colors[acc.platform] || '#A855F7';
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><rect width="80" height="80" rx="40" fill="' + color + '"/><text x="40" y="52" text-anchor="middle" fill="white" font-family="sans-serif" font-size="32" font-weight="700">' + initial + '</text></svg>';
    res.set('Content-Type', 'image/svg+xml');
    res.set('Cache-Control', 'public, max-age=3600');
    res.send(svg);
  } catch(e) { res.status(500).send('Error'); }
});

// ============ FAN CRM ============

// Segment thresholds (hardcoded for MVP, configurable later)
var FAN_WHALE_THRESHOLD = 500;
var FAN_VIP_THRESHOLD = 100;
var FAN_SILENT_DAYS = 30;
var FAN_AT_RISK_DAYS = 7;
var FAN_NEW_DAYS = 7;

// Fan CRM : réservé à l'équipe. Un compte Modèle voit ses meilleurs fans dans « Mes stats », sans les notes de l'équipe ni les fans des autres modèles.
function notModel(req, res, next) {
  if (req.user && req.user.role === 'model') return res.status(403).json({ error: 'Accès refusé' });
  next();
}
app.get('/api/fans', authMiddleware, notModel, async (req, res) => {
  try {
    var { model_id, platform, tag, is_important, search, segment, sort, limit, offset } = req.query;
    var lim = Math.min(parseInt(limit) || 50, 200);
    var off = parseInt(offset) || 0;
    var params = [req.agencyId];
    var where = 'f.agency_id = $1';
    if (req.modelScope) { params.push(req.modelScope); where += ' AND f.model_id = ANY($' + params.length + '::int[])'; }
    if (model_id) { params.push(model_id); where += ' AND f.model_id = $' + params.length; }
    if (platform) { params.push(platform); where += ' AND f.platform = $' + params.length; }
    if (is_important === 'true') where += ' AND f.is_important = true';
    if (search) { params.push('%' + search.toLowerCase() + '%'); where += ' AND (LOWER(f.username) LIKE $' + params.length + ' OR LOWER(f.display_name) LIKE $' + params.length + ')'; }
    if (tag) { params.push(tag); where += ' AND f.tags ? $' + params.length; }

    // Segment filtering (calculated live)
    if (segment === 'whale') where += ' AND f.total_spent >= ' + FAN_WHALE_THRESHOLD;
    else if (segment === 'vip') where += ' AND f.total_spent >= ' + FAN_VIP_THRESHOLD;
    else if (segment === 'silent') where += " AND f.last_interaction_at < NOW() - INTERVAL '" + FAN_SILENT_DAYS + " days'";
    else if (segment === 'at_risk') where += " AND f.subscription_expires_at IS NOT NULL AND f.subscription_expires_at < NOW() + INTERVAL '" + FAN_AT_RISK_DAYS + " days' AND f.subscription_expires_at > NOW()";
    else if (segment === 'new') where += " AND f.first_seen_at > NOW() - INTERVAL '" + FAN_NEW_DAYS + " days'";

    var orderBy = 'f.total_spent DESC';
    if (sort === 'last_interaction') orderBy = 'f.last_interaction_at DESC NULLS LAST';
    else if (sort === 'first_seen') orderBy = 'f.first_seen_at DESC';
    else if (sort === 'username') orderBy = 'f.username ASC';

    var countResult = await pool.query('SELECT COUNT(*) as total FROM fans f WHERE ' + where, params);
    var total = parseInt(countResult.rows[0].total);

    params.push(lim); params.push(off);
    var { rows: fans } = await pool.query(
      'SELECT f.*, m.name as model_name FROM fans f JOIN models m ON f.model_id = m.id WHERE ' + where + ' ORDER BY ' + orderBy + ' LIMIT $' + (params.length - 1) + ' OFFSET $' + params.length, params);

    // Stats
    var statsParams = [req.agencyId];
    var statsWhere = 'agency_id = $1';
    if (model_id) { statsParams.push(model_id); statsWhere += ' AND model_id = $' + statsParams.length; }
    var statsResult = await pool.query('SELECT COUNT(*) as total, COUNT(*) FILTER (WHERE total_spent >= ' + FAN_WHALE_THRESHOLD + ') as whales, COUNT(*) FILTER (WHERE total_spent >= ' + FAN_VIP_THRESHOLD + ') as vips, COUNT(*) FILTER (WHERE first_seen_at > NOW() - INTERVAL \'' + FAN_NEW_DAYS + ' days\') as new_fans, COUNT(*) FILTER (WHERE last_interaction_at < NOW() - INTERVAL \'' + FAN_SILENT_DAYS + ' days\') as silent, COUNT(*) FILTER (WHERE subscription_expires_at IS NOT NULL AND subscription_expires_at < NOW() + INTERVAL \'' + FAN_AT_RISK_DAYS + ' days\' AND subscription_expires_at > NOW()) as at_risk FROM fans WHERE ' + statsWhere, statsParams);

    res.json({ fans, total, stats: statsResult.rows[0] });
  } catch(e) { console.error('Fans list error:', e.message); res.json({ fans: [], total: 0, stats: {} }); }
});

app.get('/api/fans/:id', authMiddleware, notModel, async (req, res) => {
  try {
    var fan = (await pool.query('SELECT f.*, m.name as model_name FROM fans f JOIN models m ON f.model_id = m.id WHERE f.id = $1 AND f.agency_id = $2', [req.params.id, req.agencyId])).rows[0];
    if (!fan) return res.status(404).json({ error: 'Fan non trouvé' });
    var interactions = (await pool.query('SELECT fi.*, u.display_name as user_name FROM fan_interactions fi LEFT JOIN users u ON fi.user_id = u.id WHERE fi.fan_id = $1 ORDER BY fi.created_at DESC LIMIT 50', [fan.id])).rows;
    res.json({ fan, interactions });
  } catch(e) { res.status(500).json({ error: 'Erreur serveur' }); }
});

app.post('/api/fans', authMiddleware, notModel, async (req, res) => {
  var { model_id, platform, username, display_name, total_spent, tags, notes, is_important } = req.body;
  if (!model_id || !username) return res.status(400).json({ error: 'Modèle et username requis' });
  try {
    var { rows } = await pool.query(
      'INSERT INTO fans (agency_id, model_id, platform, username, display_name, total_spent, tags, notes, is_important, imported_from, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *',
      [req.agencyId, model_id, platform || 'onlyfans', username.trim(), display_name || null, total_spent || 0, JSON.stringify(tags || []), notes || null, is_important || false, 'manual', req.user.id]);
    res.json(rows[0]);
  } catch(e) {
    if (e.code === '23505') return res.status(409).json({ error: 'Ce fan existe déjà pour ce modèle' });
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

app.put('/api/fans/:id', authMiddleware, notModel, async (req, res) => {
  var { display_name, total_spent, tags, notes, is_important, subscription_status, subscription_expires_at } = req.body;
  try {
    await pool.query(
      'UPDATE fans SET display_name=COALESCE($1,display_name), total_spent=COALESCE($2,total_spent), tags=COALESCE($3,tags), notes=COALESCE($4,notes), is_important=COALESCE($5,is_important), subscription_status=COALESCE($6,subscription_status), subscription_expires_at=$7, updated_at=NOW() WHERE id=$8 AND agency_id=$9',
      [display_name, total_spent, tags ? JSON.stringify(tags) : null, notes, is_important, subscription_status, subscription_expires_at || null, req.params.id, req.agencyId]);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: 'Erreur serveur' }); }
});

app.delete('/api/fans/:id', authMiddleware, notModel, async (req, res) => {
  await pool.query('DELETE FROM fans WHERE id = $1 AND agency_id = $2', [req.params.id, req.agencyId]);
  res.json({ ok: true });
});

app.post('/api/fans/:id/interactions', authMiddleware, notModel, async (req, res) => {
  var { interaction_type, amount, content } = req.body;
  if (!interaction_type) return res.status(400).json({ error: 'Type requis' });
  try {
    var { rows } = await pool.query('INSERT INTO fan_interactions (fan_id, user_id, interaction_type, amount, content) VALUES ($1,$2,$3,$4,$5) RETURNING *',
      [req.params.id, req.user.id, interaction_type, amount || null, content || null]);
    // Update fan last_interaction_at + total_spent
    var updates = ['last_interaction_at = NOW()'];
    if ((interaction_type === 'purchase' || interaction_type === 'tip') && amount) {
      updates.push('total_spent = total_spent + ' + parseFloat(amount));
      updates.push('last_spent_at = NOW()');
    }
    await pool.query('UPDATE fans SET ' + updates.join(', ') + ', updated_at = NOW() WHERE id = $1', [req.params.id]);
    res.json(rows[0]);
  } catch(e) { res.status(500).json({ error: 'Erreur serveur' }); }
});

app.delete('/api/fans/:id/interactions/:interactionId', authMiddleware, notModel, async (req, res) => {
  await pool.query('DELETE FROM fan_interactions WHERE id = $1 AND fan_id = $2', [req.params.interactionId, req.params.id]);
  res.json({ ok: true });
});

// Import CSV
app.post('/api/fans/import-csv', authMiddleware, adminOnly, async (req, res) => {
  var { model_id, platform, csv_data, column_mapping } = req.body;
  if (!model_id || !csv_data || !column_mapping) return res.status(400).json({ error: 'Données manquantes' });
  try {
    // Parse CSV
    var lines = csv_data.split('\n').map(function(l) { return l.trim(); }).filter(function(l) { return l.length > 0; });
    if (lines.length < 2) return res.status(400).json({ error: 'CSV vide' });
    if (lines.length > 10001) return res.status(400).json({ error: 'Maximum 10 000 lignes' });

    // Parse header
    var headers = parseCSVLine(lines[0]);
    var imported = 0, updated = 0, errors = [];

    for (var i = 1; i < lines.length; i++) {
      try {
        var cols = parseCSVLine(lines[i]);
        var getCol = function(field) {
          var colName = column_mapping[field];
          if (!colName) return null;
          var idx = headers.indexOf(colName);
          return idx >= 0 ? (cols[idx] || '').trim() : null;
        };
        var username = getCol('username');
        if (!username) { errors.push({ line: i + 1, error: 'Username manquant' }); continue; }

        // Build custom_fields from unmapped columns
        var mappedCols = new Set(Object.values(column_mapping));
        var custom = {};
        headers.forEach(function(h, idx) { if (!mappedCols.has(h) && cols[idx]) custom[h] = cols[idx]; });

        var totalSpent = parseFloat((getCol('total_spent') || '0').replace(/[^0-9.]/g, '')) || 0;
        var subStatus = getCol('subscription_status') || 'active';

        var result = await pool.query(
          `INSERT INTO fans (agency_id, model_id, platform, username, display_name, total_spent, subscription_status, custom_fields, imported_from, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
           ON CONFLICT (model_id, platform, username) DO UPDATE SET
             total_spent = GREATEST(fans.total_spent, EXCLUDED.total_spent),
             subscription_status = EXCLUDED.subscription_status,
             custom_fields = fans.custom_fields || EXCLUDED.custom_fields,
             updated_at = NOW()
           RETURNING (xmax = 0) as is_new`,
          [req.agencyId, model_id, platform || 'onlyfans', username, getCol('display_name'), totalSpent, subStatus, JSON.stringify(custom), 'csv_custom', req.user.id]);

        if (result.rows[0].is_new) imported++; else updated++;
      } catch(lineErr) {
        errors.push({ line: i + 1, error: lineErr.message });
        if (errors.length > 50) break;
      }
    }
    res.json({ imported, updated, errors: errors.slice(0, 20), total_lines: lines.length - 1 });
  } catch(e) { console.error('CSV import error:', e.message); res.status(500).json({ error: 'Erreur import' }); }
});

// CSV line parser (handles quoted fields with commas)
function parseCSVLine(line) {
  var result = [], current = '', inQuotes = false;
  for (var i = 0; i < line.length; i++) {
    var c = line[i];
    if (c === '"') { inQuotes = !inQuotes; }
    else if (c === ',' && !inQuotes) { result.push(current); current = ''; }
    else { current += c; }
  }
  result.push(current);
  return result;
}

app.get('/api/fans/stats/:modelId', authMiddleware, notModel, async (req, res) => {
  try {
    var aid = req.agencyId;
    var mid = req.params.modelId;
    var stats = (await pool.query(`SELECT
      COUNT(*) as total,
      COUNT(*) FILTER (WHERE total_spent >= ${FAN_WHALE_THRESHOLD}) as whales,
      COUNT(*) FILTER (WHERE total_spent >= ${FAN_VIP_THRESHOLD}) as vips,
      COUNT(*) FILTER (WHERE first_seen_at > NOW() - INTERVAL '${FAN_NEW_DAYS} days') as new_fans,
      COUNT(*) FILTER (WHERE last_interaction_at < NOW() - INTERVAL '${FAN_SILENT_DAYS} days') as silent,
      COUNT(*) FILTER (WHERE subscription_expires_at IS NOT NULL AND subscription_expires_at < NOW() + INTERVAL '${FAN_AT_RISK_DAYS} days' AND subscription_expires_at > NOW()) as at_risk,
      COALESCE(SUM(total_spent), 0) as total_revenue
      FROM fans WHERE agency_id = $1 AND model_id = $2`, [aid, mid])).rows[0];
    var topSpenders = (await pool.query('SELECT username, display_name, total_spent, platform, tags FROM fans WHERE agency_id = $1 AND model_id = $2 ORDER BY total_spent DESC LIMIT 10', [aid, mid])).rows;
    res.json({ stats, topSpenders });
  } catch(e) { res.json({ stats: {}, topSpenders: [] }); }
});

// ============ CONTENT PLANNER ============
app.get('/api/content-posts', authMiddleware, async (req, res) => {
  try {
    const { start_date, end_date, model_id, platform, status } = req.query;
    let query = `SELECT cp.*, m.name as model_name, u.display_name as assigned_name, c.display_name as creator_name
      FROM content_posts cp
      JOIN models m ON cp.model_id = m.id
      LEFT JOIN users u ON cp.assigned_to_id = u.id
      LEFT JOIN users c ON cp.created_by = c.id
      WHERE cp.agency_id = $1`;
    const params = [req.agencyId];
    if (req.modelScope) { params.push(req.modelScope); query += ' AND cp.model_id = ANY($' + params.length + '::int[])'; }
    if (start_date) { params.push(start_date); query += ' AND cp.scheduled_at >= $' + params.length; }
    if (end_date) { params.push(end_date); query += ' AND cp.scheduled_at <= $' + params.length; }
    if (model_id) { params.push(model_id); query += ' AND cp.model_id = $' + params.length; }
    if (platform) { params.push(platform); query += ' AND cp.platform = $' + params.length; }
    if (status) { params.push(status); query += ' AND cp.status = $' + params.length; }
    query += ' ORDER BY cp.scheduled_at ASC';
    const { rows } = await pool.query(query, params);
    res.json(rows);
  } catch(e) { res.json([]); }
});

app.post('/api/content-posts', authMiddleware, adminOnly, async (req, res) => {
  const { model_id, scheduled_at, platform, content_type, caption, media_link, status, assigned_to_id, notes } = req.body;
  if (!model_id || !scheduled_at) return res.status(400).json({ error: 'Modèle et date requis' });
  const validPlatforms = ['instagram', 'tiktok', 'onlyfans', 'fansly', 'fanvue', 'mym', 'twitter'];
  if (platform && !validPlatforms.includes(platform)) return res.status(400).json({ error: 'Plateforme invalide' });
  try {
    const { rows } = await pool.query(
      `INSERT INTO content_posts (agency_id, model_id, scheduled_at, platform, content_type, caption, media_link, status, assigned_to_id, notes, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [req.agencyId, model_id, scheduled_at, platform || 'instagram', content_type || 'post_instagram', caption, media_link, status || 'draft', assigned_to_id, notes, req.user.id]
    );
    // Notify assigned user
    if (assigned_to_id && assigned_to_id !== req.user.id) {
      try { await createNotification(assigned_to_id, req.agencyId, 'task_assigned', 'Nouveau post assigné', (caption || 'Post ' + (platform || '')).substring(0, 80), '/models', { content_post_id: rows[0].id }); } catch(e2) {}
    }
    res.json(rows[0]);
  } catch(e) { res.status(500).json({ error: 'Erreur serveur' }); }
});

app.put('/api/content-posts/:id', authMiddleware, adminOnly, async (req, res) => {
  const { model_id, scheduled_at, platform, content_type, caption, media_link, status, assigned_to_id, notes } = req.body;
  try {
    await pool.query(
      `UPDATE content_posts SET model_id=COALESCE($1,model_id), scheduled_at=COALESCE($2,scheduled_at), platform=COALESCE($3,platform),
       content_type=COALESCE($4,content_type), caption=COALESCE($5,caption), media_link=COALESCE($6,media_link),
       status=COALESCE($7,status), assigned_to_id=$8, notes=COALESCE($9,notes), updated_at=NOW()
       WHERE id=$10 AND agency_id=$11`,
      [model_id, scheduled_at, platform, content_type, caption, media_link, status, assigned_to_id || null, notes, req.params.id, req.agencyId]
    );
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: 'Erreur serveur' }); }
});

app.delete('/api/content-posts/:id', authMiddleware, adminOnly, async (req, res) => {
  await pool.query('DELETE FROM content_posts WHERE id = $1 AND agency_id = $2', [req.params.id, req.agencyId]);
  res.json({ ok: true });
});

// ============ NOTIFICATIONS ============
app.get('/api/notifications', authMiddleware, async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 50;
    const unreadOnly = req.query.unread_only === 'true';
    const type = req.query.type;
    let query = 'SELECT * FROM notifications WHERE user_id = $1';
    const params = [req.user.id];
    if (unreadOnly) { query += ' AND read_at IS NULL'; }
    if (type) { params.push(type); query += ' AND type = $' + params.length; }
    params.push(limit);
    query += ' ORDER BY created_at DESC LIMIT $' + params.length;
    const { rows } = await pool.query(query, params);
    res.json(rows);
  } catch(e) { res.json([]); }
});

app.get('/api/notifications/unread-count', authMiddleware, async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT COUNT(*) as count FROM notifications WHERE user_id = $1 AND read_at IS NULL', [req.user.id]);
    res.json({ count: parseInt(rows[0].count) });
  } catch(e) { res.json({ count: 0 }); }
});

app.patch('/api/notifications/:id/read', authMiddleware, async (req, res) => {
  await pool.query('UPDATE notifications SET read_at = NOW() WHERE id = $1 AND user_id = $2', [req.params.id, req.user.id]);
  res.json({ ok: true });
});

app.patch('/api/notifications/mark-all-read', authMiddleware, async (req, res) => {
  const result = await pool.query('UPDATE notifications SET read_at = NOW() WHERE user_id = $1 AND read_at IS NULL', [req.user.id]);
  res.json({ ok: true, count: result.rowCount });
});

app.delete('/api/notifications/:id', authMiddleware, async (req, res) => {
  await pool.query('DELETE FROM notifications WHERE id = $1 AND user_id = $2', [req.params.id, req.user.id]);
  res.json({ ok: true });
});


// ============ STUDENT AGENCIES MANAGEMENT ============

// Link an existing orphan agency as student_owned
app.post('/api/admin/student-agencies/link', authMiddleware, adminOnly, async (req, res) => {
  const { agency_id, student_user_ids } = req.body;
  if (!agency_id) return res.status(400).json({ error: 'agency_id required' });
  try {
    // Verify agency exists and is not current
    const { rows: ag } = await pool.query('SELECT id, name FROM agencies WHERE id = $1', [agency_id]);
    if (ag.length === 0) return res.status(404).json({ error: 'Agency not found' });
    if (agency_id === req.agencyId) return res.status(400).json({ error: 'Cannot link to self' });

    // Create or update agency_metadata
    await pool.query(
      `INSERT INTO agency_metadata (agency_id, agency_type, linked_master_agency_id, billing_status, created_for_user_id)
       VALUES ($1, 'student_owned', $2, 'student_free', $3)
       ON CONFLICT (agency_id) DO UPDATE SET agency_type = 'student_owned', linked_master_agency_id = $2, billing_status = 'student_free'`,
      [agency_id, req.agencyId, (student_user_ids && student_user_ids[0]) || null]
    );

    // Create memberships for students if provided
    if (student_user_ids && Array.isArray(student_user_ids)) {
      for (const uid of student_user_ids) {
        await pool.query(
          'INSERT INTO agency_memberships (user_id, agency_id, role, is_active, created_by_user_id) VALUES ($1, $2, $3, true, $4) ON CONFLICT (user_id, agency_id) DO UPDATE SET is_active = true, role = $3',
          [uid, agency_id, 'super_admin', req.user.id]
        );
      }
    }

    res.json({ ok: true, agency_name: ag[0].name });
  } catch(e) {
    console.error('Link agency error:', e.message);
    res.status(500).json({ error: 'Server error: ' + e.message });
  }
});

// Force switch users to a specific agency (admin tool)
app.post('/api/admin/student-agencies/:agencyId/force-switch', authMiddleware, adminOnly, async (req, res) => {
  const targetId = parseInt(req.params.agencyId);
  try {
    // Get members of this agency
    const { rows: members } = await pool.query(
      'SELECT user_id FROM agency_memberships WHERE agency_id = $1 AND is_active = true AND role != $2',
      [targetId, 'model']
    );
    const userIds = members.map(m => m.user_id);
    if (userIds.length === 0) return res.json({ ok: true, switched: 0 });

    // Set their current_agency_id only (keep agency_id = LCX for coaching)
    const { rowCount } = await pool.query(
      'UPDATE users SET current_agency_id = $1 WHERE id = ANY($2)',
      [targetId, userIds]
    );
    res.json({ ok: true, switched: rowCount, user_ids: userIds });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Repair: move back leads that don't belong to agency members
app.post('/api/admin/student-agencies/:agencyId/repair', authMiddleware, adminOnly, async (req, res) => {
  const targetAgencyId = parseInt(req.params.agencyId);
  const masterAgencyId = req.agencyId; // LCX
  try {
    // Get actual members of this agency
    const { rows: members } = await pool.query(
      'SELECT user_id FROM agency_memberships WHERE agency_id = $1 AND is_active = true',
      [targetAgencyId]
    );
    const memberIds = members.map(m => m.user_id);
    if (memberIds.length === 0) return res.status(400).json({ error: 'No members found' });

    const repaired = {};

    // Move back student_leads that are in this agency but DON'T belong to members
    try {
      const { rowCount } = await pool.query(
        'UPDATE student_leads SET agency_id = $1 WHERE agency_id = $2 AND user_id != ALL($3)',
        [masterAgencyId, targetAgencyId, memberIds]
      );
      repaired.student_leads_moved_back = rowCount;
    } catch(e) { repaired.student_leads = 'error: ' + e.message; }

    // Move back outreach_leads that don't belong to members
    try {
      const { rowCount } = await pool.query(
        'UPDATE outreach_leads SET agency_id = $1 WHERE agency_id = $2 AND user_id != ALL($3)',
        [masterAgencyId, targetAgencyId, memberIds]
      );
      repaired.outreach_leads_moved_back = rowCount;
    } catch(e) { repaired.outreach_leads = 'error: ' + e.message; }

    // Count remaining leads for members
    const { rows: remaining } = await pool.query(
      'SELECT COUNT(*) as count FROM student_leads WHERE agency_id = $1 AND user_id = ANY($2)',
      [targetAgencyId, memberIds]
    );

    res.json({
      ok: true,
      member_ids: memberIds,
      repaired,
      remaining_leads: parseInt(remaining[0].count)
    });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// Debug: check memberships for an agency
app.get('/api/admin/student-agencies/:agencyId/debug', authMiddleware, adminOnly, async (req, res) => {
  const targetId = parseInt(req.params.agencyId);
  try {
    const agency = await pool.query('SELECT id, name, owner_id FROM agencies WHERE id = $1', [targetId]);
    let memberships = [];
    try { memberships = (await pool.query('SELECT * FROM agency_memberships WHERE agency_id = $1', [targetId])).rows; } catch(e) {}
    let metadata = null;
    try { metadata = (await pool.query('SELECT * FROM agency_metadata WHERE agency_id = $1', [targetId])).rows[0]; } catch(e) {}
    const leads = await pool.query('SELECT COUNT(*) as count FROM outreach_leads WHERE agency_id = $1', [targetId]);
    let studentLeads = { rows: [{ count: 0 }] };
    try { studentLeads = await pool.query('SELECT COUNT(*) as count FROM student_leads WHERE agency_id = $1', [targetId]); } catch(e) {}
    res.json({
      agency: agency.rows[0],
      memberships,
      metadata,
      outreach_leads_count: parseInt(leads.rows[0].count),
      student_leads_count: parseInt(studentLeads.rows[0].count)
    });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// List student agencies linked to current agency
app.get('/api/admin/student-agencies', authMiddleware, adminOnly, async (req, res) => {
  try {
    // Try full query with metadata + memberships
    try {
      const { rows } = await pool.query(`
        SELECT a.id, a.name, a.created_at,
          COALESCE(am.agency_type, 'unknown') as agency_type,
          COALESCE(am.billing_status, 'unknown') as billing_status,
          (SELECT json_agg(json_build_object('user_id', m.user_id, 'role', m.role, 'display_name', u.display_name))
           FROM agency_memberships m JOIN users u ON m.user_id = u.id
           WHERE m.agency_id = a.id AND m.is_active = true) as members
        FROM agencies a
        LEFT JOIN agency_metadata am ON a.id = am.agency_id
        WHERE a.id != $1
        ORDER BY a.created_at DESC
      `, [req.agencyId]);
      return res.json(rows);
    } catch(e1) {
      // Fallback: simple query without metadata/memberships tables
      console.log('Student agencies fallback query (tables may not exist):', e1.message);
      const { rows } = await pool.query(
        "SELECT id, name, created_at, 'unknown' as agency_type, 'unknown' as billing_status, NULL as members FROM agencies WHERE id != $1 ORDER BY created_at DESC",
        [req.agencyId]
      );
      return res.json(rows);
    }
  } catch(e) {
    console.error('List student agencies error:', e.message);
    res.status(500).json({ error: 'Server error: ' + e.message });
  }
});

// Create a student agency
app.post('/api/admin/student-agencies', authMiddleware, adminOnly, async (req, res) => {
  const { agency_name, student_user_ids, transfer_data } = req.body;
  if (!agency_name || !student_user_ids || !Array.isArray(student_user_ids) || student_user_ids.length === 0) {
    return res.status(400).json({ error: 'agency_name and student_user_ids required' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Verify all students belong to current agency
    const { rows: students } = await client.query(
      'SELECT id, display_name FROM users WHERE id = ANY($1) AND agency_id = $2',
      [student_user_ids, req.agencyId]
    );
    if (students.length !== student_user_ids.length) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Some students not found in your agency' });
    }

    // Create agency
    const { rows: newAgency } = await client.query(
      'INSERT INTO agencies (name, owner_id, subscription_status, onboarding_completed) VALUES ($1, $2, $3, true) RETURNING id',
      [agency_name, student_user_ids[0], 'active']
    );
    const newAgencyId = newAgency[0].id;

    // Create agency_metadata
    await client.query(
      'INSERT INTO agency_metadata (agency_id, agency_type, linked_master_agency_id, billing_status, created_for_user_id) VALUES ($1, $2, $3, $4, $5)',
      [newAgencyId, 'student_owned', req.agencyId, 'student_free', student_user_ids[0]]
    );

    // Create memberships for each student (super_admin in new agency)
    for (const studentId of student_user_ids) {
      await client.query(
        'INSERT INTO agency_memberships (user_id, agency_id, role, is_active, created_by_user_id) VALUES ($1, $2, $3, true, $4) ON CONFLICT (user_id, agency_id) DO NOTHING',
        [studentId, newAgencyId, 'super_admin', req.user.id]
      );
    }

    // Transfer data if requested
    const transferred = { outreach: 0, student_leads: 0 };

    if (transfer_data?.outreach) {
      const { rowCount } = await client.query(
        'UPDATE outreach_leads SET agency_id = $1 WHERE user_id = ANY($2) AND agency_id = $3',
        [newAgencyId, student_user_ids, req.agencyId]
      );
      transferred.outreach = rowCount;
    }

    if (transfer_data?.student_leads) {
      try {
        const { rowCount } = await client.query(
          'UPDATE student_leads SET agency_id = $1 WHERE user_id = ANY($2) AND (agency_id = $3 OR agency_id IS NULL)',
          [newAgencyId, student_user_ids, req.agencyId]
        );
        transferred.student_leads = rowCount;
      } catch(e) { console.log('student_leads transfer skipped:', e.message); }
    }

    await client.query('COMMIT');

    res.json({
      ok: true,
      agency_id: newAgencyId,
      agency_name: agency_name,
      members: students.map(s => ({ user_id: s.id, display_name: s.display_name, role: 'super_admin' })),
      transferred
    });
  } catch(e) {
    await client.query('ROLLBACK');
    console.error('Create student agency error:', e.message);
    res.status(500).json({ error: 'Server error: ' + e.message });
  } finally {
    client.release();
  }
});

// Add/remove member from student agency
app.post('/api/admin/student-agencies/:agencyId/members', authMiddleware, adminOnly, async (req, res) => {
  const targetAgencyId = parseInt(req.params.agencyId);
  const { user_id, role } = req.body;
  if (!user_id) return res.status(400).json({ error: 'user_id required' });

  try {
    // Verify target agency is a student_owned linked to current
    const { rows: meta } = await pool.query(
      'SELECT 1 FROM agency_metadata WHERE agency_id = $1 AND linked_master_agency_id = $2 AND agency_type = $3',
      [targetAgencyId, req.agencyId, 'student_owned']
    );
    if (meta.length === 0) return res.status(403).json({ error: 'Not a student agency of yours' });

    await pool.query(
      'INSERT INTO agency_memberships (user_id, agency_id, role, is_active, created_by_user_id) VALUES ($1, $2, $3, true, $4) ON CONFLICT (user_id, agency_id) DO UPDATE SET role = $3, is_active = true',
      [user_id, targetAgencyId, role || 'super_admin', req.user.id]
    );
    res.json({ ok: true });
  } catch(e) {
    res.status(500).json({ error: 'Server error' });
  }
});

app.delete('/api/admin/student-agencies/:agencyId/members/:userId', authMiddleware, adminOnly, async (req, res) => {
  const targetAgencyId = parseInt(req.params.agencyId);
  const userId = parseInt(req.params.userId);

  try {
    const { rows: meta } = await pool.query(
      'SELECT 1 FROM agency_metadata WHERE agency_id = $1 AND linked_master_agency_id = $2 AND agency_type = $3',
      [targetAgencyId, req.agencyId, 'student_owned']
    );
    if (meta.length === 0) return res.status(403).json({ error: 'Not a student agency of yours' });

    await pool.query(
      'UPDATE agency_memberships SET is_active = false WHERE user_id = $1 AND agency_id = $2',
      [userId, targetAgencyId]
    );
    res.json({ ok: true });
  } catch(e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// Transfer data to an existing student agency
app.post('/api/admin/student-agencies/:agencyId/transfer', authMiddleware, adminOnly, async (req, res) => {
  const targetAgencyId = parseInt(req.params.agencyId);
  try {
    // Verify agency exists
    const { rows: ag } = await pool.query('SELECT id FROM agencies WHERE id = $1', [targetAgencyId]);
    if (ag.length === 0) return res.status(404).json({ error: 'Agency not found' });

    // Get member user_ids from memberships, or from request body
    let userIds = [];
    try {
      const { rows: members } = await pool.query(
        'SELECT user_id FROM agency_memberships WHERE agency_id = $1 AND is_active = true',
        [targetAgencyId]
      );
      userIds = members.map(m => m.user_id);
    } catch(e) { /* memberships table may not exist */ }

    // Fallback: if no members found, use student_user_ids from body
    if (userIds.length === 0 && req.body.student_user_ids) {
      userIds = req.body.student_user_ids;
    }
    if (userIds.length === 0) return res.status(400).json({ error: 'No members — pass student_user_ids in body' });

    const transferred = {};

    // Transfer outreach_leads
    const { rowCount: outreach } = await pool.query(
      'UPDATE outreach_leads SET agency_id = $1 WHERE user_id = ANY($2) AND (agency_id = $3 OR agency_id IS NULL)',
      [targetAgencyId, userIds, req.agencyId]
    );
    transferred.outreach_leads = outreach;

    // Transfer student_leads
    try {
      const { rowCount: sLeads } = await pool.query(
        'UPDATE student_leads SET agency_id = $1 WHERE user_id = ANY($2) AND (agency_id = $3 OR agency_id IS NULL)',
        [targetAgencyId, userIds, req.agencyId]
      );
      transferred.student_leads = sLeads;
    } catch(e) { transferred.student_leads = 'skipped'; }

    // Transfer student_recruits
    try {
      const { rowCount: recruits } = await pool.query(
        'UPDATE student_recruits SET agency_id = $1 WHERE user_id = ANY($2) AND (agency_id = $3 OR agency_id IS NULL)',
        [targetAgencyId, userIds, req.agencyId]
      );
      transferred.student_recruits = recruits;
    } catch(e) { transferred.student_recruits = 'skipped'; }

    res.json({ ok: true, transferred, user_ids: userIds });
  } catch(e) {
    console.error('Transfer error:', e.message);
    res.status(500).json({ error: 'Server error: ' + e.message });
  }
});

// ============ AUTO-POST REVEAL ============
app.use('/api/autopost', require('./routes/autopost'));
// ============ API REVEAL (stats, chatteurs, liens, ventes) ============
app.use('/api/reveal', require('./routes/reveal'));
app.use('/api/wysper', require('./routes/wysper'));
app.use('/api/mym', require('./routes/mym'));
app.use('/api/onlyfans', require('./routes/onlyfans'));
app.use('/api/platforms', require('./routes/platforms'));
app.use('/api/my-stats', require('./routes/my-stats'));
app.use('/api/sfs', require('./routes/sfs'));
app.use('/api/tiktok-accounts', require('./routes/tiktok-accounts'));
app.use('/api/content', require('./routes/content'));

// ============ CATCH-ALL (must be last route) ============
app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Route not found' });
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});
// ============ START ============
// gestionnaire d'erreurs global (routes async comprises, voir patchAsyncErrors en haut)
app.use((err, req, res, next) => {
  console.error('[ERROR]', req.method, req.originalUrl, err && err.message);
  if (res.headersSent) return next(err);
  const st = Number(err && (err.status || err.statusCode));
  if (st >= 400 && st < 500) return res.status(st).json({ error: err.expose ? err.message : 'Requête invalide' });
  const bad = err && ['22007', '22008', '22P02'].includes(err.code);
  res.status(bad ? 400 : 500).json({ error: bad ? 'Donnée invalide' : 'Erreur serveur' });
});

async function start() {
  await initDB();
  await seedData();
  await migrateToMultiAgency();
  await migrateToMultiMembership();
  await require('./db/autopost-schema').initAutopostDB();
  await require('./db/reveal-api-schema').initRevealApiDB();
  await require('./db/wysper-schema').initWysperDB();
  await require('./db/mym-schema').initMymDB();
  await require('./db/onlyfans-schema').initOnlyfansDB();
  await require('./db/sfs-schema').initSfsDB();
  await require('./db/tiktok-schema').initTiktokDB();
  await require('./db/content-schema').initContentDB();
  if (process.env.REVEAL_API_SYNC !== 'false') require('./services/reveal-api/sync').start();
  if (process.env.WYSPER_SYNC !== 'false') require('./services/wysper/sync').start();
  if (process.env.MYM_SYNC !== 'false') require('./services/mym/sync').start();
  // Worker auto-post dans le même process (optionnel, sinon service Render séparé)
  if (process.env.AUTOPOST_INLINE_WORKER === 'true') require('./worker/inline').start();

  // Pass broadcast to scraping module
  setBroadcast(broadcast);
  setNotifBroadcast(function(event, data, targetUserId) {
    // Send to specific user only
    const message = JSON.stringify({ event, data });
    wss.clients.forEach(function(client) {
      if (client.readyState === 1 && client.userId === targetUserId) client.send(message);
    });
  });

  // Schedule WhatsApp reports & alerts via node-cron
  await setupCronJobs();

  // Lancer le premier scrape après 10 secondes
  setTimeout(() => updateAllFollowers(), 10000);
  // Puis toutes les 15 minutes
  setInterval(() => updateAllFollowers(), 15 * 60 * 1000);
  // Premier refresh avatars après 30 secondes
  setTimeout(() => { const { updateProfilePictures } = require('./services/scraping'); updateProfilePictures(); }, 30000);

  server.listen(PORT, () => {
    console.log(`
  ╔══════════════════════════════════════╗
  ║    Fuzion Pilot Dashboard              ║
  ║    http://localhost:${PORT}             ║
  ║                                       ║
  ║    Ready to serve                      ║
  ╚══════════════════════════════════════╝
    `);
  });
}

start().catch(err => {
  console.error('Erreur au démarrage:', err);
  process.exit(1);
});
