// file42 — open-source temporary file sharing with 42-character unguessable links.
// Cloudflare Worker + Workers KV. See README.md.

const ID_LENGTH = 42;
const ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const MAX_BYTES = 20 * 1024 * 1024; // 20 MB (KV value limit is 25 MB)
const MAX_INLINE_TEXT = 1024 * 1024; // show text/plain inline up to 1 MB
const MIN_TTL = 3600;
const MAX_TTL = 30 * 24 * 3600;
const DEFAULT_TTL = 24 * 3600;
const EXPIRY_PRESETS = {
  '1h': 3600,
  '6h': 21600,
  '12h': 43200,
  '24h': 86400,
  '3d': 259200,
  '7d': 604800,
  '14d': 1209600,
  '30d': 2592000,
};

// ---------- helpers ----------

function randomId(len = ID_LENGTH) {
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < len; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
  return out;
}

function randomToken() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return base64url(bytes);
}

function base64url(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function sha256hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra },
  });
}

function humanSize(n) {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(2) + ' MB';
}

function parseTtl(raw) {
  if (raw == null || raw === '') return DEFAULT_TTL;
  const key = String(raw).trim().toLowerCase();
  if (EXPIRY_PRESETS[key] != null) return EXPIRY_PRESETS[key];
  const unit = key.match(/^(\d+)([smhd])$/);
  let secs;
  if (unit) {
    const mult = { s: 1, m: 60, h: 3600, d: 86400 }[unit[2]];
    secs = Number(unit[1]) * mult;
  } else {
    const n = Number(key);
    if (!Number.isFinite(n)) return null;
    secs = Math.round(n);
  }
  if (secs < MIN_TTL || secs > MAX_TTL) return null;
  return secs;
}

function sanitizeFileName(name) {
  let out = String(name || 'file').replace(/[\u0000-\u001f\\\/]/g, '_').trim();
  if (!out) out = 'file';
  if (out.length > 180) out = out.slice(0, 180);
  return out;
}

// ---------- styles ----------

const BASE_CSS = `
:root{color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;background:#0a0a0a;color:#e5e5e5;font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;min-height:100vh}
main{max-width:640px;margin:0 auto;padding:28px 18px 56px}
a{color:#7dd3fc;text-decoration:none}
h1{font-size:22px;margin:0 0 4px;letter-spacing:-.02em}
h1 span{color:#7dd3fc}
.sub{color:#8a8a8a;font-size:13px;margin:0 0 22px}
.card{background:#141414;border:1px solid #242424;border-radius:14px;padding:18px;margin-bottom:14px}
.drop{border:1.5px dashed #333;border-radius:12px;padding:26px 14px;text-align:center;color:#9a9a9a;cursor:pointer}
.drop.over{border-color:#7dd3fc;color:#e5e5e5;background:#0e1a20}
.drop strong{display:block;color:#e5e5e5;margin-bottom:4px;font-size:15px}
label{display:block;font-size:12px;color:#8a8a8a;margin:12px 0 5px;text-transform:uppercase;letter-spacing:.04em}
input[type=text],input[type=password],input[type=number],select{width:100%;background:#0e0e0e;border:1px solid #2a2a2a;color:#e5e5e5;border-radius:9px;padding:11px 12px;font-size:15px}
input[type=file]{display:none}
.row{display:flex;gap:10px}.row>div{flex:1}
.check{display:flex;align-items:center;gap:8px;margin-top:14px;color:#cfcfcf;font-size:14px}
.check input{width:18px;height:18px;accent-color:#7dd3fc}
button{width:100%;margin-top:18px;background:#e5e5e5;color:#0a0a0a;border:0;border-radius:10px;padding:13px;font-size:15px;font-weight:600;cursor:pointer}
button:disabled{opacity:.45;cursor:default}
button.ghost{background:#1f1f1f;color:#e5e5e5;border:1px solid #2e2e2e}
.progress{height:6px;background:#1c1c1c;border-radius:99px;overflow:hidden;margin-top:14px;display:none}
.progress i{display:block;height:100%;width:0;background:#7dd3fc;transition:width .15s}
.msg{font-size:13px;margin-top:10px;color:#8a8a8a;word-break:break-word}
.msg.err{color:#f87171}.msg.ok{color:#4ade80}
.out{display:none}
.out .label{font-size:11px;color:#8a8a8a;text-transform:uppercase;letter-spacing:.05em}
.linkbox{display:flex;gap:8px;margin-top:6px}
.linkbox input{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}
.copy{width:auto;margin:0;padding:0 14px;font-size:13px;background:#1f1f1f;color:#e5e5e5;border:1px solid #2e2e2e;border-radius:9px}
.filelist{font-size:13px;color:#bdbdbd;margin:12px 0 0;padding:0;list-style:none}
.filelist li{display:flex;justify-content:space-between;gap:10px;padding:5px 0;border-top:1px solid #1e1e1e}
.filelist li:first-child{border-top:0}
.meta{font-size:13px;color:#8a8a8a;margin-top:10px}
pre.text{background:#101010;border:1px solid #1f1f1f;border-radius:10px;padding:14px;white-space:pre-wrap;word-break:break-word;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px;max-height:70vh;overflow:auto;margin:14px 0 0}
.foot{color:#555;font-size:12px;text-align:center;margin-top:26px}
`;

const PAGE_HEAD = (title) => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="theme-color" content="#0a0a0a"><meta name="robots" content="noindex,nofollow"><title>${esc(title)}</title><style>${BASE_CSS}</style></head><body><main>`;

const REPO_URL = 'https://github.com/yooohubyooodev-serverscript/file42';
const PAGE_FOOT = `<div class="foot">file42 · <a href="${REPO_URL}" target="_blank" rel="noopener">open source on GitHub</a> · links cannot be guessed</div></main></body></html>`;

// ---------- upload page ----------

function uploadPage() {
  return `${PAGE_HEAD('file42 — share a file')}
<h1>file<span>42</span></h1>
<p class="sub">Temporary file sharing. Every link is a 42-character unguessable id.</p>
<div class="card">
  <div class="drop" id="drop">
    <strong>Drop files here</strong>
    or tap to choose. Multiple files become one ZIP.
    <input type="file" id="file" multiple>
  </div>
  <ul class="filelist" id="list"></ul>
  <div class="row">
    <div>
      <label for="expiry">Expires</label>
      <select id="expiry">
        <option value="1h">1 hour</option>
        <option value="6h">6 hours</option>
        <option value="12h">12 hours</option>
        <option value="24h" selected>24 hours</option>
        <option value="3d">3 days</option>
        <option value="7d">7 days</option>
        <option value="14d">14 days</option>
        <option value="30d">30 days</option>
      </select>
    </div>
    <div>
      <label for="maxdl">Max downloads</label>
      <input type="number" id="maxdl" min="1" max="1000" placeholder="unlimited">
    </div>
  </div>
  <label for="password">Password (optional, encrypts in your browser)</label>
  <input type="password" id="password" autocomplete="new-password" placeholder="leave empty for no password">
  <div class="check"><input type="checkbox" id="burn"><span>Burn after reading (delete after first download)</span></div>
  <button id="upload" disabled>Upload</button>
  <div class="progress" id="prog"><i></i></div>
  <div class="msg" id="msg"></div>
</div>
<div class="card out" id="out">
  <div class="label">Share link</div>
  <div class="linkbox"><input type="text" id="shareLink" readonly><button class="copy" id="copyShare">Copy</button></div>
  <div class="label" style="margin-top:16px">Delete link (keep it private)</div>
  <div class="linkbox"><input type="text" id="delLink" readonly><button class="copy" id="copyDel">Copy</button></div>
  <div class="meta" id="metaOut"></div>
</div>
${PAGE_FOOT.replace('</main></body></html>', '')}
<script>
(function(){
  var files = [];
  var drop = document.getElementById('drop');
  var input = document.getElementById('file');
  var list = document.getElementById('list');
  var btn = document.getElementById('upload');
  var msg = document.getElementById('msg');
  var prog = document.getElementById('prog');
  var bar = prog.querySelector('i');

  function setFiles(f){
    files = Array.prototype.slice.call(f || []);
    list.innerHTML = '';
    var total = 0;
    files.forEach(function(x){
      total += x.size;
      var li = document.createElement('li');
      var a = document.createElement('span'); a.textContent = x.name;
      var b = document.createElement('span'); b.textContent = fmt(x.size); b.style.color = '#777';
      li.appendChild(a); li.appendChild(b); list.appendChild(li);
    });
    btn.disabled = files.length === 0;
    msg.textContent = files.length ? files.length + ' file' + (files.length > 1 ? 's · ' : ' · ') + fmt(total) : '';
    msg.className = 'msg';
  }
  function fmt(n){
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1048576).toFixed(2) + ' MB';
  }
  drop.addEventListener('click', function(){ input.click(); });
  input.addEventListener('change', function(){ setFiles(input.files); });
  drop.addEventListener('dragover', function(e){ e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', function(){ drop.classList.remove('over'); });
  drop.addEventListener('drop', function(e){ e.preventDefault(); drop.classList.remove('over'); setFiles(e.dataTransfer.files); });

  // ---- store-only ZIP (no compression) ----
  var CRC_TABLE = null;
  function crcTable(){
    if (CRC_TABLE) return CRC_TABLE;
    var t = new Uint32Array(256);
    for (var n = 0; n < 256; n++){
      var c = n;
      for (var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[n] = c >>> 0;
    }
    CRC_TABLE = t; return t;
  }
  function crc32(u8){
    var t = crcTable(), c = 0xFFFFFFFF;
    for (var i = 0; i < u8.length; i++) c = t[(c ^ u8[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }
  function makeZip(entries){
    var enc = new TextEncoder();
    var chunks = [], central = [], offset = 0;
    entries.forEach(function(e){
      var name = enc.encode(e.name);
      var data = e.data;
      var crc = crc32(data);
      var lh = new DataView(new ArrayBuffer(30));
      lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true);
      lh.setUint16(8, 0, true); lh.setUint16(10, 0, true); lh.setUint16(12, 0, true);
      lh.setUint32(14, crc, true); lh.setUint32(18, data.length, true); lh.setUint32(22, data.length, true);
      lh.setUint16(26, name.length, true); lh.setUint16(28, 0, true);
      chunks.push(new Uint8Array(lh.buffer), name, data);
      var ch = new DataView(new ArrayBuffer(46));
      ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true);
      ch.setUint16(8, 0x0800, true); ch.setUint16(10, 0, true); ch.setUint16(12, 0, true); ch.setUint16(14, 0, true);
      ch.setUint32(16, crc, true); ch.setUint32(20, data.length, true); ch.setUint32(24, data.length, true);
      ch.setUint16(28, name.length, true); ch.setUint32(42, offset, true);
      central.push(new Uint8Array(ch.buffer), name);
      offset += 30 + name.length + data.length;
    });
    var cdSize = central.reduce(function(s, c){ return s + c.length; }, 0);
    var eocd = new DataView(new ArrayBuffer(22));
    eocd.setUint32(0, 0x06054b50, true);
    eocd.setUint16(8, entries.length, true); eocd.setUint16(10, entries.length, true);
    eocd.setUint32(12, cdSize, true); eocd.setUint32(16, offset, true);
    var all = chunks.concat(central, [new Uint8Array(eocd.buffer)]);
    var size = all.reduce(function(s, c){ return s + c.length; }, 0);
    var out = new Uint8Array(size), p = 0;
    all.forEach(function(c){ out.set(c, p); p += c.length; });
    return out;
  }

  // ---- password encryption (AES-GCM + PBKDF2, all in the browser) ----
  function b64(u8){
    var s = '';
    for (var i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]);
    return btoa(s);
  }
  async function encryptBytes(bytes, password){
    var enc = new TextEncoder();
    var salt = crypto.getRandomValues(new Uint8Array(16));
    var iv = crypto.getRandomValues(new Uint8Array(12));
    var base = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveKey']);
    var key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt: salt, iterations: 150000, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
    var ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, key, bytes));
    return { data: ct, salt: b64(salt), iv: b64(iv) };
  }

  btn.addEventListener('click', async function(){
    if (!files.length) return;
    btn.disabled = true;
    msg.className = 'msg'; msg.textContent = 'Preparing...';
    try {
      var entries = [];
      for (var i = 0; i < files.length; i++){
        entries.push({ name: files[i].name, data: new Uint8Array(await files[i].arrayBuffer()) });
      }
      var name, blob, bytes;
      if (entries.length === 1){
        name = entries[0].name; bytes = entries[0].data;
      } else {
        name = 'files-' + Date.now() + '.zip'; bytes = makeZip(entries);
      }
      var password = document.getElementById('password').value;
      var form = new FormData();
      var mime = files.length === 1 && files[0].type ? files[0].type : 'application/octet-stream';
      var payload = new Blob([bytes], { type: mime });
      if (password){
        msg.textContent = 'Encrypting...';
        var r = await encryptBytes(bytes, password);
        payload = new Blob([r.data], { type: 'application/octet-stream' });
        form.append('enc', '1');
        form.append('salt', r.salt);
        form.append('iv', r.iv);
        mime = 'application/octet-stream';
      }
      form.append('file', payload, name);
      form.append('name', name);
      form.append('type', mime);
      form.append('expires', document.getElementById('expiry').value);
      var maxdl = document.getElementById('maxdl').value;
      if (maxdl) form.append('maxDownloads', maxdl);
      if (document.getElementById('burn').checked) form.append('burn', '1');

      prog.style.display = 'block'; bar.style.width = '0%';
      msg.textContent = 'Uploading...';
      var xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/upload');
      xhr.upload.onprogress = function(e){ if (e.lengthComputable) bar.style.width = Math.round(e.loaded / e.total * 100) + '%'; };
      xhr.onload = function(){
        prog.style.display = 'none';
        var data = null;
        try { data = JSON.parse(xhr.responseText); } catch (e) {}
        if (xhr.status >= 200 && xhr.status < 300 && data && data.id){
          var base = location.origin;
          document.getElementById('shareLink').value = base + '/d/' + data.id;
          document.getElementById('delLink').value = base + '/d/' + data.id + '#delete=' + data.deleteToken;
          document.getElementById('metaOut').textContent = 'Expires ' + new Date(data.expiresAt).toLocaleString() + ' · ' + data.id.length + '-character id';
          document.getElementById('out').style.display = 'block';
          document.getElementById('out').className = 'card out';
          msg.className = 'msg ok'; msg.textContent = 'Uploaded.';
          btn.disabled = false;
        } else {
          msg.className = 'msg err'; msg.textContent = (data && (data.error || data.message)) || ('Upload failed (' + xhr.status + ')');
          btn.disabled = false;
        }
      };
      xhr.onerror = function(){ prog.style.display = 'none'; msg.className = 'msg err'; msg.textContent = 'Network error'; btn.disabled = false; };
      xhr.send(form);
    } catch (err) {
      prog.style.display = 'none';
      msg.className = 'msg err'; msg.textContent = String(err && err.message || err);
      btn.disabled = false;
    }
  });

  function wireCopy(btnId, inputId){
    document.getElementById(btnId).addEventListener('click', function(){
      var el = document.getElementById(inputId);
      el.select();
      if (navigator.clipboard) navigator.clipboard.writeText(el.value).catch(function(){});
      else document.execCommand('copy');
      var b = document.getElementById(btnId), old = b.textContent;
      b.textContent = 'Copied'; setTimeout(function(){ b.textContent = old; }, 1200);
    });
  }
  wireCopy('copyShare', 'shareLink');
  wireCopy('copyDel', 'delLink');
})();
</script></body></html>`;
}

// ---------- download page ----------

function downloadPage(meta, inlineText, deleteTokenHashKnown) {
  const expired = meta.expired;
  const enc = !!meta.enc;
  const limited = !!meta.burn || meta.maxDownloads != null;
  const body = [];
  body.push(`<h1>file<span>42</span></h1><p class="sub">Shared file</p><div class="card">`);
  body.push(`<div style="font-size:17px;font-weight:600;word-break:break-all">${esc(meta.name)}</div>`);
  body.push(`<div class="meta">${humanSize(meta.size)} · expires ${esc(new Date(meta.expiresAt).toLocaleString())}`);
  if (meta.maxDownloads != null) body.push(` · ${meta.downloads}/${meta.maxDownloads} downloads`);
  if (meta.burn) body.push(` · deletes after first download`);
  if (enc) body.push(` · password protected`);
  body.push(`</div>`);

  if (expired || meta.gone) {
    body.push(`<div class="msg err">This file is gone.</div>`);
  } else if (meta.limitedText) {
    body.push(`<div class="msg">This text file has a download limit. Open it to read and count one download.</div>`);
    body.push(`<button id="dl">Open text file</button><div class="msg" id="dmsg"></div>`);
  } else if (inlineText != null) {
    // Direct inline display of plain-text files (read once, counts as download)
    body.push(`<pre class="text">${esc(inlineText)}</pre>`);
    body.push(`<button class="ghost" id="dl">Download</button>`);
  } else {
    if (enc) {
      body.push(`<label for="pw">Password</label><input type="password" id="pw" autocomplete="off" placeholder="enter password">`);
    }
    body.push(`<button id="dl">${enc ? 'Decrypt and download' : 'Download'}</button>`);
    if (limited && !enc) body.push(`<div class="msg">Heads up: this file may disappear after it is downloaded.</div>`);
  }
  body.push(`</div>`);

  const hasInline = inlineText != null;
  const limitedText = !!meta.limitedText;
  const metaJson = JSON.stringify({
    id: meta.id, name: meta.name, type: meta.type, enc: enc, salt: meta.salt || null, iv: meta.iv || null,
    burn: !!meta.burn, maxDownloads: meta.maxDownloads == null ? null : meta.maxDownloads,
  }).replace(/</g, '\\u003c');

  const script = limitedText ? `
(function(){
  var btn = document.getElementById('dl');
  var msg = document.getElementById('dmsg');
  btn.addEventListener('click', async function(){
    btn.disabled = true;
    try {
      var res = await fetch('/api/file/' + ${JSON.stringify(meta.id)} + '/download', { method: 'POST' });
      if (!res.ok){ msg.className = 'msg err'; msg.textContent = 'File is gone: ' + await res.text(); return; }
      var blob = await res.blob();
      var text = await blob.text();
      var pre = document.createElement('pre');
      pre.className = 'text'; pre.textContent = text;
      document.querySelector('.card').appendChild(pre);
      saveBlob(blob, ${JSON.stringify(meta.name)});
      btn.textContent = 'Opened';
    } catch (e) { msg.className = 'msg err'; msg.textContent = 'Failed: ' + e; btn.disabled = false; }
  });
})();
function saveBlob(blob, name){
  var url = URL.createObjectURL(blob);
  var a = document.createElement('a');
  a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(function(){ URL.revokeObjectURL(url); }, 4000);
}
` : hasInline ? `
(function(){
  var btn = document.getElementById('dl');
  btn.addEventListener('click', async function(){
    btn.disabled = true;
    try {
      var res = await fetch('/api/file/' + ${JSON.stringify(meta.id)} + '/download', { method: 'POST' });
      if (!res.ok){ alert('Download failed: ' + await res.text()); btn.disabled = false; return; }
      var blob = await res.blob();
      saveBlob(blob, ${JSON.stringify(meta.name)});
      btn.textContent = 'Downloaded';
    } catch (e) { alert('Download failed: ' + e); btn.disabled = false; }
  });
})();
function saveBlob(blob, name){
  var url = URL.createObjectURL(blob);
  var a = document.createElement('a');
  a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(function(){ URL.revokeObjectURL(url); }, 4000);
}
` : `
var META = ${metaJson};
function b64ToBytes(s){
  var bin = atob(s), out = new Uint8Array(bin.length);
  for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
async function decrypt(buf, password){
  var enc = new TextEncoder();
  var base = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveKey']);
  var key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt: b64ToBytes(META.salt), iterations: 150000, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64ToBytes(META.iv) }, key, buf));
}
function saveBlob(blob, name){
  var url = URL.createObjectURL(blob);
  var a = document.createElement('a');
  a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(function(){ URL.revokeObjectURL(url); }, 4000);
}
document.getElementById('dl').addEventListener('click', async function(){
  var btn = this, msgEl = document.getElementById('dmsg');
  var pwEl = document.getElementById('pw');
  btn.disabled = true;
  try {
    var res = await fetch('/api/file/' + META.id + '/download', { method: 'POST' });
    if (!res.ok){
      var t = await res.text();
      alert('Download failed: ' + t);
      btn.disabled = false; return;
    }
    var buf = await res.arrayBuffer();
    var bytes = new Uint8Array(buf);
    if (META.enc){
      var pw = pwEl ? pwEl.value : '';
      if (!pw){ alert('Enter the password first'); btn.disabled = false; return; }
      try {
        bytes = await decrypt(bytes, pw);
      } catch (e) {
        alert('Wrong password, or the file is damaged.');
        btn.disabled = false; return;
      }
      if (META.type && META.type.indexOf('text/') === 0){
        var text = new TextDecoder().decode(bytes);
        var pre = document.createElement('pre'); pre.className = 'text'; pre.textContent = text;
        document.querySelector('.card').appendChild(pre);
      }
      // หลังถอดรหัสสำเร็จแล้วเท่านั้นจึงนับดาวน์โหลด (รหัสผิดไม่กินโควตา/ไม่ลบไฟล์)
      fetch('/api/file/' + META.id + '/ack', { method: 'POST' }).catch(function(){});
    }
    saveBlob(new Blob([bytes], { type: META.type || 'application/octet-stream' }), META.name);
    btn.textContent = 'Downloaded';
  } catch (e) {
    alert('Download failed: ' + e);
    btn.disabled = false;
  }
});
`;

  // delete link hash comes in the fragment (#delete=...) so it never reaches the server logs
  const delScript = `
(function(){
  var h = location.hash || '';
  var m = h.match(/delete=([A-Za-z0-9_-]+)/);
  if (!m) return;
  var card = document.createElement('div');
  card.className = 'card';
  card.innerHTML = '<div class="label" style="font-size:11px;color:#8a8a8a;text-transform:uppercase">Owner controls</div><button class="ghost" id="delBtn" style="margin-top:10px">Delete this file now</button><div class="msg" id="delMsg"></div>';
  document.querySelector('main').insertBefore(card, document.querySelector('.foot'));
  document.getElementById('delBtn').addEventListener('click', async function(){
    var res = await fetch('/api/file/' + ${JSON.stringify(meta.id)} + '/delete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: m[1] }) });
    var d = await res.json().catch(function(){ return {}; });
    document.getElementById('delMsg').textContent = res.ok ? 'Deleted.' : (d.error || 'Delete failed');
    if (res.ok) location.hash = '';
  });
})();
`;

  return `${PAGE_HEAD(meta.name + ' — file42')}${body.join('')}${PAGE_FOOT.replace('</main></body></html>', '')}<script>${script}${delScript}</script></body></html>`;
}

// ---------- storage (Cloudflare D1) ----------
// meta(id, json, expires) holds the JSON metadata; chunks(id, idx, data) holds the file bytes
// in pieces under D1's 2 MB row limit.

const CHUNK_BYTES = 1500000;

function toBytes(value) {
  if (value == null) return null;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (Array.isArray(value)) return Uint8Array.from(value);
  if (typeof value === 'string') {
    // some runtimes hand back base64 for BLOBs
    const bin = atob(value);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  return null;
}

async function getMeta(env, id) {
  const row = await env.DB.prepare('SELECT json FROM meta WHERE id = ?').bind(id).first();
  if (!row) return null;
  try {
    return JSON.parse(row.json);
  } catch {
    return null;
  }
}

async function putMeta(env, id, meta) {
  await env.DB.prepare('INSERT INTO meta (id, json, expires) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json, expires = excluded.expires')
    .bind(id, JSON.stringify(meta), meta.expiresAt)
    .run();
}

async function putFile(env, id, bytes, meta) {
  const stmts = [];
  const chunks = Math.max(1, Math.ceil(bytes.length / CHUNK_BYTES));
  for (let i = 0; i < chunks; i++) {
    const piece = bytes.subarray(i * CHUNK_BYTES, Math.min(bytes.length, (i + 1) * CHUNK_BYTES));
    stmts.push(env.DB.prepare('INSERT INTO chunks (id, idx, data) VALUES (?, ?, ?)').bind(id, i, piece));
  }
  stmts.push(env.DB.prepare('INSERT INTO meta (id, json, expires) VALUES (?, ?, ?)').bind(id, JSON.stringify(meta), meta.expiresAt));
  await env.DB.batch(stmts);
}

async function getFileBytes(env, id) {
  const res = await env.DB.prepare('SELECT data FROM chunks WHERE id = ? ORDER BY idx').bind(id).all();
  const rows = (res && res.results) || [];
  if (!rows.length) return null;
  const parts = rows.map((r) => toBytes(r.data));
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

async function deleteFile(env, id) {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM chunks WHERE id = ?').bind(id),
    env.DB.prepare('DELETE FROM meta WHERE id = ?').bind(id),
  ]);
}

// ---------- handlers ----------

async function handleUpload(request, env) {
  let form;
  try {
    form = await request.formData();
  } catch {
    return json({ error: 'Expected multipart/form-data' }, 400);
  }
  const file = form.get('file');
  if (!file || typeof file === 'string') return json({ error: 'Missing file field' }, 400);
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length === 0) return json({ error: 'Empty file' }, 400);
  if (bytes.length > MAX_BYTES) return json({ error: `File too large. Max ${humanSize(MAX_BYTES)}` }, 413);

  const ttl = parseTtl(form.get('expires') ?? form.get('expiresIn'));
  if (ttl == null) return json({ error: 'Invalid expiry' }, 400);

  let maxDownloads = null;
  const md = form.get('maxDownloads');
  if (md != null && md !== '') {
    const n = Number(md);
    if (!Number.isInteger(n) || n < 1 || n > 10000) return json({ error: 'Invalid maxDownloads' }, 400);
    maxDownloads = n;
  }
  const burn = form.get('burn') === '1' || form.get('burn') === 'true';
  const enc = form.get('enc') === '1';
  const salt = enc ? String(form.get('salt') || '') : '';
  const iv = enc ? String(form.get('iv') || '') : '';
  if (enc && (!salt || !iv)) return json({ error: 'Missing encryption parameters' }, 400);

  let name = form.get('name');
  if (!name && typeof file.name === 'string') name = file.name;
  name = sanitizeFileName(name);
  const type = String(form.get('type') || (enc ? 'application/octet-stream' : file.type || 'application/octet-stream'));

  const id = randomId();
  const deleteToken = randomToken();
  const now = Date.now();
  const meta = {
    id,
    name,
    type,
    size: bytes.length,
    enc,
    salt,
    iv,
    burn,
    maxDownloads,
    downloads: 0,
    createdAt: now,
    expiresAt: now + ttl * 1000,
    deleteTokenHash: await sha256hex(deleteToken),
  };

  await putFile(env, id, bytes, meta);

  return json({
    id,
    url: `${new URL(request.url).origin}/d/${id}`,
    deleteToken,
    name,
    size: bytes.length,
    expiresAt: meta.expiresAt,
  });
}

function isExpired(meta) {
  return !meta || Date.now() >= meta.expiresAt;
}

async function countDownload(env, id, meta) {
  meta.downloads = (meta.downloads || 0) + 1;
  const lastOne = meta.burn || (meta.maxDownloads != null && meta.downloads >= meta.maxDownloads);
  if (lastOne) {
    await deleteFile(env, id);
    return { downloads: meta.downloads, removed: true };
  }
  await putMeta(env, id, meta);
  return { downloads: meta.downloads, removed: false };
}

async function handleAck(request, env, id) {
  const meta = await getMeta(env, id);
  if (!meta || isExpired(meta)) {
    if (meta) await deleteFile(env, id);
    return json({ error: 'File not found' }, 404);
  }
  const res = await countDownload(env, id, meta);
  return json({ ok: true, downloads: res.downloads, removed: res.removed });
}

async function handleDownload(request, env, id) {
  const meta = await getMeta(env, id);
  if (meta && isExpired(meta)) {
    await deleteFile(env, id);
    return new Response('File expired', { status: 410, headers: { 'content-type': 'text/plain' } });
  }
  if (!meta) return new Response('File not found', { status: 404, headers: { 'content-type': 'text/plain' } });

  const data = await getFileBytes(env, id);
  if (!data) {
    await deleteFile(env, id);
    return new Response('File not found', { status: 404, headers: { 'content-type': 'text/plain' } });
  }
  // Encrypted files are only counted after the browser decrypts them (POST .../ack),
  // so a wrong password never consumes a download or a burn-after-reading file.
  // To stop unlimited ciphertext pulls (offline password guessing), each encrypted
  // fetch is limited: 5 per allowed download, or 10 by default.
  if (meta.enc) {
    meta.fetches = (meta.fetches || 0) + 1;
    const cap = meta.maxDownloads != null ? meta.maxDownloads * 5 : 10;
    if (meta.fetches > cap) {
      return new Response('Too many downloads for this file', { status: 429, headers: { 'content-type': 'text/plain' } });
    }
    await putMeta(env, id, meta);
  } else {
    await countDownload(env, id, meta);
  }

  const headers = {
    'content-type': meta.type || 'application/octet-stream',
    'content-length': String(data.length),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox",
    'content-disposition': `attachment; filename="${encodeURIComponent(meta.name).replace(/%20/g, ' ')}"; filename*=UTF-8''${encodeURIComponent(meta.name)}`,
  };
  return new Response(data, { status: 200, headers });
}

async function handleDelete(request, env, id) {
  let body = {};
  try {
    body = await request.json();
  } catch {}
  const token = String(body.token || request.headers.get('x-delete-token') || '');
  const meta = await getMeta(env, id);
  if (!meta) return json({ error: 'File not found' }, 404);
  if (!token || (await sha256hex(token)) !== meta.deleteTokenHash) return json({ error: 'Invalid delete token' }, 403);
  await deleteFile(env, id);
  return json({ deleted: true });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method.toUpperCase();

    if (method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET,POST,DELETE,OPTIONS',
          'access-control-allow-headers': 'content-type,x-delete-token',
        },
      });
    }

    try {
      if (path === '/health') return json({ ok: true, service: 'file42', idLength: ID_LENGTH });

      if (path === '/' && method === 'GET') {
        return new Response(uploadPage(), { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
      }

      if (path === '/api/upload' && method === 'POST') return await handleUpload(request, env);

      let m;
      if ((m = path.match(/^\/api\/file\/([A-Za-z0-9_-]+)$/)) && method === 'GET') {
        const meta = await getMeta(env, m[1]);
        if (!meta) return json({ error: 'File not found' }, 404);
        if (isExpired(meta)) {
          await deleteFile(env, m[1]);
          return json({ error: 'File expired' }, 410);
        }
        return json({
          id: meta.id, name: meta.name, type: meta.type, size: meta.size, enc: meta.enc,
          salt: meta.enc ? meta.salt : null, iv: meta.enc ? meta.iv : null,
          burn: meta.burn, maxDownloads: meta.maxDownloads, downloads: meta.downloads,
          createdAt: meta.createdAt, expiresAt: meta.expiresAt,
        });
      }

      if ((m = path.match(/^\/api\/file\/([A-Za-z0-9_-]+)\/download$/))) {
        if (method === 'POST' || method === 'GET') return await handleDownload(request, env, m[1]);
      }

      if ((m = path.match(/^\/api\/file\/([A-Za-z0-9_-]+)\/ack$/)) && method === 'POST') {
        return await handleAck(request, env, m[1]);
      }

      if ((m = path.match(/^\/api\/file\/([A-Za-z0-9_-]+)\/delete$/)) && method === 'POST') {
        return await handleDelete(request, env, m[1]);
      }
      if ((m = path.match(/^\/api\/file\/([A-Za-z0-9_-]+)$/)) && method === 'DELETE') {
        const token = url.searchParams.get('token') || request.headers.get('x-delete-token') || '';
        return await handleDelete(new Request(request.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }) }), env, m[1]);
      }

      if ((m = path.match(/^\/d\/([A-Za-z0-9_-]+)$/)) && method === 'GET') {
        return await handleDownloadPage(env, m[1]);
      }

      return json({ error: 'Not found' }, 404);
    } catch (err) {
      return json({ error: 'Server error: ' + String(err && err.message || err) }, 500);
    }
  },

  // Cron trigger (every hour): remove files whose expiry has passed.
  async scheduled(event, env) {
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare('DELETE FROM chunks WHERE id IN (SELECT id FROM meta WHERE expires <= ?)').bind(now),
      env.DB.prepare('DELETE FROM meta WHERE expires <= ?').bind(now),
    ]);
  },
};

async function handleDownloadPage(env, id) {
  const meta = await getMeta(env, id);
  const html = (body) => new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });

  if (!meta || isExpired(meta)) {
    if (meta) await deleteFile(env, id);
    return html(downloadPage({ id, name: 'Gone', size: 0, type: 'text/plain', expiresAt: Date.now() }, null) .replace('Shared file', 'Shared file').replace(/<div style="font-size:17px[^>]*>.*?<\/div>/, '<div style="font-size:17px;font-weight:600">File unavailable</div>'));
  }

  let inlineText = null;
  const isPlainText = !meta.enc && meta.type && meta.type.indexOf('text/') === 0 && meta.size <= MAX_INLINE_TEXT;
  const limited = !!meta.burn || meta.maxDownloads != null;
  if (isPlainText && limited) {
    // burn / max-download text files must not be readable without counting a download:
    // the text stays hidden behind a button that calls /download
    meta.limitedText = true;
    return html(downloadPage(meta, null));
  }
  if (isPlainText) {
    const data = await getFileBytes(env, id);
    if (!data) {
      await deleteFile(env, id);
      return html(downloadPage({ ...meta, expired: true }, null));
    }
    inlineText = new TextDecoder().decode(data);
    // Viewing the page does not count as a download: link preview bots would otherwise
    // burn single-download files. Only /download and the browser's ack count.
  }
  return html(downloadPage(meta, inlineText));
}
