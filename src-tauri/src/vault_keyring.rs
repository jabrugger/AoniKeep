const KEYRING_SERVICE: &str = "AoniKeep";

pub fn keyring_account(vault_id: &str) -> String {
    let clean: String = vault_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    format!("vault-key-{}", if clean.is_empty() { "default" } else { &clean })
}

#[tauri::command]
pub fn vault_keyring_save(vault_id: String, key_payload: String) -> Result<(), String> {
    if key_payload.trim().is_empty() {
        return Err("La llave derivada a guardar está vacía.".to_string());
    }
    let entry = keyring::Entry::new(KEYRING_SERVICE, &keyring_account(&vault_id))
        .map_err(|e| format!("No se pudo abrir el Administrador de credenciales: {e}"))?;
    entry
        .set_password(&key_payload)
        .map_err(|e| format!("No se pudo guardar la llave en el sistema: {e}"))
}

#[tauri::command]
pub fn vault_keyring_load(vault_id: String) -> Result<Option<String>, String> {
    let entry = keyring::Entry::new(KEYRING_SERVICE, &keyring_account(&vault_id))
        .map_err(|e| format!("No se pudo abrir el Administrador de credenciales: {e}"))?;
    match entry.get_password() {
        Ok(payload) if !payload.is_empty() => Ok(Some(payload)),
        Ok(_) => Ok(None),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(format!("Error leyendo el Administrador de credenciales: {e}")),
    }
}

#[tauri::command]
pub fn vault_keyring_has(vault_id: String) -> Result<bool, String> {
    Ok(vault_keyring_load(vault_id)?.is_some())
}

#[tauri::command]
pub fn vault_keyring_delete(vault_id: String) -> Result<(), String> {
    let entry = keyring::Entry::new(KEYRING_SERVICE, &keyring_account(&vault_id))
        .map_err(|e| format!("No se pudo abrir el Administrador de credenciales: {e}"))?;
    match entry.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(format!("No se pudo quitar la llave del sistema: {e}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_keyring_account_names() {
        assert_eq!(
            keyring_account("550e8400-e29b-41d4-a716-446655440000"),
            "vault-key-550e8400-e29b-41d4-a716-446655440000"
        );
        assert_eq!(keyring_account("../../weird id!@#"), "vault-key-weirdid");
        assert_eq!(keyring_account("!!!"), "vault-key-default");
    }
}
