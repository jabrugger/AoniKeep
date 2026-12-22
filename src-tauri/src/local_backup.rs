use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const MAX_PREFIX_LEN: usize = 64;
const MIN_RETENTION: usize = 1;
const MAX_RETENTION: usize = 100;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalBackupWriteResult {
    pub written_path: String,
    pub filename: String,
    pub total_kept: usize,
    pub pruned_count: usize,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalBackupFileInfo {
    pub name: String,
    pub path: String,
    pub size_bytes: u64,
    pub modified_at_ms: u64,
}

pub fn validate_safe_prefix(prefix: &str) -> Result<(), String> {
    if prefix.is_empty() || prefix.len() > MAX_PREFIX_LEN {
        return Err("Prefijo de backup inválido.".to_string());
    }
    if !prefix
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
    {
        return Err("El prefijo de backup contiene caracteres no permitidos.".to_string());
    }
    Ok(())
}

pub fn validate_safe_backup_filename(filename: &str, prefix: &str) -> Result<(), String> {
    validate_safe_prefix(prefix)?;
    if filename.is_empty()
        || filename.contains('/')
        || filename.contains('\\')
        || filename.contains("..")
        || filename.contains('\0')
    {
        return Err("Nombre de archivo de backup inválido.".to_string());
    }
    let expected_prefix = format!("{prefix}-");
    if !filename.starts_with(&expected_prefix) || !filename.ends_with(".aonikeep") {
        return Err("El nombre del backup no coincide con el prefijo o extensión esperada.".to_string());
    }
    Ok(())
}

fn is_matching_backup_file(name: &str, prefix: &str) -> bool {
    let expected_prefix = format!("{prefix}-");
    name.starts_with(&expected_prefix) && name.ends_with(".aonikeep")
}

pub fn write_and_prune_backup(
    dir: &Path,
    prefix: &str,
    filename: &str,
    content: &str,
    max_retention: usize,
) -> Result<LocalBackupWriteResult, String> {
    validate_safe_backup_filename(filename, prefix)?;
    if dir.as_os_str().is_empty() {
        return Err("Seleccioná una carpeta destino válida.".to_string());
    }

    fs::create_dir_all(dir)
        .map_err(|e| format!("No se pudo crear la carpeta de backups: {e}"))?;

    let final_path = dir.join(filename);
    let tmp_path = dir.join(format!("{filename}.tmp"));
    let bytes = content.as_bytes();
    fs::write(&tmp_path, bytes)
        .map_err(|e| format!("No se pudo escribir el backup temporal: {e}"))?;

    if let Err(rename_err) = fs::rename(&tmp_path, &final_path) {
        if final_path.exists() {
            let _ = fs::remove_file(&final_path);
            fs::rename(&tmp_path, &final_path).map_err(|e| {
                let _ = fs::remove_file(&tmp_path);
                format!("No se pudo finalizar el backup: {e}")
            })?;
        } else {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!("No se pudo finalizar el backup: {rename_err}"));
        }
    }

    let keep = max_retention.clamp(MIN_RETENTION, MAX_RETENTION);
    let mut matching: Vec<(String, PathBuf)> = Vec::new();
    let entries = fs::read_dir(dir)
        .map_err(|e| format!("No se pudo leer la carpeta de backups: {e}"))?;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if is_matching_backup_file(name, prefix) {
            matching.push((name.to_string(), path));
        }
    }

    // Sort newest first (filenames use YYYY-MM-DD_HH-mm-ss)
    matching.sort_by(|a, b| b.0.cmp(&a.0));

    let mut pruned_count = 0usize;
    if matching.len() > keep {
        for (_, old_path) in matching.drain(keep..) {
            if fs::remove_file(old_path).is_ok() {
                pruned_count += 1;
            }
        }
    }

    Ok(LocalBackupWriteResult {
        written_path: final_path.display().to_string(),
        filename: filename.to_string(),
        total_kept: matching.len(),
        pruned_count,
        size_bytes: bytes.len() as u64,
    })
}

pub fn list_matching_backups(dir: &Path, prefix: &str) -> Result<Vec<LocalBackupFileInfo>, String> {
    validate_safe_prefix(prefix)?;
    if !dir.exists() {
        return Ok(Vec::new());
    }
    let entries = fs::read_dir(dir)
        .map_err(|e| format!("No se pudo leer la carpeta de backups: {e}"))?;

    let mut items = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !is_matching_backup_file(name, prefix) {
            continue;
        }
        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        let modified_at_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        items.push(LocalBackupFileInfo {
            name: name.to_string(),
            path: path.display().to_string(),
            size_bytes: meta.len(),
            modified_at_ms,
        });
    }

    items.sort_by(|a, b| b.name.cmp(&a.name));
    Ok(items)
}

#[tauri::command]
pub async fn pick_local_backup_folder() -> Result<Option<String>, String> {
    #[cfg(target_os = "windows")]
    {
        return tauri::async_runtime::spawn_blocking(|| {
            let script = r#"
Add-Type -AssemblyName System.Windows.Forms
$dlg = New-Object System.Windows.Forms.FolderBrowserDialog
$dlg.Description = 'Elegi la carpeta donde guardar los backups cifrados de AoniKeep'
$dlg.ShowNewFolderButton = $true
if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    Write-Output $dlg.SelectedPath
}
"#;
            let output = std::process::Command::new("powershell.exe")
                .args([
                    "-STA",
                    "-NoProfile",
                    "-NonInteractive",
                    "-WindowStyle",
                    "Hidden",
                    "-Command",
                    script,
                ])
                .creation_flags(CREATE_NO_WINDOW)
                .output()
                .map_err(|e| format!("No se pudo abrir el selector de carpetas: {e}"))?;

            if !output.status.success() {
                return Err("No se pudo abrir el selector de carpetas.".to_string());
            }
            let selected = String::from_utf8_lossy(&output.stdout).trim().to_string();
            if selected.is_empty() {
                Ok(None)
            } else {
                Ok(Some(selected))
            }
        })
        .await
        .map_err(|e| format!("Error interno al elegir carpeta: {e}"))?;
    }

    #[cfg(not(target_os = "windows"))]
    {
        Ok(None)
    }
}

#[tauri::command]
pub fn write_local_backup(
    folder_path: String,
    file_prefix: String,
    filename: String,
    content: String,
    max_retention: usize,
) -> Result<LocalBackupWriteResult, String> {
    let trimmed = folder_path.trim();
    if trimmed.is_empty() {
        return Err("Seleccioná una carpeta destino para los backups.".to_string());
    }
    write_and_prune_backup(
        Path::new(trimmed),
        file_prefix.trim(),
        filename.trim(),
        &content,
        max_retention,
    )
}

#[tauri::command]
pub fn list_local_backups(
    folder_path: String,
    file_prefix: String,
) -> Result<Vec<LocalBackupFileInfo>, String> {
    let trimmed = folder_path.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    list_matching_backups(Path::new(trimmed), file_prefix.trim())
}

#[tauri::command]
pub fn open_local_backup_folder(folder_path: String) -> Result<(), String> {
    let trimmed = folder_path.trim();
    let path = Path::new(trimmed);
    if trimmed.is_empty() || !path.is_dir() {
        return Err("La carpeta de backups no existe.".to_string());
    }
    open::that(path).map_err(|e| format!("No se pudo abrir la carpeta: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("aonikeep-backup-test-{label}-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn validates_prefix_and_filename_against_traversal() {
        let prefix = "aonikeep-personal-abcd1234";
        assert!(validate_safe_prefix(prefix).is_ok());
        assert!(validate_safe_backup_filename(
            "aonikeep-personal-abcd1234-2026-12-22_14-00-00.aonikeep",
            prefix
        )
        .is_ok());

        assert!(validate_safe_prefix("../bad").is_err());
        assert!(validate_safe_prefix("UPPER").is_err());
        assert!(validate_safe_backup_filename("../evil.aonikeep", prefix).is_err());
        assert!(validate_safe_backup_filename("a/b.aonikeep", prefix).is_err());
        assert!(validate_safe_backup_filename("aonikeep-personal-abcd1234-x.txt", prefix).is_err());
        assert!(validate_safe_backup_filename("otro-2026.aonikeep", prefix).is_err());
    }

    #[test]
    fn writes_atomically_prunes_oldest_and_preserves_unrelated_files() {
        let dir = make_temp_dir("prune");
        let prefix = "aonikeep-work-11223344";
        let unrelated = dir.join("unrelated.txt");
        fs::write(&unrelated, "keep me").unwrap();

        let other_prefix = dir.join("aonikeep-other-99887766-2026-01-01_00-00-00.aonikeep");
        fs::write(&other_prefix, "keep other container").unwrap();

        let stamps = [
            "2026-12-01_10-00-00",
            "2026-12-02_10-00-00",
            "2026-12-03_10-00-00",
            "2026-12-04_10-00-00",
            "2026-12-05_10-00-00",
        ];

        let mut last_res = None;
        for ts in stamps {
            let name = format!("{prefix}-{ts}.aonikeep");
            last_res = Some(write_and_prune_backup(&dir, prefix, &name, "{\"ok\":true}", 3).unwrap());
        }

        let res = last_res.unwrap();
        assert_eq!(res.total_kept, 3);
        assert_eq!(res.pruned_count, 1); // 4 -> pruned down to 3 on the 5th write

        let listed = list_matching_backups(&dir, prefix).unwrap();
        assert_eq!(listed.len(), 3);
        assert_eq!(listed[0].name, format!("{prefix}-2026-12-05_10-00-00.aonikeep"));
        assert_eq!(listed[1].name, format!("{prefix}-2026-12-04_10-00-00.aonikeep"));
        assert_eq!(listed[2].name, format!("{prefix}-2026-12-03_10-00-00.aonikeep"));
        assert!(unrelated.exists());
        assert!(other_prefix.exists());

        let _ = fs::remove_dir_all(&dir);
    }
}
