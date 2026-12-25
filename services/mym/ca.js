// MyM affiche la part de la modèle, après ses 20 % de commission.
// CA (ce que comptent les stats) = part ÷ 0,8. La TVA n'apparaît que sur les virements
// de MyM à la modèle : le CRM n'en tient pas compte, donc TTC = brut.
const MYM_KEEP = 0.8;
const netToGross = netCents => Math.round((Number(netCents) || 0) / MYM_KEEP);
module.exports = { netToGross };
