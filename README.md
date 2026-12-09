# forgejo-cache

Caché de solo lectura delante de la API de Forgejo (`git.xcl.st`), para que las GitHub Actions de `gefydev/gefydev-portfolio` y `gefydev/gefydev` lean datos de XCL.

- Cloudflare desafía a las IP de GitHub Actions y Forgejo responde 403. Este servicio corre en una IP que no se desafía y devuelve la misma respuesta.
- Solo `GET /api/v1/repos/search` y `GET /api/v1/repos/{owner}/{repo}[/issues|/commits|/pulls]`, repos públicos, con los parámetros que usan los scripts.
- Exige `Authorization: token <FORGEJO_TOKEN>` (el mismo token que ya tienen las Actions): la instancia pide sesión para todo, así que el caché no es más abierto.
- Respuestas frescas por 5 min; si Forgejo no responde, sirve lo último bueno hasta 24 h (`x-cache: STALE`).
- Sin dependencias. Variables: `FORGEJO_TOKEN` o `FORGEJO_TOKEN_FILE`, `FORGEJO_BASE`, `TTL_MS`, `STALE_MS`, `PORT`.

`npm test` corre los tests.
