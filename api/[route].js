// Top-level API routes: /api/load, /api/me, /api/nickname, /api/match, /api/buy, /api/health
// All logic lives in lib/store.js (shared with api/duel/[action].js).
const { route } = require('../lib/store');

module.exports = async function handler(req, res) {
  return route(req, res);
};
