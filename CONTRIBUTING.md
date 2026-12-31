# Cómo contribuir

[English](CONTRIBUTING.en.md)

- **Errores e ideas**: abrí un issue con versión, plataforma, pasos y resultado esperado. Usá datos inventados.
- **Vulnerabilidades**: ver [SECURITY.md](SECURITY.md), no en un issue público.
- **Cambios grandes**: conversalos en un issue antes de escribirlos, sobre todo si tocan cifrado, sincronización o formato de datos.

## Pull requests

1. Prepará el entorno según la [guía de desarrollo](docs/development.md).
2. Corré `npm run check`, `npm test` y `npm run build`. Si tocaste `src-tauri/`, también `cargo test --manifest-path src-tauri/Cargo.toml`.
3. Para errores de cifrado o sincronización, sumá primero una prueba que falle.
4. No incluyas `.env`, claves, copias `.aonikeep` ni datos reales.

Los textos de la interfaz van en español. Al contribuir aceptás que tu aporte se publique bajo la licencia [MIT](LICENSE).
