// Local end-to-end test of file42 worker with an in-memory KV shim.
import { DatabaseSync } from 'node:sqlite';
import worker from '../src/worker.js';

// In-memory D1 stand-in built on node:sqlite. BLOBs come back as Uint8Array like D1's ArrayBuffer.
const db = new DatabaseSync(':memory:');
db.exec('CREATE TABLE meta (id TEXT PRIMARY KEY, json TEXT NOT NULL, expires INTEGER NOT NULL)');
db.exec('CREATE TABLE chunks (id TEXT NOT NULL, idx INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (id, idx))');
const norm = (v) => (v instanceof Uint8Array ? Buffer.from(v) : v);
const env = {
  DB: {
    prepare(sql) {
      const st = {
        sql,
        args: [],
        bind(...args) {
          st.args = args;
          return st;
        },
        async first() {
          return db.prepare(st.sql).get(...st.args.map(norm));
        },
        async all() {
          return { results: db.prepare(st.sql).all(...st.args.map(norm)) };
        },
        async run() {
          return db.prepare(st.sql).run(...st.args.map(norm));
        },
      };
      return st;
    },
    async batch(list) {
      const out = [];
      for (const s of list) out.push(db.prepare(s.sql).run(...s.args.map(norm)));
      return out;
    },
  },
};

const origin = 'https://file42.test';
async function call(path, init) {
  return worker.fetch(new Request(origin + path, init), env);
}

let failures = 0;
function check(cond, label) {
  if (cond) console.log('ok  ', label);
  else {
    failures++;
    console.log('FAIL', label);
  }
}

// 1. health
{
  const r = await call('/health');
  const j = await r.json();
  check(r.status === 200 && j.ok && j.idLength === 42, 'health ok, idLength 42');
}

// 2. upload a text file via multipart
let id, delToken;
{
  const form = new FormData();
  form.append('file', new Blob(['hello file42\nprint("test")\n'], { type: 'text/plain' }), 'note.txt');
  form.append('expires', '4h');
  const r = await call('/api/upload', { method: 'POST', body: form });
  const j = await r.json();
  id = j.id;
  delToken = j.deleteToken;
  check(r.status === 200 && typeof id === 'string' && id.length === 42 && /^[A-Za-z0-9]{42}$/.test(id), 'upload returns 42-char base62 id: ' + id);
  check(j.url === origin + '/d/' + id, 'url uses /d/<id>');
  check(j.expiresAt - Date.now() > 3600 * 1000 && j.expiresAt - Date.now() <= 4 * 3600 * 1000 + 2000, 'expiry about 4h');
}

// 3. metadata
{
  const r = await call('/api/file/' + id);
  const j = await r.json();
  check(r.status === 200 && j.name === 'note.txt' && j.size === 27 && j.type.startsWith('text/plain') && j.downloads === 0, 'metadata ok');
}

// 4. download page shows plain text inline
{
  const r = await call('/d/' + id);
  const html = await r.text();
  check(r.status === 200 && html.includes('<pre class="text">hello file42\nprint(&quot;test&quot;)\n</pre>'), 'text page renders content inline');
  check(html.indexOf('<script>') > 0, 'page has script');
}

// 5. /api/file/:id/download returns bytes and counts one more download
{
  const r = await call('/api/file/' + id + '/download', { method: 'POST' });
  const buf = await r.arrayBuffer();
  const text = new TextDecoder().decode(buf);
  check(r.status === 200 && text === 'hello file42\nprint("test")\n', 'download returns exact bytes');
  check((r.headers.get('content-disposition') || '').includes('note.txt'), 'content-disposition has filename');
  const m = await (await call('/api/file/' + id)).json();
  check(m.downloads === 1, 'download counter incremented by download only (inline view does not count)');
}

// 6. binary file upload with a long 42-char name, other type
{
  const bytes = new Uint8Array(700000);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + 7) & 255;
  const form = new FormData();
  form.append('file', new Blob([bytes], { type: 'application/octet-stream' }), 'build.txt');
  form.append('expires', '24h');
  const r = await call('/api/upload', { method: 'POST', body: form });
  const j = await r.json();
  // note: .txt name but octet-stream type -> not inline, binary round trip
  const dl = await call('/api/file/' + j.id + '/download', { method: 'POST' });
  const got = new Uint8Array(await dl.arrayBuffer());
  let same = got.length === bytes.length;
  for (let i = 0; same && i < bytes.length; i++) if (got[i] !== bytes[i]) same = false;
  check(same, '700 KB binary round trip exact');
  const page = await (await call('/d/' + j.id)).text();
  check(page.includes('Download') && !page.includes('text/plain'), 'binary page uses download button');
  await call('/api/file/' + j.id + '/delete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: j.deleteToken }) });
}

// 7. burn after reading
{
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'image/png' }), 'a.bin');
  form.append('expires', '1h');
  form.append('burn', '1');
  const j = await (await call('/api/upload', { method: 'POST', body: form })).json();
  const first = await call('/api/file/' + j.id + '/download', { method: 'POST' });
  const second = await call('/api/file/' + j.id + '/download', { method: 'POST' });
  check(first.status === 200 && second.status === 404, 'burn: first download ok, second gone');
  const page = await call('/d/' + j.id);
  check(page.status === 200 && (await page.text()).includes('File unavailable'), 'burn: page says unavailable');
}

// 8. max downloads = 2
{
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array([9, 9, 9])], { type: 'application/octet-stream' }), 'b.bin');
  form.append('expires', '1h');
  form.append('maxDownloads', '2');
  const j = await (await call('/api/upload', { method: 'POST', body: form })).json();
  const a = await call('/api/file/' + j.id + '/download', { method: 'POST' });
  const b = await call('/api/file/' + j.id + '/download', { method: 'POST' });
  const c = await call('/api/file/' + j.id + '/download', { method: 'POST' });
  check(a.status === 200 && b.status === 200 && c.status === 404, 'maxDownloads=2: two ok then gone');
}

// 9. delete with wrong token fails, right token works
{
  const form = new FormData();
  form.append('file', new Blob(['x'], { type: 'text/plain' }), 'c.txt');
  const j = await (await call('/api/upload', { method: 'POST', body: form })).json();
  const bad = await call('/api/file/' + j.id + '/delete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'wrong' }) });
  check(bad.status === 403, 'delete with wrong token rejected');
  const good = await call('/api/file/' + j.id + '/delete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: j.deleteToken }) });
  check(good.status === 200, 'delete with right token ok');
  const page = await call('/d/' + j.id);
  check((await page.text()).includes('File unavailable'), 'deleted file page says unavailable');
}

// 10. expired file is gone
{
  const form = new FormData();
  form.append('file', new Blob(['exp'], { type: 'text/plain' }), 'e.txt');
  form.append('expires', '1h');
  const j = await (await call('/api/upload', { method: 'POST', body: form })).json();
  const meta = JSON.parse(db.prepare('SELECT json FROM meta WHERE id = ?').get(j.id).json);
  meta.expiresAt = Date.now() - 1000;
  db.prepare('UPDATE meta SET json = ? WHERE id = ?').run(JSON.stringify(meta), j.id);
  const r = await call('/api/file/' + j.id + '/download', { method: 'POST' });
  check(r.status === 410, 'expired download returns 410');
  check(db.prepare('SELECT COUNT(*) AS n FROM chunks WHERE id = ?').get(j.id).n === 0, 'expired file data removed');
}

// 11. invalid inputs
{
  const nofile = await call('/api/upload', { method: 'POST', body: new FormData() });
  check(nofile.status === 400, 'missing file -> 400');
  const form = new FormData();
  form.append('file', new Blob(['x'], { type: 'text/plain' }), 'd.txt');
  form.append('expires', '99d');
  const badttl = await call('/api/upload', { method: 'POST', body: form });
  check(badttl.status === 400, 'expiry over 30d -> 400');
  const form2 = new FormData();
  form2.append('file', new Blob(['x'], { type: 'text/plain' }), 'd.txt');
  form2.append('maxDownloads', '0');
  const badmax = await call('/api/upload', { method: 'POST', body: form2 });
  check(badmax.status === 400, 'maxDownloads 0 -> 400');
}

// 12. unknown id, upload page, not-found path
{
  const a = await call('/api/file/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
  check(a.status === 404, 'unknown id -> 404');
  const b = await call('/');
  const html = await b.text();
  check(b.status === 200 && html.includes('Drop files here') && html.includes('42-character'), 'upload page served');
  const c = await call('/nope');
  check(c.status === 404, 'unknown path -> 404');
}

// 13. upload page inline JS parses
{
  const html = await (await call('/')).text();
  const js = html.slice(html.indexOf('<script>') + 8, html.lastIndexOf('</script>'));
  try {
    new Function(js);
    check(true, 'upload page script parses');
  } catch (e) {
    check(false, 'upload page script parses: ' + e.message);
  }
  const dhtml = await (await call('/d/' + id)).text();
  // client scripts on download pages use await inside async functions only; parse check via Function on wrapper
  const djs = dhtml.slice(dhtml.indexOf('<script>') + 8, dhtml.lastIndexOf('</script>'));
  try {
    new Function('return (async function(){' + djs + '})');
    check(true, 'download page script parses');
  } catch (e) {
    check(false, 'download page script parses: ' + e.message);
  }
}

// 14. encrypted upload flow (what the browser does, done here with the same crypto)
{
  const enc = new TextEncoder();
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const base = await crypto.subtle.importKey('raw', enc.encode('pw123'), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: 150000, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode('secret text')));
  const b64 = (u8) => btoa(String.fromCharCode(...u8));
  const form = new FormData();
  form.append('file', new Blob([ct], { type: 'application/octet-stream' }), 'sec.txt');
  form.append('name', 'sec.txt');
  form.append('type', 'text/plain');
  form.append('enc', '1');
  form.append('salt', b64(salt));
  form.append('iv', b64(iv));
  const j = await (await call('/api/upload', { method: 'POST', body: form })).json();
  const m = await (await call('/api/file/' + j.id)).json();
  check(m.enc === true && m.salt === b64(salt) && m.size === ct.length, 'encrypted meta ok');
  const page = await (await call('/d/' + j.id)).text();
  check(page.includes('Password') && !page.includes('secret text'), 'encrypted page has no plaintext');
  const dl = await call('/api/file/' + j.id + '/download', { method: 'POST' });
  const got = new Uint8Array(await dl.arrayBuffer());
  let same = got.length === ct.length;
  for (let i = 0; same && i < ct.length; i++) if (got[i] !== ct[i]) same = false;
  check(same, 'encrypted bytes round trip');
}

// 15. multi-chunk upload (3.4 MB -> 3 chunks) round trip
{
  const bytes = new Uint8Array(3400000);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 131 + 17) & 255;
  const form = new FormData();
  form.append('file', new Blob([bytes], { type: 'application/octet-stream' }), 'big.bin');
  const j = await (await call('/api/upload', { method: 'POST', body: form })).json();
  const n = db.prepare('SELECT COUNT(*) AS n FROM chunks WHERE id = ?').get(j.id).n;
  check(n === 3, '3.4 MB stored in 3 chunks (got ' + n + ')');
  const dl = await call('/api/file/' + j.id + '/download', { method: 'POST' });
  const got = new Uint8Array(await dl.arrayBuffer());
  let same = got.length === bytes.length;
  for (let i = 0; same && i < bytes.length; i++) if (got[i] !== bytes[i]) same = false;
  check(same, '3.4 MB multi-chunk round trip exact');
  await call('/api/file/' + j.id + '/delete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: j.deleteToken }) });
  check(db.prepare('SELECT COUNT(*) AS n FROM chunks WHERE id = ?').get(j.id).n === 0, 'delete removes all chunks');
}

// 16. encrypted file: download does not count or burn until the browser acks; wrong password leaves file intact
{
  const enc = new TextEncoder();
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const base = await crypto.subtle.importKey('raw', enc.encode('pw123'), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: 150000, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode('burn me')));
  const b64 = (u8) => btoa(String.fromCharCode(...u8));
  const form = new FormData();
  form.append('file', new Blob([ct], { type: 'application/octet-stream' }), 'sec.txt');
  form.append('name', 'sec.txt');
  form.append('type', 'text/plain');
  form.append('enc', '1');
  form.append('salt', b64(salt));
  form.append('iv', b64(iv));
  form.append('burn', '1');
  const j = await (await call('/api/upload', { method: 'POST', body: form })).json();
  for (let i = 0; i < 3; i++) {
    const r = await call('/api/file/' + j.id + '/download', { method: 'POST' });
    check(r.status === 200, 'encrypted fetch #' + (i + 1) + ' still works before ack (wrong password does not burn)');
  }
  const m1 = await (await call('/api/file/' + j.id)).json();
  check(m1.downloads === 0, 'encrypted fetch does not count a download');
  const ack = await call('/api/file/' + j.id + '/ack', { method: 'POST' });
  const aj = await ack.json();
  check(ack.status === 200 && aj.ok === true && aj.removed === true, 'ack after decrypt counts and removes burn file');
  const after = await call('/api/file/' + j.id + '/download', { method: 'POST' });
  check(after.status === 404, 'acked burn file is gone');
}

// 17. inline text page view never consumes a burn/maxDownloads file
{
  const form = new FormData();
  form.append('file', new Blob(['one shot text'], { type: 'text/plain' }), 'burn.txt');
  form.append('burn', '1');
  const j = await (await call('/api/upload', { method: 'POST', body: form })).json();
  for (let i = 0; i < 4; i++) await call('/d/' + j.id);
  const m = await (await call('/api/file/' + j.id)).json();
  check(m.downloads === 0, 'page views do not count downloads');
  const dl = await call('/api/file/' + j.id + '/download', { method: 'POST' });
  check(dl.status === 200, 'download works after previews');
  const again = await call('/api/file/' + j.id + '/download', { method: 'POST' });
  check(again.status === 404, 'burn happens on real download');
}

// 18. scheduled cleanup removes expired rows
{
  const form = new FormData();
  form.append('file', new Blob(['old file'], { type: 'text/plain' }), 'old.txt');
  const j = await (await call('/api/upload', { method: 'POST', body: form })).json();
  db.prepare('UPDATE meta SET expires = ? WHERE id = ?').run(Date.now() - 5000, j.id);
  await worker.scheduled({}, env);
  check(db.prepare('SELECT COUNT(*) AS n FROM meta WHERE id = ?').get(j.id).n === 0, 'scheduled cleanup deletes expired meta');
  check(db.prepare('SELECT COUNT(*) AS n FROM chunks WHERE id = ?').get(j.id).n === 0, 'scheduled cleanup deletes expired chunks');
}

// 19. text page inline script saves the file via blob
{
  const form = new FormData();
  form.append('file', new Blob(['save me'], { type: 'text/plain' }), 's.txt');
  const j = await (await call('/api/upload', { method: 'POST', body: form })).json();
  const html = await (await call('/d/' + j.id)).text();
  check(html.includes('saveBlob(blob') && html.includes('a.download = name'), 'inline text page download saves a real file');
  check(html.indexOf('open source on GitHub') > 0 && html.indexOf('github.com/yooohubyooodev-serverscript/file42') > 0, 'page links to the open source repo');
  const djs2 = html.slice(html.indexOf('<script>') + 8, html.lastIndexOf('</script>'));
  try {
    new Function(djs2);
    check(true, 'inline text page script parses');
  } catch (e) {
    check(false, 'inline text page script parses: ' + e.message);
  }
  await call('/api/file/' + j.id + '/delete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: j.deleteToken }) });
}

// 20. limited text file is hidden behind a button; unlimited text still shows inline
{
  const form = new FormData();
  form.append('file', new Blob(['hidden secret text'], { type: 'text/plain' }), 'h.txt');
  form.append('maxDownloads', '1');
  const j = await (await call('/api/upload', { method: 'POST', body: form })).json();
  const html = await (await call('/d/' + j.id)).text();
  check(html.includes('Open text file') && !html.includes('hidden secret text'), 'limited text is not in the page source');
  const js = html.slice(html.indexOf('<script>') + 8, html.lastIndexOf('</script>'));
  try { new Function(js); check(true, 'limited text script parses'); } catch (e) { check(false, 'limited text script parses: ' + e.message); }
  const dl = await call('/api/file/' + j.id + '/download', { method: 'POST' });
  check(dl.status === 200 && (await dl.text()) === 'hidden secret text', 'button flow fetches the text');
  const gone = await call('/api/file/' + j.id + '/download', { method: 'POST' });
  check(gone.status === 404, 'maxDownloads=1 hides the text after first open');
}

// 21. encrypted file: fetch cap stops unlimited ciphertext pulls
{
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array([1, 2, 3, 4, 5])], { type: 'application/octet-stream' }), 'c.bin');
  form.append('enc', '1');
  form.append('salt', 'c2FsdA==');
  form.append('iv', 'aXY=');
  const j = await (await call('/api/upload', { method: 'POST', body: form })).json();
  let statuses = [];
  for (let i = 0; i < 11; i++) {
    const r = await call('/api/file/' + j.id + '/download', { method: 'POST' });
    statuses.push(r.status);
  }
  check(statuses.slice(0, 10).every((x) => x === 200), '10 encrypted fetches allowed');
  check(statuses[10] === 429, '11th encrypted fetch refused (429)');
  check(db.prepare('SELECT COUNT(*) AS n FROM meta WHERE id = ?').get(j.id).n === 1, 'file still exists after fetch cap (not burned)');
  const del = await call('/api/file/' + j.id + '/delete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: j.deleteToken }) });
  check(del.status === 200, 'cleanup delete ok');
}

console.log(failures === 0 ? '\nALL PASS' : '\nFAILURES: ' + failures);
process.exit(failures ? 1 : 0);
