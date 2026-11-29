/* Nokorinashi import wire format (v1). Mirrors NokorinashiCore PayloadCodec / PayloadCompressor / ImportLink.
 * Works in browsers and Node >= 18 (globalThis.NokoriCodec / module.exports). No network access. */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.NokoriCodec = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const BASE_URL = "https://shuheilocale.github.io/nokorinashi/";
  const UNITS = ["gram", "kilogram", "milliliter", "liter", "piece", "sheet", "roll", "meter", "stick", "bag", "set"];
  const TAX_SUFFIX = { included: "", excluded8: "e8", excluded10: "e10" };

  function escapeField(s) {
    return String(s).replace(/\\/g, "\\\\").replace(/\t/g, "\\t").replace(/\n/g, "\\n").replace(/\r/g, "\\r");
  }

  function unescapeField(s) {
    let out = "";
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (c === "\\" && i + 1 < s.length) {
        const n = s[++i];
        out += n === "t" ? "\t" : n === "n" ? "\n" : n === "r" ? "\r" : n;
      } else out += c;
    }
    return out;
  }

  // A quantity is written plainly or not at all: finite, below 1e15 and at least 1e-4, so neither String(v) here nor
  // Swift's description ever uses an exponent. Mirrors Swift QuantityFormatter.plain; null = drop the quantity.
  function formatNumber(v) {
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0 || v >= 1e15 || v < 1e-4) return null;
    return String(v); // 1 -> "1", 1.5 -> "1.5"
  }
  const MAX_QUANTITY = 1e9, MAX_COUNT = 999;

  function encodeText(payload) {
    const out = ["v" + (payload.version || 1), (payload.stores || []).map(escapeField).join("\t")];
    for (const l of payload.lines || []) {
      const price = l.price ? String(l.price.yen) + (TAX_SUFFIX[l.price.tax || "included"] || "") : "";
      const num = l.quantity ? formatNumber(l.quantity.value) : null;
      const qty = num === null ? "" : num + l.quantity.unit;
      const count = l.count === undefined || l.count === 1 ? "" : String(l.count);
      const store = l.storeIndex === undefined || l.storeIndex === null ? "" : String(l.storeIndex);
      const fields = [escapeField(l.name), store, price, qty, count];
      while (fields.length > 1 && fields[fields.length - 1] === "") fields.pop();
      out.push(fields.join("\t"));
    }
    return out.join("\n");
  }

  function decodeText(text) {
    const rows = text.split("\n").map((r) => (r.endsWith("\r") ? r.slice(0, -1) : r));
    if (rows[0] !== "v1") throw new Error("unsupportedVersion:" + rows[0]);
    const stores = rows[1] === undefined || rows[1] === "" ? [] : rows[1].split("\t").map(unescapeField);
    const lines = [];
    for (const row of rows.slice(2)) {
      if (row === "") continue;
      const f = row.split("\t");
      const line = { name: unescapeField(f[0]), count: 1 };
      if (f[1]) {
        const idx = Number(f[1]);
        if (Number.isInteger(idx) && idx >= 0 && idx < stores.length) line.storeIndex = idx;
      }
      if (f[2]) {
        const m = /^(\d+)(e8|e10)?$/.exec(f[2]);
        if (m) line.price = { yen: Number(m[1]), tax: m[2] === "e8" ? "excluded8" : m[2] === "e10" ? "excluded10" : "included" };
      }
      if (f[3]) {
        const m = /^(\d+(?:\.\d+)?)([a-z]+)$/.exec(f[3]);
        if (m && UNITS.includes(m[2]) && Number(m[1]) <= MAX_QUANTITY && Number(m[1]) > 0) line.quantity = { value: Number(m[1]), unit: m[2] };
      }
      if (f[4]) {
        const c = Number(f[4]);
        if (Number.isInteger(c) && c >= 1 && c <= MAX_COUNT) line.count = c;
      }
      lines.push(line);
    }
    return { version: 1, stores, lines };
  }

  function toBase64url(bytes) {
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  function fromBase64url(s) {
    let b = s.replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
    while (b.length % 4) b += "=";
    const bin = atob(b);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  async function pipe(bytes, stream) {
    const w = stream.writable.getWriter();
    w.write(bytes).catch(() => {});
    w.close().catch(() => {});
    return new Uint8Array(await new Response(stream.readable).arrayBuffer());
  }

  async function compress(text) {
    return toBase64url(await pipe(new TextEncoder().encode(text), new CompressionStream("deflate-raw")));
  }

  async function decompress(b64url) {
    const bytes = await pipe(fromBase64url(b64url), new DecompressionStream("deflate-raw"));
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  }

  async function makeLink(payload) {
    return BASE_URL + "#d=" + (await compress(encodeText(payload)));
  }

  async function payloadFromLink(url) {
    const m = /[#?&]d=([A-Za-z0-9_-]+)/.exec(url);
    if (!m) throw new Error("notAnImportLink");
    return decodeText(await decompress(m[1]));
  }

  return { BASE_URL, UNITS, encodeText, decodeText, compress, decompress, makeLink, payloadFromLink, toBase64url, fromBase64url };
});
