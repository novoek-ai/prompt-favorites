import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const host = process.env.HOST || '127.0.0.1';
const port = Number.parseInt(process.env.PORT || '4178', 10);

if (!Number.isInteger(port) || port < 0 || port > 65535) {
  throw new Error('PORT 必须是 0–65535 之间的整数。');
}

const mimeTypes = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.json', 'application/json; charset=utf-8'],
  ['.png', 'image/png']
]);

const server = http.createServer(async (request, response) => {
  function send(status, text, headers = {}) {
    response.writeHead(status, {
      'Content-Type': 'text/plain; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      ...headers
    });
    response.end(request.method === 'HEAD' ? undefined : text);
  }

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    send(405, '只支持 GET 和 HEAD。', { Allow: 'GET, HEAD' });
    return;
  }

  let pathname;
  try {
    pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
  } catch {
    send(400, '请求地址无效。');
    return;
  }

  const relativePath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const filePath = path.resolve(root, relativePath);
  if (filePath !== root && !filePath.startsWith(root + path.sep)) {
    send(403, '禁止访问。');
    return;
  }

  try {
    const info = await stat(filePath);
    if (!info.isFile()) {
      throw Object.assign(new Error('Not a file'), { code: 'ENOENT' });
    }
    const data = await readFile(filePath);
    response.writeHead(200, {
      'Content-Type': mimeTypes.get(path.extname(filePath).toLowerCase()) || 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff'
    });
    response.end(request.method === 'HEAD' ? undefined : data);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      send(404, '没有找到这个文件。');
    } else {
      console.error(error);
      send(500, '读取文件失败。');
    }
  }
});

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error(`端口 ${port} 已被占用。换一个端口试试：$env:PORT=4174; npm.cmd start`);
  } else {
    console.error(error);
  }
  process.exitCode = 1;
});

server.listen(port, host, () => {
  const address = server.address();
  const actualPort = address && typeof address === 'object' ? address.port : port;
  console.log(`提示词收藏夹已启动：http://${host}:${actualPort}`);
  console.log('按 Ctrl+C 停止本地服务。');
});
