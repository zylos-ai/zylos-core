import http from 'node:http';
import { parentPort } from 'node:worker_threads';

const server = http.createServer((req, res) => {
  if (req.url === '/headers') return;
  if (req.url === '/partial') {
    res.writeHead(200, { 'Content-Length': 8192 });
    res.write(Buffer.alloc(1024));
    return;
  }
  if (req.url.startsWith('/redirect/')) {
    const hop = Number(req.url.split('/').at(-1));
    const timer = setTimeout(() => {
      if (hop === 2) return res.end('finished');
      res.writeHead(302, { Location: `/redirect/${hop + 1}` });
      res.end();
    }, 700);
    res.once('close', () => clearTimeout(timer));
    return;
  }

  const complete = req.url === '/complete';
  let count = 0;
  const timer = setInterval(() => {
    res.write(Buffer.alloc(2048, 97));
    if (++count === 4 && complete) res.end();
  }, 200);
  res.once('close', () => clearInterval(timer));
});

server.listen(0, '127.0.0.1', () => {
  parentPort.postMessage(`http://127.0.0.1:${server.address().port}`);
});
