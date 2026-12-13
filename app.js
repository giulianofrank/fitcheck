'use strict';

/* ---------- Konstanten ---------- */
const MY_STYLE = 'Mein Stil';
const STYLES = ['Casual', 'Streetwear', 'Old Money', 'Business', 'Sportlich', 'Minimalistisch', 'Elegant', 'Vintage'];
const CATEGORIES = {
  oberteil: 'Oberteil', hose: 'Hose/Rock', kleid: 'Kleid/Einteiler', jacke: 'Jacke/Mantel',
  schuhe: 'Schuhe', accessoire: 'Accessoire',
};
const DEFAULT_MODEL = 'gemini-3.5-flash-lite';
const BG_LIB = 'https://cdn.jsdelivr.net/npm/@imgly/background-removal@1.7.0/+esm';
const $ = (s) => document.querySelector(s);

/* ---------- IndexedDB ---------- */
const db = {
  _p: null,
  open() {
    this._p ??= new Promise((res, rej) => {
      const r = indexedDB.open('fitcheck', 1);
      r.onupgradeneeded = () => {
        r.result.createObjectStore('items', { keyPath: 'id' });
        r.result.createObjectStore('outfits', { keyPath: 'id' });
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    return this._p;
  },
  async tx(store, mode, fn) {
    const d = await this.open();
    return new Promise((res, rej) => {
      const t = d.transaction(store, mode);
      const out = fn(t.objectStore(store));
      t.oncomplete = () => res(out?.result ?? out);
      t.onerror = () => rej(t.error);
    });
  },
  all: (s) => db.tx(s, 'readonly', (st) => st.getAll()),
  put: (s, v) => db.tx(s, 'readwrite', (st) => st.put(v)),
  del: (s, id) => db.tx(s, 'readwrite', (st) => st.delete(id)),
  clear: (s) => db.tx(s, 'readwrite', (st) => st.clear()),
};

/* ---------- State ---------- */
const state = {
  items: [],
  outfits: [],
  style: localStorage.getItem('style') || MY_STYLE,
  catFilter: 'alle',
  current: null,
  review: [],
  busy: false,
  urls: new Map(),
};
const settings = {
  get key() { return localStorage.getItem('apiKey') || ''; },
  get model() { return localStorage.getItem('model') || DEFAULT_MODEL; },
  get bgModel() { return localStorage.getItem('bgModel') || 'isnet_fp16'; },
  get profile() { return localStorage.getItem('styleProfile') || ''; },
};
const feedback = {
  get list() { try { return JSON.parse(localStorage.getItem('feedback') || '[]'); } catch { return []; } },
  add(entry) { localStorage.setItem('feedback', JSON.stringify([entry, ...this.list].slice(0, 40))); },
};

function imgUrl(item) {
  if (!state.urls.has(item.id)) state.urls.set(item.id, URL.createObjectURL(item.image));
  return state.urls.get(item.id);
}
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), ms);
}
function showError(msg) {
  const box = $('#errorBox');
  box.querySelector('span').textContent = msg;
  box.style.display = 'flex';
}
$('#errorBox button').addEventListener('click', () => { $('#errorBox').style.display = 'none'; });
const needsAi = (i) => (i.ai === undefined ? i.name !== 'Neues Teil' : i.ai) === false;
function setStatus(msg) {
  const s = $('#procStatus');
  s.textContent = msg || '';
  s.style.display = msg ? 'block' : 'none';
}

/* ---------- Bildverarbeitung ---------- */
function toCanvas(src, max) {
  const scale = Math.min(1, max / Math.max(src.width, src.height));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(src.width * scale));
  c.height = Math.max(1, Math.round(src.height * scale));
  c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
  return c;
}
const canvasBlob = (c, type = 'image/jpeg', q = 0.88) => new Promise((res) => c.toBlob(res, type, q));
const blobToB64 = (blob) => new Promise((res) => {
  const r = new FileReader();
  r.onload = () => res(r.result.split(',')[1]);
  r.readAsDataURL(blob);
});
const blobToDataUrl = (blob) => new Promise((res) => {
  const r = new FileReader();
  r.onload = () => res(r.result);
  r.readAsDataURL(blob);
});

// box = [ymin, xmin, ymax, xmax] in 0..1000 (Gemini-Format)
function cropBox(canvas, box, pad = 0.04) {
  const [y0, x0, y1, x1] = box.map((v) => Math.min(1000, Math.max(0, Number(v) || 0)) / 1000);
  const W = canvas.width, H = canvas.height;
  const px = (x1 - x0) * W * pad + 6, py = (y1 - y0) * H * pad + 6;
  const sx = Math.max(0, Math.floor(x0 * W - px)), sy = Math.max(0, Math.floor(y0 * H - py));
  const sw = Math.min(W - sx, Math.ceil((x1 - x0) * W + 2 * px)), sh = Math.min(H - sy, Math.ceil((y1 - y0) * H + 2 * py));
  const c = document.createElement('canvas');
  c.width = Math.max(1, sw);
  c.height = Math.max(1, sh);
  c.getContext('2d').drawImage(canvas, sx, sy, sw, sh, 0, 0, sw, sh);
  return c;
}

// Freisteller aufräumen: halbtransparente Schleier entfernen, kleine Reste (Boden, Flusen) löschen,
// eng zuschneiden und auf max. Größe bringen. Liefert null, wenn kaum etwas übrig bleibt.
async function trimTransparent(pngBlob, max = 720) {
  const bmp = await createImageBitmap(pngBlob);
  const s0 = Math.min(1, 1400 / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(bmp.width * s0)); c.height = Math.max(1, Math.round(bmp.height * s0));
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(bmp, 0, 0, c.width, c.height);
  const W = c.width, H = c.height, N = W * H;
  const img = g.getImageData(0, 0, W, H), d = img.data;

  // 1. Alpha härten
  for (let i = 3; i < d.length; i += 4) { if (d[i] < 60) d[i] = 0; else if (d[i] > 210) d[i] = 255; }

  // 2. Zusammenhängende Flächen finden (4er-Nachbarschaft)
  const lab = new Int32Array(N), stack = new Int32Array(N), sizes = [0];
  let n = 0;
  for (let p = 0; p < N; p++) {
    if (lab[p] || !d[p * 4 + 3]) continue;
    n++; let top = 0, size = 0;
    stack[top++] = p; lab[p] = n;
    while (top) {
      const q = stack[--top]; size++;
      const x = q % W;
      if (x > 0 && !lab[q - 1] && d[(q - 1) * 4 + 3]) { lab[q - 1] = n; stack[top++] = q - 1; }
      if (x < W - 1 && !lab[q + 1] && d[(q + 1) * 4 + 3]) { lab[q + 1] = n; stack[top++] = q + 1; }
      if (q >= W && !lab[q - W] && d[(q - W) * 4 + 3]) { lab[q - W] = n; stack[top++] = q - W; }
      if (q < N - W && !lab[q + W] && d[(q + W) * 4 + 3]) { lab[q + W] = n; stack[top++] = q + W; }
    }
    sizes.push(size);
  }
  if (!n) return null;
  let biggest = 0;
  for (let k = 1; k <= n; k++) if (sizes[k] > biggest) biggest = sizes[k];
  // Behalten: Hauptteil + große Nebenflächen (z. B. zweiter Schuh, Hosenbein)
  const keep = new Uint8Array(n + 1);
  for (let k = 1; k <= n; k++) keep[k] = sizes[k] >= Math.max(biggest * 0.12, N * 0.002) ? 1 : 0;

  // 3. Rest löschen, Begrenzungsrahmen bestimmen
  let minX = W, minY = H, maxX = -1, maxY = -1, area = 0;
  for (let p = 0; p < N; p++) {
    if (!d[p * 4 + 3]) continue;
    if (!keep[lab[p]]) { d[p * 4 + 3] = 0; continue; }
    area++;
    const x = p % W, y = (p - x) / W;
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
  }
  if (area < N * 0.01) return null;
  g.putImageData(img, 0, 0);

  const w = maxX - minX + 1, h = maxY - minY + 1;
  const scale = Math.min(1, max / Math.max(w, h));
  const out = document.createElement('canvas');
  out.width = Math.max(1, Math.round(w * scale)); out.height = Math.max(1, Math.round(h * scale));
  out.getContext('2d').drawImage(c, minX, minY, w, h, 0, 0, out.width, out.height);
  return canvasBlob(out, 'image/png');
}

// Bild auf weißen Hintergrund legen (für Gemini und für erneutes Freistellen)
async function onWhite(blob, max = 1400, pad = 0) {
  const src = toCanvas(await createImageBitmap(blob), max);
  const c = document.createElement('canvas');
  const px = Math.round(Math.max(src.width, src.height) * pad);
  c.width = src.width + 2 * px; c.height = src.height + 2 * px;
  const g = c.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
  g.drawImage(src, px, px);
  return c;
}

let bgLib = null;
async function removeBg(blob) {
  bgLib ??= import(BG_LIB).catch((e) => { bgLib = null; throw e; });
  const m = await bgLib;
  const fn = m.removeBackground || m.default;
  return fn(blob, {
    model: settings.bgModel,
    output: { format: 'image/png' },
    progress: (key, cur, total) => {
      if (key.startsWith('fetch') && total > 5e6) setStatus(`Freistell-KI wird einmalig geladen… ${Math.round((cur / total) * 100)} %`);
    },
  });
}

/* ---------- Gemini ---------- */
// Beste verfügbare Flash-Variante wählen (Lite bevorzugt: großzügigstes Gratis-Kontingent)
const modelVersion = (m) => parseFloat((m.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] || 0);
function pickBest(models) {
  const usable = models.filter((m) => /^gemini-[\d.]+-flash(-lite)?$/.test(m));
  const byVer = (a, b) => modelVersion(b) - modelVersion(a);
  return usable.filter((m) => m.endsWith('-lite')).sort(byVer)[0] || usable.sort(byVer)[0] || null;
}
async function listModels(key = settings.key) {
  const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', { headers: { 'x-goog-api-key': key } });
  const d = await r.json();
  if (!r.ok) throw new Error(d?.error?.message || r.statusText);
  return d.models
    .filter((m) => m.supportedGenerationMethods?.includes('generateContent') && /gemini/.test(m.name) && /flash/.test(m.name) && !/image|tts|audio|live/.test(m.name))
    .map((m) => m.name.replace('models/', ''));
}

async function gemini(parts, temperature = 0.4, attempt = 0) {
  if (!settings.key) throw new Error('Kein API-Key. Trag ihn unter „Setup“ ein.');
  const model = settings.model;
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const generationConfig = { responseMimeType: 'application/json', temperature };
  if (/2\.5-flash/.test(model)) generationConfig.thinkingConfig = { thinkingBudget: 0 };
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': settings.key },
    body: JSON.stringify({ contents: [{ role: 'user', parts }], generationConfig }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data?.error?.message || res.statusText;

    // Modell abgeschaltet oder unbekannt: auf das empfohlene bzw. beste verfügbare Modell wechseln
    if (attempt < 2 && res.status !== 429 && /no longer available|not found|not supported|deprecated|update your code/i.test(msg)) {
      let next = msg.match(/use (?:models\/)?(gemini-[\w.-]+)/i)?.[1];
      if (!next) { try { next = pickBest(await listModels()); } catch { /* egal */ } }
      if (next && next !== model) {
        localStorage.setItem('model', next);
        renderModelSelect();
        toast(`Gemini-Modell gewechselt auf ${next}`, 3500);
        return gemini(parts, temperature, attempt + 1);
      }
    }

    // Gratis-Limit: pro Minute -> warten und erneut versuchen, pro Tag -> abbrechen
    if (res.status === 429) {
      const daily = /per ?day|PerDay|daily/i.test(msg + JSON.stringify(data?.error?.details || ''));
      if (!daily && attempt < 6) {
        const hint = (data?.error?.details || []).find((d) => d.retryDelay)?.retryDelay;
        const secs = Math.min(70, Math.ceil(parseFloat(hint) || 20) + 2);
        const prev = $('#procStatus').textContent;
        for (let t = secs; t > 0; t--) { setStatus(`Gratis-Limit pro Minute erreicht, geht in ${t} s automatisch weiter…`); await sleep(1000); }
        setStatus(prev);
        return gemini(parts, temperature, attempt + 1);
      }
      throw new Error(daily
        ? 'Tageslimit des Gratis-Kontingents erreicht. Morgen weitermachen, alles bisher Erkannte bleibt gespeichert.'
        : 'Gratis-Limit erreicht, bitte in ein paar Minuten nochmal probieren.');
    }
    throw new Error(`Gemini (${model}): ${msg}`);
  }
  const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
  try { return JSON.parse(text.replace(/^```(json)?|```$/g, '').trim()); } catch { throw new Error('Gemini hat keine gültige Antwort geliefert.'); }
}

function cleanMeta(r) {
  return {
    name: String(r.name || 'Kleidungsstück').slice(0, 60),
    category: CATEGORIES[r.category] ? r.category : 'accessoire',
    colors: Array.isArray(r.colors) ? r.colors.slice(0, 3).map(String) : [],
    styles: Array.isArray(r.styles) ? r.styles.filter((s) => STYLES.includes(s)) : [],
    formality: Math.min(5, Math.max(1, Number(r.formality) || 2)),
    warmth: ['leicht', 'mittel', 'warm'].includes(r.warmth) ? r.warmth : 'mittel',
  };
}

async function detectItems(jpegBlob) {
  const prompt = `Finde auf diesem Foto JEDES einzelne Kleidungsstück, jedes Paar Schuhe und jedes Accessoire (z. B. Cap, Mütze, Gürtel, Tasche, Sonnenbrille, Uhr, Kette, Schal).
Ein Paar Schuhe (linker UND rechter Schuh) ist IMMER genau EIN Eintrag mit EINER Box, die beide Schuhe umschließt. Niemals einzelne Schuhe eines Paares getrennt aufführen. Ignoriere Personen, Möbel, Boden, Bügel und Verpackungen. Teile, die stark verdeckt sind, trotzdem aufnehmen, solange man sie erkennt.
Antworte NUR mit einem JSON-Array, ein Objekt pro Teil:
[{
  "box_2d": [ymin, xmin, ymax, xmax] (ganze Zahlen 0-1000, eng um das Teil),
  "name": "kurzer deutscher Name, z. B. 'Navy Wollblazer'",
  "category": eines von ${JSON.stringify(Object.keys(CATEGORIES))},
  "colors": ["Hauptfarben auf Deutsch, max 3"],
  "styles": Teilmenge von ${JSON.stringify(STYLES)} (alle, zu denen es realistisch passt),
  "formality": 1 (sehr lässig) bis 5 (sehr formell),
  "warmth": "leicht" | "mittel" | "warm"
}]`;
  const r = await gemini([{ text: prompt }, { inline_data: { mime_type: 'image/jpeg', data: await blobToB64(jpegBlob) } }], 0.1);
  const list = Array.isArray(r) ? r : (r.items || r.objects || []);
  const dets = list
    .filter((d) => Array.isArray(d.box_2d) && d.box_2d.length === 4)
    .map((d) => ({ box: d.box_2d.map(Number), ...cleanMeta(d) }));
  return mergeShoePairs(dets);
}

// Gemini markiert Schuhe manchmal einzeln. Zwei ähnliche Schuhe nah beieinander = ein Paar.
function mergeShoePairs(dets) {
  const shoes = dets.filter((d) => d.category === 'schuhe');
  if (shoes.length < 2) return dets;
  const rest = dets.filter((d) => d.category !== 'schuhe');
  const area = ([y0, x0, y1, x1]) => Math.max(1, (y1 - y0) * (x1 - x0));
  const gap = (a, b) => Math.max(0, Math.max(a[1], b[1]) - Math.min(a[3], b[3]), Math.max(a[0], b[0]) - Math.min(a[2], b[2]));
  const sameColor = (a, b) => !a.colors.length || !b.colors.length
    || a.colors.some((c) => b.colors.some((k) => k.toLowerCase().includes(c.toLowerCase()) || c.toLowerCase().includes(k.toLowerCase())));
  const used = new Set();
  const out = [];
  for (const [i, a] of shoes.entries()) {
    if (used.has(i)) continue;
    let best = -1, bestGap = Infinity;
    for (const [j, b] of shoes.entries()) {
      if (j === i || used.has(j)) continue;
      const ratio = area(a.box) / area(b.box);
      const size = Math.max(a.box[2] - a.box[0], a.box[3] - a.box[1], b.box[2] - b.box[0], b.box[3] - b.box[1]);
      const g = gap(a.box, b.box);
      if (ratio > 0.4 && ratio < 2.5 && g < size * 0.8 && sameColor(a, b) && g < bestGap) { best = j; bestGap = g; }
    }
    used.add(i);
    if (best < 0) { out.push(a); continue; }
    used.add(best);
    const b = shoes[best];
    out.push({ ...a, box: [Math.min(a.box[0], b.box[0]), Math.min(a.box[1], b.box[1]), Math.max(a.box[2], b.box[2]), Math.max(a.box[3], b.box[3])],
      name: a.name.replace(/\b(linker|rechter|linke|rechte)\s+/i, '').replace(/^(Linker|Rechter) /, '').replace(/^./, (c) => c.toUpperCase()) });
  }
  return [...rest, ...out];
}

const shuffle = (a) => { a = [...a]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const pick = (a) => a[Math.floor(Math.random() * a.length)];
const itemById = (id) => state.items.find((i) => i.id === id);
const describe = (ids) => ids.map((id) => itemById(id)?.name).filter(Boolean).join(' + ');

async function aiOutfit(style, weather, occasion) {
  const catalog = shuffle(state.items).map((i) => ({
    id: i.id, name: i.name, category: i.category, colors: i.colors, styles: i.styles, formality: i.formality, warmth: i.warmth,
  }));
  const recent = state.outfits.slice(0, 5).map((o) => o.itemIds);
  const fb = feedback.list;
  const liked = fb.filter((f) => f.vote > 0).slice(0, 8).map((f) => f.desc);
  const disliked = fb.filter((f) => f.vote < 0).slice(0, 8).map((f) => f.desc);
  const profile = settings.profile.trim();
  const direction = style === MY_STYLE
    ? `Die Stilrichtung ist der persönliche Stil des Nutzers:\n"""${profile || 'Noch nicht beschrieben, nimm einen modernen, cleanen Casual-Look.'}"""`
    : `Die Stilrichtung ist "${style}".${profile ? `\nPersönlicher Geschmack des Nutzers (No-Gos und Vorlieben trotzdem beachten):\n"""${profile}"""` : ''}`;

  const prompt = `Du bist ein ehrlicher, stilsicherer Stylist. Stell aus diesem Kleiderschrank EIN Outfit zusammen.
${direction}
${weather ? `Wetter: ${weather}.` : ''} ${occasion ? `Anlass: ${occasion}.` : ''}

Regeln:
- Das Outfit MUSS klar erkennbar dieser Stilrichtung folgen. Wähle Teile, Farben und Formalität passend dazu. Lieber ein stimmiger Look als ein zufälliger.
- Basis: (oberteil + hose) ODER (kleid). Dazu schuhe, falls vorhanden.
- jacke, wenn sie den Look stärker macht oder das Wetter es verlangt.
- 1 bis 3 Accessoires (Gürtel, Cap, Sonnenbrille, Uhr, Tasche …), wenn passende da sind. Sie machen den Look komplett.
- Farben sollen harmonieren. Variiere, nimm nicht immer die naheliegendste Kombi.
- Vermeide diese zuletzt gezeigten Kombis: ${JSON.stringify(recent)}
${liked.length ? `- Diese Outfits fand der Nutzer gut, orientiere dich daran: ${JSON.stringify(liked)}` : ''}
${disliked.length ? `- Diese Outfits fand der Nutzer schlecht, vermeide Ähnliches: ${JSON.stringify(disliked)}` : ''}
- Wenn ein Teil nicht perfekt passt, nimm das Beste, was da ist, und sag es ehrlich in "why".
Zufallszahl für Variation: ${Math.floor(Math.random() * 1e6)}

Kleiderschrank: ${JSON.stringify(catalog)}

Antworte NUR mit JSON: {"itemIds": ["id", ...], "title": "kurzer, cooler Name fürs Outfit", "why": "1-2 Sätze auf Deutsch, du-Form, warum es zur Stilrichtung passt"}`;
  const r = await gemini([{ text: prompt }], 1.0);
  const ids = [...new Set((r.itemIds || []).filter((id) => itemById(id)))];
  if (!ids.length) throw new Error('Gemini hat keine passenden Teile gewählt.');
  return { itemIds: ids, title: r.title || style, why: r.why || '' };
}

function localOutfit(style, weather) {
  const pool = (cat) => {
    const all = state.items.filter((i) => i.category === cat);
    const fit = all.filter((i) => i.styles.includes(style));
    return fit.length ? fit : all;
  };
  const ids = [];
  const dresses = pool('kleid');
  const useDress = dresses.length && (!pool('oberteil').length || Math.random() < 0.3);
  if (useDress) ids.push(pick(dresses).id);
  else ['oberteil', 'hose'].forEach((c) => pool(c).length && ids.push(pick(pool(c)).id));
  if (pool('schuhe').length) ids.push(pick(pool('schuhe')).id);
  if (pool('jacke').length && (weather === 'kalt' || weather === 'regnerisch' || Math.random() < 0.4)) ids.push(pick(pool('jacke')).id);
  shuffle(pool('accessoire')).slice(0, Math.floor(Math.random() * 3)).forEach((a) => ids.push(a.id));
  return { itemIds: ids, title: `Zufalls-Fit: ${style}`, why: 'Ohne KI zusammengewürfelt. Mit API-Key folgt das Outfit deiner Stilrichtung.' };
}

/* ---------- Collage (Flatlay) ---------- */
// Positionen in % der Collage-Fläche (3:4)
function collageLayout(items) {
  const by = (c) => items.filter((i) => i.category === c);
  const placed = [];
  const put = (item, l, t, w, h, z = 1) => item && placed.push({ item, l, t, w, h, z });
  const [top] = by('oberteil'), [pants] = by('hose'), [dress] = by('kleid'), [jacket] = by('jacke'), [shoes] = by('schuhe');
  const side = [...by('accessoire'), ...by('oberteil').slice(1), ...by('hose').slice(1), ...by('jacke').slice(1), ...by('schuhe').slice(1), ...by('kleid').slice(1)];

  if (dress) {
    put(dress, 8, 4, 50, 64, 2);
    put(jacket, 44, 4, 30, 40, 1);
  } else {
    if (jacket) { put(top, 3, 3, 36, 36, 2); put(jacket, 36, 3, 38, 40, 1); }
    else put(top, 12, 3, 48, 38, 2);
    put(pants, 10, 39, 40, 58, 1);
  }
  put(shoes, 46, 72, 30, 22, 3);

  const n = side.length;
  const h = n ? Math.min(24, 90 / n) : 0;
  side.forEach((it, i) => put(it, 76, 4 + i * (h + 1.5), 22, h, 2));
  return placed;
}

function collageHtml(itemIds) {
  const items = itemIds.map(itemById).filter(Boolean);
  return `<div class="collage">${collageLayout(items).map((p) =>
    `<img src="${imgUrl(p.item)}" alt="${esc(p.item.name)}" title="${esc(p.item.name)}" class="${p.item.cutout ? 'cut' : 'photo'}"
      style="left:${p.l}%;top:${p.t}%;width:${p.w}%;height:${p.h}%;z-index:${p.z}">`).join('')}</div>`;
}

/* ---------- Rendering ---------- */
function renderStyleChips() {
  $('#styleChips').innerHTML = [MY_STYLE, ...STYLES].map((s) =>
    `<button class="chip ${s === state.style ? 'on' : ''} ${s === MY_STYLE ? 'mine' : ''}" data-style="${esc(s)}">${s === MY_STYLE ? '★ ' : ''}${esc(s)}</button>`).join('');
  $('#profileBox').open = state.style === MY_STYLE && !settings.profile;
}

function renderWardrobe() {
  const counts = { alle: state.items.length };
  state.items.forEach((i) => { counts[i.category] = (counts[i.category] || 0) + 1; });
  $('#catFilter').innerHTML = ['alle', ...Object.keys(CATEGORIES)]
    .filter((c) => c === 'alle' || counts[c])
    .map((c) => `<button class="chip ${c === state.catFilter ? 'on' : ''}" data-cat="${c}">${c === 'alle' ? 'Alle' : CATEGORIES[c]} ${counts[c] || 0}</button>`).join('');
  const list = state.items.filter((i) => state.catFilter === 'alle' || i.category === state.catFilter);
  $('#wardrobeGrid').innerHTML = list.map((i) => `
    <button class="tile white" data-id="${i.id}">
      <img src="${imgUrl(i)}" alt="${esc(i.name)}" loading="lazy" class="${i.cutout ? 'cut' : 'photo'}">
      <span class="tag">${esc(i.name)}</span>
    </button>`).join('');
  $('#wardrobeEmpty').style.display = state.items.length ? 'none' : 'block';
  const missing = state.items.filter(needsAi).length;
  const banner = $('#aiBanner');
  banner.style.display = missing ? 'block' : 'none';
  if (missing) {
    banner.querySelector('p').textContent = settings.key
      ? `${missing} ${missing === 1 ? 'Teil wurde' : 'Teile wurden'} noch nicht von der KI erkannt. Ohne Erkennung weiß die App nicht, was Hose, Schuhe oder Accessoire ist.`
      : `${missing} ${missing === 1 ? 'Teil wurde' : 'Teile wurden'} nicht erkannt, weil kein Gemini-Key gespeichert ist. Trag ihn unter „Setup“ ein, dann hier auf „Jetzt erkennen“.`;
    $('#reanalyzeBtn').disabled = !settings.key || state.busy;
  }
}

function outfitHtml(o, { saved = false } = {}) {
  return `<div class="outfit card">
    <h2>${esc(o.title)}</h2>
    <p>${esc(o.why)}</p>
    ${collageHtml(o.itemIds)}
    ${saved
      ? `<div class="meta">${esc(o.style)} · ${new Date(o.created).toLocaleDateString('de-DE')}</div>
         <div class="actions"><button class="btn small danger" data-del-outfit="${o.id}">Entfernen</button></div>`
      : `<div class="actions">
           <button class="btn vote" data-vote="1" title="Gefällt mir">👍</button>
           <button class="btn vote" data-vote="-1" title="Gefällt mir nicht">👎</button>
           <button class="btn" id="saveOutfit">♡ Speichern</button>
           <button class="btn primary" id="rerollBtn">Nochmal</button>
         </div>
         <div class="meta">${o.source === 'ai' ? `Von Gemini · Richtung: ${esc(o.style)}` : 'Zufallsmodus ohne KI'}</div>`}
  </div>`;
}

function renderSaved() {
  $('#savedList').innerHTML = state.outfits.map((o) => outfitHtml(o, { saved: true })).join('');
  $('#savedEmpty').style.display = state.outfits.length ? 'none' : 'block';
}

function updateRollHint() {
  const has = (c) => state.items.some((i) => i.category === c);
  let hint = '';
  const missing = state.items.filter(needsAi).length;
  if (!state.items.length) hint = 'Lade zuerst ein paar Teile im Schrank hoch.';
  else if (!settings.key && missing) hint = 'Deine Teile wurden noch nicht erkannt, weil kein Gemini-Key gespeichert ist. Trag ihn unter „Setup“ ein und tippe dann im Schrank auf „Jetzt erkennen“.';
  else if (missing) hint = `${missing} Teile sind noch nicht erkannt. Geh in den Schrank und tippe auf „Jetzt erkennen“.`;
  else if (!(has('oberteil') && has('hose')) && !has('kleid')) hint = 'Für ein komplettes Outfit fehlt noch ein Oberteil, eine Hose oder ein Kleid.';
  else if (!settings.key) hint = 'Ohne API-Key wird zufällig gewürfelt. Für Outfits in deinem Stil: Key unter „Setup“ eintragen.';
  else if (state.style === MY_STYLE && !settings.profile.trim()) hint = 'Tipp: Beschreib oben unter „Mein Stil“, wie du dich kleiden willst.';
  $('#rollHint').textContent = hint;
}

/* ---------- Upload-Pipeline ---------- */
async function processFiles(files) {
  if (state.busy) return toast('Moment, es wird noch verarbeitet.');
  state.busy = true;
  $('#uploadLabel').classList.add('disabled');
  let bgFailed = false;
  try {
    for (const [fi, file] of files.entries()) {
      const tag = files.length > 1 ? `Foto ${fi + 1}/${files.length}: ` : '';
      setStatus(`${tag}Foto wird geladen…`);
      let big;
      try { big = toCanvas(await createImageBitmap(file), 1800); } catch (e) { toast(`Foto nicht lesbar: ${e.message}`); continue; }

      let dets = [];
      if (settings.key) {
        setStatus(`${tag}KI sucht die einzelnen Teile…`);
        try { dets = await detectItems(await canvasBlob(toCanvas(big, 1024))); } catch (e) { showError(`KI-Erkennung fehlgeschlagen: ${e.message}`); }
      }
      const aiOk = dets.length > 0;
      if (!aiOk) dets = [{ box: [0, 0, 1000, 1000], ...cleanMeta({ name: 'Neues Teil', category: 'oberteil' }) }];

      for (const [di, d] of dets.entries()) {
        setStatus(`${tag}Hintergrund entfernen ${di + 1}/${dets.length}…`);
        const crop = cropBox(big, d.box);
        let image = null, cutout = false;
        if (!bgFailed) {
          try {
            image = await trimTransparent(await removeBg(await canvasBlob(crop, 'image/png')));
            cutout = !!image;
          } catch (e) {
            bgFailed = true;
            console.warn(e);
            toast('Freistellen hat nicht geklappt, Fotos werden normal gespeichert.', 4000);
          }
        }
        image ??= await canvasBlob(toCanvas(crop, 720));
        const original = await canvasBlob(toCanvas(crop, 1400), 'image/jpeg', 0.9);
        const { box, ...meta } = d;
        state.review.push({ id: uid(), ...meta, image, original, cutout, ai: aiOk, created: Date.now() + di, keep: true });
      }
    }
  } finally {
    state.busy = false;
    $('#uploadLabel').classList.remove('disabled');
    setStatus('');
  }
  if (state.review.length) openReview();
}

function openReview() {
  $('#reviewGrid').innerHTML = state.review.map((r) => `
    <button type="button" class="tile white ${r.keep ? 'keep' : 'drop'}" data-rid="${r.id}">
      <img src="${imgUrl(r)}" alt="" class="${r.cutout ? 'cut' : 'photo'}">
      <span class="check">${r.keep ? '✓' : ''}</span>
      <span class="tag">${esc(r.name)}</span>
    </button>`).join('');
  const n = state.review.filter((r) => r.keep).length;
  $('#reviewSave').textContent = `${n} ${n === 1 ? 'Teil' : 'Teile'} übernehmen`;
  $('#reviewTitle').textContent = `${state.review.length} ${state.review.length === 1 ? 'Teil' : 'Teile'} erkannt`;
  if (!$('#reviewSheet').open) $('#reviewSheet').showModal();
}
$('#reviewGrid').addEventListener('click', (e) => {
  const t = e.target.closest('[data-rid]');
  if (!t) return;
  const r = state.review.find((x) => x.id === t.dataset.rid);
  r.keep = !r.keep;
  openReview();
});
$('#reviewSheet').addEventListener('close', async () => {
  if ($('#reviewSheet').returnValue === 'save') {
    for (const r of state.review.filter((x) => x.keep)) {
      const { keep, ...item } = r;
      await db.put('items', item);
      state.items.unshift(item);
    }
    toast('Im Schrank gespeichert. Antippen zum Korrigieren.');
  }
  state.review.filter((r) => !r.keep || $('#reviewSheet').returnValue !== 'save').forEach((r) => {
    URL.revokeObjectURL(state.urls.get(r.id)); state.urls.delete(r.id);
  });
  state.review = [];
  state.items.sort((a, b) => b.created - a.created);
  renderWardrobe();
  updateRollHint();
});

// Bereits gespeicherte Teile nachträglich erkennen. Ein Foto mit mehreren Teilen wird dabei aufgeteilt.
async function reanalyze() {
  const todo = state.items.filter(needsAi);
  if (!todo.length || state.busy) return;
  state.busy = true;
  renderWardrobe();
  let done = 0, created = 0;
  try {
    for (const [n, item] of todo.entries()) {
      setStatus(`KI erkennt Foto ${n + 1}/${todo.length}…`);
      const big = toCanvas(await createImageBitmap(item.image), 1800);
      const white = document.createElement('canvas');
      white.width = big.width; white.height = big.height;
      const g = white.getContext('2d');
      g.fillStyle = '#fff'; g.fillRect(0, 0, white.width, white.height); g.drawImage(big, 0, 0);
      const dets = await detectItems(await canvasBlob(toCanvas(white, 1024)));
      if (!dets.length) continue;
      if (dets.length === 1) {
        const { box, ...meta } = dets[0];
        Object.assign(item, meta, { ai: true });
        await db.put('items', item);
      } else {
        for (const [di, d] of dets.entries()) {
          const crop = cropBox(big, d.box, 0.02);
          let image = item.cutout ? await trimTransparent(await canvasBlob(crop, 'image/png')) : null;
          image ??= await canvasBlob(toCanvas(crop, 720));
          const { box, ...meta } = d;
          const ni = { id: uid(), ...meta, image, cutout: item.cutout, ai: true, created: item.created + di + 1 };
          await db.put('items', ni);
          state.items.push(ni);
          created++;
        }
        await db.del('items', item.id);
        state.items = state.items.filter((i) => i !== item);
      }
      done++;
      state.items.sort((a, b) => b.created - a.created);
      renderWardrobe();
    }
    toast(created ? `Fertig: ${done} Fotos erkannt, ${created} einzelne Teile daraus gemacht.` : `Fertig: ${done} Teile erkannt.`, 4000);
  } catch (e) {
    showError(`KI-Erkennung fehlgeschlagen: ${e.message}`);
  } finally {
    state.busy = false;
    setStatus('');
    renderWardrobe();
    updateRollHint();
  }
}

/* ---------- Outfit ---------- */
async function roll() {
  const btn = $('#rollBtn');
  if (!state.items.length) return toast('Erst ein paar Teile hochladen.');
  btn.disabled = true;
  btn.textContent = 'Stylist denkt nach…';
  const weather = $('#weather').value;
  const occasion = $('#occasion').value.trim();
  let o;
  try {
    if (settings.key) o = { ...(await aiOutfit(state.style, weather, occasion)), source: 'ai' };
  } catch (e) {
    showError(`Outfit per KI fehlgeschlagen, deshalb zufällig gewürfelt: ${e.message}`);
  }
  o ??= { ...localOutfit(state.style, weather), source: 'local' };
  state.current = { ...o, style: state.style };
  $('#outfitResult').innerHTML = outfitHtml(state.current);
  btn.disabled = false;
  btn.textContent = 'Outfit würfeln';
}

async function saveCurrent() {
  if (!state.current) return;
  const o = { ...state.current, id: uid(), created: Date.now() };
  state.outfits.unshift(o);
  await db.put('outfits', o);
  renderSaved();
  toast('Outfit gespeichert');
  $('#saveOutfit').disabled = true;
}

function vote(v) {
  if (!state.current) return;
  feedback.add({ vote: v, style: state.current.style, desc: describe(state.current.itemIds), at: Date.now() });
  document.querySelectorAll('.vote').forEach((b) => { b.disabled = true; b.classList.toggle('on', Number(b.dataset.vote) === v); });
  toast(v > 0 ? 'Gemerkt, mehr davon.' : 'Gemerkt, sowas kommt seltener.');
}

/* ---------- Bearbeiten ---------- */
let editing = null;
function openItem(id) {
  editing = itemById(id);
  if (!editing) return;
  $('#sheetImg').src = imgUrl(editing);
  $('#undoImg').style.display = editing.prevImage ? '' : 'none';
  $('#sheetStatus').textContent = '';
  $('#fName').value = editing.name;
  $('#fCategory').innerHTML = Object.entries(CATEGORIES).map(([k, v]) => `<option value="${k}" ${k === editing.category ? 'selected' : ''}>${v}</option>`).join('');
  $('#fColors').value = editing.colors.join(', ');
  $('#fFormality').value = editing.formality;
  $('#fFormalVal').textContent = editing.formality;
  $('#fStyles').innerHTML = STYLES.map((s) => `<button type="button" class="chip ${editing.styles.includes(s) ? 'on' : ''}" data-s="${esc(s)}">${esc(s)}</button>`).join('');
  $('#itemSheet').showModal();
}
$('#itemSheet').addEventListener('close', async () => {
  const action = $('#itemSheet').returnValue;
  if (!editing) return;
  if (action === 'save') {
    editing.name = $('#fName').value.trim() || editing.name;
    editing.category = $('#fCategory').value;
    editing.colors = $('#fColors').value.split(',').map((s) => s.trim()).filter(Boolean);
    editing.formality = Number($('#fFormality').value);
    editing.styles = [...$('#fStyles').querySelectorAll('.chip.on')].map((b) => b.dataset.s);
    await db.put('items', editing);
  } else if (action === 'delete' && confirm(`„${editing.name}“ wirklich löschen?`)) {
    await db.del('items', editing.id);
    state.items = state.items.filter((i) => i !== editing);
  }
  editing = null;
  renderWardrobe();
  updateRollHint();
});
$('#fStyles').addEventListener('click', (e) => e.target.closest('.chip')?.classList.toggle('on'));

function fillForm(item) {
  $('#fName').value = item.name;
  $('#fCategory').value = item.category;
  $('#fColors').value = item.colors.join(', ');
  $('#fFormality').value = item.formality;
  $('#fFormalVal').textContent = item.formality;
  $('#fStyles').querySelectorAll('.chip').forEach((b) => b.classList.toggle('on', item.styles.includes(b.dataset.s)));
}
async function setItemImage(item, image, extra = {}) {
  item.prevImage = item.image;
  Object.assign(item, { image, ...extra });
  URL.revokeObjectURL(state.urls.get(item.id));
  state.urls.delete(item.id);
  await db.put('items', item);
  if (editing === item) {
    $('#sheetImg').src = imgUrl(item);
    $('#undoImg').style.display = '';
  }
  renderWardrobe();
}
// Hilfsfunktion: Werkzeug-Buttons sperren, Status anzeigen, Fehler abfangen
async function sheetTask(label, fn) {
  const btns = document.querySelectorAll('#itemTools button, #itemTools label');
  btns.forEach((b) => b.classList.add('disabled'));
  $('#sheetStatus').textContent = label;
  try { await fn(); $('#sheetStatus').textContent = 'Fertig.'; }
  catch (e) { $('#sheetStatus').textContent = `Fehler: ${e.message}`; }
  finally { btns.forEach((b) => b.classList.remove('disabled')); }
}
const biggestDet = (dets) => dets.slice().sort((a, b) =>
  (b.box[2] - b.box[0]) * (b.box[3] - b.box[1]) - (a.box[2] - a.box[0]) * (a.box[3] - a.box[1]))[0];

$('#reCutBtn').addEventListener('click', () => sheetTask('Hintergrund wird neu entfernt…', async () => {
  const item = editing;
  const src = item.original || await canvasBlob(await onWhite(item.image, 1400, 0.06), 'image/png');
  const png = await trimTransparent(await removeBg(src));
  if (!png) throw new Error('Danach war kaum noch etwas übrig. Probier „Neues Foto“.');
  await setItemImage(item, png, { cutout: true });
}));

$('#reDetectBtn').addEventListener('click', () => sheetTask('KI erkennt das Teil neu…', async () => {
  const item = editing;
  const dets = await detectItems(await canvasBlob(await onWhite(item.original || item.image, 1024, 0.04)));
  if (!dets.length) throw new Error('Die KI hat nichts erkannt.');
  const { box, ...meta } = biggestDet(dets);
  Object.assign(item, meta, { ai: true });
  await db.put('items', item);
  fillForm(item);
  renderWardrobe();
  updateRollHint();
}));

$('#newPhotoInput').addEventListener('change', (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  sheetTask('Neues Foto wird verarbeitet…', async () => {
    const item = editing;
    const big = toCanvas(await createImageBitmap(file), 1800);
    let box = [0, 0, 1000, 1000], meta = null;
    if (settings.key) {
      try {
        const dets = await detectItems(await canvasBlob(toCanvas(big, 1024)));
        if (dets.length) ({ box, ...meta } = biggestDet(dets));
      } catch (err) { showError(`KI-Erkennung fehlgeschlagen: ${err.message}`); }
    }
    const crop = cropBox(big, box);
    $('#sheetStatus').textContent = 'Hintergrund wird entfernt…';
    const png = await trimTransparent(await removeBg(await canvasBlob(crop, 'image/png')));
    const original = await canvasBlob(toCanvas(crop, 1400), 'image/jpeg', 0.9);
    await setItemImage(item, png || await canvasBlob(toCanvas(crop, 720)), { original, cutout: !!png, ...(meta ? { ...meta, ai: true } : {}) });
    fillForm(item);
    updateRollHint();
  });
});

$('#undoImg').addEventListener('click', async () => {
  const item = editing;
  if (!item?.prevImage) return;
  const cur = item.image;
  item.image = item.prevImage;
  item.prevImage = cur;
  URL.revokeObjectURL(state.urls.get(item.id));
  state.urls.delete(item.id);
  await db.put('items', item);
  $('#sheetImg').src = imgUrl(item);
  $('#sheetStatus').textContent = 'Vorheriges Bild wiederhergestellt.';
  renderWardrobe();
});

/* ---------- Radierer ---------- */
const eraser = { item: null, canvas: null, ctx: null, undo: [], drawing: false, last: null };
$('#eraseBtn').addEventListener('click', async () => {
  const item = editing;
  const bmp = await createImageBitmap(item.image);
  const c = $('#eraseCanvas');
  c.width = bmp.width; c.height = bmp.height;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.clearRect(0, 0, c.width, c.height);
  ctx.drawImage(bmp, 0, 0);
  Object.assign(eraser, { item, canvas: c, ctx, undo: [], drawing: false, last: null });
  $('#eraseUndo').disabled = true;
  $('#eraseSheet').showModal();
});
function erasePos(e) {
  const r = eraser.canvas.getBoundingClientRect();
  return { x: (e.clientX - r.left) * (eraser.canvas.width / r.width), y: (e.clientY - r.top) * (eraser.canvas.height / r.height), k: eraser.canvas.width / r.width };
}
function eraseAt(from, to) {
  const { ctx } = eraser;
  ctx.save();
  ctx.globalCompositeOperation = 'destination-out';
  ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  ctx.lineWidth = Number($('#eraseSize').value) * to.k;
  ctx.beginPath(); ctx.moveTo(from.x, from.y); ctx.lineTo(to.x + 0.01, to.y); ctx.stroke();
  ctx.restore();
}
$('#eraseCanvas').addEventListener('pointerdown', (e) => {
  e.preventDefault();
  eraser.canvas.setPointerCapture(e.pointerId);
  eraser.undo.push(eraser.ctx.getImageData(0, 0, eraser.canvas.width, eraser.canvas.height));
  if (eraser.undo.length > 15) eraser.undo.shift();
  $('#eraseUndo').disabled = false;
  eraser.drawing = true;
  eraser.last = erasePos(e);
  eraseAt(eraser.last, eraser.last);
});
$('#eraseCanvas').addEventListener('pointermove', (e) => {
  if (!eraser.drawing) return;
  const p = erasePos(e);
  eraseAt(eraser.last, p);
  eraser.last = p;
});
['pointerup', 'pointercancel'].forEach((t) => $('#eraseCanvas').addEventListener(t, () => { eraser.drawing = false; }));
$('#eraseUndo').addEventListener('click', () => {
  const snap = eraser.undo.pop();
  if (snap) eraser.ctx.putImageData(snap, 0, 0);
  $('#eraseUndo').disabled = !eraser.undo.length;
});
$('#eraseSheet').addEventListener('close', async () => {
  if ($('#eraseSheet').returnValue !== 'save' || !eraser.undo.length) return;
  const png = await trimTransparent(await canvasBlob(eraser.canvas, 'image/png'));
  if (!png) return toast('Da wäre nichts mehr übrig, Änderung verworfen.');
  await setItemImage(eraser.item, png, { cutout: true });
  $('#sheetStatus').textContent = 'Radierte Version gespeichert.';
});

/* ---------- Alle Bilder aufräumen ---------- */
$('#cleanAllBtn').addEventListener('click', async () => {
  const list = state.items.filter((i) => i.cutout);
  if (!list.length) return toast('Keine freigestellten Bilder vorhanden.');
  const btn = $('#cleanAllBtn');
  btn.disabled = true;
  let changed = 0;
  for (const [n, item] of list.entries()) {
    btn.textContent = `Räume auf… ${n + 1}/${list.length}`;
    try {
      const png = await trimTransparent(item.image);
      if (png) { await setItemImage(item, png); changed++; }
    } catch (e) { console.warn(e); }
  }
  btn.disabled = false;
  btn.textContent = 'Alle Bilder aufräumen';
  toast(`${changed} Bilder aufgeräumt. Pro Teil im Schrank rückgängig machbar.`, 4000);
});
$('#fFormality').addEventListener('input', (e) => { $('#fFormalVal').textContent = e.target.value; });

/* ---------- Einstellungen ---------- */
function renderModelSelect(models) {
  const list = models?.length ? [...models] : [settings.model];
  if (!list.includes(settings.model)) list.unshift(settings.model);
  $('#model').innerHTML = list.map((m) => `<option ${m === settings.model ? 'selected' : ''}>${esc(m)}</option>`).join('');
}
$('#loadModels').addEventListener('click', async () => {
  const key = $('#apiKey').value.trim();
  if (!key) return toast('Erst API-Key eintragen.');
  try {
    const models = await listModels(key);
    localStorage.setItem('apiKey', key);
    if (!models.includes(settings.model)) localStorage.setItem('model', pickBest(models) || models[0] || DEFAULT_MODEL);
    renderModelSelect(models);
    $('#settingsMsg').textContent = `Key funktioniert und ist gespeichert. Modell: ${settings.model}.`;
    updateRollHint();
    renderWardrobe();
  } catch (e) {
    $('#settingsMsg').textContent = `Fehler: ${e.message}`;
  }
});
$('#apiKey').addEventListener('input', (e) => {
  localStorage.setItem('apiKey', e.target.value.trim());
  $('#settingsMsg').textContent = e.target.value.trim() ? 'Key gespeichert. Tipp auf „Laden“, um ihn zu testen.' : '';
  updateRollHint();
  renderWardrobe();
});
$('#model').addEventListener('change', (e) => localStorage.setItem('model', e.target.value));
$('#saveSettings').addEventListener('click', () => {
  localStorage.setItem('apiKey', $('#apiKey').value.trim());
  localStorage.setItem('model', $('#model').value || DEFAULT_MODEL);
  localStorage.setItem('bgModel', $('#bgModel').value);
  $('#settingsMsg').textContent = 'Gespeichert.';
  updateRollHint();
});
$('#styleProfile').addEventListener('input', (e) => {
  localStorage.setItem('styleProfile', e.target.value);
  updateRollHint();
});

$('#exportBtn').addEventListener('click', async () => {
  const items = await Promise.all(state.items.map(async ({ prevImage, ...i }) => ({ ...i, image: await blobToDataUrl(i.image), original: i.original ? await blobToDataUrl(i.original) : undefined })));
  const blob = new Blob([JSON.stringify({ v: 2, items, outfits: state.outfits, profile: settings.profile, feedback: feedback.list })], { type: 'application/json' });
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `fitcheck-backup-${new Date().toISOString().slice(0, 10)}.json` });
  a.click();
});
$('#importInput').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (!confirm(`${data.items.length} Teile und ${data.outfits.length} Outfits importieren? Gleiche Teile werden überschrieben.`)) return;
    for (const i of data.items) {
      const src = i.image.startsWith('data:') ? i.image : `data:image/jpeg;base64,${i.image}`;
      i.image = await (await fetch(src)).blob();
      if (typeof i.original === 'string') i.original = await (await fetch(i.original)).blob();
      delete i.pending;
      await db.put('items', i);
    }
    for (const o of data.outfits) await db.put('outfits', o);
    if (data.profile && !settings.profile) localStorage.setItem('styleProfile', data.profile);
    if (data.feedback) localStorage.setItem('feedback', JSON.stringify(data.feedback));
    $('#styleProfile').value = settings.profile;
    await load();
    toast('Import fertig');
  } catch (err) {
    toast(`Import fehlgeschlagen: ${err.message}`);
  }
  e.target.value = '';
});

/* ---------- Navigation & Events ---------- */
const TITLES = { outfit: 'Outfit', wardrobe: 'Kleiderschrank', saved: 'Gespeichert', settings: 'Setup' };
document.querySelector('.tabbar').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  document.querySelectorAll('.tabbar button').forEach((x) => x.classList.toggle('active', x === b));
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${b.dataset.view}`));
  $('#viewTitle').textContent = TITLES[b.dataset.view];
  window.scrollTo(0, 0);
});
$('#styleChips').addEventListener('click', (e) => {
  const c = e.target.closest('.chip');
  if (!c) return;
  state.style = c.dataset.style;
  localStorage.setItem('style', state.style);
  renderStyleChips();
  updateRollHint();
});
$('#catFilter').addEventListener('click', (e) => {
  const c = e.target.closest('.chip');
  if (c) { state.catFilter = c.dataset.cat; renderWardrobe(); }
});
$('#wardrobeGrid').addEventListener('click', (e) => {
  const t = e.target.closest('.tile');
  if (t) openItem(t.dataset.id);
});
$('#fileInput').addEventListener('change', (e) => { processFiles([...e.target.files]); e.target.value = ''; });
$('#rollBtn').addEventListener('click', roll);
$('#reanalyzeBtn').addEventListener('click', reanalyze);
$('#outfitResult').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.id === 'rerollBtn') roll();
  if (b.id === 'saveOutfit') saveCurrent();
  if (b.dataset.vote) vote(Number(b.dataset.vote));
});
$('#savedList').addEventListener('click', async (e) => {
  const id = e.target.dataset.delOutfit;
  if (!id) return;
  await db.del('outfits', id);
  state.outfits = state.outfits.filter((o) => o.id !== id);
  renderSaved();
});

/* ---------- Start ---------- */
async function load() {
  state.items = (await db.all('items')).sort((a, b) => b.created - a.created);
  state.outfits = (await db.all('outfits')).sort((a, b) => b.created - a.created);
  renderWardrobe();
  renderSaved();
  updateRollHint();
}

if (localStorage.getItem('model') === 'gemini-2.5-flash') localStorage.setItem('model', DEFAULT_MODEL);
if (!localStorage.getItem('bgMigrated7')) { localStorage.setItem('bgModel', 'isnet_fp16'); localStorage.setItem('bgMigrated7', '1'); }
$('#apiKey').value = settings.key;
$('#bgModel').value = settings.bgModel;
$('#styleProfile').value = settings.profile;
// Beim ersten Start das mitgelieferte Stilprofil übernehmen
if (localStorage.getItem('styleProfile') === null) {
  fetch('mein-stil.txt').then((r) => (r.ok ? r.text() : '')).then((t) => {
    if (!t.trim() || localStorage.getItem('styleProfile') !== null) return;
    localStorage.setItem('styleProfile', t.trim());
    $('#styleProfile').value = t.trim();
    updateRollHint();
  }).catch(() => {});
}
renderModelSelect();
renderStyleChips();
load();

const APP_VERSION = 8;
$('#appVersion').textContent = `Version ${APP_VERSION} · Modell: ${settings.model}`;
if ('serviceWorker' in navigator && !['localhost', '127.0.0.1'].includes(location.hostname)) {
  // Neue Version gefunden -> Seite einmal neu laden, damit sie sofort aktiv ist
  let reloaded = false;
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hadController && !reloaded) { reloaded = true; location.reload(); }
  });
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then((reg) => {
    reg.update();
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') reg.update(); });
  });
}
