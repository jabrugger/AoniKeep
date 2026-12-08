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
