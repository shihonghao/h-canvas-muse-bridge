#!/usr/bin/env node
// 调用侧 CLI：经白名单代理调 infinite-canvas 的 /api/tools。
// 调用方可以是远程 agent、脚本，或另一台机器上的任何程序。
//
//   node canvas.mjs health
//   node canvas.mjs config
//   node canvas.mjs tools
//   node canvas.mjs call canvas_get_state --input '{"includeConnections":true}'
//   node canvas.mjs call canvas_apply_ops --input-file ops.json --project-id <id>
//   node canvas.mjs call canvas_apply_ops --input '...' --allow-dangerous
//
// 环境变量：CANVAS_BRIDGE_URL（如 http://100.x.x.x:17372）、CANVAS_BRIDGE_TOKEN
// 危险调用（删节点/连线、run_generation、autoRun、远程 imageUrl、插件工具）
// 默认在本地就拦下，显式 --allow-dangerous 才发，并带上代理要的确认头。
//
// 网络：两种走法都支持。调用方本身在 tailnet 里、路由可达时直连即可
// （CANVAS_BRIDGE_PROXY=off 强制直连）；调用方跑在够不着 tailnet 普通路由的
// 沙箱/远程 agent 运行时里时，则经运行时提供的 HTTP CONNECT 隧道代理出去。
// 这类运行时常见的一种约定，是把 Tailscale 隧道放在 HTTPS_PROXY 同一主机的
// 3130 端口，所以目标是 tailnet 地址且 HTTPS_PROXY 存在时，这里默认按这个
// 约定自动走隧道。你的运行时不是这个约定时，用 CANVAS_BRIDGE_PROXY 显式指定
// 代理 URL，或设 off 关掉。本机/回环地址永远直连。
// 隧道用 HTTP CONNECT，内层请求和直连一模一样，token 只出现在内层
// Authorization 头里，CONNECT 行和代理头里都没有。

import { readFileSync } from "node:fs";
import net from "node:net";
import { BUILTIN_TOOLS, dangerousReasons } from "./shared.mjs";

const base = (process.env.CANVAS_BRIDGE_URL ?? "").replace(/\/$/, "");
const token = process.env.CANVAS_BRIDGE_TOKEN ?? "";
if (!base || !token) {
  console.error("先设 CANVAS_BRIDGE_URL 和 CANVAS_BRIDGE_TOKEN。");
  process.exit(2);
}

const args = process.argv.slice(2);
const flag = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const has = (n) => args.includes(n);

// ---------- 代理选择 ----------

/** tailnet 地址：100.64.0.0/10、fd7a:115c:a1e0::/48、*.ts.net */
function isTailnet(hostname) {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h.endsWith(".ts.net")) return true;
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
  if (m) return Number(m[1]) === 100 && Number(m[2]) >= 64 && Number(m[2]) <= 127;
  return h.startsWith("fd7a:115c:a1e0:");
}

/** 解析代理地址，容忍 http://host:port、host:port、host 几种写法。 */
function parseProxy(value) {
  const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `http://${value}`);
  return { host: u.hostname, port: Number(u.port) || 80 };
}

/**
 * 决定这次请求走不走代理。
 * CANVAS_BRIDGE_PROXY：URL = 强制用它；off/none/0/空 = 不用；没设 = 自动。
 * 自动只对 tailnet 目标生效，所以 127.0.0.1 的本机测试不会被隧道劫走。
 */
function selectProxy(target) {
  const explicit = process.env.CANVAS_BRIDGE_PROXY;
  if (explicit !== undefined) {
    if (/^(off|none|0|false)?$/i.test(explicit.trim())) return null;
    return parseProxy(explicit.trim());
  }
  const runtime = process.env.HTTPS_PROXY || process.env.https_proxy;
  if (!runtime || !isTailnet(target.hostname)) return null;
  const p = parseProxy(runtime);
  return { host: p.host, port: 3130 }; // 运行时约定：3130 = Tailscale 隧道，其余端口是普通出口；不适用时用 CANVAS_BRIDGE_PROXY 覆盖
}

// ---------- CONNECT 隧道 + 最小 HTTP 客户端（零依赖） ----------

const TIMEOUT_MS = 50000;

function tunnelRequest(proxy, target, method, path, headers, bodyText) {
  return new Promise((resolve, reject) => {
    const authority = target.host; // 含端口，IPv6 已带方括号
    const socket = net.connect(proxy.port, proxy.host);
    socket.setTimeout(TIMEOUT_MS, () => socket.destroy(new Error(`隧道 ${TIMEOUT_MS / 1000}s 没响应`)));
    let stage = "connect";
    let buf = Buffer.alloc(0);
    let settled = false;
    const fail = (e) => { if (!settled) { settled = true; socket.destroy(); reject(e); } };
    socket.on("error", (e) => fail(new Error(stage === "connect" ? `连不上隧道代理 ${proxy.host}:${proxy.port}：${e.message}` : e.message)));

    socket.on("connect", () => {
      // CONNECT 只带目标地址，不带 token、不带任何凭据头。
      socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\nProxy-Connection: keep-alive\r\n\r\n`);
    });

    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === "connect") {
        const end = buf.indexOf("\r\n\r\n");
        if (end < 0) { if (buf.length > 16384) fail(new Error("隧道代理的 CONNECT 响应不正常")); return; }
        const statusLine = buf.slice(0, buf.indexOf("\r\n")).toString("latin1");
        const code = Number(statusLine.match(/^HTTP\/1\.[01] (\d{3})/)?.[1]);
        if (code !== 200) {
          return fail(new Error(`隧道代理拒绝 CONNECT ${authority}（${statusLine || "无状态行"}）。` +
            "调用方加入 tailnet 了吗？有些隧道代理会要求新地址的第一次请求经用户批准，批准还挂着的话等它，别重试、也别换地址重来。"));
        }
        stage = "response";
        buf = buf.slice(end + 4); // CONNECT 响应之后可能已经粘了内层数据
        const lines = [`${method} ${path} HTTP/1.1`, `Host: ${authority}`, "Connection: close",
          ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`)];
        if (bodyText !== undefined) lines.push(`Content-Length: ${Buffer.byteLength(bodyText)}`);
        socket.write(lines.join("\r\n") + "\r\n\r\n" + (bodyText ?? ""));
        if (!buf.length) return;
      }
      const done = tryParseResponse(buf, false);
      if (done) { settled = true; socket.destroy(); resolve(done); }
    });
    socket.on("end", () => {
      if (settled) return;
      const done = stage === "response" ? tryParseResponse(buf, true) : null;
      if (done) { settled = true; resolve(done); }
      else fail(new Error(stage === "connect" ? "隧道代理直接断开了 CONNECT" : "响应没读完连接就断了"));
    });
  });
}

/** 解析 HTTP 响应；数据还不够返回 null。支持 Content-Length、chunked、读到关闭。 */
function tryParseResponse(buf, ended) {
  const headEnd = buf.indexOf("\r\n\r\n");
  if (headEnd < 0) return null;
  const head = buf.slice(0, headEnd).toString("latin1");
  const status = Number(head.match(/^HTTP\/1\.[01] (\d{3})/)?.[1]);
  if (!status) throw new Error("内层响应不是 HTTP");
  const headers = {};
  for (const line of head.split("\r\n").slice(1)) {
    const i = line.indexOf(":");
    if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  let body = buf.slice(headEnd + 4);
  if ((headers["transfer-encoding"] ?? "").includes("chunked")) {
    const parts = [];
    let off = 0;
    for (;;) {
      const nl = body.indexOf("\r\n", off);
      if (nl < 0) return null;
      const size = parseInt(body.slice(off, nl).toString("latin1").split(";")[0], 16);
      if (Number.isNaN(size)) throw new Error("chunked 响应损坏");
      if (size === 0) { body = Buffer.concat(parts); break; }
      if (body.length < nl + 2 + size + 2) return null;
      parts.push(body.slice(nl + 2, nl + 2 + size));
      off = nl + 2 + size + 2;
    }
  } else if (headers["content-length"] !== undefined) {
    const len = Number(headers["content-length"]);
    if (body.length < len) return ended ? { status, text: body.toString("utf8") } : null;
    body = body.slice(0, len);
  } else if (!ended) {
    return null; // 没长度也没分块，只能等对方关闭
  }
  return { status, text: body.toString("utf8") };
}

// ---------- 请求 ----------

async function request(method, path, body, extraHeaders = {}) {
  const target = new URL(base);
  const headers = { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}), ...extraHeaders };
  const bodyText = body ? JSON.stringify(body) : undefined;
  const proxy = selectProxy(target);
  if (process.env.CANVAS_BRIDGE_DEBUG) {
    console.error(proxy ? `[canvas] ${method} ${path} 经隧道 ${proxy.host}:${proxy.port} -> ${target.host}`
                        : `[canvas] ${method} ${path} 直连 ${target.host}`);
  }
  let status, text;
  if (proxy) {
    ({ status, text } = await tunnelRequest(proxy, target, method, path, headers, bodyText));
  } else {
    const r = await fetch(base + path, { method, headers, body: bodyText, signal: AbortSignal.timeout(TIMEOUT_MS) });
    status = r.status; text = await r.text();
  }
  let json; try { json = JSON.parse(text); } catch { json = { ok: false, error: text }; }
  return { status, json };
}

function print(status, json) {
  console.log(JSON.stringify(json, null, 2));
  if (status >= 400 || json?.ok === false) process.exit(1);
}

const cmd = args[0];
try {
  if (cmd === "health" || cmd === "config") {
    const { status, json } = await request("GET", `/${cmd}`);
    print(status, json);
  } else if (cmd === "tools") {
    const { json } = await request("POST", "/api/tools/list", {});
    const plugin = Array.isArray(json?.result) ? json.result : [];
    console.log(JSON.stringify({ builtin: BUILTIN_TOOLS, plugin, note: plugin.length ? "插件工具默认被代理拦截" : undefined }, null, 2));
  } else if (cmd === "call") {
    const name = args[1];
    if (!name) { console.error("用法：canvas.mjs call <工具名> [--input JSON | --input-file 文件]"); process.exit(2); }
    const raw = flag("--input-file") ? readFileSync(flag("--input-file"), "utf8") : flag("--input") ?? "{}";
    let input; try { input = JSON.parse(raw); } catch { console.error("--input 不是合法 JSON"); process.exit(2); }

    const reasons = dangerousReasons(name, input);
    if (reasons.length && !has("--allow-dangerous")) {
      console.error(`拦下了，这次调用危险：\n${reasons.map((r) => "  - " + r).join("\n")}\n确认要跑就加 --allow-dangerous。`);
      process.exit(3);
    }
    const body = { name, input };
    if (flag("--project-id")) body.projectId = flag("--project-id");
    if (flag("--client-id")) body.clientId = flag("--client-id");
    const { status, json } = await request("POST", "/api/tools", body,
      reasons.length ? { "x-canvas-allow-dangerous": "1" } : {});
    print(status, json);
  } else {
    console.error("命令：health | config | tools | call <工具名> [--input JSON] [--project-id id] [--allow-dangerous]");
    process.exit(2);
  }
} catch (e) {
  console.error(`连不上代理 ${base}：${e.message}（电脑开着吗？Tailscale 在线吗？画布页面和代理都跑着吗？）`);
  process.exit(1);
}
