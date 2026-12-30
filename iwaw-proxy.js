#!/usr/bin/env node
/*
 * IWAW AI Proxy — backend tipis untuk aplikasi publik.
 * API key IWAW disimpan di environment server, TIDAK dikirim ke browser.
 *
 * Jalankan:
 *   IWAW_API_KEY=kamu_dari_dashboard node iwaw-proxy.js
 * Environment:
 *   IWAW_API_KEY   (wajib) API key dari dashboard IWAW
 *   PORT           (opsional, default 3000)
 *   ALLOWED_ORIGINS(opsional) dipisah koma, mis. https://app.example.com,https://www.example.com
 */

const http = require("http");

const PORT = Number(process.env.PORT || 3000);
const UPSTREAM = "https://apikey.iwaw.my.id";
const API_KEY = (process.env.IWAW_API_KEY || "").trim();
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || "")
  .split(",").map(s => s.trim()).filter(Boolean);
const MAX_BODY = 16 * 1024; // 16 KB

if (!API_KEY) {
  console.warn("[iwaw-proxy] PERINGATAN: IWAW_API_KEY belum di-set. Request akan ditolak.");
}

function corsHeaders(req) {
  const origin = req.headers.origin || "";
  const allowed = !ALLOWED_ORIGINS.length || ALLOWED_ORIGINS.includes(origin);
  return {
    "Access-Control-Allow-Origin": allowed ? (origin || "*") : "null",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-API-Key, Authorization",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}

function sendJson(res, status, headers, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, Object.assign({}, headers, { "Content-Type": "application/json; charset=utf-8" }));
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", chunk => {
      size += chunk.length;
      if (size > MAX_BODY) { reject(new Error("BODY_TOO_LARGE")); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function upstream(path, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);
  try {
    return await fetch(UPSTREAM + path, Object.assign({ signal: controller.signal }, options));
  } finally {
    clearTimeout(timer);
  }
}

const server = http.createServer(async (req, res) => {
  const cors = corsHeaders(req);

  if (req.method === "OPTIONS") {
    res.writeHead(204, cors);
    return res.end();
  }

  const path = (req.url || "/").split("?")[0];

  // GET /health — cek Worker proxy (tidak memuat percakapan)
  if (path === "/health" && req.method === "GET") {
    return sendJson(res, 200, cors, { ok: true, service: "iwaw-proxy", upstream: UPSTREAM });
  }

  if (!API_KEY) {
    return sendJson(res, 500, cors, { error: "Proxy belum dikonfigurasi: IWAW_API_KEY kosong." });
  }

  try {
    // POST /chat — response text/plain dari IWAW, diteruskan apa adanya
    if (path === "/chat" && req.method === "POST") {
      const raw = await readBody(req);
      let payload;
      try { payload = JSON.parse(raw || "{}"); }
      catch { throw { status: 400, message: "Body JSON tidak valid." }; }

      const text = String(payload.text || "").trim();
      const session = String(payload.session || "").trim();
      if (!text) throw { status: 400, message: "Field 'text' wajib diisi." };
      if (text.length > 2000) throw { status: 400, message: "Field 'text' maksimal 2000 karakter." };
      if (!/^[A-Za-z0-9._-]{3,80}$/.test(session)) throw { status: 400, message: "Field 'session' tidak valid." };

      const up = await upstream("/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-API-Key": API_KEY },
        body: JSON.stringify({ text, session })
      });
      const body = await up.text();
      res.writeHead(up.status, Object.assign({}, cors, {
        "Content-Type": up.headers.get("content-type") || "text/plain; charset=utf-8"
      }));
      return res.end(body);
    }

    // POST /v1/chat/completions — OpenAI-compatible, model alias iwaw-ai
    if (path === "/v1/chat/completions" && req.method === "POST") {
      const raw = await readBody(req);
      let payload;
      try { payload = JSON.parse(raw || "{}"); }
      catch { throw { status: 400, message: "Body JSON tidak valid." }; }

      payload.model = "iwaw-ai"; // alias kompatibilitas; model upstream tidak diubah
      const up = await upstream("/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": "Bearer " + API_KEY },
        body: JSON.stringify(payload)
      });
      const body = await up.text();
      res.writeHead(up.status, Object.assign({}, cors, {
        "Content-Type": up.headers.get("content-type") || "application/json; charset=utf-8"
      }));
      return res.end(body);
    }

    // GET /sessions — daftar session milik API key ini
    if (path === "/sessions" && req.method === "GET") {
      const up = await upstream("/sessions", { headers: { "X-API-Key": API_KEY } });
      const body = await up.text();
      res.writeHead(up.status, Object.assign({}, cors, {
        "Content-Type": up.headers.get("content-type") || "application/json; charset=utf-8"
      }));
      return res.end(body);
    }

    return sendJson(res, 404, cors, { error: "Not found" });
  } catch (err) {
    if (err && err.status) return sendJson(res, err.status, cors, { error: err.message });
    if (err && err.message === "BODY_TOO_LARGE") return sendJson(res, 413, cors, { error: "Body terlalu besar." });
    if (err && err.name === "AbortError") return sendJson(res, 504, cors, { error: "Upstream timeout (25 detik)." });
    return sendJson(res, 502, cors, { error: "Upstream IWAW gagal dijangkau." });
  }
});

server.listen(PORT, () => {
  console.log(`[iwaw-proxy] listening on :${PORT} -> ${UPSTREAM}`);
});
