use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::time::{Duration, Instant};
use url::Url;

const GOOGLE_AUTH_ENDPOINT: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_ENDPOINT: &str = "https://oauth2.googleapis.com/token";
const GOOGLE_REVOKE_ENDPOINT: &str = "https://oauth2.googleapis.com/revoke";
const CALLBACK_PATH: &str = "/oauth/callback";
const KEYRING_SERVICE: &str = "AoniKeep";
const OAUTH_TIMEOUT: Duration = Duration::from_secs(180);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OAuthTokenResponse {
    pub access_token: String,
    pub expires_in: u64,
    pub has_refresh_token: bool,
}

#[derive(Debug, Deserialize)]
struct GoogleTokenPayload {
    access_token: Option<String>,
    expires_in: Option<u64>,
    refresh_token: Option<String>,
    error: Option<String>,
    error_description: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum CallbackParseResult {
    Ignore,
    Code(String),
    Error(String),
}

pub fn generate_random_base64url(num_bytes: usize) -> Result<String, String> {
    let mut buf = vec![0u8; num_bytes];
    getrandom::getrandom(&mut buf)
        .map_err(|e| format!("No se pudo generar entropía criptográfica: {e}"))?;
    Ok(URL_SAFE_NO_PAD.encode(buf))
}

/// Computes RFC 7636 S256 PKCE code_challenge = BASE64URL(SHA256(ASCII(code_verifier))).
pub fn compute_pkce_challenge(code_verifier: &str) -> String {
    let digest = Sha256::digest(code_verifier.as_bytes());
    URL_SAFE_NO_PAD.encode(digest)
}

pub fn generate_pkce_pair() -> Result<(String, String), String> {
    // 32 random bytes -> 43 base64url chars (RFC 7636 requires 43..=128 chars).
    let verifier = generate_random_base64url(32)?;
    let challenge = compute_pkce_challenge(&verifier);
    Ok((verifier, challenge))
}

pub fn constant_time_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != bb.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn build_authorize_url(
    client_id: &str,
    redirect_uri: &str,
    scope: &str,
    state: &str,
    code_challenge: &str,
) -> Result<String, String> {
    let mut url = Url::parse(GOOGLE_AUTH_ENDPOINT)
        .map_err(|e| format!("URL de autorización inválida: {e}"))?;
    url.query_pairs_mut()
        .append_pair("client_id", client_id)
        .append_pair("redirect_uri", redirect_uri)
        .append_pair("response_type", "code")
        .append_pair("scope", scope)
        .append_pair("code_challenge", code_challenge)
        .append_pair("code_challenge_method", "S256")
        .append_pair("state", state)
        .append_pair("access_type", "offline")
        .append_pair("prompt", "select_account consent");
    Ok(url.to_string())
}

pub fn parse_oauth_callback_request(
    request_line: &str,
    expected_state: &str,
) -> CallbackParseResult {
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let target = parts.next().unwrap_or("");
    if method != "GET" || !target.starts_with(CALLBACK_PATH) {
        return CallbackParseResult::Ignore;
    }

    let full = format!("http://127.0.0.1{target}");
    let parsed = match Url::parse(&full) {
        Ok(u) => u,
        Err(_) => {
            return CallbackParseResult::Error(
                "Respuesta de autorización malformada.".to_string(),
            );
        }
    };

    if parsed.path() != CALLBACK_PATH {
        return CallbackParseResult::Ignore;
    }

    let mut code: Option<String> = None;
    let mut state: Option<String> = None;
    let mut error: Option<String> = None;

    for (k, v) in parsed.query_pairs() {
        match k.as_ref() {
            "code" => code = Some(v.into_owned()),
            "state" => state = Some(v.into_owned()),
            "error" => error = Some(v.into_owned()),
            _ => {}
        }
    }

    if let Some(err) = error {
        if err == "access_denied" {
            return CallbackParseResult::Error("Autorización cancelada por el usuario.".to_string());
        }
        return CallbackParseResult::Error(format!("Google rechazó la autorización ({err})."));
    }

    match state {
        Some(ref s) if constant_time_eq(s, expected_state) => {}
        _ => {
            return CallbackParseResult::Error(
                "Validación de seguridad (state) inválida. Reintentá la conexión.".to_string(),
            );
        }
    }

    match code {
        Some(c) if !c.is_empty() => CallbackParseResult::Code(c),
        _ => CallbackParseResult::Error(
            "Google no devolvió el código de autorización.".to_string(),
        ),
    }
}

fn keyring_account(container_id: &str) -> String {
    let clean: String = container_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    format!("gdrive-refresh-{}", if clean.is_empty() { "default" } else { &clean })
}

fn store_refresh_token(container_id: &str, refresh_token: &str) -> Result<(), String> {
    let entry = keyring::Entry::new(KEYRING_SERVICE, &keyring_account(container_id))
        .map_err(|e| format!("No se pudo abrir el Administrador de credenciales: {e}"))?;
    entry
        .set_password(refresh_token)
        .map_err(|e| format!("No se pudo guardar el refresh token en el sistema: {e}"))
}

fn load_refresh_token(container_id: &str) -> Result<Option<String>, String> {
    let entry = keyring::Entry::new(KEYRING_SERVICE, &keyring_account(container_id))
        .map_err(|e| format!("No se pudo abrir el Administrador de credenciales: {e}"))?;
    match entry.get_password() {
        Ok(token) if !token.is_empty() => Ok(Some(token)),
        Ok(_) => Ok(None),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(format!("Error leyendo el Administrador de credenciales: {e}")),
    }
}

fn delete_refresh_token(container_id: &str) -> Result<(), String> {
    let entry = keyring::Entry::new(KEYRING_SERVICE, &keyring_account(container_id))
        .map_err(|e| format!("No se pudo abrir el Administrador de credenciales: {e}"))?;
    match entry.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(format!("No se pudo eliminar el token del sistema: {e}")),
    }
}

fn write_http_response(stream: &mut TcpStream, status: &str, body_html: &str) {
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n{body_html}",
        body_html.len()
    );
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();
}

fn success_html() -> &'static str {
    "<!doctype html><html lang=\"es\"><head><meta charset=\"utf-8\"><title>AoniKeep — Conectado</title><style>body{font-family:system-ui,-apple-system,sans-serif;background:#0f172a;color:#e2e8f0;display:grid;place-items:center;min-height:100vh;margin:0;padding:24px}.card{max-width:420px;background:#1e293b;border:1px solid #334155;border-radius:16px;padding:28px;text-align:center;box-shadow:0 16px 40px rgba(0,0,0,.35)}h1{margin:0 0 10px;font-size:1.35rem;color:#4ade80}p{margin:0;line-height:1.5;color:#cbd5e1}</style></head><body><div class=\"card\"><h1>✓ Google Drive conectado</h1><p>Tu cuenta quedó vinculada con AoniKeep. <strong>Ya podés cerrar esta ventana</strong> y volver a la aplicación.</p></div></body></html>"
}

fn error_html(message: &str) -> String {
    let escaped = message
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    format!(
        "<!doctype html><html lang=\"es\"><head><meta charset=\"utf-8\"><title>AoniKeep — Error</title><style>body{{font-family:system-ui,-apple-system,sans-serif;background:#0f172a;color:#e2e8f0;display:grid;place-items:center;min-height:100vh;margin:0;padding:24px}}.card{{max-width:420px;background:#1e293b;border:1px solid #475569;border-radius:16px;padding:28px;text-align:center}}h1{{margin:0 0 10px;font-size:1.3rem;color:#f87171}}p{{margin:0;line-height:1.5;color:#cbd5e1}}</style></head><body><div class=\"card\"><h1>No se pudo conectar</h1><p>{escaped}</p><p style=\"margin-top:12px;font-size:.9rem;color:#94a3b8\">Podés cerrar esta ventana y reintentar desde AoniKeep.</p></div></body></html>"
    )
}

fn wait_for_loopback_code(listener: TcpListener, expected_state: String) -> Result<String, String> {
    listener
        .set_nonblocking(true)
        .map_err(|e| format!("Error configurando servidor loopback: {e}"))?;

    let deadline = Instant::now() + OAUTH_TIMEOUT;
    loop {
        if Instant::now() >= deadline {
            return Err(
                "Tiempo de espera agotado esperando la autorización en el navegador.".to_string(),
            );
        }

        match listener.accept() {
            Ok((mut stream, _addr)) => {
                let _ = stream.set_nonblocking(false);
                let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                let mut buf = [0u8; 8192];
                let n = stream.read(&mut buf).unwrap_or(0);
                if n == 0 {
                    continue;
                }
                let raw = String::from_utf8_lossy(&buf[..n]);
                let request_line = raw.lines().next().unwrap_or("");

                match parse_oauth_callback_request(request_line, &expected_state) {
                    CallbackParseResult::Ignore => {
                        let _ = stream.write_all(
                            b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n",
                        );
                    }
                    CallbackParseResult::Code(code) => {
                        write_http_response(&mut stream, "200 OK", success_html());
                        return Ok(code);
                    }
                    CallbackParseResult::Error(msg) => {
                        let html = error_html(&msg);
                        write_http_response(&mut stream, "400 Bad Request", &html);
                        return Err(msg);
                    }
                }
            }
            Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(e) => {
                return Err(format!("Error escuchando redirección OAuth: {e}"));
            }
        }
    }
}

fn build_http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .user_agent(concat!("AoniKeep/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("Error creando cliente HTTP: {e}"))
}

async fn post_token_request(params: Vec<(&str, String)>) -> Result<GoogleTokenPayload, String> {
    let client = build_http_client()?;
    let res = client
        .post(GOOGLE_TOKEN_ENDPOINT)
        .form(&params)
        .send()
        .await
        .map_err(|e| format!("No se pudo contactar a Google OAuth: {e}"))?;

    let status = res.status();
    let text = res
        .text()
        .await
        .map_err(|e| format!("Error leyendo respuesta de Google OAuth: {e}"))?;

    let payload: GoogleTokenPayload = serde_json::from_str(&text)
        .map_err(|_| format!("Respuesta inesperada de Google OAuth ({status})."))?;

    if !status.is_success() || payload.error.is_some() {
        let code = payload.error.unwrap_or_else(|| status.to_string());
        let desc = payload.error_description.unwrap_or_default();
        return Err(if desc.is_empty() {
            format!("Google OAuth error ({code})")
        } else {
            format!("Google OAuth error ({code}): {desc}")
        });
    }

    Ok(payload)
}

async fn revoke_token_best_effort(token: &str) {
    if token.trim().is_empty() {
        return;
    }
    if let Ok(client) = build_http_client() {
        let _ = client
            .post(GOOGLE_REVOKE_ENDPOINT)
            .form(&[("token", token.trim())])
            .send()
            .await;
    }
}

#[tauri::command]
pub async fn google_oauth_connect(
    container_id: String,
    client_id: String,
    client_secret: Option<String>,
    scope: String,
) -> Result<OAuthTokenResponse, String> {
    let cid = client_id.trim().to_string();
    if cid.is_empty() {
        return Err("Falta configurar el Google OAuth Client ID de escritorio.".to_string());
    }

    let (code_verifier, code_challenge) = generate_pkce_pair()?;
    let state = generate_random_base64url(32)?;

    let listener = TcpListener::bind("127.0.0.1:0")
        .map_err(|e| format!("No se pudo abrir un puerto local libre en 127.0.0.1: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("No se pudo obtener el puerto local: {e}"))?
        .port();
    let redirect_uri = format!("http://127.0.0.1:{port}{CALLBACK_PATH}");

    let auth_url = build_authorize_url(&cid, &redirect_uri, &scope, &state, &code_challenge)?;
    open::that(&auth_url)
        .map_err(|e| format!("No se pudo abrir el navegador del sistema: {e}"))?;

    let code = tauri::async_runtime::spawn_blocking(move || {
        wait_for_loopback_code(listener, state)
    })
    .await
    .map_err(|e| format!("Error interno esperando autorización: {e}"))??;

    let mut params = vec![
        ("client_id", cid),
        ("code", code),
        ("code_verifier", code_verifier),
        ("grant_type", "authorization_code".to_string()),
        ("redirect_uri", redirect_uri),
    ];
    if let Some(secret) = client_secret.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
        params.push(("client_secret", secret));
    }

    let payload = post_token_request(params).await?;
    let access_token = payload
        .access_token
        .filter(|t| !t.is_empty())
        .ok_or_else(|| "Google no devolvió un access_token válido.".to_string())?;
    let expires_in = payload.expires_in.unwrap_or(3600);

    let has_refresh_token = if let Some(rt) = payload.refresh_token.filter(|t| !t.is_empty()) {
        store_refresh_token(&container_id, &rt)?;
        true
    } else {
        load_refresh_token(&container_id)?.is_some()
    };

    Ok(OAuthTokenResponse {
        access_token,
        expires_in,
        has_refresh_token,
    })
}

#[tauri::command]
pub async fn google_oauth_refresh(
    container_id: String,
    client_id: String,
    client_secret: Option<String>,
) -> Result<OAuthTokenResponse, String> {
    let cid = client_id.trim().to_string();
    if cid.is_empty() {
        return Err("Falta configurar el Google OAuth Client ID de escritorio.".to_string());
    }

    let refresh_token = load_refresh_token(&container_id)?.ok_or_else(|| {
        "No hay una sesión guardada de Google Drive. Volvé a conectar.".to_string()
    })?;

    let mut params = vec![
        ("client_id", cid),
        ("refresh_token", refresh_token),
        ("grant_type", "refresh_token".to_string()),
    ];
    if let Some(secret) = client_secret.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
        params.push(("client_secret", secret));
    }

    let payload = match post_token_request(params).await {
        Ok(p) => p,
        Err(err) => {
            if err.contains("invalid_grant") {
                let _ = delete_refresh_token(&container_id);
                return Err(
                    "La sesión de Google Drive fue revocada o venció. Volvé a conectar."
                        .to_string(),
                );
            }
            return Err(err);
        }
    };

    let access_token = payload
        .access_token
        .filter(|t| !t.is_empty())
        .ok_or_else(|| "Google no devolvió un access_token renovado.".to_string())?;
    let expires_in = payload.expires_in.unwrap_or(3600);

    if let Some(rotated_rt) = payload.refresh_token.filter(|t| !t.is_empty()) {
        store_refresh_token(&container_id, &rotated_rt)?;
    }

    Ok(OAuthTokenResponse {
        access_token,
        expires_in,
        has_refresh_token: true,
    })
}

#[tauri::command]
pub fn google_oauth_has_session(container_id: String) -> Result<bool, String> {
    Ok(load_refresh_token(&container_id)?.is_some())
}

#[tauri::command]
pub fn google_oauth_move_session(
    from_container_id: String,
    to_container_id: String,
) -> Result<bool, String> {
    if let Some(rt) = load_refresh_token(&from_container_id)? {
        store_refresh_token(&to_container_id, &rt)?;
        let _ = delete_refresh_token(&from_container_id);
        return Ok(true);
    }
    Ok(false)
}

#[tauri::command]
pub async fn google_oauth_disconnect(
    container_id: String,
    access_token: Option<String>,
) -> Result<(), String> {
    if let Ok(Some(rt)) = load_refresh_token(&container_id) {
        revoke_token_best_effort(&rt).await;
    } else if let Some(at) = access_token {
        revoke_token_best_effort(&at).await;
    }
    delete_refresh_token(&container_id)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pkce_challenge_matches_rfc7636_appendix_b_vector() {
        // RFC 7636 Appendix B test vector
        let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        let expected = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
        assert_eq!(compute_pkce_challenge(verifier), expected);
    }

    #[test]
    fn pkce_pair_generates_valid_length_and_charset() {
        let (verifier, challenge) = generate_pkce_pair().expect("pkce pair");
        assert!(verifier.len() >= 43 && verifier.len() <= 128);
        assert_eq!(challenge, compute_pkce_challenge(&verifier));
        assert!(verifier
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'));
    }

    #[test]
    fn callback_validates_matching_state_and_extracts_code() {
        let req = "GET /oauth/callback?state=abc123XYZ&code=4%2F0AfJohX HTTP/1.1";
        assert_eq!(
            parse_oauth_callback_request(req, "abc123XYZ"),
            CallbackParseResult::Code("4/0AfJohX".to_string())
        );
    }

    #[test]
    fn callback_rejects_mismatched_or_missing_state() {
        let mismatch = "GET /oauth/callback?state=wrong&code=123 HTTP/1.1";
        assert!(matches!(
            parse_oauth_callback_request(mismatch, "expected_state"),
            CallbackParseResult::Error(_)
        ));

        let missing = "GET /oauth/callback?code=123 HTTP/1.1";
        assert!(matches!(
            parse_oauth_callback_request(missing, "expected_state"),
            CallbackParseResult::Error(_)
        ));
    }

    #[test]
    fn callback_ignores_non_callback_requests_and_reports_user_cancel() {
        assert_eq!(
            parse_oauth_callback_request("GET /favicon.ico HTTP/1.1", "s1"),
            CallbackParseResult::Ignore
        );
        assert_eq!(
            parse_oauth_callback_request(
                "GET /oauth/callback?error=access_denied&state=s1 HTTP/1.1",
                "s1"
            ),
            CallbackParseResult::Error("Autorización cancelada por el usuario.".to_string())
        );
    }

    #[test]
    fn authorize_url_includes_pkce_state_scope_and_loopback() {
        let url = build_authorize_url(
            "my-client.apps.googleusercontent.com",
            "http://127.0.0.1:54321/oauth/callback",
            "https://www.googleapis.com/auth/drive.appdata",
            "state-xyz",
            "challenge-abc",
        )
        .expect("url");
        let parsed = Url::parse(&url).expect("parse");
        let params: std::collections::HashMap<_, _> = parsed.query_pairs().into_owned().collect();
        assert_eq!(params.get("code_challenge_method").map(String::as_str), Some("S256"));
        assert_eq!(params.get("code_challenge").map(String::as_str), Some("challenge-abc"));
        assert_eq!(params.get("state").map(String::as_str), Some("state-xyz"));
        assert_eq!(params.get("access_type").map(String::as_str), Some("offline"));
        assert_eq!(
            params.get("scope").map(String::as_str),
            Some("https://www.googleapis.com/auth/drive.appdata")
        );
        assert_eq!(
            params.get("redirect_uri").map(String::as_str),
            Some("http://127.0.0.1:54321/oauth/callback")
        );
    }
}
