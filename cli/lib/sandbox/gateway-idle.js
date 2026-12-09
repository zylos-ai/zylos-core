import { stopSandboxGatewayIfIdle } from './gateway-lifecycle.js';

try { await stopSandboxGatewayIfIdle(process.argv[2]); }
catch { process.exitCode = 1; }
