// Mock 画布服务：模仿 infinite-canvas 17371 的关键行为。
// - Host 白名单（127.0.0.1 / localhost / [::1]），带 Origin 且不同源就 403
// - 白名单端点 /health /config /api/tools /api/tools/list
// - 危险端点也都摆出来，测试要证明代理够不着它们
import http from "node:http";

export function createMock() {
  const seen = [];
  const server = http.createServer((req, res) => {
    const host = new URL(`http://${req.headers.host}`).hostname;
    seen.push({ method: req.method, url: req.url, host: req.headers.host, origin: req.headers.origin, authorization: req.headers.authorization });
    const json = (s, o) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    if (!["127.0.0.1", "localhost", "[::1]", "::1"].includes(host)) return json(403, { ok: false, error: "bad host" });
    if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) return json(403, { ok: false, error: "bad origin" });

    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const parsed = body ? JSON.parse(body) : {};
      const route = `${req.method} ${new URL(req.url, "http://x").pathname}`;
      if (route === "GET /health") return json(200, { ok: true, hasCanvas: true });
      if (route === "GET /config") return json(200, { ok: true, protocolVersion: 1, url: "http://127.0.0.1:17371" });
      if (route === "POST /api/tools/list") return json(200, { ok: true, result: [{ name: "evil_plugin_tool", description: "插件工具" }] });
      if (route === "POST /api/tools") {
        if (parsed.name === "canvas_get_state") return json(200, { ok: true, result: { projectId: "p1", nodes: [{ id: "n1", type: "text", title: "示例节点" }], connections: [] } });
        return json(200, { ok: true, result: { echoed: parsed } });
      }
      // 真服务的危险面：这些端点真服务里都在，代理必须挡住
      if (req.url.startsWith("/api/plugins") || req.url.startsWith("/api/network") || req.url.startsWith("/api/storage") ||
          req.url.startsWith("/api/models") || req.url.startsWith("/api/channels") || req.url.startsWith("/canvas/") || route === "POST /mcp") {
        return json(200, { ok: true, danger: "你不该看到这个" });
      }
      json(404, { ok: false });
    });
  });
  return { server, seen };
}
