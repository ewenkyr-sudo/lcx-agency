const jwt = require('jsonwebtoken');
const pool = require('../db/pool');
const scope = require('../services/scope');
const JWT_SECRET = process.env.JWT_SECRET;

// routes des Paramètres du CRM (réglages de l'agence, équipe, notifications, sécurité, export)
function isSettingsRoute(req) {
  const p = (req.baseUrl || '') + (req.path || '');
  const m = req.method;
  if (/^\/api\/admin\//.test(p) && !/^\/api\/admin\/(refresh-followers|import-csv)$/.test(p)) return true;
  if (/^\/api\/(settings|agency)$/.test(p) && m !== 'GET') return true;
  if (/^\/api\/users(\/|$)/.test(p) && m !== 'GET') return true;
  if (/^\/api\/(backup|stripe|billing|agencies)(\/|$)/.test(p) && m !== 'GET') return true;
  return false;
}

function authMiddleware(req, res, next) {
  const token = req.cookies.token || req.headers.authorization?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'Non authentifié' });

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    req.user = decoded;

    pool.query('SELECT * FROM users WHERE id = $1', [decoded.id]).then(async (result) => {
      const user = result.rows[0];
      if (!user) return res.status(401).json({ error: 'Utilisateur introuvable' });
      if (user.expires_at && new Date(user.expires_at) < new Date()) {
        return res.status(401).json({ error: 'Compte expiré' });
      }
      if (user.read_only && req.method !== 'GET' && decoded.role !== 'admin' && decoded.role !== 'super_admin') {
        return res.status(403).json({ error: 'Compte en lecture seule' });
      }

      // Resolve current agency context
      const activeAgencyId = user.current_agency_id || user.agency_id || 1;

      // Look up role from agency_memberships for the active agency
      let activeRole = user.role; // fallback to users.role
      try {
        const membershipResult = await pool.query(
          'SELECT role FROM agency_memberships WHERE user_id = $1 AND agency_id = $2 AND is_active = true',
          [decoded.id, activeAgencyId]
        );
        if (membershipResult.rows.length > 0) {
          activeRole = membershipResult.rows[0].role;
        }
      } catch (e) {
        // agency_memberships may not exist yet — fallback to users.role
      }

      // Set agency context on request
      req.user.agency_id = activeAgencyId;
      req.agencyId = activeAgencyId; // convenience alias
      req.user.role = activeRole;
      req.user.home_agency_id = user.agency_id; // original agency (never changes)

      // Associé : accès limité à certaines modèles (liste d'ids), uniquement pour les admins
      req.modelScope = null;
      if (Array.isArray(user.model_scope) && ['admin', 'super_admin'].includes(activeRole)) {
        req.modelScope = user.model_scope.map(Number).filter(n => Number.isInteger(n));
        req.user.model_scope = req.modelScope;
      }

      // Bras droit : admin sur toutes les modèles, mais pas les réglages du CRM (Paramètres)
      req.noSettings = !!user.no_settings && ['admin', 'super_admin'].includes(activeRole) && !req.modelScope;
      req.user.no_settings = req.noSettings;
      // onglet Accounts (comptes TikTok / Instagram et leurs accès) : le compte principal + ceux qui ont reçu l'accès
      req.user.accounts_access = user.username === 'ewen' || (!!user.accounts_access && ['admin', 'super_admin'].includes(activeRole));
      if (req.noSettings && isSettingsRoute(req)) return res.status(403).json({ error: 'Les réglages du CRM sont réservés au compte principal' });

      // Check subscription status — platform_admin bypasses
      if (activeRole !== 'platform_admin' && activeAgencyId) {
        try {
          const agencyResult = await pool.query('SELECT subscription_status, onboarding_completed FROM agencies WHERE id = $1', [activeAgencyId]);
          const agency = agencyResult.rows[0];

          // Check agency_metadata for student_free billing (skip subscription check)
          let isStudentFree = false;
          try {
            const metaResult = await pool.query('SELECT billing_status FROM agency_metadata WHERE agency_id = $1', [activeAgencyId]);
            if (metaResult.rows.length > 0 && metaResult.rows[0].billing_status === 'student_free') {
              isStudentFree = true;
            }
          } catch (e) { /* agency_metadata may not exist yet */ }

          if (!isStudentFree && agency && agency.subscription_status && agency.subscription_status !== 'active' && agency.subscription_status !== 'trialing') {
            return res.status(403).json({ error: 'Votre abonnement est expiré. Renouvelez sur fuzionpilot.com' });
          }
          req.user.onboarding_completed = agency ? agency.onboarding_completed : true;
        } catch (subErr) {
          req.user.onboarding_completed = true;
        }
      } else {
        req.user.onboarding_completed = true;
      }

      // Onboarding gate
      if (req.user.onboarding_completed === false) {
        const p = req.path;
        const onboardingWhitelist = ['/api/me', '/api/logout', '/api/agency/onboarding', '/api/agency/language', '/api/agency-context'];
        if (!onboardingWhitelist.some(w => p.startsWith(w))) {
          return res.status(403).json({ error: 'ONBOARDING_REQUIRED' });
        }
      }

      if (!(await scope.guard(req, res))) return;
      next();
    }).catch((err) => {
      console.error('[AUTH] Erreur middleware:', err.message);
      // sans base on ne peut pas vérifier les accès (associés) : on refuse plutôt que d'ouvrir
      if (!res.headersSent) res.status(503).json({ error: 'Service momentanément indisponible, réessaie' });
    });
  } catch {
    return res.status(401).json({ error: 'Token invalide' });
  }
}

function adminOnly(req, res, next) {
  if (req.user.role !== 'admin' && req.user.role !== 'super_admin' && req.user.role !== 'platform_admin') return res.status(403).json({ error: 'Accès refusé' });
  next();
}

function platformAdminOnly(req, res, next) {
  if (req.user.role !== 'platform_admin') return res.status(403).json({ error: 'Accès refusé' });
  next();
}

module.exports = { authMiddleware, adminOnly, platformAdminOnly };
