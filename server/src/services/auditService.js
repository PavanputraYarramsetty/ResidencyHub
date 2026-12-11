/**
 * Audit Logging Service backed by Supabase public.audit_logs
 */
const { assertSupabase, unwrap, UUID_REGEX } = require('./db.helpers');
const { logger } = require('../utils/logger');

async function logAction({ userId, userRole = 'owner', action, entityType, entityId, oldData = null, newData = null }) {
  try {
    const db = assertSupabase();
    const res = await db
      .from('audit_logs')
      .insert({
        user_id: userId && UUID_REGEX.test(userId) ? userId : null,
        action,
        entity_type: entityType,
        entity_id: entityId && UUID_REGEX.test(entityId) ? entityId : null,
        details: {
          user_role: userRole,
          old_data: oldData,
          new_data: newData,
        },
      })
      .select()
      .single();

    return unwrap(res, 'Insert audit log');
  } catch (err) {
    logger.warn('Audit log write failed (non-blocking):', err.message);
    return null;
  }
}

async function getAuditLogs({ limit = 50, entityType = null } = {}) {
  const db = assertSupabase();
  let query = db
    .from('audit_logs')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(Number(limit) || 50);

  if (entityType) {
    query = query.eq('entity_type', entityType);
  }

  const res = await query;
  return unwrap(res, 'Fetch audit logs') || [];
}

module.exports = { logAction, getAuditLogs };
