use futures_util::StreamExt;
use reqwest::redirect::Policy;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::io::Write;
use std::path::PathBuf;
use std::time::Duration;
use tauri::{AppHandle, Emitter};

const REPO_URL: &str = "https://github.com/jabrugger/AoniKeep";
const CURRENT_VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub checked: bool,
    pub newer: bool,
    pub current: String,
    pub latest: String,
    pub release_url: String,
    pub installer_name: String,
    pub can_auto_install: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateProgressPayload {
    downloaded: u64,
    total: u64,
}

fn parse_version_triple(raw: &str) -> Option<[u64; 3]> {
    let trimmed = raw.trim().trim_start_matches(['v', 'V']);
    if trimmed.is_empty() {
        return None;
    }
    let parts: Vec<&str> = trimmed.split('.').collect();
    if parts.is_empty() || parts.len() > 3 {
        return None;
    }
    let mut out = [0u64; 3];
    for (idx, part) in parts.iter().enumerate() {
        if part.is_empty() || !part.chars().all(|c| c.is_ascii_digit()) {
            return None;
        }
        out[idx] = part.parse::<u64>().ok()?;
    }
    Some(out)
}

fn is_version_newer(latest: &str, current: &str) -> bool {
    match (parse_version_triple(latest), parse_version_triple(current)) {
        (Some(a), Some(b)) => a > b,
        _ => false,
    }
}

fn extract_tag_from_location(location: &str) -> Option<String> {
    let marker = "/releases/tag/";
    let start = location.find(marker)? + marker.len();
    let tail = &location[start..];
    let end = tail.find(['/', '?', '#']).unwrap_or(tail.len());
    let tag = tail[..end].trim();
    if parse_version_triple(tag).is_some() {
        Some(tag.to_string())
    } else {
        None
    }
}

fn parse_sha256_for_file(manifest: &str, target_filename: &str) -> Option<String> {
    for raw_line in manifest.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let mut parts = line.splitn(2, char::is_whitespace);
        let hash = parts.next()?.trim();
        let file = parts.next()?.trim().trim_start_matches('*').trim_start_matches("./");
        if hash.len() == 64 && hash.chars().all(|c| c.is_ascii_hexdigit()) && file == target_filename {
            return Some(hash.to_ascii_lowercase());
        }
    }
    None
}

fn installer_filename_for_tag(tag: &str) -> String {
    let ver = tag.trim().trim_start_matches(['v', 'V']);
    format!("AoniKeep_{}_x64-setup.exe", ver)
}

/// Time-boxed HTTPS HEAD against `github.com/jabrugger/AoniKeep/releases/latest`,
/// reading the 302 Location header without hitting GitHub API rate limits and with zero telemetry.
#[tauri::command]
pub async fn check_for_update() -> Result<UpdateCheckResult, String> {
    let client = reqwest::Client::builder()
        .redirect(Policy::none())
        .timeout(Duration::from_secs(6))
        .user_agent(format!("AoniKeep/{}", CURRENT_VERSION))
        .build()
        .map_err(|e| format!("No se pudo inicializar el cliente HTTP: {}", e))?;

    let latest_url = format!("{}/releases/latest", REPO_URL);
    let resp = client
        .head(&latest_url)
        .send()
        .await
        .map_err(|e| format!("No se pudo consultar actualizaciones: {}", e))?;

    let location = resp
        .headers()
        .get(reqwest::header::LOCATION)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");

    let Some(tag) = extract_tag_from_location(location) else {
        return Ok(UpdateCheckResult {
            checked: false,
            newer: false,
            current: CURRENT_VERSION.to_string(),
            latest: CURRENT_VERSION.to_string(),
            release_url: format!("{}/releases", REPO_URL),
            installer_name: String::new(),
            can_auto_install: cfg!(target_os = "windows"),
        });
    };

    let newer = is_version_newer(&tag, CURRENT_VERSION);
    let installer_name = installer_filename_for_tag(&tag);
    Ok(UpdateCheckResult {
        checked: true,
        newer,
        current: CURRENT_VERSION.to_string(),
        latest: tag.clone(),
        release_url: format!("{}/releases/tag/{}", REPO_URL, tag),
        installer_name,
        can_auto_install: cfg!(target_os = "windows"),
    })
}

/// Downloads `SHA256SUMS.txt` and the Windows installer over HTTPS, verifies SHA-256,
/// emits progress events, launches the installer, and exits the current process cleanly.
#[tauri::command]
pub async fn download_and_install_update(app: AppHandle, latest_tag: String) -> Result<(), String> {
    if parse_version_triple(&latest_tag).is_none() {
        return Err("Etiqueta de versión inválida.".to_string());
    }
    if !is_version_newer(&latest_tag, CURRENT_VERSION) {
        return Err("La versión solicitada no es más nueva que la instalada.".to_string());
    }

    let installer_name = installer_filename_for_tag(&latest_tag);
    let sums_url = format!("{}/releases/download/{}/SHA256SUMS.txt", REPO_URL, latest_tag);
    let installer_url = format!(
        "{}/releases/download/{}/{}",
        REPO_URL, latest_tag, installer_name
    );

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(120))
        .user_agent(format!("AoniKeep/{}", CURRENT_VERSION))
        .build()
        .map_err(|e| format!("Error de cliente HTTP: {}", e))?;

    // 1. Fetch & parse SHA256SUMS.txt first (refuse to install unverified binaries!)
    let sums_resp = client
        .get(&sums_url)
        .send()
        .await
        .map_err(|e| format!("No se pudo descargar SHA256SUMS.txt: {}", e))?;
    if !sums_resp.status().is_success() {
        return Err(format!(
            "No se encontró SHA256SUMS.txt en el release ({}).",
            sums_resp.status()
        ));
    }
    let sums_text = sums_resp
        .text()
        .await
        .map_err(|e| format!("Error leyendo SHA256SUMS.txt: {}", e))?;
    let expected_sha = parse_sha256_for_file(&sums_text, &installer_name).ok_or_else(|| {
        format!(
            "SHA256SUMS.txt no contiene una suma válida para {}.",
            installer_name
        )
    })?;

    // 2. Stream installer to %TEMP%\AoniKeep-update\ while hashing SHA-256
    let resp = client
        .get(&installer_url)
        .send()
        .await
        .map_err(|e| format!("No se pudo descargar el instalador: {}", e))?;
    if !resp.status().is_success() {
        return Err(format!(
            "El servidor respondió {} al descargar el instalador.",
            resp.status()
        ));
    }

    let total = resp.content_length().unwrap_or(0);
    let update_dir: PathBuf = std::env::temp_dir().join("AoniKeep-update");
    std::fs::create_dir_all(&update_dir)
        .map_err(|e| format!("No se pudo crear carpeta temporal: {}", e))?;
    let dest_path = update_dir.join(&installer_name);

    let mut file = std::fs::File::create(&dest_path)
        .map_err(|e| format!("No se pudo crear archivo de descarga: {}", e))?;
    let mut hasher = Sha256::new();
    let mut downloaded: u64 = 0;
    let mut stream = resp.bytes_stream();

    while let Some(chunk_res) = stream.next().await {
        let chunk = chunk_res.map_err(|e| {
            let _ = std::fs::remove_file(&dest_path);
            format!("Error durante la descarga: {}", e)
        })?;
        file.write_all(&chunk).map_err(|e| {
            let _ = std::fs::remove_file(&dest_path);
            format!("Error escribiendo archivo: {}", e)
        })?;
        hasher.update(&chunk);
        downloaded += chunk.len() as u64;
        let _ = app.emit(
            "update-progress",
            UpdateProgressPayload { downloaded, total },
        );
    }
    drop(file);

    // 3. Verify SHA-256 before executing anything
    let actual_sha = format!("{:x}", hasher.finalize());
    if actual_sha != expected_sha {
        let _ = std::fs::remove_file(&dest_path);
        return Err("La verificación SHA-256 falló. El archivo descargado fue eliminado.".to_string());
    }

    // 4. Launch verified installer and exit cleanly
    std::process::Command::new(&dest_path)
        .spawn()
        .map_err(|e| format!("No se pudo iniciar el instalador: {}", e))?;

    app.exit(0);
    Ok(())
}
