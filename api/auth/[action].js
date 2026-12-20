// Google OAuth routes: /api/auth/google, /api/auth/callback, /api/auth/logout
// All logic lives in lib/store.js (shared with api/[route].js and api/duel/[action].js).
const { route } = require('../../lib/store');

module.exports = async function handler(req, res) {
  return route(req, res);
};
