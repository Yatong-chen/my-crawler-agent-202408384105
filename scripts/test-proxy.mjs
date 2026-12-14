// 极简 HTTP CONNECT 代理，仅用于本地验证 Agent 是否真的走了 HTTPS_PROXY。
import http from "node:http";
import net from "node:net";

const port = Number(process.env.PROXY_PORT ?? 8899);
const server = http.createServer((_, res) => {
  res.writeHead(405).end();
});

server.on("connect", (req, clientSocket, head) => {
  console.log(`[proxy] CONNECT ${req.url}`);
  const [host, rawPort] = String(req.url).split(":");
  const target = net.connect(Number(rawPort ?? 443), host, () => {
    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length > 0) target.write(head);
    target.pipe(clientSocket);
    clientSocket.pipe(target);
  });
  target.on("error", () => clientSocket.destroy());
});

server.listen(port, "127.0.0.1", () => {
  console.log(`[proxy] listening on 127.0.0.1:${port}`);
});