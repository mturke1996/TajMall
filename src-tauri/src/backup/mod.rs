//! Cold local backups — written to disk for disaster recovery only.
//! The running app never reads from these files during normal operation.

use chrono::Utc;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};
use zip::write::SimpleFileOptions;
use zip::ZipWriter;

const INDEX_FILE: &str = "index.json";
/// Number of cold backups kept on disk; older ones (index entry + files) are deleted.
const MAX_BACKUPS: usize = 60;

/// Backup ids are generated as `%Y%m%dT%H%M%SZ`; anything else (path separators, `..`)
/// is rejected so an id coming over IPC can never escape the backups directory.
fn is_valid_backup_id(id: &str) -> bool {
  !id.is_empty()
    && id.len() <= 64
    && id
      .chars()
      .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// Table names become ZIP entry names (`tables/<name>.json`); keep them to a safe charset.
fn sanitize_table_name(name: &str) -> String {
  let cleaned: String = name
    .chars()
    .map(|c| if c.is_ascii_alphanumeric() || c == '_' { c } else { '_' })
    .take(128)
    .collect();
  if cleaned.is_empty() {
    "_".to_string()
  } else {
    cleaned
  }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColdBackupSnapshot {
  pub app_version: String,
  pub source: String,
  pub created_at: Option<String>,
  pub tables: Map<String, Value>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct BackupInfo {
  pub id: String,
  pub created_at: String,
  pub app_version: String,
  pub source: String,
  pub table_counts: Map<String, Value>,
  pub total_rows: u64,
  pub sqlite_path: String,
  pub zip_path: String,
  pub sqlite_bytes: u64,
  pub zip_bytes: u64,
  /// SHA-256 of the final ZIP artifact (computed after the file is closed).
  pub checksum: String,
  /// SHA-256 of the final SQLite file (also recorded inside the ZIP manifest).
  #[serde(default)]
  pub sqlite_checksum: String,
}

fn backups_dir(app: &AppHandle) -> Result<PathBuf, String> {
  let dir = app
    .path()
    .app_data_dir()
    .map_err(|e| format!("app_data_dir: {e}"))?
    .join("backups");
  fs::create_dir_all(&dir).map_err(|e| format!("create backups dir: {e}"))?;
  Ok(dir)
}

fn index_path(dir: &Path) -> PathBuf {
  dir.join(INDEX_FILE)
}

fn read_index(dir: &Path) -> Vec<BackupInfo> {
  let path = index_path(dir);
  let Ok(raw) = fs::read_to_string(&path) else {
    return Vec::new();
  };
  serde_json::from_str(&raw).unwrap_or_default()
}

fn write_index(dir: &Path, items: &[BackupInfo]) -> Result<(), String> {
  let raw = serde_json::to_string_pretty(items).map_err(|e| e.to_string())?;
  // Write-then-rename so a crash mid-write never leaves a truncated index.json.
  let tmp = dir.join(format!("{INDEX_FILE}.tmp"));
  fs::write(&tmp, raw).map_err(|e| format!("write index: {e}"))?;
  fs::rename(&tmp, index_path(dir)).map_err(|e| format!("replace index: {e}"))
}

fn file_sha256(path: &Path) -> Result<String, String> {
  let mut file = File::open(path).map_err(|e| format!("open for hash: {e}"))?;
  let mut hasher = Sha256::new();
  let mut buf = [0u8; 64 * 1024];
  loop {
    let n = file.read(&mut buf).map_err(|e| format!("read for hash: {e}"))?;
    if n == 0 {
      break;
    }
    hasher.update(&buf[..n]);
  }
  Ok(format!("{:x}", hasher.finalize()))
}

fn table_row_count(value: &Value) -> u64 {
  value.as_array().map(|a| a.len() as u64).unwrap_or(0)
}

fn write_sqlite(
  path: &Path,
  id: &str,
  created_at: &str,
  snapshot: &ColdBackupSnapshot,
  table_counts: &Map<String, Value>,
) -> Result<(), String> {
  if path.exists() {
    fs::remove_file(path).map_err(|e| format!("remove old sqlite: {e}"))?;
  }
  let mut conn = Connection::open(path).map_err(|e| format!("open sqlite: {e}"))?;

  conn
    .execute_batch(
      "CREATE TABLE backup_meta (
         id TEXT PRIMARY KEY,
         created_at TEXT NOT NULL,
         app_version TEXT NOT NULL,
         source TEXT NOT NULL,
         table_counts TEXT NOT NULL
       );
       CREATE TABLE table_rows (
         table_name TEXT NOT NULL,
         row_index INTEGER NOT NULL,
         payload TEXT NOT NULL,
         PRIMARY KEY (table_name, row_index)
       );",
    )
    .map_err(|e| format!("create schema: {e}"))?;

  let counts_json = serde_json::to_string(table_counts).map_err(|e| e.to_string())?;

  // One transaction for all rows: orders of magnitude faster than autocommit per row,
  // and an interrupted backup leaves no half-written database behind.
  let tx = conn
    .transaction()
    .map_err(|e| format!("begin sqlite transaction: {e}"))?;
  tx.execute(
    "INSERT INTO backup_meta (id, created_at, app_version, source, table_counts)
     VALUES (?1, ?2, ?3, ?4, ?5)",
    params![id, created_at, snapshot.app_version, snapshot.source, counts_json],
  )
  .map_err(|e| format!("insert meta: {e}"))?;

  {
    let mut insert = tx
      .prepare("INSERT INTO table_rows (table_name, row_index, payload) VALUES (?1, ?2, ?3)")
      .map_err(|e| format!("prepare insert: {e}"))?;

    for (table_name, rows_value) in &snapshot.tables {
      let Some(rows) = rows_value.as_array() else {
        continue;
      };
      let table_name = sanitize_table_name(table_name);
      for (idx, row) in rows.iter().enumerate() {
        let payload = serde_json::to_string(row).map_err(|e| e.to_string())?;
        insert
          .execute(params![table_name, idx as i64, payload])
          .map_err(|e| format!("insert row {table_name}[{idx}]: {e}"))?;
      }
    }
  }

  tx.commit().map_err(|e| format!("commit sqlite: {e}"))?;
  conn
    .close()
    .map_err(|(_, e)| format!("close sqlite: {e}"))?;
  Ok(())
}

fn write_zip(
  path: &Path,
  id: &str,
  created_at: &str,
  snapshot: &ColdBackupSnapshot,
  table_counts: &Map<String, Value>,
  total_rows: u64,
  sqlite_checksum: &str,
) -> Result<(), String> {
  let file = File::create(path).map_err(|e| format!("create zip: {e}"))?;
  let mut zip = ZipWriter::new(file);
  let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);

  let manifest = json!({
    "id": id,
    "createdAt": created_at,
    "appVersion": snapshot.app_version,
    "source": snapshot.source,
    "format": "fluxen-cold-backup-v1",
    "tableCounts": table_counts,
    "totalRows": total_rows,
    "sqliteSha256": sqlite_checksum,
    "note": "Cold backup for emergency restore / re-hosting only. Not used at runtime."
  });
  zip
    .start_file("manifest.json", opts)
    .map_err(|e| format!("zip manifest: {e}"))?;
  zip
    .write_all(serde_json::to_string_pretty(&manifest).unwrap().as_bytes())
    .map_err(|e| format!("zip write manifest: {e}"))?;

  let mut used_names = std::collections::HashSet::new();
  for (table_name, rows_value) in &snapshot.tables {
    let safe = sanitize_table_name(table_name);
    if !used_names.insert(safe.clone()) {
      return Err(format!("duplicate table name after sanitizing: {table_name}"));
    }
    let file_name = format!("tables/{safe}.json");
    zip
      .start_file(&file_name, opts)
      .map_err(|e| format!("zip start {file_name}: {e}"))?;
    let body = serde_json::to_string_pretty(rows_value).map_err(|e| e.to_string())?;
    zip
      .write_all(body.as_bytes())
      .map_err(|e| format!("zip write {file_name}: {e}"))?;
  }

  let file = zip.finish().map_err(|e| format!("zip finish: {e}"))?;
  file.sync_all().map_err(|e| format!("zip sync: {e}"))?;
  Ok(())
}

#[tauri::command]
pub fn save_cold_backup(app: AppHandle, snapshot: ColdBackupSnapshot) -> Result<BackupInfo, String> {
  let dir = backups_dir(&app)?;
  let created_at = snapshot
    .created_at
    .clone()
    .unwrap_or_else(|| Utc::now().to_rfc3339());
  let id = Utc::now().format("%Y%m%dT%H%M%SZ").to_string();

  let mut table_counts = Map::new();
  let mut total_rows: u64 = 0;
  for (name, rows) in &snapshot.tables {
    let count = table_row_count(rows);
    table_counts.insert(name.clone(), json!(count));
    total_rows += count;
  }

  let sqlite_path = dir.join(format!("{id}.sqlite"));
  let zip_path = dir.join(format!("{id}.zip"));

  write_sqlite(&sqlite_path, &id, &created_at, &snapshot, &table_counts)?;
  // Hash only finished, closed artifacts — neither file is modified after this point.
  let sqlite_checksum = file_sha256(&sqlite_path)?;

  write_zip(
    &zip_path,
    &id,
    &created_at,
    &snapshot,
    &table_counts,
    total_rows,
    &sqlite_checksum,
  )?;
  let checksum = file_sha256(&zip_path)?;

  let info = BackupInfo {
    id: id.clone(),
    created_at,
    app_version: snapshot.app_version,
    source: snapshot.source,
    table_counts,
    total_rows,
    sqlite_path: sqlite_path.to_string_lossy().into_owned(),
    zip_path: zip_path.to_string_lossy().into_owned(),
    sqlite_bytes: fs::metadata(&sqlite_path).map(|m| m.len()).unwrap_or(0),
    zip_bytes: fs::metadata(&zip_path).map(|m| m.len()).unwrap_or(0),
    checksum,
    sqlite_checksum,
  };

  let mut index = read_index(&dir);
  index.retain(|b| b.id != id);
  index.insert(0, info.clone());
  // Keep the newest MAX_BACKUPS cold backups; delete the files of entries that fall off,
  // otherwise the folder grows without bound while the index hides the old files.
  if index.len() > MAX_BACKUPS {
    let dropped: Vec<BackupInfo> = index.split_off(MAX_BACKUPS);
    for old in dropped {
      if !is_valid_backup_id(&old.id) {
        continue;
      }
      for ext in ["zip", "sqlite"] {
        let path = dir.join(format!("{}.{ext}", old.id));
        if path.exists() {
          if let Err(e) = fs::remove_file(&path) {
            log::warn!("could not delete old backup {}: {e}", path.display());
          }
        }
      }
    }
  }
  write_index(&dir, &index)?;

  Ok(info)
}

#[tauri::command]
pub fn list_cold_backups(app: AppHandle) -> Result<Vec<BackupInfo>, String> {
  let dir = backups_dir(&app)?;
  Ok(read_index(&dir))
}

#[tauri::command]
pub fn reveal_backups_folder(app: AppHandle) -> Result<String, String> {
  let dir = backups_dir(&app)?;
  let path_str = dir.to_string_lossy().into_owned();

  #[cfg(target_os = "windows")]
  {
    std::process::Command::new("explorer")
      .arg(&dir)
      .spawn()
      .map_err(|e| format!("open explorer: {e}"))?;
  }
  #[cfg(target_os = "macos")]
  {
    std::process::Command::new("open")
      .arg(&dir)
      .spawn()
      .map_err(|e| format!("open finder: {e}"))?;
  }
  #[cfg(all(unix, not(target_os = "macos")))]
  {
    std::process::Command::new("xdg-open")
      .arg(&dir)
      .spawn()
      .map_err(|e| format!("xdg-open: {e}"))?;
  }

  Ok(path_str)
}

#[tauri::command]
pub fn export_backup_copy(app: AppHandle, id: String) -> Result<Option<String>, String> {
  if !is_valid_backup_id(&id) {
    return Err("invalid backup id".to_string());
  }
  let dir = backups_dir(&app)?;
  let src = dir.join(format!("{id}.zip"));
  if !src.exists() {
    return Err(format!("backup zip not found: {id}"));
  }

  let dest = rfd::FileDialog::new()
    .set_title("حفظ نسخة احتياطية")
    .set_file_name(format!("fluxen-cold-backup-{id}.zip"))
    .add_filter("Fluxen Cold Backup", &["zip"])
    .save_file();

  let Some(dest) = dest else {
    return Ok(None);
  };

  fs::copy(&src, &dest).map_err(|e| format!("copy backup: {e}"))?;
  Ok(Some(dest.to_string_lossy().into_owned()))
}

#[tauri::command]
pub fn get_backups_dir(app: AppHandle) -> Result<String, String> {
  Ok(backups_dir(&app)?.to_string_lossy().into_owned())
}
