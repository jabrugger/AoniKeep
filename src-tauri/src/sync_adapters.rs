use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use reqwest::{Client, Method, StatusCode};
use serde::Serialize;
use std::collections::HashSet;
use std::fs;
use std::io::ErrorKind;
use std::path::Path;
use std::time::{Duration, UNIX_EPOCH};
use url::Url;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const KEYRING_SERVICE: &str = "AoniKeep";
const ALLOWED_SUBDIRS: [&str; 3] = ["nodes", "blobs", "calendar"];
const MAX_STEM_LEN: usize = 160;
const WEBDAV_TIMEOUT: Duration = Duration::from_secs(45);

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SyncRemoteFileEntry {
    pub path: String,
    pub updated_at: u64,
    pub size: Option<u64>,
    pub etag: Option<String>,
}

/// Validates a relative sync file path for reading or deleting in a local folder,
/// additionally permitting Syncthing `.sync-conflict-*.enc` files so SyncEngine
/// can preserve them under `Conflictos` and clean them up.
pub fn validate_local_read_or_delete_rel_path(rel_path: &str) -> Result<(), String> {
    if validate_sync_rel_path(rel_path).is_ok() {
        return Ok(());
    }
    if rel_path.contains('\\') || rel_path.contains('\0') || rel_path.contains("..") {
        return Err("Ruta de sincronización inválida.".to_string());
    }
    let mut parts = rel_path.split('/');
    let dir = parts.next().unwrap_or("");
    let file = parts.next().unwrap_or("");
    if parts.next().is_some() || !ALLOWED_SUBDIRS.contains(&dir) {
        return Err("Subcarpeta de sincronización no permitida.".to_string());
    }
    if file.starts_with('.') || !file.ends_with(".enc") {
        return Err("Nombre de archivo de sincronización inválido.".to_string());
    }
    let Some((base_id, suffix)) = file[..file.len() - 4].split_once(".sync-conflict-") else {
        return Err("Nombre de archivo de sincronización inválido.".to_string());
    };
    let is_safe_seg = |s: &str| {
        !s.is_empty()
            && s.len() <= MAX_STEM_LEN
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    };
    if !is_safe_seg(base_id) || !is_safe_seg(suffix) {
        return Err("Identificador de archivo de conflicto inválido.".to_string());
    }
    Ok(())
}
/// Validates a relative sync file path to strictly prevent path traversal,
/// hidden files, temp artifacts, and Syncthing conflict copies.
pub fn validate_sync_rel_path(rel_path: &str) -> Result<(), String> {
    if rel_path == "vault.meta.json" {
        return Ok(());
    }
    if rel_path.contains('\\') || rel_path.contains('\0') || rel_path.contains("..") {
        return Err("Ruta de sincronización inválida.".to_string());
    }
    let mut parts = rel_path.split('/');
    let dir = parts.next().unwrap_or("");
    let file = parts.next().unwrap_or("");
    if parts.next().is_some() || !ALLOWED_SUBDIRS.contains(&dir) {
        return Err("Subcarpeta de sincronización no permitida.".to_string());
    }
    if file.starts_with('.') || file.contains(".sync-conflict-") || !file.ends_with(".enc") {
        return Err("Nombre de archivo de sincronización inválido.".to_string());
    }
    let stem = &file[..file.len() - 4];
    if stem.is_empty() || stem.len() > MAX_STEM_LEN {
        return Err("Identificador de archivo de sincronización inválido.".to_string());
    }
    if !stem
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err("El nombre del archivo contiene caracteres no permitidos.".to_string());
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Local Folder / Syncthing Sync Backend
// ---------------------------------------------------------------------------

fn file_mtime_ms(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn local_list_in_dir(dir: &Path) -> Result<Vec<SyncRemoteFileEntry>, String> {
    if dir.as_os_str().is_empty() {
        return Err("Seleccioná una carpeta local válida para sincronizar.".to_string());
    }
    if !dir.exists() {
        return Ok(Vec::new());
    }

    let mut entries = Vec::new();

    let meta_path = dir.join("vault.meta.json");
    if meta_path.is_file() {
        if let Ok(m) = fs::metadata(&meta_path) {
            let size = m.len();
            let updated_at = file_mtime_ms(&m);
            entries.push(SyncRemoteFileEntry {
                path: "vault.meta.json".to_string(),
                updated_at,
                size: Some(size),
                etag: Some(format!("{size}:{updated_at}")),
            });
        }
    }

    for subdir in ALLOWED_SUBDIRS {
        let sub_path = dir.join(subdir);
        let read_dir = match fs::read_dir(&sub_path) {
            Ok(rd) => rd,
            Err(e) if e.kind() == ErrorKind::NotFound => continue,
            Err(e) => {
                return Err(format!(
                    "No se pudo leer la subcarpeta '{subdir}' de sincronización: {e}"
                ))
            }
        };

        for item in read_dir.flatten() {
            let file_type = match item.file_type() {
                Ok(ft) => ft,
                Err(_) => continue,
            };
            if !file_type.is_file() {
                continue;
            }
            let file_name = item.file_name();
            let Some(name_str) = file_name.to_str() else {
                continue;
            };
            if name_str.starts_with('.')
                || name_str.ends_with(".tmp")
                || name_str.ends_with(".aonikeep-tmp")
            {
                continue;
            }
            let rel_path = format!("{subdir}/{name_str}");
            if validate_local_read_or_delete_rel_path(&rel_path).is_err() {
                continue;
            }
            let Ok(m) = item.metadata() else {
                continue;
            };
            let size = m.len();
            let updated_at = file_mtime_ms(&m);
            entries.push(SyncRemoteFileEntry {
                path: rel_path,
                updated_at,
                size: Some(size),
                etag: Some(format!("{size}:{updated_at}")),
            });
        }
    }

    entries.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(entries)
}

pub fn local_get_text_in_dir(dir: &Path, rel_path: &str) -> Result<Option<String>, String> {
    if dir.as_os_str().is_empty() {
        return Err("Seleccioná una carpeta local válida para sincronizar.".to_string());
    }
    validate_local_read_or_delete_rel_path(rel_path)?;
    let full = dir.join(rel_path);
    match fs::read_to_string(&full) {
        Ok(content) => Ok(Some(content)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("No se pudo leer '{rel_path}': {e}")),
    }
}

pub fn local_put_text_in_dir(dir: &Path, rel_path: &str, content: &str) -> Result<(), String> {
    if dir.as_os_str().is_empty() {
        return Err("Seleccioná una carpeta local válida para sincronizar.".to_string());
    }
    validate_sync_rel_path(rel_path)?;
    let full = dir.join(rel_path);
    let parent = full
        .parent()
        .ok_or_else(|| "Ruta destino inválida.".to_string())?;
    fs::create_dir_all(parent)
        .map_err(|e| format!("No se pudo crear la carpeta de sincronización: {e}"))?;

    let file_name = full
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| "Nombre de archivo destino inválido.".to_string())?;
    let tmp_path = parent.join(format!("{file_name}.aonikeep-tmp"));

    fs::write(&tmp_path, content.as_bytes())
        .map_err(|e| format!("No se pudo escribir archivo temporal de sync: {e}"))?;

    if let Err(rename_err) = fs::rename(&tmp_path, &full) {
        if full.exists() {
            let _ = fs::remove_file(&full);
            fs::rename(&tmp_path, &full).map_err(|e| {
                let _ = fs::remove_file(&tmp_path);
                format!("No se pudo finalizar '{rel_path}': {e}")
            })?;
        } else {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!("No se pudo finalizar '{rel_path}': {rename_err}"));
        }
    }
    Ok(())
}

pub fn local_delete_in_dir(dir: &Path, rel_path: &str) -> Result<(), String> {
    if dir.as_os_str().is_empty() {
        return Err("Seleccioná una carpeta local válida para sincronizar.".to_string());
    }
    validate_local_read_or_delete_rel_path(rel_path)?;
    let full = dir.join(rel_path);
    match fs::remove_file(&full) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("No se pudo eliminar '{rel_path}': {e}")),
    }
}

#[tauri::command]
pub async fn pick_sync_folder() -> Result<Option<String>, String> {
    #[cfg(target_os = "windows")]
    {
        return tauri::async_runtime::spawn_blocking(|| {
            let script = r#"
Add-Type -AssemblyName System.Windows.Forms
$dlg = New-Object System.Windows.Forms.FolderBrowserDialog
$dlg.Description = 'Elegi la carpeta de sincronizacion (Syncthing / carpeta local) de AoniKeep'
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
pub fn local_sync_list(folder_path: String) -> Result<Vec<SyncRemoteFileEntry>, String> {
    local_list_in_dir(Path::new(folder_path.trim()))
}

#[tauri::command]
pub fn local_sync_get_text(folder_path: String, rel_path: String) -> Result<Option<String>, String> {
    local_get_text_in_dir(Path::new(folder_path.trim()), rel_path.trim())
}

#[tauri::command]
pub fn local_sync_put_text(
    folder_path: String,
    rel_path: String,
    content: String,
) -> Result<(), String> {
    local_put_text_in_dir(Path::new(folder_path.trim()), rel_path.trim(), &content)
}

#[tauri::command]
pub fn local_sync_delete(folder_path: String, rel_path: String) -> Result<(), String> {
    local_delete_in_dir(Path::new(folder_path.trim()), rel_path.trim())
}

// ---------------------------------------------------------------------------
// WebDAV / Nextcloud OS Keyring Credentials
// ---------------------------------------------------------------------------

fn webdav_keyring_account(container_id: &str) -> String {
    let clean: String = container_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    format!("webdav-pass-{}", if clean.is_empty() { "default" } else { &clean })
}

fn store_webdav_password(container_id: &str, password: &str) -> Result<(), String> {
    let entry = keyring::Entry::new(KEYRING_SERVICE, &webdav_keyring_account(container_id))
        .map_err(|e| format!("No se pudo abrir el Administrador de credenciales: {e}"))?;
    entry
        .set_password(password)
        .map_err(|e| format!("No se pudo guardar la contraseña WebDAV en el sistema: {e}"))
}

fn load_webdav_password(container_id: &str) -> Result<Option<String>, String> {
    let entry = keyring::Entry::new(KEYRING_SERVICE, &webdav_keyring_account(container_id))
        .map_err(|e| format!("No se pudo abrir el Administrador de credenciales: {e}"))?;
    match entry.get_password() {
        Ok(pass) if !pass.is_empty() => Ok(Some(pass)),
        Ok(_) => Ok(None),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(format!("Error leyendo el Administrador de credenciales: {e}")),
    }
}

fn delete_webdav_password(container_id: &str) -> Result<(), String> {
    let entry = keyring::Entry::new(KEYRING_SERVICE, &webdav_keyring_account(container_id))
        .map_err(|e| format!("No se pudo abrir el Administrador de credenciales: {e}"))?;
    match entry.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(format!("No se pudo eliminar la contraseña WebDAV del sistema: {e}")),
    }
}

#[tauri::command]
pub fn webdav_save_credentials(container_id: String, password: String) -> Result<(), String> {
    if password.is_empty() {
        return Err("La contraseña WebDAV no puede estar vacía.".to_string());
    }
    store_webdav_password(&container_id, &password)
}

#[tauri::command]
pub fn webdav_has_credentials(container_id: String) -> Result<bool, String> {
    Ok(load_webdav_password(&container_id)?.is_some())
}

#[tauri::command]
pub fn webdav_clear_credentials(container_id: String) -> Result<(), String> {
    delete_webdav_password(&container_id)
}

#[tauri::command]
pub fn webdav_move_credentials(
    from_container_id: String,
    to_container_id: String,
) -> Result<bool, String> {
    let Some(password) = load_webdav_password(&from_container_id)? else {
        return Ok(false);
    };
    store_webdav_password(&to_container_id, &password)?;
    let _ = delete_webdav_password(&from_container_id);
    Ok(true)
}

// ---------------------------------------------------------------------------
// WebDAV / Nextcloud URL, Auth, XML Parser & HTTP Operations
// ---------------------------------------------------------------------------

pub fn normalize_webdav_url(
    base_url: &str,
    base_path: &str,
    rel_path: Option<&str>,
) -> Result<Url, String> {
    let trimmed = base_url.trim();
    let mut url = Url::parse(trimmed).map_err(|_| "URL de servidor WebDAV inválida.".to_string())?;
    let scheme = url.scheme();
    if scheme != "https" && scheme != "http" {
        return Err("La URL WebDAV debe comenzar con https:// o http://.".to_string());
    }

    let mut clean_segments: Vec<String> = url
        .path_segments()
        .map(|segs| {
            segs.filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .collect()
        })
        .unwrap_or_default();

    for seg in base_path.replace('\\', "/").split('/') {
        let s = seg.trim();
        if s.is_empty() {
            continue;
        }
        if s == "." || s == ".." {
            return Err("La subcarpeta WebDAV no puede contener '.' ni '..'.".to_string());
        }
        clean_segments.push(s.to_string());
    }

    if let Some(rel) = rel_path {
        validate_sync_rel_path(rel)?;
        for seg in rel.split('/') {
            clean_segments.push(seg.to_string());
        }
    }

    url.set_query(None);
    url.set_fragment(None);
    {
        let mut path_mut = url
            .path_segments_mut()
            .map_err(|_| "La URL WebDAV no admite rutas de carpeta.".to_string())?;
        path_mut.clear();
        for seg in clean_segments {
            path_mut.push(&seg);
        }
    }
    Ok(url)
}

fn ensure_trailing_slash(mut url: Url) -> Url {
    if !url.path().ends_with('/') {
        let next = format!("{}/", url.path());
        url.set_path(&next);
    }
    url
}

fn basic_auth_header(username: &str, password: &str) -> String {
    let encoded = STANDARD.encode(format!("{username}:{password}").as_bytes());
    format!("Basic {encoded}")
}

fn resolve_password(
    container_id: &str,
    password_override: Option<String>,
) -> Result<String, String> {
    if let Some(p) = password_override {
        if !p.is_empty() {
            return Ok(p);
        }
    }
    load_webdav_password(container_id)?.ok_or_else(|| {
        "La sesión WebDAV venció o no hay contraseña guardada. Reconectá el servidor WebDAV."
            .to_string()
    })
}

fn build_webdav_client() -> Result<Client, String> {
    Client::builder()
        .timeout(WEBDAV_TIMEOUT)
        .build()
        .map_err(|e| format!("No se pudo inicializar el cliente WebDAV: {e}"))
}

fn map_webdav_status_error(status: StatusCode, op: &str) -> String {
    if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
        return format!(
            "Autenticación WebDAV rechazada ({}). Verificá usuario/contraseña de aplicación.",
            status.as_u16()
        );
    }
    format!("Error WebDAV durante {op} (HTTP {}).", status.as_u16())
}

fn find_tag_value(block: &str, tag_local: &str) -> Option<String> {
    let lower = block.to_ascii_lowercase();
    let needle = tag_local.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let mut pos = 0;

    while pos < bytes.len() {
        let Some(lt_rel) = lower[pos..].find('<') else {
            break;
        };
        let lt = pos + lt_rel;
        if bytes.get(lt + 1) == Some(&b'/') {
            pos = lt + 1;
            continue;
        }
        let Some(gt_rel) = lower[lt + 1..].find('>') else {
            break;
        };
        let gt = lt + 1 + gt_rel;
        let open_inner = lower[lt + 1..gt].trim();
        let self_closing = open_inner.ends_with('/');
        let tag_header = open_inner.trim_end_matches('/').trim();
        let tag_name = tag_header.split_whitespace().next().unwrap_or("");
        let local = tag_name.rsplit(':').next().unwrap_or(tag_name);

        if local == needle {
            if self_closing {
                return Some(String::new());
            }
            let content_start = gt + 1;
            // Find matching closing tag with same full or local name
            let mut search = content_start;
            while search < lower.len() {
                let Some(close_lt_rel) = lower[search..].find("</") else {
                    break;
                };
                let close_lt = search + close_lt_rel;
                let Some(close_gt_rel) = lower[close_lt + 2..].find('>') else {
                    break;
                };
                let close_gt = close_lt + 2 + close_gt_rel;
                let close_name = lower[close_lt + 2..close_gt].trim();
                let close_local = close_name.rsplit(':').next().unwrap_or(close_name);
                if close_local == needle {
                    return Some(block[content_start..close_lt].trim().to_string());
                }
                search = close_gt + 1;
            }
            return None;
        }
        pos = gt + 1;
    }
    None
}

fn split_response_blocks(xml: &str) -> Vec<&str> {
    let lower = xml.to_ascii_lowercase();
    let mut blocks = Vec::new();
    let mut pos = 0;

    while pos < lower.len() {
        let Some(lt_rel) = lower[pos..].find('<') else {
            break;
        };
        let lt = pos + lt_rel;
        if lower.as_bytes().get(lt + 1) == Some(&b'/') {
            pos = lt + 1;
            continue;
        }
        let Some(gt_rel) = lower[lt + 1..].find('>') else {
            break;
        };
        let gt = lt + 1 + gt_rel;
        let open_inner = lower[lt + 1..gt].trim();
        let tag_name = open_inner.split_whitespace().next().unwrap_or("");
        let local = tag_name.rsplit(':').next().unwrap_or(tag_name);

        if local == "response" {
            let content_start = gt + 1;
            let mut search = content_start;
            let mut found_end = None;
            while search < lower.len() {
                let Some(close_lt_rel) = lower[search..].find("</") else {
                    break;
                };
                let close_lt = search + close_lt_rel;
                let Some(close_gt_rel) = lower[close_lt + 2..].find('>') else {
                    break;
                };
                let close_gt = close_lt + 2 + close_gt_rel;
                let close_name = lower[close_lt + 2..close_gt].trim();
                let close_local = close_name.rsplit(':').next().unwrap_or(close_name);
                if close_local == "response" {
                    blocks.push(&xml[content_start..close_lt]);
                    found_end = Some(close_gt + 1);
                    break;
                }
                search = close_gt + 1;
            }
            pos = found_end.unwrap_or(gt + 1);
            continue;
        }
        pos = gt + 1;
    }

    blocks
}

fn percent_decode_segment(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h1), Some(h2)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((h1 << 4) | h2);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn xml_unescape_basic(s: &str) -> String {
    s.replace("&amp;", "&")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
}

pub fn parse_webdav_propfind_xml(xml: &str, dir_prefix: &str) -> Vec<SyncRemoteFileEntry> {
    let mut out = Vec::new();
    for block in split_response_blocks(xml) {
        if let Some(rt) = find_tag_value(block, "resourcetype") {
            if rt.to_ascii_lowercase().contains("collection") {
                continue;
            }
        }
        let Some(raw_href) = find_tag_value(block, "href") else {
            continue;
        };
        let href = xml_unescape_basic(raw_href.trim());
        let href_path = Url::parse(&href)
            .map(|u| u.path().to_string())
            .unwrap_or_else(|_| href.split('?').next().unwrap_or(&href).to_string());
        if href_path.ends_with('/') {
            continue;
        }
        let Some(last_raw) = href_path.rsplit('/').find(|s| !s.is_empty()) else {
            continue;
        };
        let file_name = percent_decode_segment(last_raw);
        let rel_path = if dir_prefix.is_empty() {
            file_name
        } else {
            format!("{dir_prefix}/{file_name}")
        };
        if validate_sync_rel_path(&rel_path).is_err() {
            continue;
        }

        let etag = find_tag_value(block, "getetag")
            .map(|v| xml_unescape_basic(&v))
            .map(|v| {
                v.trim()
                    .trim_start_matches("W/")
                    .trim_matches('"')
                    .to_string()
            })
            .filter(|v| !v.is_empty());

        let size = find_tag_value(block, "getcontentlength")
            .and_then(|v| v.trim().parse::<u64>().ok());

        out.push(SyncRemoteFileEntry {
            path: rel_path,
            updated_at: 0,
            size,
            etag,
        });
    }
    out
}

async fn webdav_mkcol_if_needed(
    client: &Client,
    auth: &str,
    base_url: &str,
    base_path: &str,
    subdir: Option<&str>,
) -> Result<(), String> {
    let mut cumulative: Vec<String> = Vec::new();
    for seg in base_path.replace('\\', "/").split('/') {
        let s = seg.trim();
        if !s.is_empty() {
            if s == "." || s == ".." {
                return Err("La subcarpeta WebDAV no puede contener '.' ni '..'.".to_string());
            }
            cumulative.push(s.to_string());
        }
    }
    if let Some(sub) = subdir {
        if !ALLOWED_SUBDIRS.contains(&sub) {
            return Err("Subcarpeta de sincronización no permitida.".to_string());
        }
        cumulative.push(sub.to_string());
    }

    let mkcol = Method::from_bytes(b"MKCOL").map_err(|_| "Método HTTP inválido.".to_string())?;
    let mut partial = String::new();
    for seg in cumulative {
        if !partial.is_empty() {
            partial.push('/');
        }
        partial.push_str(&seg);
        let dir_url = ensure_trailing_slash(normalize_webdav_url(base_url, &partial, None)?);
        let resp = client
            .request(mkcol.clone(), dir_url)
            .header("Authorization", auth)
            .send()
            .await
            .map_err(|e| format!("Error de red creando carpeta WebDAV: {e}"))?;
        let st = resp.status();
        // 201 Created, 405 Method Not Allowed (already exists on Nextcloud/Apache), 301/409 handled gracefully
        if st.is_success() || st == StatusCode::METHOD_NOT_ALLOWED || st == StatusCode::MOVED_PERMANENTLY {
            continue;
        }
        if st == StatusCode::UNAUTHORIZED || st == StatusCode::FORBIDDEN {
            return Err(map_webdav_status_error(st, "MKCOL"));
        }
    }
    Ok(())
}

async fn webdav_propfind_dir(
    client: &Client,
    auth: &str,
    base_url: &str,
    base_path: &str,
    subdir: Option<&str>,
) -> Result<Vec<SyncRemoteFileEntry>, String> {
    let combined = match subdir {
        Some(sub) if !base_path.trim().is_empty() => format!("{}/{sub}", base_path.trim_matches('/')),
        Some(sub) => sub.to_string(),
        None => base_path.to_string(),
    };
    let url = ensure_trailing_slash(normalize_webdav_url(base_url, &combined, None)?);
    let propfind =
        Method::from_bytes(b"PROPFIND").map_err(|_| "Método HTTP inválido.".to_string())?;
    let body = r#"<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getetag/><d:getcontentlength/><d:getlastmodified/></d:prop></d:propfind>"#;

    let resp = client
        .request(propfind, url)
        .header("Authorization", auth)
        .header("Depth", "1")
        .header("Content-Type", "application/xml; charset=utf-8")
        .body(body)
        .send()
        .await
        .map_err(|e| format!("Error de red consultando servidor WebDAV: {e}"))?;

    if resp.status() == StatusCode::NOT_FOUND {
        return Ok(Vec::new());
    }
    if !resp.status().is_success() && resp.status() != StatusCode::MULTI_STATUS {
        return Err(map_webdav_status_error(resp.status(), "PROPFIND"));
    }
    let xml = resp
        .text()
        .await
        .map_err(|e| format!("No se pudo leer la respuesta WebDAV: {e}"))?;
    Ok(parse_webdav_propfind_xml(&xml, subdir.unwrap_or("")))
}

#[tauri::command]
pub async fn webdav_test_connection(
    base_url: String,
    base_path: String,
    username: String,
    container_id: String,
    password_override: Option<String>,
) -> Result<bool, String> {
    let _ = base_path;
    let password = resolve_password(&container_id, password_override)?;
    let url = ensure_trailing_slash(normalize_webdav_url(&base_url, "", None)?);
    let client = build_webdav_client()?;
    let auth = basic_auth_header(username.trim(), &password);
    let propfind =
        Method::from_bytes(b"PROPFIND").map_err(|_| "Método HTTP inválido.".to_string())?;

    let resp = client
        .request(propfind, url)
        .header("Authorization", auth)
        .header("Depth", "0")
        .header("Content-Type", "application/xml; charset=utf-8")
        .body(r#"<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>"#)
        .send()
        .await
        .map_err(|e| format!("No se pudo conectar al servidor WebDAV: {e}"))?;

    if resp.status().is_success() || resp.status() == StatusCode::MULTI_STATUS {
        Ok(true)
    } else {
        Err(map_webdav_status_error(resp.status(), "verificación"))
    }
}

#[tauri::command]
pub async fn webdav_list(
    base_url: String,
    base_path: String,
    username: String,
    container_id: String,
    password_override: Option<String>,
) -> Result<Vec<SyncRemoteFileEntry>, String> {
    let password = resolve_password(&container_id, password_override)?;
    let client = build_webdav_client()?;
    let auth = basic_auth_header(username.trim(), &password);

    let mut seen = HashSet::new();
    let mut results = Vec::new();

    for entry in webdav_propfind_dir(&client, &auth, &base_url, &base_path, None).await? {
        if seen.insert(entry.path.clone()) {
            results.push(entry);
        }
    }
    for sub in ALLOWED_SUBDIRS {
        for entry in webdav_propfind_dir(&client, &auth, &base_url, &base_path, Some(sub)).await? {
            if seen.insert(entry.path.clone()) {
                results.push(entry);
            }
        }
    }
    results.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(results)
}

#[tauri::command]
pub async fn webdav_get_text(
    base_url: String,
    base_path: String,
    username: String,
    container_id: String,
    password_override: Option<String>,
    rel_path: String,
) -> Result<Option<String>, String> {
    let password = resolve_password(&container_id, password_override)?;
    let url = normalize_webdav_url(&base_url, &base_path, Some(rel_path.trim()))?;
    let client = build_webdav_client()?;
    let auth = basic_auth_header(username.trim(), &password);

    let resp = client
        .get(url)
        .header("Authorization", auth)
        .send()
        .await
        .map_err(|e| format!("Error de red descargando '{rel_path}': {e}"))?;

    if resp.status() == StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !resp.status().is_success() {
        return Err(map_webdav_status_error(resp.status(), "GET"));
    }
    let text = resp
        .text()
        .await
        .map_err(|e| format!("Error leyendo '{rel_path}' desde WebDAV: {e}"))?;
    Ok(Some(text))
}

#[tauri::command]
pub async fn webdav_put_text(
    base_url: String,
    base_path: String,
    username: String,
    container_id: String,
    password_override: Option<String>,
    rel_path: String,
    content: String,
) -> Result<(), String> {
    let password = resolve_password(&container_id, password_override)?;
    let trimmed_rel = rel_path.trim();
    let url = normalize_webdav_url(&base_url, &base_path, Some(trimmed_rel))?;
    let client = build_webdav_client()?;
    let auth = basic_auth_header(username.trim(), &password);

    let resp = client
        .put(url.clone())
        .header("Authorization", &auth)
        .header("Content-Type", "application/json; charset=utf-8")
        .body(content.clone())
        .send()
        .await
        .map_err(|e| format!("Error de red subiendo '{trimmed_rel}': {e}"))?;

    if resp.status().is_success() {
        return Ok(());
    }

    if resp.status() == StatusCode::NOT_FOUND || resp.status() == StatusCode::CONFLICT {
        let subdir = trimmed_rel.split_once('/').map(|(d, _)| d);
        webdav_mkcol_if_needed(&client, &auth, &base_url, &base_path, subdir).await?;
        let retry = client
            .put(url)
            .header("Authorization", &auth)
            .header("Content-Type", "application/json; charset=utf-8")
            .body(content)
            .send()
            .await
            .map_err(|e| format!("Error de red reintentando subida de '{trimmed_rel}': {e}"))?;
        if retry.status().is_success() {
            return Ok(());
        }
        return Err(map_webdav_status_error(retry.status(), "PUT"));
    }

    Err(map_webdav_status_error(resp.status(), "PUT"))
}

#[tauri::command]
pub async fn webdav_delete(
    base_url: String,
    base_path: String,
    username: String,
    container_id: String,
    password_override: Option<String>,
    rel_path: String,
) -> Result<(), String> {
    let password = resolve_password(&container_id, password_override)?;
    let url = normalize_webdav_url(&base_url, &base_path, Some(rel_path.trim()))?;
    let client = build_webdav_client()?;
    let auth = basic_auth_header(username.trim(), &password);

    let resp = client
        .delete(url)
        .header("Authorization", auth)
        .send()
        .await
        .map_err(|e| format!("Error de red eliminando '{rel_path}': {e}"))?;

    if resp.status() == StatusCode::NOT_FOUND || resp.status().is_success() {
        return Ok(());
    }
    Err(map_webdav_status_error(resp.status(), "DELETE"))
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn unique_temp_dir(label: &str) -> std::path::PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("aonikeep-sync-{label}-{nanos}"))
    }

    #[test]
    fn validates_sync_paths_strictly() {
        assert!(validate_sync_rel_path("vault.meta.json").is_ok());
        assert!(validate_sync_rel_path("nodes/abc-123_X.enc").is_ok());
        assert!(validate_sync_rel_path("blobs/att_01.enc").is_ok());
        assert!(validate_sync_rel_path("calendar/ev-99.enc").is_ok());

        assert!(validate_sync_rel_path("../vault.meta.json").is_err());
        assert!(validate_sync_rel_path("nodes/../secret.enc").is_err());
        assert!(validate_sync_rel_path("nodes\\abc.enc").is_err());
        assert!(validate_sync_rel_path("other/abc.enc").is_err());
        assert!(validate_sync_rel_path("nodes/abc.json").is_err());
        assert!(validate_sync_rel_path("nodes/.hidden.enc").is_err());
        assert!(validate_sync_rel_path("nodes/note.sync-conflict-20260410-120000-ABCD.enc").is_err());
        assert!(validate_sync_rel_path("nodes/has space.enc").is_err());
        assert!(validate_sync_rel_path("nodes/a/b.enc").is_err());
    }

    #[test]
    fn local_folder_round_trip_and_filters_noise() {
        let dir = unique_temp_dir("roundtrip");
        let _ = fs::remove_dir_all(&dir);

        assert!(local_list_in_dir(&dir).unwrap().is_empty());

        local_put_text_in_dir(&dir, "vault.meta.json", "{\"v\":1}").unwrap();
        local_put_text_in_dir(&dir, "nodes/n1.enc", "cipher-1").unwrap();
        local_put_text_in_dir(&dir, "blobs/b1.enc", "blob-1").unwrap();
        local_put_text_in_dir(&dir, "calendar/c1.enc", "cal-1").unwrap();

        // Noise files that temp writes leave around, plus valid Syncthing conflict copy
        let sc_rel = "nodes/n1.sync-conflict-20260410-120000-XXXX.enc";
        fs::write(dir.join(sc_rel), "conflict-cipher").unwrap();
        fs::write(dir.join("nodes/n1.enc.aonikeep-tmp"), "noise").unwrap();
        fs::write(dir.join("nodes/.syncthing.n1.enc.tmp"), "noise").unwrap();

        let listed = local_list_in_dir(&dir).unwrap();
        let paths: Vec<&str> = listed.iter().map(|e| e.path.as_str()).collect();
        assert_eq!(
            paths,
            vec!["blobs/b1.enc", "calendar/c1.enc", "nodes/n1.enc", sc_rel, "vault.meta.json"]
        );
        // Writing .sync-conflict-* must remain forbidden, while reading/deleting is allowed
        assert!(local_put_text_in_dir(&dir, sc_rel, "x").is_err());
        assert_eq!(
            local_get_text_in_dir(&dir, sc_rel).unwrap().as_deref(),
            Some("conflict-cipher")
        );
        local_delete_in_dir(&dir, sc_rel).unwrap();
        assert_eq!(local_get_text_in_dir(&dir, sc_rel).unwrap(), None);

        assert_eq!(
            local_get_text_in_dir(&dir, "nodes/n1.enc").unwrap().as_deref(),
            Some("cipher-1")
        );
        assert_eq!(local_get_text_in_dir(&dir, "nodes/missing.enc").unwrap(), None);

        let before_etag = listed.iter().find(|e| e.path == "nodes/n1.enc").unwrap().etag.clone();
        local_put_text_in_dir(&dir, "nodes/n1.enc", "cipher-1-updated-longer").unwrap();
        let listed_after = local_list_in_dir(&dir).unwrap();
        let after_etag = listed_after
            .iter()
            .find(|e| e.path == "nodes/n1.enc")
            .unwrap()
            .etag
            .clone();
        assert_ne!(before_etag, after_etag);

        local_delete_in_dir(&dir, "nodes/n1.enc").unwrap();
        local_delete_in_dir(&dir, "nodes/n1.enc").unwrap(); // idempotent
        assert_eq!(local_get_text_in_dir(&dir, "nodes/n1.enc").unwrap(), None);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn parses_nextcloud_and_apache_propfind_xml() {
        let nextcloud_xml = r#"<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
  <d:response>
    <d:href>/remote.php/dav/files/ana/AoniKeep%20-%20Personal/nodes/</d:href>
    <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat>
  </d:response>
  <d:response>
    <d:href>/remote.php/dav/files/ana/AoniKeep%20-%20Personal/nodes/note-1.enc</d:href>
    <d:propstat><d:prop>
      <d:resourcetype/>
      <d:getetag>"abc123etag"</d:getetag>
      <d:getcontentlength>512</d:getcontentlength>
    </d:prop></d:propstat>
  </d:response>
  <d:response>
    <d:href>/remote.php/dav/files/ana/AoniKeep%20-%20Personal/nodes/bad.sync-conflict-1.enc</d:href>
    <d:propstat><d:prop><d:resourcetype/><d:getetag>W/"xyz"</d:getetag></d:prop></d:propstat>
  </d:response>
</d:multistatus>"#;

        let entries = parse_webdav_propfind_xml(nextcloud_xml, "nodes");
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].path, "nodes/note-1.enc");
        assert_eq!(entries[0].etag.as_deref(), Some("abc123etag"));
        assert_eq!(entries[0].size, Some(512));

        let apache_xml = r#"<D:multistatus xmlns:D="DAV:">
  <D:response>
    <D:href>/dav/vault.meta.json</D:href>
    <D:propstat><D:prop>
      <D:resourcetype></D:resourcetype>
      <D:getetag>W/"meta-etag"</D:getetag>
      <D:getcontentlength>256</D:getcontentlength>
    </D:prop></D:propstat>
  </D:response>
</D:multistatus>"#;
        let root_entries = parse_webdav_propfind_xml(apache_xml, "");
        assert_eq!(root_entries.len(), 1);
        assert_eq!(root_entries[0].path, "vault.meta.json");
        assert_eq!(root_entries[0].etag.as_deref(), Some("meta-etag"));
    }

    #[test]
    fn normalizes_and_validates_webdav_urls() {
        let u = normalize_webdav_url(
            "https://cloud.example.com/remote.php/dav/files/ana",
            "AoniKeep - Personal",
            Some("nodes/abc.enc"),
        )
        .unwrap();
        assert_eq!(
            u.as_str(),
            "https://cloud.example.com/remote.php/dav/files/ana/AoniKeep%20-%20Personal/nodes/abc.enc"
        );

        assert!(normalize_webdav_url("file:///etc/passwd", "", None).is_err());
        assert!(normalize_webdav_url("https://cloud.example.com/dav", "../escape", None).is_err());
        assert!(
            normalize_webdav_url("https://cloud.example.com/dav", "ok", Some("nodes/../x.enc"))
                .is_err()
        );
    }
}
