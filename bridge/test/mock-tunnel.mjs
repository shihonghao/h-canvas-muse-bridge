// Mock 运行时隧道代理：只懂 HTTP CONNECT，把隧道接到指定的本机端口。
// 模仿远程 agent 运行时的 Tailscale 隧道（HTTPS_PROXY 主机、3130 端口）。
// 这里和 run-tests.mjs 里的 100.80.0.7、100.99.0.99、*.ts.net 名字全是
// 编造的测试地址，mock 隧道在本机就把连接截住了，不会真去任何网络。
// - 记录每条 CONNECT 的原始请求行和头，测试要证明里面没有 token
// - 目标 100.99.0.99 一律 403，模仿未批准/不在 tailnet 的地址
// - 其余目标不管写的是什么 tailnet 地址，都接到 forwardTo（测试里的真代理）
import net from "node:net";

export function createTunnel(forwardToPort) {
  const connects = [];
  const server = net.createServer((client) => {
    let buf = Buffer.alloc(0);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf("\r\n\r\n");
      if (end < 0) return;
      client.off("data", onData);
      const head = buf.slice(0, end).toString("latin1");
      const rest = buf.slice(end + 4);
      connects.push(head);
      const m = head.match(/^CONNECT (\S+) HTTP\/1\.[01]/);
      if (!m) { client.end("HTTP/1.1 405 Method Not Allowed\r\n\r\n"); return; }
      if (m[1].startsWith("100.99.0.99")) {
        client.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      const upstream = net.connect(forwardToPort, "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (rest.length) upstream.write(rest);
        client.pipe(upstream);
        upstream.pipe(client);
      });
      upstream.on("error", () => client.destroy());
      client.on("error", () => upstream.destroy());
    };
    client.on("data", onData);
    client.on("error", () => {});
  });
  return { server, connects };
}
