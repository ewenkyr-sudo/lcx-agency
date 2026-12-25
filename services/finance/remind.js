// Rappel WhatsApp de la facture de chatting : le 15 (ventes du 1 au 14) et le 1er (du 15 à la fin du mois d'avant)
const cron = require('node-cron');
const pool = require('../../db/pool');
const { loadRows } = require('../platform-rows');
const { sendWhatsApp } = require('../whatsapp');
const { loadConfig, parisDate } = require('./data');
const { periods, addMonth, lines, invoice } = require('./compute');

const eur = c => (c / 100).toLocaleString('fr-FR', { style: 'currency', currency: 'EUR' });
const fr = d => (d.slice(8) === '01' ? '1er ' : +d.slice(8) + ' ') + new Date(d + 'T12:00:00Z').toLocaleDateString('fr-FR', { month: 'long', timeZone: 'UTC' });

async function buildReminder(agencyId, today = parisDate(0)) {
  const { cfgs, settings } = await loadConfig(agencyId);
  if (!settings.remind || !Object.keys(cfgs).length) return null;
  const month = today.slice(0, 7);
  const p = today.slice(8) === '15' ? periods(month)[0] : periods(addMonth(month, -1))[1];
  const inv = invoice(lines(await loadRows(agencyId, p.start, p.end), cfgs), p, cfgs, settings.shared_payback);
  if (!inv.expected) return null;
  const names = Object.fromEntries(Object.values(cfgs).map(c => [c.partner_user_id, c.partner_name]));
  return `🧾 Facture ${settings.chatting_name || 'chatting'}\nVentes du ${fr(p.start)} au ${fr(p.end)}\n\nMontant attendu : ${eur(inv.expected)}\n`
    + Object.entries(inv.owed).map(([id, v]) => `${names[id] || 'Associé'} te doit : ${eur(v)}\n`).join('')
    + '\nCompare avec la facture reçue dans Finances > Factures chatting.';
}

function start() {
  cron.schedule('0 10 1,15 * *', async () => {
    try {
      const { rows } = await pool.query('SELECT DISTINCT agency_id FROM finance_models');
      for (const r of rows) {
        const msg = await buildReminder(r.agency_id);
        if (msg) await sendWhatsApp(msg, r.agency_id);
      }
    } catch (e) { console.error('[FINANCES] rappel facture :', e.message); }
  }, { timezone: 'Europe/Paris' });
}
module.exports = { start, buildReminder };
