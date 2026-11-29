/* Nokorinashi list maker. Everything stays in this page: no network, no third-party code.
 * The first half is pure (also loaded by tools/test-make.mjs); the second half wires the DOM. */
(function (root) {
  "use strict";
  const hasDoc = typeof document !== "undefined";
  const Codec = hasDoc ? root.NokoriCodec : require("./codec.js");
  const QR = hasDoc ? root.NokoriQR : require("./qr.js");

  const UNITS = [
    ["g", "gram"], ["kg", "kilogram"], ["mL", "milliliter"], ["L", "liter"], ["個", "piece"], ["枚", "sheet"],
    ["ロール", "roll"], ["m", "meter"], ["本", "stick"], ["袋", "bag"], ["組", "set"],
  ];
  const UNIT_BY_LABEL = new Map(UNITS.map(([label, raw]) => [label.toLowerCase(), raw]));
  const LABEL_BY_RAW = new Map(UNITS.map(([label, raw]) => [raw, label]));
  const TAXES = [["included", "税込"], ["excluded8", "税抜8%"], ["excluded10", "税抜10%"]];
  const FIT_LIMIT = 900, TIGHT_LIMIT = 1200; // same bands as Swift QRBudget

  const newRow = (o) => Object.assign({ name: "", store: "", yen: "", tax: "included", qty: "", unit: "piece", count: "" }, o);
  const norm = (s) => String(s == null ? "" : s).normalize("NFKC").trim();

  function parseYen(s) {
    const t = norm(s).replace(/[¥円,\s]/g, "");
    return /^\d+$/.test(t) ? Number(t) : null;
  }
  function parseNumber(s) {
    const t = norm(s);
    if (!/^\d+(\.\d+)?$/.test(t)) return null;
    const v = Number(t);
    return v > 0 ? v : null;
  }
  function parseCount(s) {
    const t = norm(s);
    return /^\d+$/.test(t) && Number(t) >= 1 ? Number(t) : 1;
  }

  /** rows -> payload. Store order = first appearance. Rows without a name are skipped. */
  function buildPayload(rows) {
    const stores = [], lines = [];
    for (const r of rows) {
      const name = String(r.name == null ? "" : r.name).trim();
      if (!name) continue;
      const line = { name, count: parseCount(r.count) };
      const store = String(r.store == null ? "" : r.store).trim();
      if (store) {
        let i = stores.indexOf(store);
        if (i < 0) i = stores.push(store) - 1;
        line.storeIndex = i;
      }
      const yen = parseYen(r.yen);
      if (yen !== null) line.price = { yen, tax: r.tax || "included" };
      const q = parseNumber(r.qty);
      if (q !== null && UNITS.some((u) => u[1] === r.unit)) line.quantity = { value: q, unit: r.unit };
      lines.push(line);
    }
    return { version: 1, stores, lines };
  }

  function payloadToRows(p) {
    return p.lines.map((l) => newRow({
      name: l.name,
      store: l.storeIndex !== undefined ? p.stores[l.storeIndex] || "" : "",
      yen: l.price ? String(l.price.yen) : "",
      tax: l.price ? l.price.tax : "included",
      qty: l.quantity ? String(l.quantity.value) : "",
      unit: l.quantity ? l.quantity.unit : "piece",
      count: l.count > 1 ? String(l.count) : "",
    }));
  }

  /**
   * Plain text the app's paste import (FreeTextImport) reads back losslessly.
   * Items without a store come first, then one "店名：" header block per store (blank line between),
   * so store names with spaces survive. Excluded tax is written 税抜8% / 税抜10%.
   * A store name containing ：/:/@ cannot be a header, so its lines fall back to a trailing @店名.
   */
  function toText(payload) {
    const item = (l, suffix) => {
      const parts = [l.name];
      if (l.price) {
        const mark = l.price.tax === "excluded10" ? "税抜10%" : l.price.tax === "excluded8" ? "税抜8%" : "";
        parts.push(mark + l.price.yen + "円");
      }
      if (l.quantity) parts.push(l.quantity.value + LABEL_BY_RAW.get(l.quantity.unit));
      if (l.count > 1) parts.push("×" + l.count);
      if (suffix) parts.push(suffix);
      return parts.join(" ");
    };
    const blocks = [];
    const loose = payload.lines.filter((l) => l.storeIndex === undefined);
    if (loose.length) blocks.push(loose.map((l) => item(l)).join("\n"));
    payload.stores.forEach((name, i) => {
      const mine = payload.lines.filter((l) => l.storeIndex === i);
      if (!mine.length) return;
      if (/[：:@＠]/.test(name)) blocks.push(mine.map((l) => item(l, "@" + name)).join("\n"));
      else blocks.push(name + "：\n" + mine.map((l) => item(l)).join("\n"));
    });
    return blocks.join("\n\n");
  }

  function verdict(bytes) { return bytes <= FIT_LIMIT ? "fits" : bytes <= TIGHT_LIMIT ? "tight" : "tooLarge"; }

  // ---- paste splitting (simple; the phone app has the strict parser) ----
  function parseDelimited(text, delim) {
    const rows = []; let row = [], cell = "", quoted = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (quoted) {
        if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false; } else cell += c;
      } else if (c === '"' && cell === "") quoted = true;
      else if (c === delim) { row.push(cell); cell = ""; }
      else if (c === "\n" || c === "\r") {
        if (c === "\r" && text[i + 1] === "\n") i++;
        row.push(cell); rows.push(row); row = []; cell = "";
      } else cell += c;
    }
    if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
    return rows.filter((r) => r.some((c) => c.trim() !== ""));
  }

  function parseQuantityCell(s) {
    const m = /^(\d+(?:\.\d+)?)\s*(kg|mL|ml|ML|g|L|l|個|枚|ロール|m|本|袋|組)$/.exec(norm(s));
    if (!m) return null;
    const unit = UNIT_BY_LABEL.get(m[2].toLowerCase());
    return unit ? { qty: m[1], unit } : null;
  }

  // Same rule as Swift PriceParser: a bare 税抜 (no rate) is 8%; only an explicit 10% is 10%.
  // Shared cases: NokorinashiCore/Tests/NokorinashiCoreTests/Fixtures/tax-cases.json (tools/gen-fixtures.mjs).
  const TAX_WORDS = /税抜き?|税込み?|税別|外税|内税|\(.*?\)|（.*?）/g;
  function taxOfCell(t) {
    if (!/税抜|税別|外税/.test(t)) return "included";
    return /10\s*%/.test(t) ? "excluded10" : "excluded8";
  }

  const HEADER_WORDS = ["品名", "名前", "商品", "品目", "アイテム", "name", "item"];
  function rowFromCells(cells) {
    const r = newRow({ name: (cells[0] || "").trim() });
    if (cells[1] !== undefined) r.store = cells[1].trim();
    if (cells[2] !== undefined) {
      const t = norm(cells[2]);
      const y = parseYen(t.replace(TAX_WORDS, "").replace(/\d+\s*%/g, ""));
      if (y !== null) {
        r.yen = String(y);
        r.tax = taxOfCell(t);
      }
    }
    if (cells[3] !== undefined) {
      const q = parseQuantityCell(cells[3]);
      if (q) { r.qty = q.qty; r.unit = q.unit; }
    }
    return r;
  }

  function parsePaste(text) {
    const src = String(text).replace(/^﻿/, "");
    let table;
    const lines = src.split(/\r\n|\r|\n/).filter((l) => l.trim() !== "");
    if (src.includes("\t")) table = parseDelimited(src, "\t");
    else if (lines.length && lines.filter((l) => /[,，]/.test(l)).length * 2 >= lines.length && lines.some((l) => /,/.test(l))) table = parseDelimited(src, ",");
    else table = lines.map((l) => [l.replace(/^\s*(?:[-*・•●■□▪︎]|\d+[.)．）])\s*/, "").trim()]);
    if (table.length && table[0].some((c) => HEADER_WORDS.includes(norm(c).toLowerCase())) && table[0].length > 1) table.shift();
    return table.map(rowFromCells).filter((r) => r.name);
  }

  const api = { UNITS, TAXES, newRow, buildPayload, payloadToRows, toText, verdict, parsePaste, parseDelimited };
  if (typeof module === "object" && module.exports) module.exports = api;
  root.NokoriMake = api;
  if (!hasDoc) return;

  // ---------------------------------------------------------------- DOM
  const $ = (id) => document.getElementById(id);
  const STORAGE_KEY = "nokorinashi.make.v1";
  let rows = [newRow(), newRow(), newRow()];
  let dirty = false, renderSeq = 0, timer = null, current = { link: "", text: "" };

  function load() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
      if (Array.isArray(saved) && saved.length) rows = saved.map(newRow);
    } catch (e) { /* storage unavailable: start empty */ }
  }
  function save() {
    dirty = true;
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(rows)); } catch (e) { /* ignore */ }
  }

  function el(tag, props, children) {
    const e = document.createElement(tag);
    Object.assign(e, props || {});
    for (const c of children || []) e.append(c);
    return e;
  }
  function field(label, node, cls) {
    return el("div", { className: cls }, [el("span", { className: "fl", textContent: label }), node]);
  }
  function select(options, value, label, onchange) {
    const s = el("select", { ariaLabel: label });
    for (const [v, t] of options) s.append(el("option", { value: v, textContent: t, selected: v === value }));
    s.addEventListener("change", () => onchange(s.value));
    return s;
  }

  function updateStoreList() {
    const names = [...new Set(rows.map((r) => r.store.trim()).filter(Boolean))];
    const dl = $("stores");
    dl.replaceChildren(...names.map((n) => el("option", { value: n })));
  }

  function renderRows(focusIndex) {
    const box = $("rows");
    box.replaceChildren();
    rows.forEach((r, i) => {
      const bind = (key, cb) => (v) => { r[key] = v; save(); updateStoreList(); schedule(); if (cb) cb(); };
      const text = (key, label, ph, extra) => {
        const input = el("input", Object.assign({ type: "text", value: r[key], ariaLabel: label, placeholder: ph || "" }, extra || {}));
        input.addEventListener("input", () => bind(key)(input.value));
        return input;
      };
      const name = text("name", "品名", "例: 牛乳", { autocomplete: "off" });
      name.addEventListener("keydown", (e) => {
        if (e.key !== "Enter" || e.isComposing) return;
        e.preventDefault();
        if (i === rows.length - 1) { rows.push(newRow()); save(); renderRows(i + 1); }
        else box.children[i + 1].querySelector("input").focus();
      });
      const store = text("store", "買う店", "空でも可", { autocomplete: "off" });
      store.setAttribute("list", "stores");
      const yen = text("yen", "値段（円）", "円", { inputMode: "numeric" });
      const qty = text("qty", "量", "量", { inputMode: "decimal" });
      const count = text("count", "個数", "1", { inputMode: "numeric" });
      const del = el("button", { type: "button", className: "del", textContent: "×", ariaLabel: "この行を削除", title: "この行を削除" });
      del.addEventListener("click", () => { rows.splice(i, 1); if (!rows.length) rows.push(newRow()); save(); renderRows(); schedule(); });
      box.append(el("div", { className: "item" }, [
        field("品名", name, "c-name"),
        field("買う店", store, "c-store"),
        field("値段", el("div", { className: "pair" }, [yen, select(TAXES, r.tax, "税の扱い", bind("tax"))]), "c-price"),
        field("量", el("div", { className: "pair qty" }, [qty, select(UNITS.map(([l, v]) => [v, l]), r.unit, "単位", bind("unit"))]), "c-qty"),
        field("個数", count, "c-count"),
        del,
      ]));
    });
    updateStoreList();
    if (focusIndex !== undefined && box.children[focusIndex]) box.children[focusIndex].querySelector("input").focus();
  }

  function schedule() { clearTimeout(timer); timer = setTimeout(refresh, 120); }

  async function refresh() {
    const seq = ++renderSeq;
    const payload = buildPayload(rows);
    const qrbox = $("qrbox"), canvas = $("qr"), state = $("state"), note = $("state-note");
    const setEmpty = (msg) => { canvas.hidden = true; qrbox.classList.add("empty"); $("qr-empty").hidden = false; $("qr-empty").textContent = msg; };
    state.className = "state"; note.hidden = true;
    if (!payload.lines.length) {
      current = { link: "", text: "" };
      setEmpty("品名を入力すると、ここにQRコードが出ます。");
      state.textContent = ""; $("bytes").textContent = "";
      $("copy-link").disabled = $("copy-text").disabled = true;
      return;
    }
    let link;
    try { link = await Codec.makeLink(payload); } catch (e) { state.textContent = "リンクを作れませんでした。"; return; }
    if (seq !== renderSeq) return;
    const bytes = new TextEncoder().encode(link).length;
    current = { link, text: toText(payload) };
    $("copy-link").disabled = $("copy-text").disabled = false;
    $("bytes").textContent = `${payload.lines.length}品・${payload.stores.length}店・リンクの長さ ${bytes} バイト`;
    const v = verdict(bytes);
    if (v === "tooLarge") {
      setEmpty("QRコードにするには長すぎます。");
      state.className = "state big";
      state.textContent = "品数が多いのでリンクで送ってください";
      return;
    }
    try {
      QR.draw(canvas, QR.encode(link, { ecl: "M" }), { border: 4 });
      canvas.hidden = false; qrbox.classList.remove("empty"); $("qr-empty").hidden = true;
    } catch (e) { setEmpty("QRコードを作れませんでした。リンクで送ってください。"); return; }
    if (v === "tight") {
      state.className = "state tight";
      state.textContent = "QRコードを表示しています";
      note.textContent = "読み取りにくい場合はリンクで送ってください"; note.hidden = false;
    } else state.textContent = "QRコードで読み取れます";
  }

  async function copy(text, okMsg) {
    let ok = false;
    try { await navigator.clipboard.writeText(text); ok = true; } catch (e) {
      const ta = el("textarea", { value: text }); ta.style.cssText = "position:fixed;opacity:0";
      document.body.append(ta); ta.select();
      try { ok = document.execCommand("copy"); } catch (e2) { ok = false; }
      ta.remove();
    }
    $("copied").textContent = ok ? okMsg : "コピーできませんでした。手で選んでコピーしてください。";
    setTimeout(() => { $("copied").textContent = ""; }, 3000);
  }

  function doPaste(replace) {
    const parsed = parsePaste($("paste").value);
    const out = $("paste-result");
    if (!parsed.length) { out.textContent = "取り込める行がありませんでした。"; return; }
    const existing = replace ? [] : rows.filter((r) => r.name.trim() || r.store.trim() || r.yen.trim() || r.qty.trim());
    rows = existing.concat(parsed);
    save(); renderRows(); schedule();
    out.textContent = `${parsed.length}行を取り込みました。`;
    $("paste").value = "";
  }

  async function showSharedLink() {
    const m = /(?:^#|&)d=([A-Za-z0-9_-]+)/.exec(location.hash);
    if (!m) return;
    const box = $("summary");
    box.hidden = false;
    try {
      const p = Codec.decodeText(await Codec.decompress(m[1]));
      $("summary-text").textContent = `${p.lines.length}品・${p.stores.length}店のリストです。`;
      $("summary-list").replaceChildren(...p.lines.slice(0, 12).map((l) => el("li", { textContent: l.name + (l.storeIndex !== undefined ? `（${p.stores[l.storeIndex]}）` : "") })));
      if (p.lines.length > 12) $("summary-list").append(el("li", { textContent: `ほか${p.lines.length - 12}品` }));
      $("open-app").href = "nokorinashi://import#d=" + m[1];
      rows = payloadToRows(p);
      if (!rows.length) rows = [newRow()];
      renderRows(); schedule();
    } catch (e) {
      $("summary-text").textContent = "リンクを読み取れませんでした。リンクが途中で切れていないか確認してください。";
      $("open-app").hidden = true;
    }
  }

  function init() {
    load();
    renderRows();
    $("add-row").addEventListener("click", () => { rows.push(newRow()); save(); renderRows(rows.length - 1); });
    $("clear-all").addEventListener("click", () => {
      if (!confirm("表の内容をすべて消します。よろしいですか?")) return;
      rows = [newRow(), newRow(), newRow()]; save(); renderRows(); schedule();
    });
    $("paste-go").addEventListener("click", () => doPaste(false));
    $("paste-replace").addEventListener("click", () => doPaste(true));
    $("copy-link").addEventListener("click", () => copy(current.link, "リンクをコピーしました"));
    $("copy-text").addEventListener("click", () => copy(current.text, "テキストをコピーしました"));
    refresh();
    showSharedLink();
    window.addEventListener("hashchange", showSharedLink);
  }
  init();
})(typeof globalThis !== "undefined" ? globalThis : this);
