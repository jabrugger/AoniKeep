# Security

[Español](SECURITY.md)

AoniKeep is in Beta and **has had no independent security audit**.

## Reporting a problem

Do not put the details in a public issue. Use **Security → Report a vulnerability** on the GitHub repository. If that option is unavailable, open an issue without details asking for a private channel.

Include version, reproduction steps and impact, using made-up data. Never attach real notes, backups or passwords.

Only the latest release is supported.

## Design

- One key per container, derived from the master password with PBKDF2-SHA256 (600,000 iterations, 16-byte salt).
- AES-256-GCM with a random 12-byte IV. Titles, content, tags, attachments, history and events are stored encrypted.
- Sync uploads encrypted envelopes. The protected-note PIN is not uploaded.
- Windows auto-updates require a valid Ed25519 signature over `SHA256SUMS.txt` and an installer matching its hash.
- The webview runs under a strict CSP and injects no raw HTML.

## Known limitations

| Topic | Scope |
|---|---|
| Device PIN | The container key is wrapped with the PIN in browser/webview storage. The 5-attempt limit is enforced by the UI, not by cryptography: with a copy of that data a short PIN can be brute-forced. |
| Remember on this device | The derived key is stored in Windows Credential Manager. Any program running as your user can request it. |
| Biometrics (WebAuthn PRF) | Depends on the authenticator and browser. |
| Protected notes | A display lock only. They do not use a separate key. |
| Envelopes without associated data | AES-GCM is used without AAD. The app checks id and revision of metadata but does not bind a note body to its id: with write access to the remote, a valid encrypted body can be swapped or replayed. |
| Remote metadata | Visible: identifiers, file count and sizes, dates, revisions, deletion flags, salt and iteration count. |
| Weak master password | Whoever obtains the encrypted data can try passwords offline. The 8-character minimum is not enough on its own: use a long passphrase. |
| Compromised machine | Out of scope: with the vault open, malware or a browser extension can read everything. |
| Desktop OAuth secret | Installers embed the Google Client ID (and its desktop client secret, if any). Google does not treat it as confidential; the flow uses PKCE. |
