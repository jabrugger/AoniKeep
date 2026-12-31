<p align="center">
  <img src="static/icon.svg" width="96" alt="Icono de AoniKeep">
</p>

<h1 align="center">AoniKeep</h1>

<p align="center">Notas jerárquicas, cifradas y sin servidor propio, para Windows y navegador.</p>

<p align="center">
  <a href="README.en.md">English</a> ·
  <a href="https://ideaworks.com.ar/software/aonikeep/">Ficha</a> ·
  <a href="CHANGELOG.md">Cambios</a> ·
  <a href="SECURITY.md">Seguridad</a> ·
  <a href="LICENSE">MIT</a>
</p>

> **Estado: Beta (0.1.4).** Sirve para probar, no para que sea el único lugar donde guardás algo importante. El cifrado no tuvo una auditoría independiente y la copia `.aonikeep` todavía [no incluye todo](#límites-conocidos).

![Editor de AoniKeep con árbol de notas, etiquetas y un campo secreto](docs/screenshots/editor.png)

## Qué hace

- **Árbol de notas** sin límite de niveles, con iconos, colores, favoritos, etiquetas y archivo.
- **Editor visual de Markdown**: tablas, listas de tareas, bloques de código con resaltado, imágenes, adjuntos, enlaces entre notas, índice y retroenlaces. Modos de checklist y planilla simple.
- **Contenedores independientes** en pestañas, cada uno con su clave, su base local y su sincronización.
- **Cifrado AES-256-GCM** con clave derivada por PBKDF2-SHA256 (600.000 iteraciones).
- **Campos secretos**: contraseñas, generador y códigos TOTP calculados sin conexión.
- **Calendario** con eventos, tareas y recordatorios.
- **Sincronización opcional** con Google Drive, WebDAV/Nextcloud o una carpeta local (Syncthing). Las dos últimas opciones de escritorio no dependen de un servicio de Google. Las ediciones simultáneas se conservan en una rama **Conflictos**.
- **Historial por nota**, papelera, copias automáticas en una carpeta local (Windows).
- **Importación** desde `.aonikeep`, CherryTree (`.ctd`), Joplin (`.jex`), Standard Notes (`.json`) y texto/Markdown. **Exportación** a `.aonikeep`, Markdown, HTML y PDF.

La interfaz está en español.

| Calendario | Búsqueda | Celular |
|---|---|---|
| ![Vista de calendario](docs/screenshots/calendario.png) | ![Búsqueda global](docs/screenshots/busqueda.png) | <img src="docs/screenshots/movil.png" width="200" alt="Vista angosta para celular"> |

Los datos de las capturas son inventados.

## Instalación

### Windows 10/11 (x64)

1. Bajá `AoniKeep_X.Y.Z_x64-setup.exe` (o el `.msi`) desde [Releases](https://github.com/jabrugger/AoniKeep/releases).
2. Opcional: verificá el hash contra `SHA256SUMS.txt`.

   ```powershell
   Get-FileHash .\AoniKeep_0.1.4_x64-setup.exe -Algorithm SHA256
   ```

3. Ejecutá el instalador. No está firmado con un certificado de Windows, así que SmartScreen puede advertirlo (**Más información → Ejecutar de todas formas**).

Requiere WebView2, que Windows 11 y la mayoría de los Windows 10 ya traen.

### Web / PWA

No hay una instancia publicada. Se compila desde el código y se sirve como sitio estático:

```bash
npm ci
npm run build     # deja el sitio en build/
npm run preview
```

## Uso rápido

1. **Creá un contenedor**: nombre y clave maestra (mínimo 8 caracteres; conviene una frase larga). Si la perdés, no hay forma de recuperar las notas.
2. **Escribí**: `+ Nota` para una raíz, `+` sobre una nota para una hija.
3. **Hacé una copia** desde 📦 *Importar, Exportar y Backup*, y leé antes [qué no incluye](#límites-conocidos).
4. **Sincronizá** si querés usarlo en más de un equipo. En los demás elegí *Abrir contenedor sincronizado*.

| Atajo | Acción |
|---|---|
| `Ctrl+K` | Saltar a una nota, etiqueta o acción |
| `Ctrl+Shift+F` | Buscar en el contenedor |
| `Ctrl+Shift+N` | Plantillas y captura rápida |
| `Ctrl+Shift+M` | Modo foco |
| `Ctrl+Shift+L` | Bloquear |
| `Ctrl+Alt+K` | Mostrar u ocultar la ventana (Windows, configurable) |

## Límites conocidos

**Copias de seguridad**

- El archivo `.aonikeep` (manual y automático) guarda notas y adjuntos. **No guarda campos secretos ni códigos TOTP, etiquetas, favoritos, archivado, tipo de nota, calendario ni historial.**
- En la copia manual, las notas protegidas bloqueadas quedan afuera salvo que marques la opción para incluirlas.
- Para no depender solo de la copia, mantené además la sincronización a una carpeta o servidor. No reemplaza a una copia: un borrado también se sincroniza.

**Seguridad** (detalle en [SECURITY.md](SECURITY.md))

- Sin auditoría criptográfica independiente.
- El **PIN del dispositivo** es una comodidad: quien pueda copiar los archivos de tu perfil puede probar PINs sin el límite de 5 intentos. Usalo solo en equipos de confianza, o no lo uses.
- **Nota protegida** significa que la app pide el PIN antes de mostrarla. Se cifra con la misma clave que el resto.
- Al sincronizar, el proveedor no ve el texto, pero sí cantidad de archivos, tamaños, fechas e identificadores.
- Quien pueda escribir en la carpeta remota podría intercambiar el contenido cifrado de dos notas sin que la app lo detecte.
- Exportar a Markdown, HTML, PDF o `.aonikeep` sin contraseña genera archivos en texto plano.

**Otros**

- En el navegador las notas viven en IndexedDB: borrar los datos del sitio las elimina.
- Google Drive necesita un Client ID de Google incorporado al compilar.
- No hay versiones para macOS, Linux ni apps nativas de celular.

## Desarrollo

```bash
npm ci
npm run dev        # http://localhost:1420
npm run check
npm test
npm run tauri dev  # escritorio (requiere Rust y los requisitos de Tauri v2)
```

Más en la [guía de desarrollo](docs/development.md), la [arquitectura](docs/architecture.md) y [cómo contribuir](CONTRIBUTING.md).

## Pendiente

- Incluir en `.aonikeep` todo lo que hoy queda afuera.
- Atar cada sobre cifrado a su nota y revisar el PIN del dispositivo.
- Más proveedores de sincronización (OneDrive, Dropbox, S3 compatible).
- Avisos de recordatorios con la versión web cerrada.

## Licencia

[MIT](LICENSE) © Jorge Andrés Brugger · ideaworks
