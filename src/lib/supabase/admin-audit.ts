import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Writes one row to public.audit_log for an action taken through a server route with the service key
 * (inviting a user, setting another user's password). Those calls run without the caller's session, so
 * the database cannot see who made them: the caller is named in the summary and the metadata instead.
 *
 * Best effort on purpose: the action itself already succeeded, and a failed audit write must not turn it
 * into an error on screen. A failure is still logged on the server so it can be noticed.
 */
export async function writeAdminAudit(
  admin: SupabaseClient,
  entry: {
    action: 'INSERT' | 'UPDATE';
    entityId: string | null;
    entityLabel: string;
    summary: string;
    actorId: string;
    actorRole: string;
    metadata?: Record<string, unknown>;
  },
): Promise<void> {
  try {
    const { error } = await admin.rpc('write_audit_log', {
      p_action: entry.action,
      p_entity_type: 'profile',
      p_entity_id: entry.entityId,
      p_entity_label_ar: entry.entityLabel,
      p_summary_ar: entry.summary,
      p_severity: 'warning',
      p_metadata: { ...entry.metadata, actor_id: entry.actorId, actor_role: entry.actorRole, via: 'server-route' },
    });
    if (error) console.error('[admin-audit] write_audit_log failed', { code: error.code });
  } catch (error) {
    console.error('[admin-audit] write_audit_log threw', error instanceof Error ? error.message : error);
  }
}
