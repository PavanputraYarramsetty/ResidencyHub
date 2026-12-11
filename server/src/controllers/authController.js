const { resolveProfile } = require('../middleware/auth.middleware');
const { supabase, isConfigured } = require('../config/supabase');
const { DEFAULT_RESIDENCY_ID } = require('../services/db.helpers');

async function getProfile(req, res) {
  res.json({
    user: req.user,
    profile: req.profile,
  });
}

async function login(req, res) {
  const { email } = req.body || {};
  const cleanEmail = (email || '').toLowerCase().trim();
  const role = cleanEmail.includes('admin') ? 'admin' : 'owner';

  let profile = null;
  if (isConfigured && supabase && cleanEmail) {
    const { data } = await supabase
      .from('profiles')
      .select('*')
      .eq('email', cleanEmail)
      .limit(1)
      .maybeSingle();
    if (data) {
      profile = { ...data, residency_id: DEFAULT_RESIDENCY_ID };
    }
  }

  if (!profile) {
    profile = await resolveProfile(role);
  }

  res.json({
    token: `demo-token-${profile.role}`,
    user: { id: profile.id, email: profile.email },
    profile,
  });
}

module.exports = {
  getProfile,
  login,
};
