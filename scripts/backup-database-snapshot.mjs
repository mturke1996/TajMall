/**
 * Read-only full snapshot of the live database, in the cold-backup format that
 * scripts/restore-cold-backup.mjs restores (manifest.json + tables/<table>.json in a ZIP),
 * plus schema/ (function bodies, views, RLS policies, grants) for reference.
 *
 *   node scripts/backup-database-snapshot.mjs [output-directory]
 *
 * Default output: ~/Fluxen-Backups (outside the repo — the files contain personal data).
 * Runs inside BEGIN READ ONLY with REPEATABLE READ so every table comes from one moment.
 *
 * Secrets are never written (same policy as the desktop cold backup, src/lib/backup/tables.ts):
 *   - public.app_secrets is skipped entirely
 *   - contacts.portal_token is removed from every row (regenerate portal links after restore)
 *
 * TLS: set SUPABASE_CA_CERT (or PGSSLROOTCERT) to the path of the Supabase CA certificate
 * (Dashboard → Settings → Database → SSL configuration → Download certificate) to verify the
 * server certificate. Without it the connection is still encrypted but the server identity is
 * NOT verified (a warning is printed).
 *
 * Connection: DATABASE_URL (pooler) is preferred here because the direct host is IPv6-only on
 * this project; DIRECT_URL is used if DATABASE_URL is missing. The chosen variable is printed.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync, rmSync, readdirSync, statSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join, resolve, relative, sep } from 'node:path';
import { deflateRawSync, crc32 } from 'node:zlib';
import { readLocalEnv } from './lib/pglite-replica.mjs';

const require = createRequire(resolve(process.cwd(), 'package.json'));
const pg = require('pg');

// Keep values exactly as stored: no Date conversion (a DATE would shift by the local UTC offset).
for (const oid of [1082, 1083, 1114, 1184, 1266, 1186]) pg.types.setTypeParser(oid, (v) => v);
pg.types.setTypeParser(20, (v) => v); // int8 as text, no precision loss

/** Tables never written to a snapshot (server-side credentials). */
const EXCLUDED_TABLES = new Set(['app_secrets']);
/** Columns stripped from every row (bearer secrets). */
const REDACTED_COLUMNS = { contacts: ['portal_token'] };

const env = readLocalEnv();
// The direct host is IPv6-only on this project; the pooler keeps one server connection per transaction.
const connectionSource = env.DATABASE_URL ? 'DATABASE_URL' : 'DIRECT_URL';
const connectionString = (env.DATABASE_URL || env.DIRECT_URL || '').replace('?pgbouncer=true', '');
if (!connectionString) throw new Error('Set DIRECT_URL or DATABASE_URL in .env.local.');
console.log(`Connecting with ${connectionSource} from .env.local`);

const caPath = env.SUPABASE_CA_CERT || process.env.SUPABASE_CA_CERT || env.PGSSLROOTCERT || process.env.PGSSLROOTCERT;
let ssl;
if (caPath && existsSync(caPath)) {
  ssl = { ca: readFileSync(caPath, 'utf8'), rejectUnauthorized: true };
} else {
  if (caPath) console.warn(`WARNING: CA certificate not found at ${caPath}.`);
  console.warn('WARNING: TLS server certificate is NOT verified. Set SUPABASE_CA_CERT to the Supabase CA file to enable verification.');
  ssl = { rejectUnauthorized: false };
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const outRoot = resolve(process.argv[2] ?? join(homedir(), 'Fluxen-Backups'));
const work = join(outRoot, `fluxen-snapshot-${stamp}`);
mkdirSync(join(work, 'tables'), { recursive: true });
mkdirSync(join(work, 'schema'), { recursive: true });

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const client = new pg.Client({ connectionString, ssl });
await client.connect();
const manifest = { id: `snapshot-${stamp}`, createdAt: new Date().toISOString(), format: 'fluxen-cold-backup-v1+schema', source: 'scripts/backup-database-snapshot.mjs', excludedTables: [...EXCLUDED_TABLES], redactedColumns: REDACTED_COLUMNS, tables: {}, schema: {} };

try {
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const { rows: tables } = await client.query(`
    SELECT c.relname AS name
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r'
    ORDER BY c.relname`);
  for (const { name } of tables) {
    if (EXCLUDED_TABLES.has(name)) continue;
    const pk = await client.query(`
      SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY array_position(i.indkey, a.attnum)) AS cols
      FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
      WHERE i.indrelid = ('public.' || quote_ident($1))::regclass AND i.indisprimary`, [name]);
    const order = pk.rows[0]?.cols ? ` ORDER BY ${pk.rows[0].cols}` : '';
    const { rows } = await client.query(`SELECT * FROM public.${'"' + name.replace(/"/g, '""') + '"'}${order}`);
    for (const col of REDACTED_COLUMNS[name] ?? []) for (const row of rows) delete row[col];
    const text = JSON.stringify(rows);
    writeFileSync(join(work, 'tables', `${name}.json`), text);
    manifest.tables[name] = { rows: rows.length, sha256: sha256(text) };
  }

  const schemaQueries = {
    functions: `SELECT p.oid::regprocedure::text AS signature, pg_get_functiondef(p.oid) AS definition
                FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prokind = 'f' ORDER BY 1`,
    views: `SELECT c.relname AS name, c.reloptions AS options, pg_get_viewdef(c.oid, true) AS definition
            FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'v' ORDER BY 1`,
    policies: `SELECT tablename, policyname, permissive, roles::text[] AS roles, cmd, qual, with_check
               FROM pg_policies WHERE schemaname = 'public' ORDER BY 1, 2`,
    triggers: `SELECT event_object_table AS table, trigger_name, action_timing, event_manipulation, action_statement
               FROM information_schema.triggers WHERE trigger_schema = 'public' ORDER BY 1, 2, 4`,
    table_grants: `SELECT c.relname AS name, c.relkind AS kind, c.relacl::text AS acl
                   FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'v', 'S') ORDER BY 1`,
    column_grants: `SELECT table_name, column_name, grantee, privilege_type FROM information_schema.column_privileges
                    WHERE table_schema = 'public' AND grantee IN ('anon', 'authenticated') ORDER BY 1, 2, 3, 4`,
    function_grants: `SELECT p.oid::regprocedure::text AS signature, p.proacl::text AS acl, p.proconfig AS config
                      FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace ORDER BY 1`,
    constraints: `SELECT conrelid::regclass::text AS table, conname, pg_get_constraintdef(oid) AS definition
                  FROM pg_constraint WHERE connamespace = 'public'::regnamespace ORDER BY 1, 2`,
  };
  for (const [name, sql] of Object.entries(schemaQueries)) {
    const { rows } = await client.query(sql);
    const text = JSON.stringify(rows, null, 1);
    writeFileSync(join(work, 'schema', `${name}.json`), text);
    manifest.schema[name] = { rows: rows.length, sha256: sha256(text) };
  }
  await client.query('ROLLBACK');
} finally {
  await client.end();
}

writeFileSync(join(work, 'manifest.json'), JSON.stringify(manifest, null, 2));

// Verify what was written before zipping: every file re-read and re-hashed.
for (const [name, meta] of Object.entries(manifest.tables)) {
  const text = readFileSync(join(work, 'tables', `${name}.json`), 'utf8');
  if (sha256(text) !== meta.sha256 || JSON.parse(text).length !== meta.rows) throw new Error(`verification failed for ${name}`);
}

const zipPath = `${work}.zip`;
// Written with node:zlib (no external tools): GNU tar on Linux silently produced a tar file named .zip.
writeZip(zipPath, work);
rmSync(work, { recursive: true, force: true });

const totalRows = Object.values(manifest.tables).reduce((s, t) => s + t.rows, 0);
console.log(`Snapshot written: ${zipPath}`);
console.log(`${Object.keys(manifest.tables).length} tables, ${totalRows} rows, ${manifest.schema.functions.rows} functions, ${manifest.schema.policies.rows} policies`);
console.log(`manifest sha256: ${sha256(JSON.stringify(manifest, null, 2))}`);

/** Minimal ZIP writer (deflate, no ZIP64) for a directory tree; read back by scripts/restore-cold-backup.mjs. */
function writeZip(outPath, rootDir) {
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else files.push(full);
    }
  };
  walk(rootDir);
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const full of files) {
    const name = Buffer.from(relative(rootDir, full).split(sep).join('/'), 'utf8');
    const data = readFileSync(full);
    const comp = deflateRawSync(data);
    const crc = crc32(data) >>> 0;
    if (data.length >= 0xffffffff || offset >= 0xffffffff) throw new Error('snapshot too large for ZIP (no ZIP64 support)');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    chunks.push(local, name, comp);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, name);
    offset += local.length + name.length + comp.length;
  }
  const cdBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  writeFileSync(outPath, Buffer.concat([...chunks, cdBuf, eocd]));
}
