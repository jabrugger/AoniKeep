# Arquitectura de AoniKeep

AoniKeep es una aplicación de notas **offline-first** con cifrado de extremo a extremo (**E2EE**), construida con **Svelte 5**, **SvelteKit** (`adapter-static`) y **Tauri v2** para escritorio Windows (además de funcionar como Web/PWA).

## Visión general

- **Frontend / lógica de dominio (`src/`)**: toda la gestión de bóvedas, criptografía, almacenamiento local en IndexedDB, editor WYSIWYG (`@milkdown/kit`), calendario/recordatorios, portabilidad y motor de sincronización.
- **Backend nativo Windows (`src-tauri/src/`)**: integración con el sistema operativo (bandeja, atajo global, estado de ventana, notificaciones, OAuth loopback, almacenamiento seguro de credenciales, backups locales, adaptadores de sync nativos y auto-actualizador).
- **Sin servidor central**: la aplicación funciona completamente en local; la sincronización remota es opcional y ocurre directamente contra el proveedor elegido por el usuario.

## Modelo criptográfico y de bóvedas

- **Contenedores independientes**: cada contenedor posee su propia base IndexedDB aislada, su propia configuración de sincronización y su propia bóveda.
- **Acceso con clave maestra**: derivación con PBKDF2-SHA256 (600.000 iteraciones) y cifrado AES-256-GCM con IV aleatorio por registro. La clave en uso no es extraíble y vive en memoria mientras la bóveda está desbloqueada. Las opciones de PIN, biometría y «recordar en este equipo» guardan la clave envuelta o en el Administrador de credenciales (ver [SECURITY.md](../SECURITY.md)).
- **Protección adicional de contenido**:
  - Notas protegidas: la app pide PIN o clave maestra antes de mostrarlas (no usan una clave distinta).
  - Campos secretos con generador de contraseñas, limpieza automática de portapapeles y códigos TOTP 2FA generados offline.
- **Rotación de clave maestra y revinculación**:
  - Cambiar la clave maestra cuando hay un proveedor configurado exige sincronizar previamente y detectar cambios remotos concurrentes antes de republicar.
  - Si otro dispositivo detecta que la clave remota rotó, ofrece un flujo de revinculación que valida la clave nueva contra los metadatos remotos y recifra los registros locales preservando cambios pendientes.

## Sincronización E2EE (`SyncAdapter`)

El motor de sincronización trabaja sobre una interfaz enchufable independiente por contenedor y **nunca sube texto plano**.

- **Envelopes cifrados e integridad**: cada archivo remoto lleva metadatos y verificación de integridad (`rev`, `purged`, `id`). Los archivos remotos que no se pueden descifrar se omiten con advertencia para no bloquear el resto de la sincronización.
- **Proveedores soportados**:
  - **Google Drive**: en escritorio usa OAuth 2.0 loopback (`127.0.0.1`) con PKCE, validación de `state` y refresh token en el Administrador de credenciales de Windows; en Web/PWA usa Google Identity Services.
  - **Carpeta local / Syncthing** (escritorio): detecta divergencias incluso con el mismo número de revisión comparando `writeId` y procesa archivos `.sync-conflict-*` sin duplicar copias de conflicto.
  - **WebDAV / Nextcloud** (escritorio): credenciales guardadas en el Administrador de credenciales de Windows.
- **Sincronización en estado bloqueado (blind sync)**: permite descargar y dejar cambios en staging al iniciar la app incluso antes de desbloquear el contenedor. Al desbloquear, aplica el staging validando versiones para evitar duplicados o sobrescribir con datos viejos.
- **Manejo de conflictos**: cuando dos equipos divergen, la versión desplazada se conserva en **Conflictos** (incluyendo enlaces y adjuntos asociados).

## Backups y portabilidad

- **Formato `.aonikeep`**: archivo portable (cifrado con contraseña de forma opcional) que incluye notas y adjuntos con remapeo de enlaces internos. No incluye campos secretos, etiquetas, favoritos, archivado, tipo de nota, calendario ni historial.
- **Backups locales programados (Windows)**: ejecución periódica en carpeta elegida por el usuario a través de `local_backup.rs`.
- **Importación y exportación**: exportación a Markdown y HTML; importación desde `.aonikeep`, CherryTree (`.ctd`), Joplin (`.jex`) y `.json`.

## Backend nativo Rust (`src-tauri/src/`)

| Módulo | Responsabilidad |
|---|---|
| `desktop_resident.rs` | Bandeja del sistema, atajo global nativo Win32 (por defecto `Ctrl+Alt+K`), persistencia de tamaño/posición/maximizado de ventana (`window_state.json`) y notificaciones nativas. |
| `google_oauth.rs` | Flujo OAuth de escritorio con navegador externo, servidor loopback efímero, PKCE y renovación/revocación de tokens. |
| `vault_keyring.rs` | Almacenamiento y recuperación segura de secretos en el Administrador de credenciales de Windows. |
| `sync_adapters.rs` | Acceso nativo a carpeta local (incluyendo `.sync-conflict-*`) y cliente WebDAV con credenciales en el keyring. |
| `local_backup.rs` | Selección de carpeta, escritura y listado de backups locales cifrados. |
| `updater.rs` | Comprobación, descarga e instalación de actualizaciones verificadas con firma Ed25519. |

## Seguridad del webview

- **CSP estricta** definida en `src-tauri/tauri.conf.json` (`script-src 'self'`, `object-src 'none'`, `frame-src 'none'`, `connect-src` restringido a los orígenes necesarios).
- **Sin inyección HTML cruda**: el código de `src/` evita `{@html}` e `innerHTML`.
- **Validación de esquemas de enlaces**: impide abrir URLs peligrosas (como `javascript:`, `data:` o `vbscript:`) desde el editor o exportaciones.
