# file42

Open-source temporary file sharing with **42-character unguessable links**.

A small, self-hosted alternative to services like tmp0.cc. Runs on a single
Cloudflare Worker with a D1 database. Every share link id is 42 random base62
characters from a CSPRNG, so links cannot be guessed or enumerated.

Live instance: https://file42.kkso882.workers.dev

## Features

- Upload page with drag & drop or file picker. Multiple files are bundled into one ZIP in the browser.
- Expiry from 1 hour to 30 days (plus any custom number of seconds between 3600 and 2592000).
- Optional max-download count and burn-after-reading.
- Optional password: the file is encrypted in the browser (AES-GCM 256, PBKDF2-SHA256 150k) before upload. The password and plaintext never reach the server.
- Share link `/d/<42-char-id>` and a private delete link (the delete token lives in the URL fragment and is never sent in page requests).
- Plain-text files (`text/*`, up to 1 MB) are shown directly in the browser on the share page, and the Download button saves the real file. Opening the page does **not** count as a download, so link-preview bots cannot burn a file. When the file has burn-after-reading or a max-download count, the text is hidden behind an "Open text file" button that counts one download before showing it.
- Expired files are removed automatically by an hourly cron trigger (`scheduled` handler), not only when someone opens the link.
- Every page links to the source code ("open source on GitHub").
- Simple HTTP API for scripts, plus a small CLI command.
- Mobile-first dark UI.

## Limits

- Max upload: 20 MB (`MAX_BYTES` in `src/worker.js`).
- D1 rows are limited to 2 MB, so file bytes are stored in 1.5 MB chunks (`CHUNK_BYTES`).
- Free plan D1 gives 500 MB database size and 5 GB storage per account.

## API

### Upload

`POST /api/upload` with `multipart/form-data`:

| field | meaning |
|---|---|
| `file` | the file (required) |
| `expires` | `1h`, `6h`, `12h`, `24h`, `3d`, `7d`, `14d`, `30d`, or a number of seconds (3600..2592000). Default `24h` |
| `maxDownloads` | optional integer 1..10000 |
| `burn` | `1` to delete after the first download |
| `name` | optional display file name (defaults to the uploaded filename) |
| `type` | optional MIME type to serve the file as |
| `enc`, `salt`, `iv` | present when the browser encrypted the file; store ciphertext and these parameters |

Response:

```json
{
  "id": "B8yAIQzIYr8uVXv3c4N9Q1DzEWnT98S7BARILE3wgS",
  "url": "https://file42.kkso882.workers.dev/d/B8yAIQzIYr8uVXv3c4N9Q1DzEWnT98S7BARILE3wgS",
  "deleteToken": "eL3ne8vBpfTieBDG4L0rSSFdaLrkY8r2",
  "name": "t.txt",
  "size": 17,
  "expiresAt": 1798123863091
}
```

CLI example (prints the share link):

```sh
curl -s -F "file=@build.txt;type=text/plain" -F "expires=7d" \
  https://file42.kkso882.workers.dev/api/upload | sed -E 's/.*"url":"([^"]+)".*/\1/'
```

### Other endpoints

- `GET /api/file/<id>` — metadata JSON (`name`, `type`, `size`, `enc`, `burn`, `maxDownloads`, `downloads`, `createdAt`, `expiresAt`).
- `POST /api/file/<id>/download` — file bytes. For unencrypted files this counts a download and deletes the file when burn or max downloads is reached. For encrypted files (`enc=1`) it only returns the ciphertext; the count happens on `/ack` after the browser decrypts successfully, so a wrong password never consumes or burns the file. Encrypted fetches are capped at 5 per allowed download (10 when there is no limit); past that the endpoint answers `429`. Returns `404` if gone, `410` if expired.
- `POST /api/file/<id>/ack` — the browser calls this after a successful decrypt of an encrypted file; counts one download and applies burn / max downloads.
- `POST /api/file/<id>/delete` with JSON `{"token":"<deleteToken>"}` (or `DELETE /api/file/<id>?token=...`) — deletes the file.
- `GET /health` — `{"ok":true,"service":"file42","idLength":42}`.

## Deploy your own

1. Create a D1 database and apply `schema.sql`:

   ```sh
   npx wrangler d1 create file42-db
   npx wrangler d1 execute file42-db --remote --file schema.sql
   ```

2. Copy `wrangler.toml.example` to `wrangler.toml` and paste the database id. It already contains the hourly cron trigger `[triggers] crons = ["0 * * * *"]` that deletes expired files; keep it.

3. Deploy:

   ```sh
   npx wrangler deploy
   ```

No secrets or environment variables are needed. There is no server-side password or account system.

## Security notes and limits

- Anyone can upload; a long link only protects against guessing the link, not the contents.
- Without a password the server can read the file. Store secrets only with a password.
- With a password the file bytes are encrypted in the browser (AES-GCM 256, PBKDF2-SHA256 150k). The file name, size and MIME type are still stored in plain text.
- IDs are 42 random base62 characters (about 250 bits), so enumeration is not practical.
- Encrypted files are decrypted in the browser, so the server cannot check a password. A link holder can still pull the ciphertext up to the fetch cap and try passwords offline. Use a strong password.
- No account system and no per-IP rate limit are included.

## Tests

```sh
npm test
```

`test/local.mjs` runs the worker against an in-memory D1 stand-in built on `node:sqlite` (Node 22.5+). It covers health, upload, 42-char ids, inline text, binary and multi-chunk round trips, burn, max downloads, expiry, delete tokens, validation errors, encrypted uploads and page script parsing.

## License

MIT
