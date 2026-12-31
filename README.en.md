<p align="center">
  <img src="static/icon.svg" width="96" alt="AoniKeep icon">
</p>

<h1 align="center">AoniKeep</h1>

<p align="center">Hierarchical, encrypted notes with no server of its own, for Windows and the browser.</p>

<p align="center">
  <a href="README.md">Español</a> ·
  <a href="https://ideaworks.com.ar/software/aonikeep/">Product page</a> ·
  <a href="CHANGELOG.en.md">Changelog</a> ·
  <a href="SECURITY.en.md">Security</a> ·
  <a href="LICENSE">MIT</a>
</p>

> **Status: Beta (0.1.4).** Good for trying out, not yet for being the only place you keep something important. The cryptography has had no independent audit and the `.aonikeep` backup [does not include everything](#known-limitations).

![AoniKeep editor with note tree, tags and a secret field](docs/screenshots/editor.png)

## What it does

- **Note tree** of any depth, with icons, colours, favourites, tags and archiving.
- **Visual Markdown editor**: tables, task lists, highlighted code blocks, images, attachments, note-to-note links, table of contents and backlinks. Checklist and simple sheet modes.
- **Independent containers** in tabs, each with its own password, local database and sync.
- **AES-256-GCM encryption** with a key derived by PBKDF2-SHA256 (600,000 iterations).
- **Secret fields**: passwords, a generator and offline TOTP codes.
- **Calendar** with events, tasks and reminders.
- **Optional sync** with Google Drive, WebDAV/Nextcloud or a local folder (Syncthing); the last two are available on desktop without any Google service. Concurrent edits are kept in a **Conflictos** branch.
- **Per-note history**, trash, and scheduled backups to a local folder (Windows).
- **Import** from `.aonikeep`, CherryTree (`.ctd`), Joplin (`.jex`), Standard Notes (`.json`) and text/Markdown. **Export** to `.aonikeep`, Markdown, HTML and PDF.

The user interface is in Spanish only.

| Calendar | Search | Phone width |
|---|---|---|
| ![Calendar view](docs/screenshots/calendario.png) | ![Global search](docs/screenshots/busqueda.png) | <img src="docs/screenshots/movil.png" width="200" alt="Narrow phone layout"> |

All data in the screenshots is made up.

## Installation

### Windows 10/11 (x64)

1. Download `AoniKeep_X.Y.Z_x64-setup.exe` (or the `.msi`) from [Releases](https://github.com/jabrugger/AoniKeep/releases).
2. Optional: check the hash against `SHA256SUMS.txt`.

   ```powershell
   Get-FileHash .\AoniKeep_0.1.4_x64-setup.exe -Algorithm SHA256
   ```

3. Run the installer. It is not signed with a Windows code-signing certificate, so SmartScreen may warn you (**More info → Run anyway**).

It needs WebView2, already present on Windows 11 and most Windows 10 systems.

### Web / PWA

There is no hosted instance. Build it and serve it as a static site:

```bash
npm ci
npm run build     # output in build/
npm run preview
```

## Quick start

1. **Create a container**: a name and a master password (8 characters minimum; a long passphrase is better). If you lose it, the notes cannot be recovered.
2. **Write**: `+ Nota` adds a root note, `+` on a note adds a child.
3. **Back up** from 📦 *Importar, Exportar y Backup*, after reading [what it leaves out](#known-limitations).
4. **Sync** if you use more than one device. On the others, choose *Abrir contenedor sincronizado*.

| Shortcut | Action |
|---|---|
| `Ctrl+K` | Jump to a note, tag or action |
| `Ctrl+Shift+F` | Search the container |
| `Ctrl+Shift+N` | Templates and quick capture |
| `Ctrl+Shift+M` | Focus mode |
| `Ctrl+Shift+L` | Lock |
| `Ctrl+Alt+K` | Show or hide the window (Windows, configurable) |

## Known limitations

**Backups**

- The `.aonikeep` file (manual and scheduled) holds notes and attachments. **It does not hold secret fields or TOTP seeds, tags, favourites, archived state, note type, calendar or history.**
- In a manual backup, locked protected notes are left out unless you tick the option to include them.
- Do not rely on the backup alone: keep sync to a folder or server as well. Sync is not a backup either, since deletions propagate.

**Security** (details in [SECURITY.en.md](SECURITY.en.md))

- No independent cryptographic audit.
- The **device PIN** is a convenience: anyone who can copy your profile files can try PINs without the 5-attempt limit. Use it only on trusted machines, or not at all.
- A **protected note** is one the app asks a PIN for before showing. It is encrypted with the same key as everything else.
- When syncing, the provider cannot read your text but does see file count, sizes, dates and identifiers.
- Someone with write access to the remote folder could swap the encrypted body of two notes without the app noticing.
- Exporting to Markdown, HTML, PDF or an `.aonikeep` without a password produces plain-text files.

**Other**

- In a browser, notes live in IndexedDB: clearing site data deletes them.
- Google Drive requires a Google Client ID set at build time.
- No macOS, Linux or native mobile builds.

## Development

```bash
npm ci
npm run dev        # http://localhost:1420
npm run check
npm test
npm run tauri dev  # desktop (needs Rust and the Tauri v2 prerequisites)
```

See the [development guide](docs/development.md) and [architecture](docs/architecture.md) (both in Spanish), and [CONTRIBUTING](CONTRIBUTING.en.md).

## Pending

- Put everything that is currently left out into `.aonikeep`.
- Bind each encrypted envelope to its note and revisit the device PIN.
- More sync providers (OneDrive, Dropbox, S3-compatible).
- Reminder notices while the web version is closed.

## License

[MIT](LICENSE) © Jorge Andrés Brugger · ideaworks
