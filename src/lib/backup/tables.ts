import { CONTACT_LIST_COLUMNS } from '@/lib/db/contact-columns';

/**
 * Business tables included in cold desktop backups.
 * Listed parents-before-children for readability; the emergency restore
 * script derives the real insert order from the target database's FK graph.
 * Tables that don't exist in an older project are skipped gracefully by
 * collect-snapshot.ts (e.g. payroll_* before migration 080 is applied).
 *
 * Deliberately excluded: app_secrets (server-only credentials) and
 * migration_backup (internal scratch table).
 */
export const COLD_BACKUP_TABLES = [
  'profiles',
  'branches',
  'categories',
  'cashboxes',
  'contacts',
  'fiscal_periods',
  'account_mappings',
  'mall_units',
  'lease_contracts',
  'transactions',
  'cash_transfers',
  'journal_entries',
  'journal_lines',
  'journal_reference_sequences',
  'journal_form_drafts',
  'transaction_form_drafts',
  'tenant_charges',
  'tenant_charge_allocations',
  'tenant_rent_journal_links',
  'tenant_rent_exempt_months',
  'tenant_rent_price_bands',
  'disbursement_vouchers',
  'disbursement_voucher_lines',
  'correspondence_letters',
  'receipt_vouchers',
  'receipt_voucher_lines',
  'cashbox_inventory_runs',
  'cashbox_inventory_lines',
  'employee_details',
  'employee_leave_requests',
  'payroll_salary_structures',
  'payroll_runs',
  'payroll_run_lines',
  'payroll_adjustments',
  'payroll_advances',
  'payroll_advance_repayments',
  'payroll_payments',
  'budgets',
  'audit_log',
  'app_notifications',
] as const;

export type ColdBackupTable = (typeof COLD_BACKUP_TABLES)[number];

/**
 * Tables where `SELECT *` fails because column-level grants hide sensitive
 * columns (e.g. contacts.portal_token). Use the same lists as the app UI.
 */
export const COLD_BACKUP_SELECT: Partial<Record<ColdBackupTable, string>> = {
  contacts: CONTACT_LIST_COLUMNS,
};

/**
 * Primary-key column used for stable pagination (ORDER BY) when snapshotting.
 * Everything not listed here uses `id`.
 */
export const COLD_BACKUP_ORDER_KEY: Partial<Record<ColdBackupTable, string>> = {
  journal_reference_sequences: 'year',
  employee_details: 'employee_id',
};

export function coldBackupOrderKey(table: ColdBackupTable): string {
  return COLD_BACKUP_ORDER_KEY[table] ?? 'id';
}

export function coldBackupSelect(table: ColdBackupTable): string {
  return COLD_BACKUP_SELECT[table] ?? '*';
}

export const PAGE_SIZE = 1000;
