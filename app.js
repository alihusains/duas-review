const NODES = (window.DATA || {}).nodes || {};
const ROOTS = (window.DATA || {}).roots || [];
let stack = [{ type: "home" }];
let mode = "lines";
let itemTab = "lines";
let oldField = "arabic";
let oldMode = "raw";
let oldEditing = false;
let editingId = null;
let ITEM_META = {};   // category_id -> {hasOld, hasLines, approved, lineCount}
let CURRENT_ITEM = null;
let CURRENT_CAT = null;
let DB_TABLES = null;
let DB_TABLE = null;
let DB_PAGE = 0;
const DB_PAGE_SIZE = 50;
let DB_FILTER = null; // {col, op, val} — col "" means all columns
const DB_OPS = [
  ["contains", "contains"],
  ["equals", "equals"],
  ["startsWith", "starts with"],
  ["endsWith", "ends with"],
  ["gt", ">"],
  ["gte", ">="],
  ["lt", "<"],
  ["lte", "<="],
  ["empty", "is empty"],
  ["notEmpty", "is not empty"],
];
let DB_META_CACHE = {}; // category_id -> meta object or null
let MEDIA_FILTER = "";

// ---------- Turso client ----------
function getCfg() {
  try {
    const c = JSON.parse(localStorage.getItem("dua_turso_cfg") || "{}");
    if (!c.url) c.url = window.DEFAULT_TURSO_URL || "";
    if (!c.token) c.token = window.DEFAULT_TURSO_TOKEN || "";
    return c;
  } catch (e) { return { url: window.DEFAULT_TURSO_URL || "", token: window.DEFAULT_TURSO_TOKEN || "" }; }
}
function setCfg(c) { localStorage.setItem("dua_turso_cfg", JSON.stringify(c)); }
function pipelineUrl(u) {
  u = (u || "").trim().replace(/\/+$/, "");
  if (u.startsWith("libsql://")) u = "https://" + u.slice(9);
  if (u.startsWith("http://")) u = "https://" + u.slice(7);
  if (!u.endsWith("/v2/pipeline")) u += "/v2/pipeline";
  return u;
}
function enc(v) {
  if (v === null || v === undefined) return { type: "null" };
  if (typeof v === "boolean") return { type: "integer", value: v ? "1" : "0" };
  if (typeof v === "number") {
    if (Number.isInteger(v)) return { type: "integer", value: String(v) };
    return { type: "float", value: v };
  }
  return { type: "text", value: String(v) };
}
function dec(cell) {
  if (cell === null || cell === undefined) return null;
  const t = cell.type, v = cell.value;
  if (t === "null") return null;
  if (t === "integer") { const n = Number(v); return Number.isFinite(n) ? n : v; }
  if (t === "float") return Number(v);
  return v;
}
async function turso(sql, args) {
  const c = getCfg();
  const url = pipelineUrl(c.url || window.DEFAULT_TURSO_URL || "");
  const token = c.token;
  if (!url || !token) throw new Error("Set database URL and token in Settings first.");
  const body = JSON.stringify({ requests: [
    { type: "execute", stmt: { sql: sql, args: (args || []).map(enc) } },
    { type: "close" }
  ]});
  const res = await fetch(url, { method: "POST", headers: {
    "Authorization": "Bearer " + token, "Content-Type": "application/json" }, body });
  if (!res.ok) throw new Error("HTTP " + res.status + " " + await res.text());
  const j = await res.json();
  const r0 = (j.results || [])[0];
  if (!r0 || r0.type !== "ok") throw new Error(JSON.stringify(r0));
  const result = r0.response.result;
  const cols = (result.cols || []).map(x => x.name);
  const rows = result.rows || [];
  return rows.map(row => {
    const o = {};
    cols.forEach((name, i) => { o[name] = dec(row[i]); });
    return o;
  });
}
async function tursoMany(stmts) {
  const c = getCfg();
  const url = pipelineUrl(c.url || window.DEFAULT_TURSO_URL || "");
  const token = c.token;
  const reqs = stmts.map(s => ({ type: "execute", stmt: { sql: s.sql, args: (s.args || []).map(enc) } }));
  reqs.push({ type: "close" });
  const res = await fetch(url, { method: "POST", headers: {
    "Authorization": "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ requests: reqs }) });
  if (!res.ok) throw new Error("HTTP " + res.status + " " + await res.text());
  const j = await res.json();
  for (const r of (j.results || [])) {
    if (r.type !== "ok" && r.response && r.response.type !== "close") throw new Error(JSON.stringify(r));
  }
  return j;
}

// ---------- helpers ----------
function esc(s) { return (s || "").replace(/[&<>\"]/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c])); }
function normalizeBrackets(s) {
  if (!s) return s;
  s = s.replace(/\(\s*/g, "( ").replace(/\s*\)/g, " )");
  s = s.replace(/\{\s*/g, "{ ").replace(/\s*\}/g, " }");
  s = s.replace(/\[\s*/g, "[ ").replace(/\s*\]/g, " ]");
  return s;
}
function nodeName(n) { return (n && (n.lang || n.eng)) || ("#" + (n && n.id)); }
function pathOf(id) {
  const p = []; let cur = NODES[String(id)]; let seen = 0;
  while (cur && seen++ < 50) { p.unshift(cur); cur = cur.parent !== null ? NODES[String(cur.parent)] : null; }
  return p;
}
function rootOf(id) {
  let cur = NODES[String(id)];
  while (cur && cur.parent !== null && NODES[String(cur.parent)]) cur = NODES[String(cur.parent)];
  return cur;
}

// ---------- Arabic / text normalization (ported from arabic_match/compare_util) ----------
const AR_MARKS = /[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED\u0640]/g;
function normAr(s) {
  if (!s) return "";
  s = s.normalize("NFC");
  s = s.replace(AR_MARKS, "");
  const map = {"أ":"ا","إ":"ا","آ":"ا","ٱ":"ا","ى":"ي","ی":"ي","ئ":"ي","ے":"ي","ة":"ه","ۃ":"ه","ہ":"ه","ھ":"ه","ؤ":"و","ء":"","ک":"ك","گ":"ك","پ":"ب","چ":"ح","ژ":"ز","ٹ":"ت","ڈ":"د","ڑ":"ر","ں":"ن","ۂ":"ه"};
  let out = "";
  for (const ch of s) out += (map[ch] !== undefined ? map[ch] : ch);
  return out.replace(/[^\p{L}\p{N}]/gu, "");
}
function normText(s) {
  if (!s) return "";
  s = s.replace(/\n/g, " ").normalize("NFC");
  let out = "";
  for (const ch of s) {
    const code = ch.charCodeAt(0);
    if (code >= 0x0600 && code <= 0x06FF) out += normAr(ch);
    else if (code >= 0x0A80 && code <= 0x0AFF) out += ch;
    else if (/[\p{L}\p{N}]/u.test(ch)) out += ch;
  }
  return out;
}

// ---------- parse_lines port (classify_item) ----------
const RE_STYLE = /<style.*?<\/style>/gis;
const RE_DIV = /<div\s+class='([^']+)'>(.*?)<\/div>/gis;
const RE_BR = /<br\s*\/?>/gi;
const RE_TAG = /<[^>]+>/g;
const RE_WS = /[ \t\u00A0]+/g;
function cleanText(raw) {
  let t = raw.replace(RE_TAG, "");
  t = t.replace(/&amp;/g,"&").replace(/&lt;/g,"<").replace(/&gt;/g,">").replace(/&quot;/g,'"').replace(/&#39;/g,"'");
  t = t.replace(/\r/g, "");
  t = t.replace(RE_WS, " ");
  return t.trim();
}
function extractBlob(blob) {
  const out = [];
  if (!blob) return out;
  const body = blob.replace(RE_STYLE, "");
  const parts = body.split(/(<div\s+class='[^']+'>.*?<\/div>)/is);
  for (const part of parts) {
    if (!part) continue;
    const m = part.match(/^<div\s+class='([^']+)'>(.*)<\/div>$/is);
    if (m) {
      let cls = m[1].trim().toLowerCase();
      if (cls === "arbic") cls = "arabic";
      const content = m[2];
      for (const seg of content.split(RE_BR)) {
        const txt = cleanText(seg);
        if (txt) out.push({ cls, text: txt });
      }
    } else {
      for (const seg of part.split(RE_BR)) {
        const txt = cleanText(seg);
        if (txt) out.push({ cls: "non_div", text: txt });
      }
    }
  }
  return out;
}
function classifyItem(arBlob, trBlob, tlBlob) {
  const fields = ["arabic","translation","transliteration"];
  const blobs = [arBlob, trBlob, tlBlob];
  const raw = [];
  for (let fi = 0; fi < 3; fi++) {
    for (const {cls, text} of extractBlob(blobs[fi])) {
      raw.push({ field: fields[fi], cls, text });
    }
  }
  const hasContent = { arabic: false, translation: false, transliteration: false };
  for (const r of raw) {
    if (r.cls === "arabic") hasContent[r.field] = true;
    if (r.cls === "guj" && (r.field === "translation" || r.field === "transliteration")) hasContent[r.field] = true;
  }
  const FIELD_LANG = { arabic: "ar", translation: "tr", transliteration: "tl" };
  const instrHint = /(પઢે|પઢો|કહે|કહો|વાર|વખત|મરતબા|સો|એક|દસ|પઢના|વાંચ|વંચાણ)/;
  const rows = [];
  for (const r of raw) {
    let target = "english", flag = null;
    if (r.cls === "arabic") target = "ar";
    else if (r.cls === "guj") {
      if (r.field === "arabic") target = "english";
      else if (r.field === "translation") target = "tr";
      else if (r.field === "transliteration") target = "tl";
      else target = "english";
    } else if (r.cls === "gujb") {
      if (!hasContent[r.field] && r.text.length > 60 && !instrHint.test(r.text)) {
        target = FIELD_LANG[r.field]; flag = "gujb_content_suspect";
      } else target = "english";
    } else if (r.cls === "non_div") {
      target = "english"; flag = "non_div_text";
    } else {
      target = "english"; flag = "unknown_div_class:" + r.cls;
    }
    rows.push({ field: r.field, div_class: r.cls, text: r.text, target, flag });
  }
  return rows;
}
function buildCmp(o_ar, o_tr, o_tl, lines) {
  const old = { ar: [], tr: [], tl: [], en: [] };
  for (const r of classifyItem(o_ar || "", o_tr || "", o_tl || "")) {
    let k = r.target === "english" ? "en" : r.target;
    if (old[k] && r.text) old[k].push(r.text);
  }
  const COLS = ["ar","tr","tl","en"];
  const cmp = {};
  for (const col of COLS) {
    const new_texts = lines.map(l => l[col]).filter(v => v && v.trim());
    const oldNorm = normText(old[col].join(""));
    const newNorm = normText(new_texts.join(""));
    let matched = 0, added = 0;
    for (const l of lines) {
      const v = l[col];
      if (v && v.trim()) {
        const ok = normText(v) && oldNorm.includes(normText(v)) ? 1 : 0;
        if (!l.m) l.m = {};
        l.m[col] = ok;
        if (ok) matched++; else added++;
      }
    }
    const missing = old[col].filter(t => normText(t) && !newNorm.includes(normText(t)));
    cmp[col] = { same: oldNorm === newNorm, old: old[col].length, new: new_texts.length,
      matched, added, missing: missing.length, miss: missing };
  }
  return cmp;
}

// ---------- navigation ----------
function render() {
  const state = stack[stack.length - 1] || { type: "home" };
  document.getElementById("backBtn").disabled = stack.length <= 1;
  document.getElementById("crumb").innerHTML = crumbHtml(state);
  if (state.type === "home") renderHome();
  else if (state.type === "cat") renderCat(state.id);
  else if (state.type === "item") renderItemView(state.id);
  else if (state.type === "pending") renderPending();
  else if (state.type === "review") renderReview();
  else if (state.type === "media") renderMedia();
  else if (state.type === "db") renderDb();
  else if (state.type === "history") renderHistory();
  document.getElementById("appTitle").textContent = titleFor(state);
  window.scrollTo(0, 0);
}
function titleFor(state) {
  if (state.type === "home") return "દુઆઓ";
  if (state.type === "cat") { const n = NODES[String(state.id)]; return n ? nodeName(n) : "Category"; }
  if (state.type === "pending") return "Sync changes";
  if (state.type === "review") return "Pending review";
  if (state.type === "media") return "Media";
  if (state.type === "db") return "DB viewer";
  if (state.type === "history") return "History";
  const n = NODES[String(state.id)]; return n ? nodeName(n) : "Item";
}
function crumbHtml(state) {
  const parts = [`<button onclick="openHome()">Home</button>`];
  if (state.type === "cat") pathOf(state.id).forEach(n => parts.push(`<button onclick="openCat(${n.id})">${esc(nodeName(n))}</button>`));
  else if (state.type === "item") pathOf(state.id).forEach((n,i,arr) => {
    if (i === arr.length-1) parts.push(`<span>${esc(nodeName(n))}</span>`);
    else parts.push(`<button onclick="openCat(${n.id})">${esc(nodeName(n))}</button>`);
  });
  else if (state.type === "pending") parts.push(`<span>Sync changes</span>`);
  else if (state.type === "review") parts.push(`<span>Pending review</span>`);
  else if (state.type === "media") parts.push(`<span>Media</span>`);
  else if (state.type === "db") parts.push(`<span>DB viewer</span>`);
  else if (state.type === "history") parts.push(`<span>History</span>`);
  return parts.join(" › ");
}
function go(state, keepMode) {
  stack.push(state);
  if (!keepMode) { mode = "lines"; itemTab = "lines"; oldField = "arabic"; oldMode = "raw"; editingId = null; oldEditing = false; }
  render();
}
function goBack() { if (stack.length > 1) { stack.pop(); render(); } }
function openHome() { stack = [{ type: "home" }]; render(); }
function openCat(id) {
  const n = NODES[String(id)];
  if (!n) { alert("Category " + id + " is not in the local database."); return; }
  if (!n.children.length && ITEM_META[String(id)]) { openItemView(id); return; }
  go({ type: "cat", id });
}
function openDb() { go({ type: "db", id: null }, true); }
function setMode(m) { mode = m; render(); }
function setItemTab(t) { itemTab = t; render(); }
function setOldField(f) { oldField = f; render(); }
function setOldMode(m) { oldMode = m; render(); }

function renderHome() {
  const html = [`<h2 class="section-title gj">દુઆઓ</h2><div class="section-sub">Choose a section</div><div class="sec-grid">`];
  ROOTS.forEach(rid => {
    const n = NODES[String(rid)];
    html.push(`<button class="sec-card" onclick="openCat(${rid})">
      <span class="gj">${esc(n.lang)}</span><small>${esc(n.eng)}</small>
      <span class="cnt">${n.children.length ? n.children.length + " categories" : "item"}</span>
    </button>`);
  });
  html.push("</div>");
  document.getElementById("view").innerHTML = html.join("");
}

function hasNew(id) { const m = ITEM_META[String(id)]; return !!(m && m.hasLines); }

function renderCat(id) {
  const n = NODES[String(id)];
  if (!n) { document.getElementById("view").innerHTML = '<div class="notice">Category not found.</div>'; return; }
  if (!n.children.length) {
    document.getElementById("view").innerHTML = `<h2 class="section-title gj">${esc(nodeName(n))}</h2>
      <div class="section-sub">${esc(n.eng)}</div>
      <div class="notice">This category has no item row in item_translations.</div>`;
    return;
  }
  const html = [`<h2 class="section-title gj">${esc(nodeName(n))}</h2>
    <div class="section-sub">${esc(n.eng)}${n.children.length ? " · " + n.children.length + " subcategories" : ""}</div>
    <div class="cat-list">`];
  n.children.forEach((cid, i) => {
    const ch = NODES[String(cid)];
    const leaf = !ch.children.length;
    const meta = ITEM_META[String(cid)];
    let badge = "";
    if (leaf) {
      if (!meta) badge = `<span class="badge none">no item</span>`;
      else if (meta.hasLines) badge = `<span class="badge new">${meta.lineCount} lines</span>`;
      else badge = `<span class="badge oldonly">old only</span>`;
    } else {
      const hasAnyNew = (function anyNew(x) {
        const nx = NODES[String(x)];
        if (!nx.children.length) return hasNew(x);
        return nx.children.some(anyNew);
      })(cid);
      if (!hasAnyNew) badge = `<span class="badge oldonly">old only</span>`;
    }
    html.push(`<button class="cat-row" onclick="${leaf && meta ? `openItem(${cid})` : `openCat(${cid})`}">
      <span class="num">${i + 1}</span>
      <span class="txt"><span class="gj">${esc(ch.lang)}</span>${ch.eng ? `<span class="en">${esc(ch.eng)}</span>` : ""}</span>
      ${badge}
      <span class="arrow">${leaf && meta ? "›" : ch.children.length ? "›" : ""}</span>
    </button>`);
  });
  html.push("</div>");
  document.getElementById("view").innerHTML = html.join("");
}

// ---------- item loading ----------
async function loadItem(catId) {
  const rows = await turso(
    "SELECT id, category_id, sequence, language_title, arabic, translation, transliteration, english, is_line_by_line, majmuo_cont_id FROM item_translations WHERE category_id=? ORDER BY sequence, id",
    [catId]);
  let old = rows.find(r => r.sequence === 0) || null;
  const seq1 = rows.find(r => r.sequence === 1) || null;
  const lines = rows.filter(r => r.sequence >= 1).map(r => ({
    id: r.id, seq: r.sequence, isRow2: r.sequence === 1, ar: r.arabic, tr: r.translation, tl: r.transliteration, en: r.english,
    contId: r.majmuo_cont_id
  }));
  let item_id = old ? old.id : (rows.length ? rows[0].id : null);
  let title = old ? (old.language_title || "") : (rows.length ? (rows[0].language_title || "") : "");
  if (!title && rows.length) {
    const r = await turso("SELECT language_title FROM item_translations WHERE id=?", [rows[0].id]);
    title = r.length ? (r[0].language_title || "") : "";
  }
  const approved = !!(old && old.is_line_by_line) || rows.some(r => r.is_line_by_line);
  const cmpLines = lines.filter(l => !l.isRow2);
  const item = {
    item_id, title,
    orig: old ? { arabic: old.arabic, translation: old.translation, transliteration: old.transliteration, english: old.english } : { arabic: null, translation: null, transliteration: null, english: null },
    hasOld: !!old,
    blank: !!seq1,
    blankId: seq1 ? seq1.id : null,
    blankEn: seq1 ? seq1.english : null,
    approved,
    lines,
    cmp: cmpLines.length ? buildCmp(old ? old.arabic : null, old ? old.translation : null, old ? old.transliteration : null, cmpLines) : null,
    meta: null
  };
  // attach cmp missing etc already
  CURRENT_ITEM = item;
  // load majmuo meta (audio/video/pdf/...) asynchronously; store on item and re-render if still current
  loadItemMeta(catId, item).then(m => { item.meta = m; if (CURRENT_ITEM === item) render(); }).catch(() => {});
  return item;
}

async function loadItemMeta(catId, item) {
  try {
    if (DB_META_CACHE[String(catId)] !== undefined) {
      item.meta = DB_META_CACHE[String(catId)];
      return item.meta;
    }
    // find dua_id via cont_id first
    let duaId = null;
    const contIds = (item.lines || []).map(l => l.contId).filter(v => v);
    if (contIds.length) {
      const r = await turso("SELECT dua_id FROM majmuo_dualines WHERE cont_id=? LIMIT 1", [contIds[0]]);
      if (r.length) duaId = r[0].dua_id;
    }
    if (!duaId) {
      const r = await turso("SELECT dua_id FROM majmuo_local_map WHERE local_category_id=? ORDER BY score DESC LIMIT 1", [catId]);
      if (r.length) duaId = r[0].dua_id;
    }
    if (!duaId) { DB_META_CACHE[String(catId)] = null; return null; }
    const rows = await turso("SELECT * FROM majmuo_duas WHERE dua_id=? LIMIT 1", [duaId]);
    if (!rows.length) { DB_META_CACHE[String(catId)] = null; return null; }
    const r = rows[0];
    let audio = null;
    try { audio = JSON.parse(r.dua_audio || "{}"); } catch (e) { audio = null; }
    const meta = {
      dua_id: r.dua_id,
      name: r.dua_name_guj || r.dua_name || "",
      name_en: r.dua_name || "",
      name_ar: r.dua_name_ar || "",
      reference: r.dua_reference || "",
      video: r.dua_video || "",
      pdf: r.dua_pdf || "",
      tags: r.dua_tags || "",
      audio: audio,
      days: r.dua_days || "",
      dates: r.dua_dates || "",
      time: r.dua_time || "",
      thumb: r.thumb || ""
    };
    DB_META_CACHE[String(catId)] = meta;
    return meta;
  } catch (e) {
    DB_META_CACHE[String(catId)] = null;
    return null;
  }
}

async function refreshItem(catId) {
  const item = await loadItem(catId);
  ITEM_META[String(catId)] = { hasOld: item.hasOld, hasLines: item.lines.length > 0, approved: item.approved, lineCount: item.lines.length };
  CURRENT_ITEM = item;
  return item;
}

function renderItemView(catId) {
  const n = NODES[String(catId)];
  if (!n) { document.getElementById("view").innerHTML = '<div class="notice">Category not found.</div>'; return; }
  const it = CURRENT_ITEM;
  if (!it) {
    document.getElementById("view").innerHTML = `<div class="item-head"><h2>${esc(nodeName(n))}</h2><div class="en">${esc(n.eng)}</div></div><div class="notice">This category has no item row in item_translations.</div>`;
    return;
  }
  CURRENT_CAT = catId;
  const tabs = `<div class="tabs">
    <button class="${itemTab === "lines" ? "active" : ""}" onclick="setItemTab('lines')">Line-by-line view</button>
    <button class="${itemTab === "old" ? "active" : ""}" onclick="setItemTab('old')">Old view (row #1)</button>
    <button class="${itemTab === "meta" ? "active" : ""}" onclick="setItemTab('meta')">Meta</button>
  </div>`;
  const reviewBar = `<div class="review-bar">
    ${it.approved
      ? `<button class="btn-unapprove" onclick="setApproved(${catId}, false)">Unapprove</button>
         <span class="review-msg" style="color:#1e6b3c">Approved · is_line_by_line = true. Old row #1 is removed.</span>`
      : `<button class="btn-approve" onclick="setApproved(${catId}, true)" ${it.lines.length ? "" : "disabled title='No majmuo line rows for this item'"}>Approve</button>
         <span class="review-msg">Not approved · is_line_by_line = false (default).</span>`}
    <button class="btn-edit" onclick="addRow(${catId})">+ Add row</button>
  </div>`;
  let content = "";
  if (itemTab === "old") {
    content = oldViewBlock(it);
  } else if (itemTab === "meta") {
    content = metaViewBlock(it);
  } else {
    content = `${cmpBlock(it)}${it.lines.length ? `
      <div class="toolbar">
        <button class="${mode === "lines" ? "active" : ""}" onclick="setMode('lines')">Line view (app style)</button>
        <button class="${mode === "table" ? "active" : ""}" onclick="setMode('table')">Table view (QA style)</button>
      </div>
      ${mode === "lines" ? renderCards(it, catId) + `<div class="add-row-bar"><button class="btn-edit" onclick="addRow(${catId})">+ Add row</button></div>` : renderTable(it, catId) + `<div class="add-row-bar"><button class="btn-edit" onclick="addRow(${catId})">+ Add row</button></div>`}` : `<div class="notice">This item has the old row only. It has no new majmuo line rows (not matched).</div><div class="add-row-bar"><button class="btn-edit" onclick="addRow(${catId})">+ Add row</button></div>`}`;
  }
  const html = `<div class="item-head">
      <h2>${esc(it.title || nodeName(n))}</h2>
      <div class="en">${esc(n.eng)}</div>
      <div class="meta">category_id ${catId} · item id ${it.item_id} · rows returned: ${it.hasOld ? "1 old" : "no old"}${it.lines.filter(l => !l.isRow2).length ? " + " + it.lines.filter(l => !l.isRow2).length + " lines" : ""}</div>
    </div>
    ${tabs}
    ${reviewBar}
    ${content}`;
  document.getElementById("view").innerHTML = html;
  if (itemTab === "old") {
    ["arabic", "translation", "transliteration"].forEach(fld => {
      const fr = document.getElementById("oldFrame-" + fld);
      if (fr) fr.srcdoc = (it.orig || {})[fld] || "";
      const pr = document.getElementById("oldPreview-" + fld);
      if (pr) pr.srcdoc = (it.orig || {})[fld] || "";
    });
  }
}

async function openItemView(catId) {
  CURRENT_CAT = catId;
  await refreshItem(catId);
  go({ type: "item", id: catId }, false);
}

async function openItem(id) { await openItemView(id); }

// ---------- item helpers (port of prototype) ----------
function prettyHtml(raw) {
  if (!raw) return "";
  let s = raw.replace(/<style[\s\S]*?<\/style>/gi, "<!-- style block removed -->\n");
  s = s.replace(/<br\s*\/?>/gi, "<br>\n");
  s = s.replace(/<\/div>/gi, "</div>\n");
  s = s.replace(/<div\s/gi, "\n<div ");
  s = s.replace(/\n{3,}/g, "\n\n").trim();
  return s;
}
function oldViewBlock(it) {
  const labels = { arabic: "Arabic", translation: "Translation", transliteration: "Transliteration" };
  const fields = ["arabic", "translation", "transliteration"];
  const orig = it.orig || {};
  if (oldEditing && it.hasOld) {
    return `<div class="old">
      <span class="tag old-tag">ROW #1 · EDIT HTML</span>
      <div class="edit-grid" style="grid-template-columns:1fr;margin-top:8px">
        ${fields.map(f => `<div>
          <label>${labels[f]}</label>
          <textarea id="old-${f}" style="min-height:120px;font-family:'Noto Serif Gujarati',serif" oninput="document.getElementById('oldPreview-${f}').srcdoc=this.value">${esc(orig[f] || "")}</textarea>
          <iframe id="oldPreview-${f}" class="old-frame" sandbox="" style="width:100%;height:220px;margin-top:6px;border:1px solid #ddd;border-radius:6px;background:#fff"></iframe>
        </div>`).join("")}
      </div>
      <div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn-save" onclick="saveOld(${CURRENT_CAT})">Save</button>
        <button onclick="oldEditing=false;render()">Cancel</button>
      </div>
    </div>`;
  }
  return `<div class="old">
    <span class="tag old-tag">ROW #1 · OLD HTML BLOB</span>
    ${it.hasOld ? `<div style="margin:8px 0"><button class="btn-edit" onclick="oldEditing=true;render()">Edit row #1 (paste HTML)</button></div>` : ""}
    <div class="old-grid" style="display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-top:8px">
      ${fields.map(f => {
        const raw = orig[f] || "";
        return `<div class="old-col">
          <div class="old-col-title" style="font-weight:600;margin-bottom:4px">${labels[f]} <span style="color:#888;font-size:12px">(${raw.length} chars)</span></div>
          ${raw ? `<iframe id="oldFrame-${f}" class="old-frame" sandbox="" style="width:100%;height:360px;border:1px solid #ddd;border-radius:6px;background:#fff"></iframe>` : '<div class="notice">This field is empty in row #1.</div>'}
        </div>`;
      }).join("")}
    </div>
  </div>`;
}
function mBadge(l, col) {
  if (!l.m || l.m[col] === undefined) return "";
  return l.m[col] ? '<span class="m-tag in">in old</span>' : '<span class="m-tag out">new</span>';
}
function renderTable(it, catId) {
  let ln = 0;
  return `<div style="overflow-x:auto;-webkit-overflow-scrolling:touch"><table style="width:100%;border-collapse:collapse;min-width:600px">
    <thead><tr>${["#","Arabic","Translation","Transliteration","Instruction / info",""].map(h => `<th style="border:1px solid #ddd;background:#f0f0f0;padding:7px 9px;text-align:left;font-size:12px">${h}</th>`).join("")}</tr></thead>
    <tbody>${it.lines.map((l, i) => { const label = l.isRow2 ? "R2" : String(++ln); return `<tr>
      <td style="border:1px solid #ddd;padding:7px 9px;text-align:center;color:#666;font-size:12px">${label}</td>
      <td style="border:1px solid #ddd;padding:7px 9px;direction:rtl;font-size:18px;line-height:1.9" class="${l.ar?"":"empty"}">${esc(l.ar) || "—"}${mBadge(l,"ar")}</td>
      <td style="border:1px solid #ddd;padding:7px 9px;font-family:'Noto Serif Gujarati',serif;line-height:1.8" class="${l.tr?"":"empty"}">${esc(l.tr) || "—"}${mBadge(l,"tr")}</td>
      <td style="border:1px solid #ddd;padding:7px 9px;font-family:'Noto Serif Gujarati',serif;line-height:1.8" class="${l.tl?"":"empty"}">${esc(l.tl) || "—"}${mBadge(l,"tl")}</td>
      <td style="border:1px solid #ddd;padding:7px 9px;background:#fffbe6;font-family:'Noto Serif Gujarati',serif;line-height:1.8" class="${l.en?"":"empty"}">${esc(l.en) || "—"}${mBadge(l,"en")}</td>
      <td style="border:1px solid #ddd;padding:5px 6px;white-space:nowrap">
        <button class="btn-edit" onclick="editingId=${l.id};render()">Edit</button>
        <button class="btn-add" onclick="addRowAbove(${catId}, ${l.id})" title="Insert a new row above this one">&#8593;</button>
        <button class="btn-add" onclick="addRow(${catId}, ${l.id})" title="Insert a new row below this one">&#8595;</button>
        <button class="btn-del" onclick="deleteRow(${l.id}, ${catId})">Delete</button>
      </td>
    </tr>`; }).join("")}</tbody>
  </table></div>`;
}
function rowEditForm(l) {
  return `<div class="edit-grid">
    <div><label>Arabic</label><textarea class="ar" id="cell-ar-${l.id}">${esc(l.ar || "")}</textarea></div>
    <div><label>Translation</label><textarea id="cell-tr-${l.id}">${esc(l.tr || "")}</textarea></div>
    <div><label>Transliteration</label><textarea id="cell-tl-${l.id}">${esc(l.tl || "")}</textarea></div>
    <div><label>Instruction / info</label><textarea id="cell-en-${l.id}">${esc(l.en || "")}</textarea></div>
  </div>`;
}
function renderCards(it, catId) {
  let ln = 0;
  return it.lines.map((l, i) => {
    const label = l.isRow2 ? "ROW #2" : "LINE " + (++ln);
    if (editingId === l.id) {
      return `<div class="card"><div class="card-head">${label} · EDITING
        <span class="row-btns">
          <button class="btn-save" onclick="saveRow(${l.id}, ${catId})">Save</button>
          <button onclick="editingId=null;render()">Cancel</button>
        </span></div>${rowEditForm(l)}</div>`;
    }
    return `<div class="card"><div class="card-head">${label}
      <span class="row-btns">
        <button class="btn-edit" onclick="editingId=${l.id};render()">Edit</button>
        <button class="btn-add" onclick="addRowAbove(${catId}, ${l.id})" title="Insert a new row above this one">&#8593; Add above</button>
        <button class="btn-add" onclick="addRow(${catId}, ${l.id})" title="Insert a new row below this one">&#8595; Add below</button>
        <button class="btn-del" onclick="deleteRow(${l.id}, ${catId})">Delete</button>
      </span></div>
      <div class="card-body">
        <div class="ar"><span class="lbl">Arabic ${mBadge(l,"ar")}</span>${esc(l.ar) || '<span class="empty">—</span>'}</div>
        <div class="tr"><span class="lbl">Translation ${mBadge(l,"tr")}</span>${esc(l.tr) || '<span class="empty">—</span>'}</div>
        <div class="tl"><span class="lbl">Transliteration ${mBadge(l,"tl")}</span>${esc(l.tl) || '<span class="empty">—</span>'}</div>
        <div class="en"><span class="lbl">Instruction / info ${mBadge(l,"en")}</span>${esc(l.en) || '<span class="empty">—</span>'}</div>
      </div></div>`;
  }).join("");
}
function cmpBlock(it) {
  const c = it.cmp;
  if (!c) return "";
  const labels = { ar: "Arabic", tr: "Translation", tl: "Transliteration", en: "Instruction / info" };
  const cols = ["ar","tr","tl","en"];
  const contentSame = c.ar.same && c.tr.same && c.tl.same;
  const rows = cols.map(col => {
    const x = c[col];
    const status = x.same ? '<span class="m-tag in">SAME</span>' : '<span class="m-tag out">DIFFERS</span>';
    return `<tr><td>${labels[col]}</td><td>${status}</td><td>${x.old}</td><td>${x.new}</td>
      <td class="ok">${x.matched}</td><td class="${x.added ? "bad" : ""}">${x.added}</td>
      <td class="${x.missing ? "warn" : ""}">${x.missing}</td></tr>`;
  }).join("");
  const missBlocks = cols.filter(col => c[col].missing > 0).map(col => {
    const x = c[col];
    return `<details class="miss"><summary>${labels[col]}: ${x.missing} old line(s) not found in new lines</summary>
      <ul class="miss-list">${x.miss.map(t => `<li>${esc(t)}</li>`).join("")}</ul></details>`;
  }).join("");
  return `<div class="cmp-box">
    <div class="cmp-banner ${contentSame ? "ok" : "bad"}">
      ${contentSame ? "New line rows match old content (Arabic, Translation, Transliteration)." : "New line rows differ from old content. Check the counts and the lines marked NEW."}
    </div>
    <div style="overflow-x:auto"><table class="cmp-table">
      <thead><tr><th>Column</th><th>Status</th><th>Old parsed lines</th><th>New lines</th><th>Found in old</th><th>New only</th><th>Old only</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
    ${missBlocks}
  </div>`;
}

function metaViewBlock(it) {
  const m = it.meta;
  if (!m) return `<div class="notice">Loading meta… or no matched majmuo dua for this item.</div>`;
  let html = `<div class="meta-view" style="display:grid;gap:12px">`;
  html += `<div><b>Dua:</b> ${esc(m.name)}${m.name_en && m.name_en !== m.name ? " (" + esc(m.name_en) + ")" : ""}</div>`;
  if (m.reference) html += `<div><b>Reference:</b> ${esc(m.reference)}</div>`;
  if (m.tags) html += `<div><b>Tags:</b> ${esc(m.tags)}</div>`;
  if (m.days) html += `<div><b>Days:</b> ${esc(m.days)}</div>`;
  if (m.dates) html += `<div><b>Dates:</b> ${esc(m.dates)}</div>`;
  if (m.time) html += `<div><b>Time:</b> ${esc(m.time)}</div>`;
  // audio
  if (m.audio && (m.audio.ar || m.audio.tr)) {
    html += `<div><b>Audio:</b></div>`;
    if (m.audio.ar) html += `<div>Arabic: <audio controls src="https://majmuo.com/data/audio/${esc(m.audio.ar)}" style="width:100%"></audio></div>`;
    if (m.audio.tr) html += `<div>Translation: <audio controls src="https://majmuo.com/data/audio/${esc(m.audio.tr)}" style="width:100%"></audio></div>`;
  }
  // video
  if (m.video) {
    html += `<div><b>Video:</b> <a href="${esc(m.video)}" target="_blank" rel="noopener">${esc(m.video)}</a></div>`;
    if (m.thumb) html += `<div><img src="${esc(m.thumb)}" alt="thumb" style="max-width:100%;border-radius:6px" loading="lazy"></div>`;
  }
  // pdf
  if (m.pdf) {
    html += `<div><b>PDF:</b> <a href="${esc(m.pdf)}" target="_blank" rel="noopener">Open PDF</a></div>`;
  }
  html += `</div>`;
  return html;
}

// ---------- review actions ----------
async function saveRow(id, catId) {
  try {
    const ar = normalizeBrackets(document.getElementById("cell-ar-" + id).value.trim()) || null;
    const tr = normalizeBrackets(document.getElementById("cell-tr-" + id).value.trim()) || null;
    const tl = normalizeBrackets(document.getElementById("cell-tl-" + id).value.trim()) || null;
    const en = normalizeBrackets(document.getElementById("cell-en-" + id).value.trim()) || null;
    const finalEn = (ar || tr || tl) ? null : en;
    await turso("UPDATE item_translations SET arabic=?, translation=?, transliteration=?, english=? WHERE id=?", [ar, tr, tl, finalEn, id]);
    editingId = null;
    await refreshItem(catId);
    render();
  } catch (e) { alert(e.message || e); }
}
async function saveOld(catId) {
  try {
    const it = CURRENT_ITEM;
    if (!it || !it.item_id) throw new Error("no old row");
    const ar = normalizeBrackets((document.getElementById("old-arabic").value || "").trim()) || null;
    const tr = normalizeBrackets((document.getElementById("old-translation").value || "").trim()) || null;
    const tl = normalizeBrackets((document.getElementById("old-transliteration").value || "").trim()) || null;
    await turso("UPDATE item_translations SET arabic=?, translation=?, transliteration=? WHERE id=?", [ar, tr, tl, it.item_id]);
    oldEditing = false;
    await refreshItem(catId);
    render();
  } catch (e) { alert(e.message || e); }
}
async function addRow(catId, afterId) {
  try {
    const rows = await turso("SELECT id, sequence, is_line_by_line, language_title FROM item_translations WHERE category_id=? ORDER BY sequence, id", [catId]);
    if (!rows.length) throw new Error("category has no item row");
    const title = rows[0].language_title;
    const approved = rows.some(r => r.is_line_by_line);
    let baseSeq;
    if (afterId) {
      const r = rows.find(x => x.id === afterId);
      baseSeq = r ? (r.sequence || 0) : Math.max(...rows.map(x => x.sequence || 0));
    } else {
      baseSeq = Math.max(...rows.map(x => x.sequence || 0));
    }
    const newSeq = Math.max(baseSeq + 1, 2);
    await turso("UPDATE item_translations SET sequence=sequence+1 WHERE category_id=? AND sequence>=?", [catId, newSeq]);
    const maxId = (await turso("SELECT COALESCE(MAX(id),0) AS m FROM item_translations"))[0].m;
    const newId = maxId + 1;
    await turso("INSERT INTO item_translations (id, category_id, sequence, language_title, arabic, translation, transliteration, is_visible, english, is_line_by_line) VALUES (?,?,?,?,?,?,?,?,?,?)",
      [newId, catId, newSeq, title, null, null, null, 1, null, approved ? 1 : 0]);
    editingId = newId;
    await refreshItem(catId);
    render();
  } catch (e) { alert(e.message || e); }
}
async function addRowAbove(catId, beforeId) {
  try {
    const rows = await turso("SELECT id, sequence, is_line_by_line, language_title FROM item_translations WHERE category_id=? ORDER BY sequence, id", [catId]);
    if (!rows.length) throw new Error("category has no item row");
    const target = rows.find(x => x.id === beforeId);
    if (!target) throw new Error("row not found");
    const title = rows[0].language_title;
    const approved = rows.some(r => r.is_line_by_line);
    const newSeq = Math.max(target.sequence || 0, 1);
    await turso("UPDATE item_translations SET sequence=sequence+1 WHERE category_id=? AND sequence>=?", [catId, newSeq]);
    const maxId = (await turso("SELECT COALESCE(MAX(id),0) AS m FROM item_translations"))[0].m;
    const newId = maxId + 1;
    await turso("INSERT INTO item_translations (id, category_id, sequence, language_title, arabic, translation, transliteration, is_visible, english, is_line_by_line) VALUES (?,?,?,?,?,?,?,?,?,?)",
      [newId, catId, newSeq, title, null, null, null, 1, null, approved ? 1 : 0]);
    editingId = newId;
    await refreshItem(catId);
    render();
  } catch (e) { alert(e.message || e); }
}
async function deleteRow(id, catId) {
  if (!confirm("Delete this row?")) return;
  try {
    await turso("DELETE FROM item_translations WHERE id=? AND sequence<>0", [id]);
    await refreshItem(catId);
    render();
  } catch (e) { alert(e.message || e); }
}
async function setApproved(catId, approved) {
  const msg = approved
    ? "Approve this item? is_line_by_line becomes true and the old row #1 (HTML blob) is removed."
    : "Set is_line_by_line back to false?";
  if (!confirm(msg)) { render(); return; }
  try {
    if (approved) {
      const lineCount = (await turso("SELECT COUNT(*) AS c FROM item_translations WHERE category_id=? AND sequence>=1", [catId]))[0].c;
      if (!lineCount) throw new Error("Cannot approve: this item has no line rows.");
      const old = await turso("SELECT id, category_id, sequence, language_title, arabic, translation, transliteration, is_visible, english, is_line_by_line FROM item_translations WHERE category_id=? AND sequence=0", [catId]);
      for (const r of old) {
        await turso("INSERT OR REPLACE INTO item_translations_archive (id, category_id, sequence, language_title, arabic, translation, transliteration, is_visible, english, is_line_by_line) VALUES (?,?,?,?,?,?,?,?,?,?)",
          [r.id, r.category_id, r.sequence, r.language_title, r.arabic, r.translation, r.transliteration, r.is_visible, r.english, r.is_line_by_line]);
      }
      // Row #2 (sequence=1, blank/QA row): remove only if no change was added; otherwise keep it.
      const seq1 = await turso("SELECT id, category_id, sequence, language_title, arabic, translation, transliteration, is_visible, english, is_line_by_line FROM item_translations WHERE category_id=? AND sequence=1", [catId]);
      for (const r of seq1) {
        const hasChange = ["english","arabic","translation","transliteration"].some(f => r[f] && String(r[f]).trim());
        if (!hasChange) {
          await turso("INSERT OR REPLACE INTO item_translations_archive (id, category_id, sequence, language_title, arabic, translation, transliteration, is_visible, english, is_line_by_line) VALUES (?,?,?,?,?,?,?,?,?,?)",
            [r.id, r.category_id, r.sequence, r.language_title, r.arabic, r.translation, r.transliteration, r.is_visible, r.english, r.is_line_by_line]);
          await turso("DELETE FROM item_translations WHERE id=?", [r.id]);
        }
      }
      await turso("UPDATE item_translations SET is_line_by_line=1 WHERE category_id=?", [catId]);
      await turso("DELETE FROM item_translations WHERE category_id=? AND sequence=0", [catId]);
    } else {
      await turso("UPDATE item_translations SET is_line_by_line=0 WHERE category_id=?", [catId]);
      const archived = await turso("SELECT id, category_id, sequence, language_title, arabic, translation, transliteration, is_visible, english, is_line_by_line FROM item_translations_archive WHERE category_id=?", [catId]);
      for (const r of archived) {
        const exists = await turso("SELECT 1 AS x FROM item_translations WHERE id=?", [r.id]);
        if (!exists.length) {
          await turso("INSERT INTO item_translations (id, category_id, sequence, language_title, arabic, translation, transliteration, is_visible, english, is_line_by_line) VALUES (?,?,?,?,?,?,?,?,?,?)",
            [r.id, r.category_id, r.sequence, r.language_title, r.arabic, r.translation, r.transliteration, r.is_visible, r.english, r.is_line_by_line]);
        }
      }
      if (archived.length) await turso("DELETE FROM item_translations_archive WHERE category_id=?", [catId]);
    }
    await refreshItem(catId);
    render();
  } catch (e) { alert(e.message || e); }
}

// ---------- settings ----------
function openSettings() {
  const c = getCfg();
  const html = `<div class="modal" id="settingsModal"><div class="modal-card">
    <h3>Database settings</h3>
    <label>Turso HTTP URL</label>
    <input id="cfgUrl" value="${esc(c.url || window.DEFAULT_TURSO_URL || "")}" placeholder="https://your-db.turso.io">
    <label>Auth token</label>
    <input id="cfgToken" value="${esc(c.token || "")}" placeholder="paste token">
    <div><button onclick="saveSettings()">Save</button><button onclick="closeSettings()" style="background:#888">Cancel</button></div>
    <p style="font-size:12px;color:#666;margin-top:10px">Token is stored only in this browser (localStorage). Never commit it.</p>
  </div></div>`;
  document.body.insertAdjacentHTML("beforeend", html);
}
function saveSettings() {
  setCfg({ url: document.getElementById("cfgUrl").value.trim(), token: document.getElementById("cfgToken").value.trim() });
  closeSettings();
  loadMeta().then(() => render());
}
function closeSettings() { const m = document.getElementById("settingsModal"); if (m) m.remove(); }

// ---------- meta loading ----------
async function loadMeta() {
  try {
    const rows = await turso("SELECT category_id, sequence, is_line_by_line FROM item_translations");
    ITEM_META = {};
    for (const r of rows) {
      const cid = String(r.category_id);
      if (!ITEM_META[cid]) ITEM_META[cid] = { hasOld: false, hasLines: false, approved: false, lineCount: 0 };
      const m = ITEM_META[cid];
      if (r.sequence === 0) m.hasOld = true;
      if (r.sequence >= 2) { m.hasLines = true; m.lineCount++; }
      if (r.is_line_by_line) m.approved = true;
    }
  } catch (e) {
    console.error(e);
  }
}

// ---------- pending ----------
function openPending() { go({ type: "pending", id: null }, true); }
function openReview() { go({ type: "review", id: null }, true); }
function openMedia() { go({ type: "media", id: null }, true); }
function openHistory() { go({ type: "history", id: null }, true); }
async function renderPending() {
  let rows = [];
  try { rows = await turso("SELECT * FROM majmuo_pending_changes WHERE status='pending' ORDER BY COALESCE(category_id,999999), id"); }
  catch (e) { rows = []; }
  const groups = {};
  for (const r of rows) {
    const key = r.category_id === null ? "new" : String(r.category_id);
    (groups[key] = groups[key] || []).push(r);
  }
  let html = `<h2 class="section-title">Pending changes</h2><div class="section-sub">${rows.length} pending change(s)</div>`;
  if (!rows.length) html += `<div class="notice">No pending changes. Run the sync script to check majmuo.com.</div>`;
  for (const key of Object.keys(groups)) {
    const grp = groups[key];
    const title = key === "new" ? "New / unmapped duas" : (NODES[key] ? nodeName(NODES[key]) : ("Category " + key));
    html += `<div class="pending-card"><div class="pending-title">${esc(title)} (${grp.length})</div>`;
    for (const ch of grp) {
      html += pendingChangeHtml(ch);
    }
    html += `<div style="margin-top:8px"><button class="btn-save" onclick="applyPending(getSelectedPendingIds(this))">Apply selected</button> <button class="btn-del" onclick="rejectPending(getSelectedPendingIds(this))">Reject selected</button></div>`;
    html += `</div>`;
  }
  if (rows.length) {
    const allIds = rows.map(r => r.id).join(",");
    html += `<div style="margin:12px 0"><button class="btn-save" onclick="applyPending(getSelectedPendingIds(this))">Apply selected</button>
      <button class="btn-save" onclick="applyPending([${allIds}])">Apply all pending</button>
      <button class="btn-del" onclick="rejectPending(getSelectedPendingIds(this))">Reject selected</button>
      <button class="btn-del" onclick="rejectPending([${allIds}])">Reject all pending</button></div>`;
  }
  document.getElementById("view").innerHTML = html;
}
function pendingChangeHtml(ch) {
  if (ch.change_type === "remove_dua") {
    let meta = {};
    try { meta = JSON.parse(ch.meta || "{}"); } catch (e) {}
    return `<div style="border:1px solid #eee;border-radius:6px;padding:8px;margin:6px 0;background:#fff5f4">
      <label><input type="checkbox" data-pid="${ch.id}" checked> <b>Removed upstream:</b> ${esc(meta.dua_name_guj || meta.dua_name || ("dua " + ch.dua_id))} (dua ${ch.dua_id})${ch.category_id ? " → category " + ch.category_id : ""}</label>
      <div style="font-size:12px;color:#a33;margin-top:4px">This dua no longer exists on majmuo.com. Review and remove from local DB if needed.</div>
    </div>`;
  }
  if (ch.change_type === "new_dua") {
    let meta = {};
    try { meta = JSON.parse(ch.meta || "{}"); } catch (e) {}
    return `<div style="border:1px solid #eee;border-radius:6px;padding:8px;margin:6px 0;background:#fff">
      <label><input type="checkbox" data-pid="${ch.id}" checked> New dua available: <b>${esc(meta.dua_name_guj || meta.dua_name || ("dua " + ch.dua_id))}</b> (${meta.lines || "?"} lines)${ch.category_id ? " → suggested category " + ch.category_id : ""}</label>
    </div>`;
  }
  const fields = [
    ["Arabic","old_arabic","new_arabic"],
    ["Translation","old_translation","new_translation"],
    ["Transliteration","old_transliteration","new_transliteration"],
    ["Instruction / info","old_english","new_english"],
  ];
  let diff = "";
  for (const [label, o, n] of fields) {
    const ov = ch[o], nv = ch[n];
    if (ov || nv) {
      diff += `<div class="diff"><div class="oldv"><b>${label} (old):</b><br>${esc(ov || "—")}</div><div class="newv"><b>${label} (new):</b><br>${esc(nv || "—")}</div></div>`;
    }
  }
  const typeLabel = ch.change_type === "update" ? "Update" : (ch.change_type === "add" ? "Add line" : "Delete line");
  return `<div style="border:1px solid #eee;border-radius:6px;padding:8px;margin:6px 0;background:#fff">
    <label><input type="checkbox" data-pid="${ch.id}" checked> <b>${typeLabel}</b> ${ch.current_row_id ? "(row " + ch.current_row_id + ")" : ""}</label>
    ${diff}
  </div>`;
}
function getSelectedPendingIds(scopeEl) {
  const card = scopeEl && scopeEl.closest ? scopeEl.closest(".pending-card") : null;
  const root = card || document;
  return Array.from(root.querySelectorAll("input[data-pid]:checked")).map(x => Number(x.getAttribute("data-pid")));
}
async function applyPending(ids) {
  if (!ids || !ids.length) { alert("No changes selected."); return; }
  if (!confirm("Apply " + ids.length + " selected change(s)?")) return;
  try {
    const rows = await turso("SELECT * FROM majmuo_pending_changes WHERE id IN (" + ids.map(()=>"?").join(",") + ")", ids);
    const newDuas = rows.filter(ch => ch.change_type === "new_dua");
    let applied = 0;
    for (const ch of rows) {
      if (ch.change_type === "new_dua") continue; // placement is asked below
      if (ch.change_type === "update") {
        const en = (ch.new_arabic || ch.new_translation || ch.new_transliteration) ? null : ch.new_english;
        await turso("UPDATE item_translations SET arabic=?, translation=?, transliteration=?, english=? WHERE id=?",
          [ch.new_arabic, ch.new_translation, ch.new_transliteration, en, ch.current_row_id]);
      } else if (ch.change_type === "add") {
        const catId = ch.category_id;
        const rows2 = await turso("SELECT language_title, is_line_by_line FROM item_translations WHERE category_id=? ORDER BY id LIMIT 1", [catId]);
        const title = rows2.length ? rows2[0].language_title : "";
        const maxSeq = (await turso("SELECT COALESCE(MAX(sequence),0) AS m FROM item_translations WHERE category_id=?", [catId]))[0].m;
        const maxId = (await turso("SELECT COALESCE(MAX(id),0) AS m FROM item_translations"))[0].m;
        const isll = rows2.length && rows2[0].is_line_by_line ? 1 : 0;
        const en = (ch.new_arabic || ch.new_translation || ch.new_transliteration) ? null : ch.new_english;
        await turso("INSERT INTO item_translations (id, category_id, sequence, language_title, arabic, translation, transliteration, is_visible, english, is_line_by_line, majmuo_cont_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
          [maxId + 1, catId, maxSeq + 1, title, ch.new_arabic, ch.new_translation, ch.new_transliteration, 1, en, isll, ch.cont_id]);
      } else if (ch.change_type === "delete") {
        await turso("DELETE FROM item_translations WHERE id=? AND sequence<>0", [ch.current_row_id]);
      }
      await turso("UPDATE majmuo_pending_changes SET status='applied' WHERE id=?", [ch.id]);
      applied++;
    }
    for (const ch of newDuas) {
      const parentId = await askPlacement(ch);
      if (parentId) { await placeNewDua(ch, parentId); applied++; }
    }
    await loadMeta();
    render();
    alert("Applied " + applied + " change(s)." + (applied < rows.length ? " Skipped new dua(s) stay pending." : ""));
  } catch (e) { alert(e.message || e); }
}
let PLACE_RESOLVE = null;
function pathLabel(id) {
  return pathOf(id).map(n => nodeName(n)).join(" › ");
}
function askPlacement(ch) {
  let meta = {}; try { meta = JSON.parse(ch.meta || "{}"); } catch (e) {}
  const suggested = ch.category_id || meta.suggested_category_id || null;
  const name = meta.dua_name_guj || meta.dua_name || ("dua " + ch.dua_id);
  return new Promise(resolve => {
    PLACE_RESOLVE = resolve;
    const opts = [];
    if (suggested && NODES[String(suggested)]) {
      opts.push(`<option value="${suggested}" selected>${esc(pathLabel(suggested))} (suggested)</option>`);
    }
    Object.values(NODES).forEach(n => {
      if (n.parent === null) return;
      if (suggested && n.id === suggested) return;
      opts.push(`<option value="${n.id}">${esc(pathLabel(n.id))}</option>`);
    });
    const html = `<div class="modal" id="placeModal"><div class="modal-card">
      <h3>Place new dua</h3>
      <p style="margin:4px 0"><b class="gj">${esc(name)}</b> (${meta.lines || "?"} lines)</p>
      <label>Where should it go?</label>
      <select id="placeCat" style="width:100%;padding:8px;border:1px solid #ccc;border-radius:6px;font-size:14px">${opts.join("")}</select>
      <p style="font-size:12px;color:#666;margin-top:8px">A new item is created under the chosen category with all majmuo lines.</p>
      <div style="margin-top:10px"><button onclick="confirmPlacement()">Place</button><button onclick="cancelPlacement()" style="background:#888">Skip</button></div>
    </div></div>`;
    document.body.insertAdjacentHTML("beforeend", html);
  });
}
function confirmPlacement() {
  const sel = document.getElementById("placeCat");
  const v = sel ? Number(sel.value) : null;
  closePlaceModal();
  if (PLACE_RESOLVE) { const r = PLACE_RESOLVE; PLACE_RESOLVE = null; r(v); }
}
function cancelPlacement() {
  closePlaceModal();
  if (PLACE_RESOLVE) { const r = PLACE_RESOLVE; PLACE_RESOLVE = null; r(null); }
}
function closePlaceModal() { const m = document.getElementById("placeModal"); if (m) m.remove(); }
async function placeNewDua(ch, parentId) {
  let meta = {}; try { meta = JSON.parse(ch.meta || "{}"); } catch (e) {}
  const name = meta.dua_name_guj || meta.dua_name || ("dua " + ch.dua_id);
  const maxCat = (await turso("SELECT COALESCE(MAX(id),0) AS m FROM categories"))[0].m;
  const maxSeq = (await turso("SELECT COALESCE(MAX(sequence),0) AS m FROM categories WHERE parent_id=?", [parentId]))[0].m;
  const catId = maxCat + 1;
  await turso("INSERT INTO categories (id, parent_id, sequence, lang_name, english_name, is_last_level) VALUES (?,?,?,?,?,1)",
    [catId, parentId, maxSeq + 1, name, meta.dua_name || ""]);
  const lines = await turso("SELECT cont_id, cont_lineno, cont_action, cont_ar, cont_trans, cont_translit FROM majmuo_dualines WHERE dua_id=? AND cont_status=1 ORDER BY cont_lineno, cont_id", [ch.dua_id]);
  const maxIt = (await turso("SELECT COALESCE(MAX(id),0) AS m FROM item_translations"))[0].m;
  let firstRowId = null;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const ar = (l.cont_ar || "").trim() || null;
    const tr = (l.cont_trans || "").trim() || null;
    const tl = (l.cont_translit || "").trim() || null;
    let en = (l.cont_action || "").trim() || null;
    if (ar || tr || tl) en = null;
    const seq = (l.cont_lineno || 0) + 1;
    const itId = maxIt + 1 + i;
    await turso("INSERT INTO item_translations (id, category_id, sequence, language_title, arabic, translation, transliteration, is_visible, english, is_line_by_line, majmuo_cont_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      [itId, catId, seq, name, ar, tr, tl, 1, en, 1, l.cont_id]);
    if (firstRowId === null) firstRowId = itId;
  }
  await turso("INSERT OR REPLACE INTO majmuo_local_map (dua_id, dua_name, dua_name_guj, local_category_id, local_item_id, local_title, score, matched_lines, matchable_lines, status) VALUES (?,?,?,?,?,?,?,?,?,?)",
    [ch.dua_id, meta.dua_name || "", meta.dua_name_guj || "", catId, firstRowId, name, null, lines.length, lines.length, "manual"]);
  await turso("UPDATE majmuo_pending_changes SET status='applied' WHERE id=?", [ch.id]);
}
async function rejectPending(ids) {
  if (!ids || !ids.length) { alert("No changes selected."); return; }
  if (!confirm("Reject " + ids.length + " change(s)?")) return;
  try {
    await turso("UPDATE majmuo_pending_changes SET status='rejected' WHERE id IN (" + ids.map(()=>"?").join(",") + ")", ids);
    render();
  } catch (e) { alert(e.message || e); }
}

// ---------- history ----------
let HIST_OPEN = {};
function toggleHistory(id) {
  const el = document.getElementById("hist-" + id);
  if (!el) return;
  HIST_OPEN[id] = !HIST_OPEN[id];
  el.style.display = HIST_OPEN[id] ? "block" : "none";
}
function histDetailsHtml(ch) {
  let meta = {}; try { meta = JSON.parse(ch.meta || "{}"); } catch (e) {}
  let h = "";
  if (ch.change_type === "new_dua") {
    if (meta.dua_name) h += `<div class="hist-field"><b>Name (en):</b> ${esc(meta.dua_name)}</div>`;
    h += `<div class="hist-field"><b>Lines:</b> ${meta.lines || "?"}</div>`;
    if (meta.suggested_category_id) h += `<div class="hist-field"><b>Suggested category:</b> ${meta.suggested_category_id}</div>`;
  } else if (ch.change_type === "remove_dua") {
    if (meta.dua_name) h += `<div class="hist-field"><b>Name (en):</b> ${esc(meta.dua_name)}</div>`;
  } else {
    const fields = [
      ["Arabic","old_arabic","new_arabic"],
      ["Translation","old_translation","new_translation"],
      ["Transliteration","old_transliteration","new_transliteration"],
      ["Instruction / info","old_english","new_english"],
    ];
    for (const [label, o, n] of fields) {
      const ov = ch[o], nv = ch[n];
      if (ov || nv) {
        h += `<div class="diff"><div class="oldv"><b>${label} (old):</b><br>${esc(ov || "—")}</div><div class="newv"><b>${label} (new):</b><br>${esc(nv || "—")}</div></div>`;
      }
    }
  }
  h += `<div class="hist-field"><b>Batch:</b> ${esc(ch.batch_id || "—")} · ${esc(ch.created_at || "")}</div>`;
  return h;
}
async function renderHistory() {
  const view = document.getElementById("view");
  view.innerHTML = `<div class="notice">Loading history…</div>`;
  let rows, titles, localMapRows;
  try {
    rows = await turso("SELECT * FROM majmuo_pending_changes WHERE status IN ('applied','rejected') ORDER BY COALESCE(batch_id,'') DESC, id DESC");
    titles = await turso("SELECT id, language_title FROM item_translations");
    localMapRows = await turso("SELECT dua_id, local_category_id FROM majmuo_local_map");
  } catch (e) {
    view.innerHTML = `<div class="notice">Failed to load history: ${esc(e.message || e)}</div>`;
    return;
  }
  const titleMap = {}; for (const t of titles) titleMap[String(t.id)] = t.language_title;
  const localMap = {}; for (const m of localMapRows) if (m.local_category_id) localMap[String(m.dua_id)] = m;
  const added = rows.filter(r => r.change_type === "new_dua" || r.change_type === "add");
  const removed = rows.filter(r => r.change_type === "remove_dua" || r.change_type === "delete");
  const updated = rows.filter(r => r.change_type === "update");
  const histName = (ch) => {
    let meta = {}; try { meta = JSON.parse(ch.meta || "{}"); } catch (e) {}
    if (ch.change_type === "new_dua" || ch.change_type === "remove_dua") {
      return meta.dua_name_guj || meta.dua_name || ("dua " + ch.dua_id);
    }
    return titleMap[String(ch.current_row_id)] || ("item row " + ch.current_row_id);
  };
  const histLevel = (ch) => {
    let meta = {}; try { meta = JSON.parse(ch.meta || "{}"); } catch (e) {}
    let catId = ch.category_id || meta.suggested_category_id || null;
    const lm = localMap[String(ch.dua_id)];
    if (lm && lm.local_category_id) catId = lm.local_category_id;
    if (!catId) return "—";
    return NODES[String(catId)] ? pathLabel(catId) : ("Category " + catId);
  };
  let html = `<h2 class="section-title">History</h2>`;
  html += `<div class="section-sub"><b>${added.length}</b> added · <b>${removed.length}</b> removed · <b>${updated.length}</b> updated — click a name to expand its data.</div>`;
  const section = (label, list) => {
    if (!list.length) return "";
    let h = `<h3 class="media-h">${label}</h3>`;
    for (const ch of list) {
      const badge = ch.status === "applied" ? `<span class="badge new">applied</span>` : `<span class="badge oldonly">rejected</span>`;
      h += `<div class="hist-row">
        <button class="hist-name" onclick="toggleHistory(${ch.id})"><span class="gj">${esc(histName(ch))}</span> ${badge}</button>
        <span class="hist-level">${esc(histLevel(ch))}</span>
      </div>`;
      h += `<div id="hist-${ch.id}" class="hist-details" style="display:${HIST_OPEN[ch.id] ? "block" : "none"}">${histDetailsHtml(ch)}</div>`;
    }
    return h;
  };
  html += section("Added", added) + section("Removed", removed) + section("Updated", updated);
  if (!rows.length) html += `<div class="notice">No history yet. Applied / rejected sync changes appear here.</div>`;
  view.innerHTML = html;
}

// ---------- pending review queue (items with old + new data) ----------
async function renderReview() {
  const view = document.getElementById("view");
  view.innerHTML = `<div class="notice">Loading review queue…</div>`;
  let rows;
  try {
    rows = await turso(
      "SELECT category_id, " +
      "MAX(CASE WHEN sequence=0 THEN 1 ELSE 0 END) AS has_old, " +
      "SUM(CASE WHEN sequence>=2 THEN 1 ELSE 0 END) AS line_count, " +
      "MAX(is_line_by_line) AS approved " +
      "FROM item_translations GROUP BY category_id"
    );
  } catch (e) {
    view.innerHTML = `<div class="notice">Failed to load review queue: ${esc(e.message || e)}</div>`;
    return;
  }
  const ready = rows.filter(r => Number(r.has_old) === 1 && Number(r.line_count) > 0 && !Number(r.approved))
    .sort((a, b) => a.category_id - b.category_id);
  const oldOnly = rows.filter(r => Number(r.has_old) === 1 && Number(r.line_count) === 0);
  const done = rows.filter(r => Number(r.approved) === 1);
  let html = `<h2 class="section-title">Pending review</h2>`;
  html += `<div class="section-sub"><b>${ready.length}</b> item(s) have new lines + the old row and await review · `
        + `<b>${oldOnly.length}</b> still old-only (not converted) · <b>${done.length}</b> approved</div>`;
  if (!ready.length) {
    html += `<div class="notice">Nothing pending. Items show up here once line-by-line rows exist alongside their old row.</div>`;
  } else {
    html += `<div class="cat-list">`;
    for (const r of ready) {
      const n = NODES[String(r.category_id)];
      const name = n ? nodeName(n) : ("Category " + r.category_id);
      const eng = n && n.eng ? n.eng : "";
      html += `<div class="review-row">
        <div class="txt">
          <span class="num">${r.category_id}</span>
          <span class="gj">${esc(name)}</span>
          ${eng ? `<span class="en">${esc(eng)}</span>` : ""}
          <span class="cnt2">${r.line_count} new line(s) + old row</span>
        </div>
        <div class="row-btns">
          <button class="btn-edit" onclick="openItemView(${r.category_id})">Open &amp; review</button>
          <button class="btn-approve" onclick="setApproved(${r.category_id}, true)">Approve</button>
        </div>
      </div>`;
    }
    html += `</div>`;
  }
  view.innerHTML = html;
}

// ---------- media tab (audio / video URLs with copy) ----------
function setMediaFilter(v) { MEDIA_FILTER = v; renderMedia(); }
function mediaUrlLine(label, url) {
  return `<div class="media-url">
    <span class="media-label">${esc(label)}</span>
    <a class="media-link" href="${esc(url)}" target="_blank" rel="noopener">${esc(url)}</a>
    <button class="btn-copy" data-url="${esc(url)}" onclick="copyUrl(this.dataset.url, this)">Copy</button>
  </div>`;
}
function copyUrl(url, btn) {
  const done = () => { const o = btn.textContent; btn.textContent = "Copied!"; setTimeout(() => { btn.textContent = o; }, 1200); };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(url).then(done).catch(() => { prompt("Copy this URL:", url); });
  } else { prompt("Copy this URL:", url); }
}
async function renderMedia() {
  const view = document.getElementById("view");
  view.innerHTML = `<div class="notice">Loading media…</div>`;
  let cats, duas;
  try {
    cats = await turso(
      "SELECT id, lang_name, english_name, audio_url, video_url FROM categories " +
      "WHERE coalesce(audio_url,'')<>'' OR coalesce(video_url,'')<>'' ORDER BY id"
    );
    duas = await turso(
      "SELECT m.local_category_id AS cat_id, d.dua_id, d.dua_name, d.dua_name_guj, d.dua_audio, d.dua_video " +
      "FROM majmuo_local_map m JOIN majmuo_duas d ON d.dua_id = m.dua_id " +
      "WHERE coalesce(d.dua_audio,'')<>'' OR coalesce(d.dua_video,'')<>'' " +
      "ORDER BY m.local_category_id, d.dua_id"
    );
  } catch (e) {
    view.innerHTML = `<div class="notice">Failed to load media: ${esc(e.message || e)}</div>`;
    return;
  }
  const f = MEDIA_FILTER.trim().toLowerCase();
  const match = (...names) => !f || names.some(n => (n || "").toLowerCase().includes(f));
  let catHtml = "", duaHtml = "", catCount = 0, duaCount = 0;
  for (const c of cats) {
    if (!match(c.lang_name, c.english_name)) continue;
    catCount++;
    catHtml += `<div class="media-row">
      <div class="media-name"><span class="gj">${esc(c.lang_name)}</span>${c.english_name ? ` <span class="en">${esc(c.english_name)}</span>` : ""} <span class="mut">cat #${c.id}</span></div>`;
    if (c.audio_url) catHtml += mediaUrlLine("Audio", c.audio_url);
    if (c.video_url) catHtml += mediaUrlLine("Video", c.video_url);
    catHtml += `</div>`;
  }
  for (const d of duas) {
    let audio = null;
    try { audio = JSON.parse(d.dua_audio || "{}"); } catch (e) {}
    const nameGuj = d.dua_name_guj || d.dua_name || "";
    const nameEn = d.dua_name || "";
    if (!match(nameGuj, nameEn)) continue;
    duaCount++;
    duaHtml += `<div class="media-row">
      <div class="media-name"><span class="gj">${esc(nameGuj)}</span>${nameEn && nameEn !== nameGuj ? ` <span class="en">${esc(nameEn)}</span>` : ""} <span class="mut">dua #${d.dua_id}${d.cat_id ? " → cat " + d.cat_id : ""}</span></div>`;
    if (audio && audio.ar) duaHtml += mediaUrlLine("Audio (Arabic)", "https://majmuo.com/data/audio/" + audio.ar);
    if (audio && audio.tr) duaHtml += mediaUrlLine("Audio (Translation)", "https://majmuo.com/data/audio/" + audio.tr);
    if (d.dua_video) duaHtml += mediaUrlLine("Video", d.dua_video);
    duaHtml += `</div>`;
  }
  let html = `<h2 class="section-title">Media</h2>`;
  html += `<div class="section-sub">Audio &amp; video URLs — copy a URL to reuse it (e.g. to add audio to an item).</div>`;
  html += `<div class="searchbar" style="margin:8px 0"><input id="mediaFilter" type="search" placeholder="Filter by name…" value="${esc(MEDIA_FILTER)}" oninput="setMediaFilter(this.value)"></div>`;
  html += `<div class="section-sub"><b>${catCount}</b> categories with media · <b>${duaCount}</b> majmuo duas with media</div>`;
  if (catCount) html += `<h3 class="media-h">Category media</h3>` + catHtml;
  if (duaCount) html += `<h3 class="media-h">Majmuo dua media</h3>` + duaHtml;
  if (!catCount && !duaCount) html += `<div class="notice">No media matches the filter.</div>`;
  view.innerHTML = html;
}

// ---------- search ----------
document.getElementById("search").addEventListener("input", function () {
  const q = this.value.trim().toLowerCase();
  if (!q) { render(); return; }
  // simple: filter categories by name/id
  const hits = [];
  Object.values(NODES).forEach(n => {
    if (n.parent === null) return;
    const hay = (n.lang + " " + n.eng + " " + n.id).toLowerCase();
    if (hay.includes(q)) hits.push(n);
  });
  const html = [`<h2 class="section-title">Search results</h2><div class="cat-list">`];
  hits.slice(0, 80).forEach(n => {
    html.push(`<button class="cat-row" onclick="openCat(${n.id})"><span class="num">${n.id}</span><span class="txt"><span class="gj">${esc(n.lang)}</span>${n.eng ? `<span class="en">${esc(n.eng)}</span>` : ""}</span><span class="arrow">›</span></button>`);
  });
  html.push("</div>");
  document.getElementById("view").innerHTML = html.join("");
});

// ---------- db viewer ----------
async function renderDb() {
  const view = document.getElementById("view");
  if (!DB_TABLES) {
    view.innerHTML = `<h2 class="section-title">DB viewer</h2><div class="notice">Loading tables…</div>`;
    try {
      const rows = await turso("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name");
      DB_TABLES = rows.map(r => r.name);
    } catch (e) {
      view.innerHTML = `<div class="notice">Failed to load tables: ${esc(e.message || e)}</div>`;
      return;
    }
  }
  if (!DB_TABLE && DB_TABLES.length) DB_TABLE = DB_TABLES[0];
  let cols = [];
  try {
    const colsRows = await turso("SELECT name FROM pragma_table_info('" + DB_TABLE.replace(/'/g, "''") + "')");
    cols = colsRows.map(r => r.name);
  } catch (e) { /* filter bar falls back to All columns only */ }
  let html = `<h2 class="section-title">DB viewer</h2>`;
  html += `<div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:8px;align-items:center">`;
  html += `<select id="dbTableSelect" onchange="selectDbTable(this.value)" style="padding:6px;border:1px solid #ccc;border-radius:6px">`;
  for (const t of DB_TABLES) html += `<option value="${esc(t)}" ${t === DB_TABLE ? "selected" : ""}>${esc(t)}</option>`;
  html += `</select>`;
  html += `<button onclick="loadDbPage(0)">Refresh</button>`;
  html += `</div>`;
  html += `<div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px;align-items:center">`;
  html += `<select id="dbFilterCol" style="padding:6px;border:1px solid #ccc;border-radius:6px">`;
  html += `<option value="" ${!DB_FILTER || !DB_FILTER.col ? "selected" : ""}>All columns</option>`;
  for (const c of cols) html += `<option value="${esc(c)}" ${DB_FILTER && DB_FILTER.col === c ? "selected" : ""}>${esc(c)}</option>`;
  html += `</select>`;
  html += `<select id="dbFilterOp" style="padding:6px;border:1px solid #ccc;border-radius:6px">`;
  for (const [v, label] of DB_OPS) html += `<option value="${v}" ${DB_FILTER && DB_FILTER.op === v ? "selected" : ""}>${esc(label)}</option>`;
  html += `</select>`;
  html += `<input id="dbFilterVal" value="${esc(DB_FILTER ? DB_FILTER.val : "")}" placeholder="value" style="padding:6px;border:1px solid #ccc;border-radius:6px;min-width:140px" onkeydown="if(event.key==='Enter')applyDbFilter()">`;
  html += `<button onclick="applyDbFilter()">Filter</button>`;
  html += `<button onclick="clearDbFilter()">Clear</button>`;
  html += `</div>`;
  html += `<div id="dbContent"><div class="notice">Loading…</div></div>`;
  view.innerHTML = html;
  loadDbPage(DB_PAGE);
}
function selectDbTable(t) { DB_TABLE = t; DB_PAGE = 0; DB_FILTER = null; renderDb(); }
function quoteIdent(name) { return '"' + String(name).replace(/"/g, '""') + '"'; }
function likeEsc(v) { return String(v).replace(/[\\%_]/g, m => "\\" + m); }
function dbFilterWhere(cols) {
  const f = DB_FILTER;
  if (!f) return { sql: "", args: [] };
  if (!f.val && f.op !== "empty" && f.op !== "notEmpty") return { sql: "", args: [] };
  const targets = f.col ? [f.col] : cols;
  if (!targets.length) return { sql: "", args: [] };
  const isNum = /^[+-]?\d+(\.\d+)?$/.test(f.val);
  const num = isNum ? Number(f.val) : f.val;
  const cmpOps = { gt: ">", gte: ">=", lt: "<", lte: "<=" };
  const parts = [];
  const args = [];
  for (const c of targets) {
    const q = quoteIdent(c);
    if (f.op === "contains") { parts.push(q + " LIKE ? ESCAPE '\\'"); args.push("%" + likeEsc(f.val) + "%"); }
    else if (f.op === "equals") { parts.push(q + " = ?"); args.push(num); }
    else if (f.op === "startsWith") { parts.push(q + " LIKE ? ESCAPE '\\'"); args.push(likeEsc(f.val) + "%"); }
    else if (f.op === "endsWith") { parts.push(q + " LIKE ? ESCAPE '\\'"); args.push("%" + likeEsc(f.val)); }
    else if (cmpOps[f.op]) { parts.push(q + " " + cmpOps[f.op] + " ?"); args.push(num); }
    else if (f.op === "empty") { parts.push("(" + q + " IS NULL OR " + q + " = '')"); }
    else if (f.op === "notEmpty") { parts.push("(" + q + " IS NOT NULL AND " + q + " <> '')"); }
  }
  return { sql: " WHERE " + parts.join(" OR "), args };
}
function applyDbFilter() {
  const col = document.getElementById("dbFilterCol").value;
  const op = document.getElementById("dbFilterOp").value;
  const val = document.getElementById("dbFilterVal").value;
  DB_FILTER = { col, op, val };
  DB_PAGE = 0;
  loadDbPage(0);
}
function clearDbFilter() {
  DB_FILTER = null;
  DB_PAGE = 0;
  loadDbPage(0);
}
async function loadDbPage(page) {
  DB_PAGE = page;
  const container = document.getElementById("dbContent");
  if (!container) return;
  container.innerHTML = `<div class="notice">Loading…</div>`;
  try {
    const table = DB_TABLE;
    if (!DB_TABLES || !DB_TABLES.includes(table)) throw new Error("Unknown table");
    const colsRows = await turso("SELECT name FROM pragma_table_info('" + table.replace(/'/g, "''") + "')");
    const cols = colsRows.map(r => r.name);
    const fw = dbFilterWhere(cols);
    const count = (await turso("SELECT COUNT(*) AS c FROM " + quoteIdent(table) + fw.sql, fw.args))[0].c;
    const offset = page * DB_PAGE_SIZE;
    const rows = await turso("SELECT * FROM " + quoteIdent(table) + fw.sql + " LIMIT ? OFFSET ?", [...fw.args, DB_PAGE_SIZE, offset]);
    const totalPages = Math.max(1, Math.ceil(count / DB_PAGE_SIZE));
    let h = `<div style="margin-bottom:6px;color:#666;font-size:13px">${DB_FILTER ? count + " filtered row(s)" : count + " row(s)"} · page ${page + 1} of ${totalPages}</div>`;
    h += `<div style="overflow-x:auto;-webkit-overflow-scrolling:touch"><table style="width:100%;border-collapse:collapse;min-width:600px">`;
    h += `<thead><tr>${cols.map(c => `<th style="border:1px solid #ddd;background:#f0f0f0;padding:6px 8px;text-align:left;font-size:12px">${esc(c)}</th>`).join("")}</tr></thead>`;
    h += `<tbody>`;
    for (const r of rows) {
      h += `<tr>${cols.map(c => {
        const v = r[c];
        const s = v === null ? "NULL" : String(v);
        return `<td style="border:1px solid #ddd;padding:6px 8px;font-size:12px;white-space:pre-wrap;word-break:break-word;vertical-align:top">${esc(s)}</td>`;
      }).join("")}</tr>`;
    }
    h += `</tbody></table></div>`;
    h += `<div style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap">`;
    if (page > 0) h += `<button onclick="loadDbPage(${page - 1})">Prev</button>`;
    if (page < totalPages - 1) h += `<button onclick="loadDbPage(${page + 1})">Next</button>`;
    h += `</div>`;
    container.innerHTML = h;
  } catch (e) {
    container.innerHTML = `<div class="notice">Failed: ${esc(e.message || e)}</div>`;
  }
}

// ---------- init ----------
async function init() {
  const c = getCfg();
  if (window.DEFAULT_TURSO_URL || window.DEFAULT_TURSO_TOKEN) {
    setCfg({ url: c.url, token: c.token });
  }
  if (!getCfg().token) {
    openSettings();
  }
  await loadMeta();
  render();
}
init();