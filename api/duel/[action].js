// Duel API routes: /api/duel/enter, /api/duel/matchmake, /api/duel/poll, /api/duel/cancel,
// /api/duel/create, /api/duel/join, /api/duel/sync
// All logic lives in lib/store.js (shared with api/[route].js).
const { route } = require('../../lib/store');

module.exports = async function handler(req, res) {
  return route(req, res);
};
