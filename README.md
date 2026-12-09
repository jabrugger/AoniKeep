# AoniKeep

Aplicación de notas **offline-first** con cifrado de extremo a extremo (**E2EE**) para **Windows (Tauri)**, **Web** y **Celular (PWA)**.

Inspirada en:
- **CherryTree**: árbol jerárquico infinito de nodos y buscador local/global.
- **Standard Notes**: cifrado E2EE completo y notas protegidas.
- **Joplin**: sincronización granular en la nube con adaptadores enchufables (Google Drive en v1) y editor WYSIWYG.

## Desarrollo

```bash
npm install
npm run dev      # Web / PWA en http://localhost:1420
npm test         # Suite de tests (Vitest)
npm run check    # Verificación de tipos Svelte + TypeScript
npm run build    # Build estático / PWA en build/
npm run tauri dev # App de escritorio Windows (Tauri v2)
```

## Roadmap futuro

- **Más proveedores de sincronización en la nube** (sobre la interfaz enchufable `SyncAdapter`, independientes por contenedor):
  - **OneDrive**
  - **Dropbox**
  - **WebDAV / Nextcloud**
  - **S3 / Cloudflare R2 / MinIO**
  - **Carpeta local / Syncthing** (Windows/Tauri)
- **Endurecimiento de escritorio (Tauri)**: flujo OAuth nativo en navegador externo (loopback) y CSP estricta en `tauri.conf.json`.
- **Cambio de clave maestra / rotación de llaves** por contenedor.
- **Notificaciones Web con app cerrada (pendiente)**: cron / micro-backend opcional para enviar avisos genéricos por mail (sin contenido en texto plano, preservando E2EE) cuando la versión Web está cerrada.
- **Integración opcional con Google Calendar externo (pendiente)**: evaluar sincronización con cuenta externa de Google Calendar además del calendario interno E2EE.

