const { supabase, isConfigured } = require('../config/supabase');
const { DEFAULT_RESIDENCY_ID } = require('../services/db.helpers');

const FALLBACK_PROFILES = {
  owner: {
    id: '00000000-0000-0000-0000-000000000001',
    email: 'owner@sridevi.com',
    full_name: 'Front Desk Owner',
    role: 'owner',
    phone: '+91 94910 08797',
    residency_id: DEFAULT_RESIDENCY_ID,
  },
  admin: {
    id: '00000000-0000-0000-0000-000000000002',
    email: 'admin@sridevi.com',
    full_name: 'System Admin',
    role: 'admin',
    phone: '+91 98480 22338',
    residency_id: DEFAULT_RESIDENCY_ID,
  },
};

let profileCache = new Map();
let profileCacheAt = 0;

async function resolveProfile(role) {
  const now = Date.now();
  if (profileCache.has(role) && now - profileCacheAt < 5 * 60 * 1000) {
    return profileCache.get(role);
  }

  if (isConfigured && supabase) {
    const { data, error } = await supabase
      .from('profiles')
      .select('*')
      .eq('role', role)
      .limit(1)
      .maybeSingle();

    if (!error && data) {
      const normalized = { ...data, residency_id: DEFAULT_RESIDENCY_ID };
      profileCache.set(role, normalized);
      profileCacheAt = now;
      return normalized;
    }
  }

  return FALLBACK_PROFILES[role] || FALLBACK_PROFILES.owner;
}

async function authenticate(req, res, next) {
  try {
    const isDemoAdmin = req.headers['x-demo-role'] === 'admin';
    const role = isDemoAdmin ? 'admin' : 'owner';
    const matchedProfile = await resolveProfile(role);

    req.user = { id: matchedProfile.id, email: matchedProfile.email };
    req.profile = matchedProfile;
    req.accessToken = req.headers.authorization?.replace(/^Bearer\s+/i, '') || `demo-token-${role}`;
    next();
  } catch (err) {
    console.error('Auth middleware error:', err);
    res.status(500).json({ error: 'Authentication failed' });
  }
}

module.exports = { authenticate, resolveProfile };
