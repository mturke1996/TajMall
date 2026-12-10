#!/usr/bin/env node
/**
 * Emergency restore of a Taj Mall cold-backup archive into a Postgres / Supabase database.
 *
 * Usage:
 *   node scripts/restore-cold-backup.mjs <backup.zip> --confirm [--force] [--allow-partial]
 *
 * Accepts:
 *   - desktop cold backups (Tauri, "fluxen-cold-backup-v1" ZIP)
 *   - scripts/backup-database-snapshot.mjs archives (ZIP, or a tar archive produced by
 *     older versions of that script on Linux where GNU tar ignored the .zip suffix)
 *
 * Connection (printed before anything is written):
 *   DIRECT_URL   — preferred: direct Postgres connection (not the transaction pooler)
 *   DATABASE_URL — used only if DIRECT_URL is unset (the script says so)
 *
 * Flags:
 *   --confirm        required: this script writes to the target database
 *   --force          allow restoring into tables that already contain rows (rows are upserted
 *                    by primary key; nothing is deleted)
 *   --allow-partial  COMMIT even when some rows failed (still exits non-zero). Without it,
 *                    any failed row rolls the whole restore back.
 *
 * Behaviour:
 * - Everything runs in ONE transaction. Each batch runs under a SAVEPOINT; a failing batch
 *   is retried row-by-row (each row under its own SAVEPOINT) so one bad row never aborts
 *   the rest, and every failure is counted and reported.
 * - `SET LOCAL session_replication_role = replica` disables user triggers (journal posting,
 *   allocations, audit) and FK enforcement for the restore, so restored rows are not
 *   duplicated by triggers. This needs superuser or the Supabase `postgres` role; if it is
 *   refused the script aborts before writing anything.
 * - Insert order is derived from the target database's foreign keys (topological sort).
 *   Archive tables that do not exist in the target abort the restore.
 * - After inserting, foreign keys are re-checked manually (since triggers were off):
 *   dangling references inside `public` are failures; dangling references to other schemas
 *   (e.g. auth.users when Auth users were not recreated yet) are reported as warnings.
 * - Every serial / identity sequence of a restored table is reset to MAX(column).
 *
 * Notes:
 * - Apply schema migrations on the target project BEFORE running this script.
 * - `profiles.id` references auth.users — create matching Auth users first.
 * - contacts.portal_token is never in backups; regenerate portal links after restore.
 */

import { readFileSync, existsSync, mkdtempSync, rmSync, readdirSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve, relative, sep } from 'node:path';
import { inflateRawSync, crc32 } from 'node:zlib';
import pg from 'pg';

// Keep values exactly as stored in the archive (dates/timestamps/int8 travel as text).
for (const oid of [1082, 1083, 1114, 1184, 1266, 1186, 20]) pg.types.setTypeParser(oid, (v) => v);

const MAX_FAILURE_MESSAGES_PER_TABLE = 5;
const MAX_PARAMS = 60000; // Postgres limit is 65535 bind parameters per statement
const MAX_BATCH_ROWS = 500;
const TABLE_NAME_RE = /^[a-z_][a-z0-9_]*$/;

function die(msg) {
  console.error(`\nERROR: ${msg}`);
  process.exit(1);
}

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

/* ------------------------------------------------------------------ archive */

/** Minimal ZIP reader (stored + deflate, no ZIP64) using only node:zlib. */
function readZipEntries(buf) {
  const EOCD_SIG = 0x06054b50;
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i -= 1) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('not a ZIP file (end-of-central-directory record not found)');
  const entryCount = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (entryCount === 0xffff || cdOffset === 0xffffffff) {
    throw new Error('ZIP64 archives are not supported by this restore script');
  }

  const entries = new Map();
  let p = cdOffset;
  for (let n = 0; n < entryCount; n += 1) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('corrupt ZIP central directory');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const compSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const rawName = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    p += 46 + nameLen + extraLen + commentLen;

    const name = rawName.replace(/\\/g, '/').replace(/^\.\//, '');
    if (name.endsWith('/')) continue; // directory entry
    if (name.startsWith('/') || name.split('/').includes('..')) {
      throw new Error(`unsafe path in ZIP: ${rawName}`);
    }
    if (flags & 0x1) throw new Error(`encrypted ZIP entry not supported: ${name}`);

    if (buf.readUInt32LE(localOffset) !== 0x04034b50) throw new Error(`corrupt local header: ${name}`);
    const dataStart =
      localOffset + 30 + buf.readUInt16LE(localOffset + 26) + buf.readUInt16LE(localOffset + 28);
    const raw = buf.subarray(dataStart, dataStart + compSize);
    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = inflateRawSync(raw);
    else throw new Error(`unsupported ZIP compression method ${method} for ${name}`);
    if (data.length !== size) throw new Error(`size mismatch for ${name}`);
    if ((crc32(data) >>> 0) !== crc) throw new Error(`CRC mismatch for ${name} (archive corrupt)`);
    entries.set(name, data);
  }
  return entries;
}

/** Fallback for tar archives (older snapshot script on Linux wrote tar despite the .zip name). */
function readTarEntries(archivePath) {
  const work = mkdtempSync(join(tmpdir(), 'tajmall-restore-'));
  try {
    execFileSync('tar', ['-xf', archivePath, '-C', work], { stdio: 'inherit' });
    const entries = new Map();
    const walk = (dir) => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        const st = statSync(full);
        if (st.isDirectory()) walk(full);
        else if (st.isFile()) entries.set(relative(work, full).split(sep).join('/'), readFileSync(full));
      }
    };
    walk(work);
    return entries;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function readArchive(archivePath) {
  const buf = readFileSync(archivePath);
  if (buf.length >= 4 && buf.readUInt32LE(0) === 0x04034b50) return readZipEntries(buf);
  if (buf.length > 262 && buf.subarray(257, 262).toString('latin1') === 'ustar') {
    console.log('Archive is a tar file (not ZIP) — extracting with tar.');
    return readTarEntries(archivePath);
  }
  throw new Error('unrecognised archive format (expected ZIP or tar)');
}

/* ----------------------------------------------------------------- metadata */

async function loadTargetMetadata(client) {
  const { rows: tables } = await client.query(`
    SELECT c.oid::int AS oid, c.relname AS name
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')`);

  const { rows: columns } = await client.query(`
    SELECT c.relname AS table, a.attname AS column, t.typname AS type,
           a.attidentity AS identity, a.attgenerated AS generated
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_type t ON t.oid = a.atttypid
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped`);

  const { rows: pks } = await client.query(`
    SELECT c.relname AS table,
           array_agg(a.attname::text ORDER BY array_position(i.indkey::int2[], a.attnum)) AS cols
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
    WHERE n.nspname = 'public' AND i.indisprimary
    GROUP BY c.relname`);

  const { rows: fks } = await client.query(`
    SELECT con.conname AS name,
           cc.relname AS child, cn.nspname AS child_schema,
           pc.relname AS parent, pn.nspname AS parent_schema,
           ARRAY(SELECT a.attname::text FROM unnest(con.conkey) WITH ORDINALITY k(attnum, ord)
                 JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
                 ORDER BY k.ord) AS child_cols,
           ARRAY(SELECT a.attname::text FROM unnest(con.confkey) WITH ORDINALITY k(attnum, ord)
                 JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum
                 ORDER BY k.ord) AS parent_cols
    FROM pg_constraint con
    JOIN pg_class cc ON cc.oid = con.conrelid JOIN pg_namespace cn ON cn.oid = cc.relnamespace
    JOIN pg_class pc ON pc.oid = con.confrelid JOIN pg_namespace pn ON pn.oid = pc.relnamespace
    WHERE con.contype = 'f' AND cn.nspname = 'public'`);

  const meta = new Map();
  for (const t of tables) meta.set(t.name, { columns: new Map(), pk: null });
  for (const c of columns) meta.get(c.table)?.columns.set(c.column, c);
  for (const p of pks) if (meta.has(p.table)) meta.get(p.table).pk = p.cols;
  return { meta, fks };
}

/** Kahn topological sort: parents before children. Cycles are appended alphabetically. */
function topoSort(tableNames, fks) {
  const set = new Set(tableNames);
  const deps = new Map(tableNames.map((t) => [t, new Set()]));
  for (const fk of fks) {
    if (fk.parent_schema !== 'public' || fk.child === fk.parent) continue;
    if (set.has(fk.child) && set.has(fk.parent)) deps.get(fk.child).add(fk.parent);
  }
  const order = [];
  const done = new Set();
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const t of [...tableNames].sort()) {
      if (done.has(t)) continue;
      if ([...deps.get(t)].every((d) => done.has(d))) {
        order.push(t);
        done.add(t);
        progressed = true;
      }
    }
  }
  const cyclic = tableNames.filter((t) => !done.has(t)).sort();
  if (cyclic.length) {
    console.warn(`  note: FK cycle among [${cyclic.join(', ')}] — FK enforcement is off during restore, continuing.`);
    order.push(...cyclic);
  }
  return order;
}

/* ------------------------------------------------------------------ restore */

function encodeValue(value, column) {
  if (value === null || value === undefined) return null;
  if (column.type === 'json' || column.type === 'jsonb') return JSON.stringify(value);
  // Arrays go through node-postgres' array serialisation; other objects as JSON text.
  if (typeof value === 'object' && !Array.isArray(value)) return JSON.stringify(value);
  return value;
}

function buildInsert(table, tableMeta, rows) {
  const usable = [...tableMeta.columns.values()].filter((c) => !c.generated);
  const present = usable.filter((c) => rows.some((r) => Object.prototype.hasOwnProperty.call(r, c.column)));
  const cols = present.map((c) => quoteIdent(c.column)).join(', ');
  const values = [];
  const tuples = rows.map((row) => {
    const parts = present.map((c) => {
      if (!Object.prototype.hasOwnProperty.call(row, c.column)) return 'DEFAULT';
      values.push(encodeValue(row[c.column], c));
      return `$${values.length}`;
    });
    return `(${parts.join(', ')})`;
  });
  const pk = tableMeta.pk;
  const updates = present
    .filter((c) => !pk.includes(c.column))
    .map((c) => `${quoteIdent(c.column)} = EXCLUDED.${quoteIdent(c.column)}`)
    .join(', ');
  const overriding = present.some((c) => c.identity === 'a') ? ' OVERRIDING SYSTEM VALUE' : '';
  const conflict = `ON CONFLICT (${pk.map(quoteIdent).join(', ')}) DO ${updates ? `UPDATE SET ${updates}` : 'NOTHING'}`;
  return {
    sql: `INSERT INTO public.${quoteIdent(table)} (${cols})${overriding} VALUES ${tuples.join(', ')} ${conflict}`,
    values,
  };
}

async function inSavepoint(client, fn) {
  await client.query('SAVEPOINT restore_sp');
  try {
    const result = await fn();
    await client.query('RELEASE SAVEPOINT restore_sp');
    return { ok: true, result };
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT restore_sp');
    await client.query('RELEASE SAVEPOINT restore_sp');
    return { ok: false, error: err };
  }
}

async function restoreTable(client, table, tableMeta, rows) {
  const stats = { ok: 0, failed: 0, messages: [] };
  const recordFailure = (msg) => {
    stats.failed += 1;
    if (stats.messages.length < MAX_FAILURE_MESSAGES_PER_TABLE) stats.messages.push(msg);
  };

  const valid = [];
  rows.forEach((row, idx) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      recordFailure(`row ${idx}: not an object`);
    } else if (tableMeta.pk.some((k) => row[k] === null || row[k] === undefined)) {
      recordFailure(`row ${idx}: missing primary key (${tableMeta.pk.join(', ')})`);
    } else {
      valid.push({ row, idx });
    }
  });

  const width = Math.max(1, tableMeta.columns.size);
  const batchSize = Math.max(1, Math.min(MAX_BATCH_ROWS, Math.floor(MAX_PARAMS / width)));
  for (let i = 0; i < valid.length; i += batchSize) {
    const batch = valid.slice(i, i + batchSize);
    const { sql, values } = buildInsert(table, tableMeta, batch.map((b) => b.row));
    const res = await inSavepoint(client, () => client.query(sql, values));
    if (res.ok) {
      stats.ok += batch.length;
      continue;
    }
    // Retry the failed batch row by row to isolate (and count) the bad rows.
    for (const { row, idx } of batch) {
      const single = buildInsert(table, tableMeta, [row]);
      const r = await inSavepoint(client, () => client.query(single.sql, single.values));
      if (r.ok) stats.ok += 1;
      else recordFailure(`row ${idx} (${tableMeta.pk.map((k) => `${k}=${row[k]}`).join(', ')}): ${r.error.message}`);
    }
  }
  return stats;
}

async function checkForeignKeys(client, restoredTables, fks) {
  const errors = [];
  const warnings = [];
  const restored = new Set(restoredTables);
  for (const fk of fks) {
    if (!restored.has(fk.child)) continue;
    const notNull = fk.child_cols.map((c) => `c.${quoteIdent(c)} IS NOT NULL`).join(' AND ');
    const join = fk.child_cols
      .map((c, i) => `p.${quoteIdent(fk.parent_cols[i])} = c.${quoteIdent(c)}`)
      .join(' AND ');
    const res = await inSavepoint(client, () =>
      client.query(
        `SELECT count(*)::int AS n FROM public.${quoteIdent(fk.child)} c
         WHERE ${notNull} AND NOT EXISTS (
           SELECT 1 FROM ${quoteIdent(fk.parent_schema)}.${quoteIdent(fk.parent)} p WHERE ${join})`,
      ),
    );
    if (!res.ok) {
      warnings.push(`could not check ${fk.name} (${fk.child} → ${fk.parent_schema}.${fk.parent}): ${res.error.message}`);
      continue;
    }
    const n = res.result.rows[0].n;
    if (n > 0) {
      const msg = `${fk.child}(${fk.child_cols.join(',')}) → ${fk.parent_schema}.${fk.parent}: ${n} dangling row(s) [${fk.name}]`;
      (fk.parent_schema === 'public' ? errors : warnings).push(msg);
    }
  }
  return { errors, warnings };
}

async function resetSequences(client, tables) {
  let count = 0;
  for (const table of tables) {
    const { rows } = await client.query(
      `SELECT a.attname AS column, pg_get_serial_sequence(format('public.%I', c.relname), a.attname) AS seq
       FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
       WHERE c.oid = format('public.%I', $1::text)::regclass AND a.attnum > 0 AND NOT a.attisdropped`,
      [table],
    );
    for (const { column, seq } of rows) {
      if (!seq) continue;
      await client.query(
        `SELECT setval($1::regclass, COALESCE(m, 1), m IS NOT NULL)
         FROM (SELECT max(${quoteIdent(column)})::bigint AS m FROM public.${quoteIdent(table)}) s`,
        [seq],
      );
      count += 1;
    }
  }
  return count;
}

/* --------------------------------------------------------------------- main */

async function main() {
  const args = process.argv.slice(2);
  const flags = new Set(args.filter((a) => a.startsWith('--')));
  const positional = args.filter((a) => !a.startsWith('--'));
  const known = new Set(['--confirm', '--force', '--allow-partial']);
  for (const f of flags) if (!known.has(f)) die(`Unknown flag ${f}`);
  if (positional.length !== 1) {
    die('Usage: node scripts/restore-cold-backup.mjs <backup.zip> --confirm [--force] [--allow-partial]');
  }

  const archivePath = resolve(positional[0]);
  if (!existsSync(archivePath)) die(`File not found: ${archivePath}`);

  let connectionString = process.env.DIRECT_URL;
  let source = 'DIRECT_URL';
  if (!connectionString && process.env.DATABASE_URL) {
    connectionString = process.env.DATABASE_URL;
    source = 'DATABASE_URL';
    console.warn('DIRECT_URL is not set — falling back to DATABASE_URL (avoid the transaction pooler for restores).');
  }
  if (!connectionString) die('Set DIRECT_URL (preferred) or DATABASE_URL to the target Postgres connection string.');

  let target;
  try {
    const u = new URL(connectionString);
    target = `${u.hostname}:${u.port || '5432'}/${decodeURIComponent(u.pathname.replace(/^\//, '')) || 'postgres'} as ${decodeURIComponent(u.username) || '(default user)'}`;
  } catch {
    target = '(unparseable connection string)';
  }

  console.log(`Archive : ${archivePath}`);
  let entries;
  try {
    entries = readArchive(archivePath);
  } catch (err) {
    die(`Failed to read archive: ${err.message}`);
  }
  const manifestBuf = entries.get('manifest.json');
  if (!manifestBuf) die('manifest.json missing — not a Taj Mall cold backup?');
  const manifest = JSON.parse(manifestBuf.toString('utf8'));
  console.log(`Backup  : ${manifest.id ?? '?'} · ${manifest.createdAt ?? '?'} · format ${manifest.format ?? '?'}`);

  const archiveTables = new Map();
  for (const [name, data] of entries) {
    const m = /^tables\/(.+)\.json$/.exec(name);
    if (!m) continue;
    if (!TABLE_NAME_RE.test(m[1])) die(`Invalid table name in archive: ${m[1]}`);
    archiveTables.set(m[1], data);
  }
  if (archiveTables.size === 0) die('Archive contains no tables/*.json files.');

  console.log(`Target  : ${target} (from ${source})`);
  if (!flags.has('--confirm')) {
    die('This writes to the target database. Re-run with --confirm after checking the target above.');
  }

  const client = new pg.Client({ connectionString });
  await client.connect();

  let exitCode = 0;
  try {
    const { meta, fks } = await loadTargetMetadata(client);

    const missing = [...archiveTables.keys()].filter((t) => !meta.has(t)).sort();
    if (missing.length) {
      die(`Archive tables not present in the target database (apply migrations first):\n  ${missing.join('\n  ')}`);
    }
    const noPk = [...archiveTables.keys()].filter((t) => !meta.get(t).pk?.length);
    if (noPk.length) die(`Target tables without a primary key (cannot upsert): ${noPk.join(', ')}`);

    const order = topoSort([...archiveTables.keys()], fks);

    const nonEmpty = [];
    for (const t of order) {
      const { rows } = await client.query(`SELECT EXISTS (SELECT 1 FROM public.${quoteIdent(t)}) AS has_rows`);
      if (rows[0].has_rows) nonEmpty.push(t);
    }
    if (nonEmpty.length && !flags.has('--force')) {
      die(`Target tables already contain rows: ${nonEmpty.join(', ')}\nRestore into an empty database, or pass --force to upsert over existing rows.`);
    }
    if (nonEmpty.length) console.warn(`--force: upserting into non-empty tables: ${nonEmpty.join(', ')}`);

    await client.query('BEGIN');
    try {
      await client.query('SET LOCAL session_replication_role = replica');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      die(
        `Cannot disable triggers (SET session_replication_role = replica): ${err.message}\n` +
          'Connect as a superuser / the Supabase "postgres" role via DIRECT_URL. Without this, ' +
          'restore would re-fire posting/allocation triggers and duplicate journals. Nothing was written.',
      );
    }

    console.log('\nRestoring (triggers and FK enforcement disabled for this transaction)…');
    let totalOk = 0;
    let totalFailed = 0;
    const failures = [];
    for (const table of order) {
      let rows;
      try {
        rows = JSON.parse(archiveTables.get(table).toString('utf8'));
      } catch (err) {
        totalFailed += 1;
        failures.push(`${table}: invalid JSON (${err.message})`);
        console.log(`- ${table}: INVALID JSON`);
        continue;
      }
      if (!Array.isArray(rows)) {
        totalFailed += 1;
        failures.push(`${table}: not a JSON array`);
        console.log(`- ${table}: NOT AN ARRAY`);
        continue;
      }
      const tableMeta = meta.get(table);
      const extra = new Set();
      for (const r of rows) {
        if (r && typeof r === 'object') for (const k of Object.keys(r)) if (!tableMeta.columns.has(k)) extra.add(k);
      }
      if (extra.size) console.warn(`  ${table}: archive columns not in target, ignored: ${[...extra].join(', ')}`);

      const stats = await restoreTable(client, table, tableMeta, rows);
      totalOk += stats.ok;
      totalFailed += stats.failed;
      for (const m of stats.messages) failures.push(`${table}: ${m}`);
      if (stats.failed > stats.messages.length) {
        failures.push(`${table}: … and ${stats.failed - stats.messages.length} more failure(s)`);
      }
      console.log(`- ${table}: ${stats.ok}/${rows.length}${stats.failed ? `  (${stats.failed} FAILED)` : ''}`);
    }

    console.log('\nChecking foreign keys…');
    const fkCheck = await checkForeignKeys(client, order, fks);
    for (const w of fkCheck.warnings) console.warn(`  warning: ${w}`);
    for (const e of fkCheck.errors) console.error(`  error: ${e}`);

    const seqCount = await resetSequences(client, order);
    console.log(`Sequences reset: ${seqCount}`);

    const problems = totalFailed + fkCheck.errors.length;
    console.log(`\nSummary: ${totalOk} row(s) restored, ${totalFailed} row failure(s), ${fkCheck.errors.length} FK violation(s), ${fkCheck.warnings.length} FK warning(s).`);
    if (failures.length) {
      console.error('Failures:');
      for (const f of failures) console.error(`  ${f}`);
    }

    if (problems && !flags.has('--allow-partial')) {
      await client.query('ROLLBACK');
      console.error('\nRestore ROLLED BACK — nothing was written. Fix the issues above, or re-run with --allow-partial.');
      exitCode = 1;
    } else {
      const res = await client.query('COMMIT');
      if (res.command !== 'COMMIT') {
        console.error(`\nCOMMIT did not succeed (server answered ${res.command}). Nothing was written.`);
        exitCode = 1;
      } else if (problems) {
        console.error('\nCOMMITTED WITH FAILURES (--allow-partial). Review the failures above.');
        exitCode = 1;
      } else {
        console.log('\nDone — committed. Verify data in the target project before switching production URLs.');
        if (fkCheck.warnings.length) console.log('Note: FK warnings above usually mean Auth users still need to be recreated.');
      }
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await client.end();
  }
  process.exit(exitCode);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
