use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use ed25519_dalek::{Signature, VerifyingKey};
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
const UPDATER_PUBLIC_KEY_B64: &str = include_str!("../updater_public_key.txt");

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
    let expected_prefix = format!("{}/releases/tag/", REPO_URL);
    if !location.starts_with(&expected_prefix) {
        return None;
    }
    let tail = &location[expected_prefix.len()..];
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

fn parse_verifying_key(pubkey_b64: &str) -> Result<VerifyingKey, String> {
    let raw = STANDARD
        .decode(pubkey_b64.trim())
        .map_err(|_| "Llave pública Ed25519 embebida inválida.".to_string())?;
    let bytes: [u8; 32] = raw
        .try_into()
        .map_err(|_| "Llave pública Ed25519 embebida con longitud inválida.".to_string())?;
    VerifyingKey::from_bytes(&bytes)
        .map_err(|_| "Llave pública Ed25519 embebida malformada.".to_string())
}

/// Verifies a strict Ed25519 signature (`SHA256SUMS.txt.sig`) over the exact raw bytes
/// of `SHA256SUMS.txt` against the embedded public key.
pub fn verify_ed25519_signature(
    manifest_bytes: &[u8],
    sig_b64: &str,
    pubkey_b64: &str,
) -> Result<(), String> {
    let verifying_key = parse_verifying_key(pubkey_b64)?;
    let sig_raw = STANDARD
        .decode(sig_b64.trim())
        .map_err(|_| "La firma SHA256SUMS.txt.sig tiene un formato Base64 inválido.".to_string())?;
    let sig_bytes: [u8; 64] = sig_raw
        .try_into()
        .map_err(|_| "La firma SHA256SUMS.txt.sig no tiene 64 bytes Ed25519.".to_string())?;
    let signature = Signature::from_bytes(&sig_bytes);
    verifying_key
        .verify_strict(manifest_bytes, &signature)
        .map_err(|_| {
            "La firma criptográfica Ed25519 de SHA256SUMS.txt no es válida. Actualización abortada."
                .to_string()
        })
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
    let sig_url = format!("{}/releases/download/{}/SHA256SUMS.txt.sig", REPO_URL, latest_tag);
    let installer_url = format!(
        "{}/releases/download/{}/{}",
        REPO_URL, latest_tag, installer_name
    );

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(120))
        .user_agent(format!("AoniKeep/{}", CURRENT_VERSION))
        .build()
        .map_err(|e| format!("Error de cliente HTTP: {}", e))?;

    // 1. Fetch SHA256SUMS.txt and its detached Ed25519 signature (refuse unverified releases!)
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
    let sums_bytes = sums_resp
        .bytes()
        .await
        .map_err(|e| format!("Error leyendo SHA256SUMS.txt: {}", e))?;

    let sig_resp = client
        .get(&sig_url)
        .send()
        .await
        .map_err(|e| format!("No se pudo descargar SHA256SUMS.txt.sig: {}", e))?;
    if !sig_resp.status().is_success() {
        return Err(format!(
            "No se encontró la firma criptográfica SHA256SUMS.txt.sig en el release ({}).",
            sig_resp.status()
        ));
    }
    let sig_text = sig_resp
        .text()
        .await
        .map_err(|e| format!("Error leyendo SHA256SUMS.txt.sig: {}", e))?;

    // 1b. Verify Ed25519 signature over the exact manifest bytes before downloading the installer
    verify_ed25519_signature(&sums_bytes, &sig_text, UPDATER_PUBLIC_KEY_B64)?;

    let sums_text = std::str::from_utf8(&sums_bytes)
        .map_err(|_| "SHA256SUMS.txt no es UTF-8 válido.".to_string())?;
    let expected_sha = parse_sha256_for_file(sums_text, &installer_name).ok_or_else(|| {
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

#[cfg(test)]
mod tests {
    use super::*;

    const TEST_MANIFEST: &[u8] =
        b"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa  AoniKeep_0.2.0_x64-setup.exe\n";
    // Cross-interop vector signed by Node.js crypto.sign('ed25519')
    const TEST_PUBKEY_B64: &str = "ufhaB972kVFfi6Y4AMgx5XecKVYHJXKq5hrFnxq7rBE=";
    const TEST_SIG_B64: &str =
        "DOt8PUQD5xL2fZtMpCyZK/lJpa+iB6V7J1WNoO/ZrUEDoZqJRZ6xvkh6Nfs2gfBaH7DvJFYnbrK9Mz7m71U4BA==";

    #[test]
    fn embedded_updater_public_key_is_valid_ed25519() {
        assert!(parse_verifying_key(UPDATER_PUBLIC_KEY_B64).is_ok());
    }

    #[test]
    fn verifies_valid_node_generated_ed25519_signature() {
        assert!(verify_ed25519_signature(TEST_MANIFEST, TEST_SIG_B64, TEST_PUBKEY_B64).is_ok());
    }

    #[test]
    fn rejects_tampered_manifest_with_valid_signature() {
        let tampered =
            b"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb  AoniKeep_0.2.0_x64-setup.exe\n";
        assert!(verify_ed25519_signature(tampered, TEST_SIG_B64, TEST_PUBKEY_B64).is_err());
    }

    #[test]
    fn rejects_wrong_public_key_or_malformed_signature() {
        // Signed with TEST_PUBKEY_B64, verified against embedded production key -> must fail
        assert!(
            verify_ed25519_signature(TEST_MANIFEST, TEST_SIG_B64, UPDATER_PUBLIC_KEY_B64).is_err()
        );
        assert!(verify_ed25519_signature(TEST_MANIFEST, "not-valid-b64!!!", TEST_PUBKEY_B64).is_err());
        assert!(verify_ed25519_signature(TEST_MANIFEST, "AAAA", TEST_PUBKEY_B64).is_err());
    }

    #[test]
    fn anti_downgrade_and_manifest_parsing() {
        assert!(is_version_newer("v0.2.0", "0.1.0"));
        assert!(!is_version_newer("v0.1.0", "0.1.0"));
        assert!(!is_version_newer("v0.0.9", "0.1.0"));
        let sha = parse_sha256_for_file(
            std::str::from_utf8(TEST_MANIFEST).unwrap(),
            "AoniKeep_0.2.0_x64-setup.exe",
        );
        assert_eq!(
            sha.as_deref(),
            Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
        );
    }

    #[test]
    fn rejects_spoofed_release_redirect_origins() {
        assert_eq!(
            extract_tag_from_location("https://github.com/jabrugger/AoniKeep/releases/tag/v0.2.0"),
            Some("v0.2.0".to_string())
        );
        assert_eq!(
            extract_tag_from_location("https://github.com/jabrugger/AoniKeep/releases/tag/v0.2.0?ref=1"),
            Some("v0.2.0".to_string())
        );
        assert_eq!(
            extract_tag_from_location("https://evil.example/releases/tag/v9.9.9"),
            None
        );
        assert_eq!(
            extract_tag_from_location("https://github.com/other/repo/releases/tag/v9.9.9"),
            None
        );
        assert_eq!(
            extract_tag_from_location("http://github.com/jabrugger/AoniKeep/releases/tag/v9.9.9"),
            None
        );
    }
}
