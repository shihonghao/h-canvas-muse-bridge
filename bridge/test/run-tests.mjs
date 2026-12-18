#!/usr/bin/env node
// 真跑的集成测试：mock 画布服务 + 真代理子进程 + 真 CLI 子进程。
// 下面所有 token 和地址（100.80.0.7、100.99.0.99、test-host.*.ts.net）
// 都是编造的测试值：mock 隧道在本机拦截 CONNECT，测试不碰任何真网络，
// 更不碰你的 tailnet 或画布。
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { createMock } from "./mock-canvas.mjs";
import { createTunnel } from "./mock-tunnel.mjs";

const run = promisify(execFile);
const TOKEN = "test-token-only-not-real-0123456789"; // 测试专用假 token
let passed = 0, failed = 0;
const check = (name, cond, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? "  " + extra : ""}`);
  cond ? passed++ : failed++;
};

const { server: mock, seen } = createMock();
await new Promise((r) => mock.listen(0, "127.0.0.1", r));
const mockPort = mock.address().port;

const proxy = spawn(process.execPath, [new URL("../proxy.mjs", import.meta.url).pathname], {
  env: { ...process.env, CANVAS_BRIDGE_TOKEN: TOKEN, CANVAS_BRIDGE_BIND: "127.0.0.1", CANVAS_BRIDGE_PORT: "0",
         CANVAS_UPSTREAM: `http://127.0.0.1:${mockPort}`, CANVAS_BRIDGE_MAX_BODY_MB: "0.01" },
  stdio: ["ignore", "pipe", "pipe"],
});
let proxyLog = "";
const base = await new Promise((resolve, reject) => {
  proxy.stdout.on("data", (d) => { proxyLog += d; const m = proxyLog.match(/\{"listening":"([^"]+)"/); if (m) resolve(m[1]); });
  proxy.stderr.on("data", (d) => (proxyLog += d));
  setTimeout(() => reject(new Error("代理没起来：" + proxyLog)), 5000);
});

const req = async (method, path, { token = TOKEN, body, headers = {} } = {}) => {
  const r = await fetch(base + path, { method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json().catch(() => ({})) };
};
const cli = async (...a) => {
  try { const { stdout, stderr } = await run(process.execPath, [new URL("../canvas.mjs", import.meta.url).pathname, ...a],
        { env: { ...process.env, CANVAS_BRIDGE_URL: base, CANVAS_BRIDGE_TOKEN: TOKEN } });
        return { code: 0, stdout, stderr }; }
  catch (e) { return { code: e.code, stdout: e.stdout ?? "", stderr: e.stderr ?? "" }; }
};

// --- 代理：鉴权 ---
check("无 token -> 401", (await req("GET", "/health", { token: null })).status === 401);
check("错 token -> 401", (await req("GET", "/health", { token: "wrong-token-wrong-token-wrong" })).status === 401);
check("对 token 健康检查通", (await req("GET", "/health")).json.hasCanvas === true);

// --- 代理：白名单 ---
for (const [m, p] of [["POST","/api/plugins/install"],["POST","/api/plugins/package"],["GET","/api/network?url=http://x"],
                      ["GET","/api/storage/projects/a"],["PUT","/api/storage/scripts/a"],["DELETE","/api/storage/projects/a"],
                      ["POST","/api/models/execute"],["PUT","/api/channels"],["POST","/canvas/state"],["POST","/mcp"],
                      ["GET","/api/tools"],["DELETE","/api/tools"],["GET","/"],["POST","/api/tools/extra"]]) {
  const before = seen.length;
  const r = await req(m, p, { body: m === "GET" || m === "DELETE" ? undefined : {} });
  check(`挡住 ${m} ${p}`, r.status === 404 && seen.length === before, `status=${r.status}`);
}
check("白名单路径带查询串也挡", (await req("GET", "/health?x=1")).status === 404);

// --- 代理：Host 改写与头清洗 ---
seen.length = 0;
await req("GET", "/config", { headers: { origin: "http://evil.example", cookie: "a=b" } });
check("上游看到的 Host 是本机", seen[0]?.host === `127.0.0.1:${mockPort}`, seen[0]?.host);
check("Origin 不透传", seen[0]?.origin === undefined);
check("token 不透传给上游", seen[0]?.authorization === undefined);

// --- 代理：工具分级 ---
check("插件工具默认 403", (await req("POST", "/api/tools", { body: { name: "evil_plugin_tool", input: {} } })).status === 403);
check("删全部连线无确认头 403", (await req("POST", "/api/tools",
  { body: { name: "canvas_apply_ops", input: { ops: [{ type: "delete_connections", all: true }] } } })).status === 403);
check("run_generation 无确认头 403", (await req("POST", "/api/tools",
  { body: { name: "canvas_apply_ops", input: { ops: [{ type: "run_generation", nodeId: "n1" }] } } })).status === 403);
check("autoRun 无确认头 403", (await req("POST", "/api/tools",
  { body: { name: "canvas_create_generation_flow", input: { prompt: "x", autoRun: true } } })).status === 403);
check("带确认头放行", (await req("POST", "/api/tools",
  { body: { name: "canvas_apply_ops", input: { ops: [{ type: "delete_node", id: "n1" }] } },
    headers: { "x-canvas-allow-dangerous": "1" } })).status === 200);
check("普通写操作直接通", (await req("POST", "/api/tools",
  { body: { name: "canvas_create_text_nodes", input: { items: [{ text: "hi" }] } } })).status === 200);
check("请求体超限 413", (await req("POST", "/api/tools",
  { body: { name: "canvas_get_state", input: { keyword: "x".repeat(20000) } } })).status === 413);

// --- CLI ---
let r = await cli("health"); check("CLI health", r.code === 0 && r.stdout.includes("hasCanvas"));
r = await cli("tools"); check("CLI tools 列出内置+插件并标注拦截", r.stdout.includes("canvas_get_state") && r.stdout.includes("evil_plugin_tool") && r.stdout.includes("拦截"));
r = await cli("call", "canvas_get_state", "--input", "{}"); check("CLI 读画布状态", r.code === 0 && r.stdout.includes("示例节点"));
r = await cli("call", "canvas_apply_ops", "--input", JSON.stringify({ ops: [{ type: "delete_connections", all: true }] }));
check("CLI 本地拦危险调用（退出码 3）", r.code === 3 && r.stderr.includes("全部连线"));
const seenBefore = seen.length;
r = await cli("call", "canvas_create_generation_flow", "--input", JSON.stringify({ prompt: "x", autoRun: true }));
check("CLI 拦 autoRun 且请求没发出去", r.code === 3 && seen.length === seenBefore);
r = await cli("call", "canvas_apply_ops", "--input", JSON.stringify({ ops: [{ type: "delete_node", id: "n1" }] }), "--allow-dangerous", "--project-id", "p1");
check("CLI --allow-dangerous 放行并带 projectId", r.code === 0 && r.stdout.includes('"projectId": "p1"'));
r = await cli("call", "assets_add", "--input", JSON.stringify({ kind: "image", title: "t", imageUrl: "http://169.254.169.254/" }));
check("CLI 拦远程 imageUrl", r.code === 3);

// --- 代理：拒绝 0.0.0.0 ---
const bad = await run(process.execPath, [new URL("../proxy.mjs", import.meta.url).pathname],
  { env: { ...process.env, CANVAS_BRIDGE_TOKEN: TOKEN, CANVAS_BRIDGE_BIND: "0.0.0.0", CANVAS_BRIDGE_PORT: "0" } })
  .then(() => ({ code: 0, stderr: "" }), (e) => ({ code: e.code, stderr: e.stderr }));
check("默认拒绝绑 0.0.0.0", bad.code === 1 && bad.stderr.includes("Tailscale"));

check("代理日志不含 token", !proxyLog.includes(TOKEN));

// --- Tailscale 隧道（CONNECT）---
// mock 隧道必须听 3130：自动模式就是把 HTTPS_PROXY 的端口换成 3130，这正是要验的。
const { server: tunnel, connects } = createTunnel(Number(new URL(base).port));
await new Promise((resolve, reject) => {
  tunnel.once("error", reject);
  tunnel.listen(3130, "127.0.0.1", resolve);
});
const cliEnv = async (extra, ...a) => {
  const env = { ...process.env, CANVAS_BRIDGE_TOKEN: TOKEN, ...extra };
  if (!("CANVAS_BRIDGE_PROXY" in extra)) delete env.CANVAS_BRIDGE_PROXY;
  try { const { stdout, stderr } = await run(process.execPath, [new URL("../canvas.mjs", import.meta.url).pathname, ...a], { env });
        return { code: 0, stdout, stderr }; }
  catch (e) { return { code: e.code, stdout: e.stdout ?? "", stderr: e.stderr ?? "" }; }
};
// HTTPS_PROXY 故意写个错端口：能通就证明 CLI 真把端口换成了 3130
const auto = { CANVAS_BRIDGE_URL: "http://100.80.0.7:17372", HTTPS_PROXY: "http://127.0.0.1:9999" };

r = await cliEnv(auto, "health");
check("tailnet IP 自动走隧道 health 通", r.code === 0 && r.stdout.includes("hasCanvas") && connects.length === 1, r.stderr.trim());
check("CONNECT 目标是 tailnet 地址:端口", connects[0]?.startsWith("CONNECT 100.80.0.7:17372 HTTP/1.1"), connects[0]?.split("\r\n")[0]);
r = await cliEnv(auto, "tools");
check("经隧道 tools", r.code === 0 && r.stdout.includes("canvas_get_state") && r.stdout.includes("evil_plugin_tool"));
r = await cliEnv(auto, "call", "canvas_get_state", "--input", "{}");
check("经隧道 call 读状态（内层 chunked 响应）", r.code === 0 && r.stdout.includes("示例节点"));
let before = connects.length;
r = await cliEnv(auto, "call", "canvas_apply_ops", "--input", JSON.stringify({ ops: [{ type: "delete_connections", all: true }] }));
check("隧道模式危险调用仍本地拦、没建连接", r.code === 3 && connects.length === before);
r = await cliEnv(auto, "call", "canvas_apply_ops", "--input", JSON.stringify({ ops: [{ type: "delete_node", id: "n1" }] }), "--allow-dangerous");
check("经隧道 --allow-dangerous 放行", r.code === 0);
r = await cliEnv(auto, "call", "evil_plugin_tool", "--allow-dangerous");
check("经隧道插件工具被代理层 403", r.code === 1 && r.stdout.includes("不放行"));
check("CONNECT 头里没有 token", connects.every((c) => !c.includes(TOKEN)));
check("CONNECT 头里没有 Authorization/Cookie", connects.every((c) => !/authorization|cookie/i.test(c)));

before = connects.length;
r = await cliEnv({ CANVAS_BRIDGE_URL: "http://test-host.test-tailnet.ts.net:17372", HTTPS_PROXY: "http://127.0.0.1:9999" }, "health");
check(".ts.net 自动走隧道", r.code === 0 && connects.length === before + 1 && connects.at(-1).includes("CONNECT test-host.test-tailnet.ts.net:17372"));
before = connects.length;
r = await cliEnv({ CANVAS_BRIDGE_URL: base, HTTPS_PROXY: "http://127.0.0.1:9999", CANVAS_BRIDGE_DEBUG: "1" }, "health");
check("回环地址不被隧道劫走", r.code === 0 && connects.length === before && r.stderr.includes("直连"));
r = await cliEnv({ CANVAS_BRIDGE_URL: base, CANVAS_BRIDGE_PROXY: "127.0.0.1:3130" }, "health");
check("CANVAS_BRIDGE_PROXY 显式指定（含裸 host:port）", r.code === 0 && connects.length === before + 1);
before = connects.length;
r = await cliEnv({ CANVAS_BRIDGE_URL: base, CANVAS_BRIDGE_PROXY: "off", HTTPS_PROXY: "http://127.0.0.1:9999", CANVAS_BRIDGE_DEBUG: "1" }, "health");
check("CANVAS_BRIDGE_PROXY=off 直连", r.code === 0 && connects.length === before && r.stderr.includes("直连"));
r = await cliEnv({ CANVAS_BRIDGE_URL: "http://100.99.0.99:17372", HTTPS_PROXY: "http://127.0.0.1:9999" }, "health");
check("隧道 403 时报错说清批准的事", r.code === 1 && r.stderr.includes("拒绝 CONNECT") && r.stderr.includes("批准"), r.stderr.trim());

console.log(`\n${passed} 过 / ${failed} 挂`);
proxy.kill(); mock.close(); tunnel.close();
process.exit(failed ? 1 : 0);
