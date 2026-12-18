#!/usr/bin/env node
// infinite-canvas 白名单代理（Windows 侧，零依赖，Node 22+）
//
// 画布服务本身没鉴权、只绑 127.0.0.1、还检查 Host 头。这一层只做三件事：
// 校验 token、只放行四个端点、把 Host 改写成本机再转发。其余一切 404。
// 危险的工具调用（删节点/连线、触发生成、插件工具）还要多一道显式头。
//
// 配置优先级：环境变量 > 配置文件（CANVAS_BRIDGE_CONFIG 指向的 JSON）> 默认值
//   CANVAS_BRIDGE_TOKEN              必填，至少 24 个字符
//   CANVAS_BRIDGE_BIND               监听地址，默认 127.0.0.1；正式用填 Tailscale IP
//   CANVAS_BRIDGE_PORT               默认 17372
//   CANVAS_UPSTREAM                  默认 http://127.0.0.1:17371，只许回环地址
//   CANVAS_BRIDGE_ALLOW_ALL_INTERFACES=1   才允许绑 0.0.0.0 / ::
//   CANVAS_BRIDGE_ALLOW_PLUGIN_TOOLS=1     才允许非内置（插件）工具，仍算危险调用
//   CANVAS_BRIDGE_MAX_BODY_MB        默认 12
//   CANVAS_BRIDGE_TIMEOUT_MS         默认 40000（画布工具自身 30 秒超时）

import http from "node:http";
import { readFileSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import { BUILTIN_TOOLS, dangerousReasons } from "./shared.mjs";

function loadConfig() {
  let file = {};
  const path = process.env.CANVAS_BRIDGE_CONFIG;
  if (path) {
    try { file = JSON.parse(readFileSync(path, "utf8")); }
    catch (e) { fatal(`配置文件读不了：${path}（${e.message}）`); }
  }
  const env = process.env;
  return {
    token: env.CANVAS_BRIDGE_TOKEN ?? file.token,
    bind: env.CANVAS_BRIDGE_BIND ?? file.bind ?? "127.0.0.1",
    port: Number(env.CANVAS_BRIDGE_PORT ?? file.port ?? 17372),
    upstream: env.CANVAS_UPSTREAM ?? file.upstream ?? "http://127.0.0.1:17371",
    allowAllInterfaces: env.CANVAS_BRIDGE_ALLOW_ALL_INTERFACES === "1" || file.allowAllInterfaces === true,
    allowPluginTools: env.CANVAS_BRIDGE_ALLOW_PLUGIN_TOOLS === "1" || file.allowPluginTools === true,
    maxBodyBytes: Number(env.CANVAS_BRIDGE_MAX_BODY_MB ?? file.maxBodyMb ?? 12) * 1024 * 1024,
    timeoutMs: Number(env.CANVAS_BRIDGE_TIMEOUT_MS ?? file.timeoutMs ?? 40000),
  };
}

function fatal(msg) { console.error(`[canvas-bridge] ${msg}`); process.exit(1); }

const cfg = loadConfig();
if (!cfg.token || String(cfg.token).length < 24) fatal("没设 token 或太短（至少 24 字符）。设 CANVAS_BRIDGE_TOKEN，或在配置文件里写 token。");
if (["0.0.0.0", "::", "*"].includes(cfg.bind) && !cfg.allowAllInterfaces) {
  fatal("拒绝监听所有接口。正式用请把 CANVAS_BRIDGE_BIND 填成 Tailscale IP（100.x.x.x）；确要全接口，显式设 CANVAS_BRIDGE_ALLOW_ALL_INTERFACES=1。");
}
let upstream;
try { upstream = new URL(cfg.upstream); } catch { fatal(`CANVAS_UPSTREAM 不是合法 URL：${cfg.upstream}`); }
if (!["127.0.0.1", "localhost", "[::1]", "::1"].includes(upstream.hostname)) {
  fatal("CANVAS_UPSTREAM 只许回环地址，这个代理不做通用转发。");
}

// 精确白名单：方法 + 路径，一条不多。画布其余接口（装插件、网络代理、
// 存储全量删改、用已存密钥调模型）一个都不出本机。
const ALLOW = new Set(["GET /health", "GET /config", "POST /api/tools", "POST /api/tools/list"]);

function tokenOk(req) {
  const auth = req.headers.authorization ?? "";
  const given = auth.startsWith("Bearer ") ? auth.slice(7) : req.headers["x-canvas-token"] ?? "";
  const a = Buffer.from(String(given));
  const b = Buffer.from(String(cfg.token));
  return a.length === b.length && timingSafeEqual(a, b);
}

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

const server = http.createServer((req, res) => {
  const started = Date.now();
  const url = new URL(req.url ?? "/", "http://bridge.local");
  const route = `${req.method} ${url.pathname}`;
  const done = (status, note = "") =>
    console.log(`[canvas-bridge] ${route} -> ${status} ${Date.now() - started}ms${note ? " " + note : ""}`); // 不记 token、不记请求体

  if (!tokenOk(req)) { send(res, 401, { ok: false, error: "unauthorized" }); return done(401); }
  if (!ALLOW.has(route) || url.search) { send(res, 404, { ok: false, error: "该操作不存在。" }); return done(404); }

  const chunks = [];
  let size = 0;
  req.on("data", (c) => {
    size += c.length;
    if (size > cfg.maxBodyBytes) { send(res, 413, { ok: false, error: "请求体太大" }); done(413); req.destroy(); return; }
    chunks.push(c);
  });
  req.on("end", async () => {
    if (res.writableEnded) return;
    const body = Buffer.concat(chunks);

    // 工具层再分一次级：内置名白名单 + 危险调用要显式头。
    if (url.pathname === "/api/tools") {
      let parsed;
      try { parsed = JSON.parse(body.toString("utf8") || "{}"); }
      catch { send(res, 400, { ok: false, error: "请求体不是 JSON" }); return done(400); }
      if (typeof parsed?.name !== "string") { send(res, 400, { ok: false, error: "缺工具名 name" }); return done(400); }
      if (!BUILTIN_TOOLS.includes(parsed.name) && !cfg.allowPluginTools) {
        send(res, 403, { ok: false, error: `插件/未知工具 ${parsed.name} 默认不放行` }); return done(403, parsed.name);
      }
      const reasons = dangerousReasons(parsed.name, parsed.input ?? {});
      if (reasons.length && req.headers["x-canvas-allow-dangerous"] !== "1") {
        send(res, 403, { ok: false, error: "危险调用被拦截", reasons }); return done(403, parsed.name);
      }
    }

    try {
      const r = await fetch(new URL(url.pathname, upstream), {
        method: req.method,
        // 只带这几个头：Host 由 fetch 按上游 URL 生成（127.0.0.1:17371，过它的白名单），
        // Origin / Cookie / Authorization 一律不透传。
        headers: body.length ? { "content-type": "application/json" } : {},
        body: body.length ? body : undefined,
        signal: AbortSignal.timeout(cfg.timeoutMs),
      });
      const text = await r.text();
      res.writeHead(r.status, { "content-type": r.headers.get("content-type") ?? "application/json; charset=utf-8" });
      res.end(text);
      done(r.status);
    } catch (e) {
      const timeout = e?.name === "TimeoutError" || e?.name === "AbortError";
      send(res, timeout ? 504 : 502, {
        ok: false,
        error: timeout ? "画布服务超时（页面开着吗？）" : "连不上画布服务（serve 跑着吗？）",
      });
      done(timeout ? 504 : 502);
    }
  });
});

server.listen(cfg.port, cfg.bind, () => {
  const a = server.address();
  console.log(JSON.stringify({ listening: `http://${a.address}:${a.port}`, upstream: upstream.origin, allowPluginTools: cfg.allowPluginTools }));
});
