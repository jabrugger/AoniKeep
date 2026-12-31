# Contributing

[Español](CONTRIBUTING.md)

- **Bugs and ideas**: open an issue with version, platform, steps and expected result. Use made-up data.
- **Vulnerabilities**: see [SECURITY.en.md](SECURITY.en.md), not a public issue.
- **Large changes**: discuss them in an issue first, especially anything touching encryption, sync or data format.

## Pull requests

1. Set up as described in the [development guide](docs/development.md) (Spanish).
2. Run `npm run check`, `npm test` and `npm run build`. If you changed `src-tauri/`, also `cargo test --manifest-path src-tauri/Cargo.toml`.
3. For encryption or sync bugs, add a failing test first.
4. Do not include `.env`, keys, `.aonikeep` backups or real data.

Interface text is in Spanish. By contributing you agree your work is released under the [MIT](LICENSE) license.
