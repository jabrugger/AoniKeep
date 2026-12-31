# Seguridad

[English](SECURITY.en.md)

AoniKeep está en Beta y **no tuvo una auditoría de seguridad independiente**.

## Cómo reportar un problema

No abras un issue público con los detalles. Usá **Security → Report a vulnerability** en el repositorio de GitHub. Si esa opción no está disponible, abrí un issue sin detalles pidiendo un canal privado.

Incluí versión, pasos para reproducirlo e impacto, con datos inventados. Nunca adjuntes notas, copias ni claves reales.

Se atiende la última versión publicada.

## Diseño

- Una clave por contenedor, derivada de la clave maestra con PBKDF2-SHA256 (600.000 iteraciones, salt de 16 bytes).
- Cifrado AES-256-GCM con IV aleatorio de 12 bytes. Títulos, contenido, etiquetas, adjuntos, historial y eventos se guardan cifrados.
- La sincronización sube sobres cifrados. El PIN de notas protegidas no se sube.
- Las actualizaciones automáticas en Windows exigen una firma Ed25519 válida sobre `SHA256SUMS.txt` y que el instalador coincida con su hash.
- El webview tiene una política CSP estricta y no inserta HTML sin procesar.

## Limitaciones conocidas

| Tema | Alcance |
|---|---|
| PIN del dispositivo | La clave del contenedor queda envuelta con el PIN en el almacenamiento del navegador o webview. El límite de 5 intentos lo aplica la interfaz, no la criptografía: con una copia de esos datos, un PIN corto se puede probar por fuerza bruta. |
| Recordar en este equipo | La clave derivada se guarda en el Administrador de credenciales de Windows. Cualquier programa que corra con tu usuario puede pedirla. |
| Biometría (WebAuthn PRF) | Depende del autenticador y del navegador. |
| Notas protegidas | Es un bloqueo de visualización. No usan una clave distinta. |
| Sobres sin datos asociados | AES-GCM se usa sin AAD. La app comprueba el id y la revisión de los metadatos, pero no ata el cuerpo de la nota a su id: con acceso de escritura al remoto se puede intercambiar o reponer un cuerpo cifrado válido. |
| Metadatos en el remoto | Visibles: identificadores, cantidad y tamaño de archivos, fechas, revisiones, marcas de borrado, salt e iteraciones. |
| Clave maestra débil | Quien obtenga los datos cifrados puede probar claves sin conexión. El mínimo de 8 caracteres no alcanza por sí solo: usá una frase larga. |
| Equipo comprometido | Fuera de alcance: con la bóveda abierta, el malware o una extensión del navegador pueden leer todo. |
| Secreto OAuth de escritorio | Los instaladores incluyen el Client ID de Google (y, si lo hay, su secreto de cliente de escritorio). Google no lo considera confidencial; el acceso usa PKCE. |
