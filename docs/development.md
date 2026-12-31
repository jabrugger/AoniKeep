# Guía de desarrollo

## Requisitos

- **Node.js** y **npm**
- **Rust / Cargo** y los requisitos de compilación de **Tauri v2** para Windows (MSVC / WebView2)

## Variables de entorno

Copiá `.env.example` como `.env` (ignorado por git) y completá los Client IDs de Google Cloud Console si necesitás probar sincronización con Google Drive:

- `VITE_GOOGLE_DESKTOP_CLIENT_ID`: cliente OAuth de tipo **Aplicación de escritorio** (loopback `127.0.0.1`).
- `VITE_GOOGLE_DESKTOP_CLIENT_SECRET`: opcional, si Google generó un secreto para el cliente de escritorio.
- `VITE_GOOGLE_WEB_CLIENT_ID`: cliente OAuth de tipo **Aplicación web** (Google Identity Services).

> Nunca commitees `.env` ni claves privadas dentro de `.keys/`.

## Comandos principales

En Windows PowerShell, si la política de ejecución bloquea scripts `.ps1`, usá `npm.cmd` y `npx.cmd`.

| Comando | Descripción |
|---|---|
| `npm run dev` | Servidor de desarrollo Web / PWA en `http://localhost:1420`. |
| `npm run check` | `svelte-kit sync` + verificación de tipos Svelte / TypeScript. |
| `npm test` | Ejecuta la suite de tests unitarios y de integración (Vitest). |
| `npm run build` | Build estático en `build/`. |
| `npm run tauri dev` | Ejecuta la aplicación de escritorio Tauri v2 en modo desarrollo. |
| `npx tauri build` | Genera el ejecutable y los instaladores Windows (NSIS en español y MSI WiX en `es-ES`). |
| `cargo test --manifest-path src-tauri/Cargo.toml` | Ejecuta los tests del backend Rust. |
| `npm run updater:keygen` | Genera el par de claves Ed25519 para firmar actualizaciones. |
| `npm run checksums` | Genera `SHA256SUMS.txt` y la firma `SHA256SUMS.txt.sig`. |

## Convenciones de desarrollo y calidad

- **Verificación antes de commitear**:
  - Cambios de frontend/sync: ejecutar `npm run check`, `npm test` y `npm run build`.
  - Cambios en `src-tauri/`: ejecutar además `cargo test --manifest-path src-tauri/Cargo.toml`.
- **Corrección de bugs de sincronización o criptografía**: escribir primero un test de regresión que reproduzca el fallo y luego implementar la corrección.
- **Textos de interfaz**: redactar en español claro y autosuficiente. Evitar comparaciones con aplicaciones de terceros en los textos de UI (solo nombrar herramientas externas al listar formatos de importación soportados).
- **Seguridad en UI y editor**: mantener la CSP estricta de `src-tauri/tauri.conf.json`, validar esquemas de URL antes de abrir o exportar enlaces y no introducir `{@html}` ni `innerHTML`.

## Versionado y releases

Para mantener sincronizados `package.json`, `package-lock.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml` y `src/lib/stores/update.svelte.ts`:

```bash
npm run version:bump -- patch   # o una versión explícita, ej: 0.1.1
```

La etapa que muestra el «Acerca de» (Beta, RC o vacía) es `versionLabel` en `package.json`. El número de versión se mantiene como `X.Y.Z`: el actualizador no entiende sufijos, y un release marcado como *pre-release* en GitHub no le llega.

Pasos para publicar un release compatible con el auto-actualizador verificado con Ed25519:

1. Limpiar los artefactos viejos de `src-tauri/target/release/bundle/` (incluyendo `nsis/` y `msi/`).
2. Ejecutar `npx tauri build`.
3. Generar y firmar los hashes con `npm run checksums -- --require-sig` (requiere la clave privada Ed25519 en `.keys/aonikeep-updater.key` o `AONIKEEP_UPDATER_PRIVATE_KEY`).
4. Subir al release `vX.Y.Z` los cuatro archivos requeridos:
   - `AoniKeep_X.Y.Z_x64-setup.exe`
   - `AoniKeep_X.Y.Z_x64_es-ES.msi`
   - `SHA256SUMS.txt`
   - `SHA256SUMS.txt.sig`
