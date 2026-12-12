import http from 'node:http';

export async function callHost(action, data) {
  return callHostRoute('/c4/' + action, data);
}

export async function callHostRoute(route, data) {
  const input = JSON.stringify(data);
  const request = http.request({
    socketPath: '/zylos/sock/host.sock', path: route, method: 'POST', agent: false,
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(input) },
    signal: AbortSignal.timeout(40000),
  });
  try {
    const response = await new Promise((resolve, reject) => {
      request.once('response', resolve);
      request.once('error', reject);
      request.end(input);
    });
    let body = '';
    for await (const chunk of response.setEncoding('utf8')) body += chunk;
    return { ...JSON.parse(body), status: response.statusCode };
  } catch {
    return { status: 502, code: 'SANDBOX_GATEWAY_UNAVAILABLE' };
  }
}

export async function runClient(action, data) {
  const response = await callHost(action, data);
  if (response.status === 200) {
    if (response.stdout) process.stdout.write(response.stdout);
    if (response.stderr) process.stderr.write(response.stderr);
    process.exitCode = response.exitCode ?? 1;
    return;
  }
  const message = 'Sandbox host request failed (' + response.status + ' ' + response.code + ')';
  if (action === 'receive' && data.args.includes('--json')) {
    console.log(JSON.stringify({ ok: false, error: {
      code: response.code, message, persisted: response.status < 500 ? [] : null,
    } }));
  } else console.error(message);
  process.exitCode = 1;
}
