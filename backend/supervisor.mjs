import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.join(__dirname, 'server.js');
const logPath = path.join(__dirname, 'data', 'supervisor.log');

function logLine(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  try { fs.appendFileSync(logPath, line + '\n'); } catch {}
}

let stopping = false;
let child = null;

function startServer() {
  if (stopping) return;
  logLine('Starting server.js (--max-old-space-size=1024)...');
  child = spawn(process.execPath, ['--max-old-space-size=1024', serverPath], {
    cwd: __dirname,
    stdio: 'inherit'
  });

  child.on('exit', (code, signal) => {
    logLine(`server.js exited (code=${code}, signal=${signal})`);
    child = null;
    if (!stopping) {
      setTimeout(startServer, 2000);
    }
  });
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    stopping = true;
    logLine(`Supervisor received ${sig}, shutting down...`);
    if (child) child.kill(sig);
    process.exit(0);
  });
}

startServer();
