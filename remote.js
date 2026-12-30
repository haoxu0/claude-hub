'use strict';
const fs = require('fs');
const { spawn, spawnSync } = require('child_process');

const MAC_APP = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';

function findTailscale() {
  for (const bin of [process.env.TAILSCALE_BIN, 'tailscale', MAC_APP]) {
    if (bin && spawnSync(bin, ['version'], { stdio: 'ignore' }).status === 0) return bin;
  }
  throw new Error('Tailscale is not installed. Get it from https://tailscale.com/download on this computer and your phone, then log in to the same account on both.');
}

function readJson(bin, args) {
  const r = spawnSync(bin, args, { encoding: 'utf8', timeout: 15000 });
  try { return JSON.parse(r.stdout) || {}; } catch { throw new Error((r.stderr || `tailscale ${args.join(' ')} failed`).trim()); }
}

/** Return this computer's tailnet name, or explain what has to be fixed first. */
function preflight(bin) {
  const status = readJson(bin, ['status', '--json']);
  if (status.BackendState !== 'Running') throw new Error(`Tailscale is not connected (${status.BackendState}). Open the Tailscale app and log in.`);
  const host = ((status.Self && status.Self.DNSName) || '').replace(/\.$/, '');
  if (!host) throw new Error('This computer has no Tailscale DNS name. Enable MagicDNS at https://login.tailscale.com/admin/dns');
  const serve = readJson(bin, ['serve', 'status', '--json']);
  // Funnel would put the hub on the public internet.
  if (Object.values(serve.AllowFunnel || {}).some(Boolean)) throw new Error('Tailscale Funnel is on, which is public. Turn it off first: tailscale funnel reset');
  const used = (serve.TCP && serve.TCP[443]) || Object.values(serve.Foreground || {}).some((c) => c.TCP && c.TCP[443]);
  if (used) throw new Error('Tailscale Serve already uses port 443. Check it with: tailscale serve status');
  return host;
}

async function isHub(port) {
  try { return (await (await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) })).text()).includes('<title>Claude Hub</title>'); } catch { return false; }
}

async function remote({ port = 7788 } = {}) {
  const bin = findTailscale();
  const host = preflight(bin);
  const hub = require('./server');
  if (await isHub(port)) console.log(`Using the hub already running on port ${port}. Remote access stops working if you close it.`);
  else await new Promise((ready) => hub.listen({ port, ready }));

  const children = [];
  process.on('exit', () => children.forEach((c) => c.kill()));
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => process.exit(0));

  if (fs.existsSync('/usr/bin/caffeinate')) children.push(spawn('/usr/bin/caffeinate', ['-is', '-w', String(process.pid)], { stdio: 'ignore' }));
  // Foreground mode: Tailscale drops the route when this process ends.
  const serve = spawn(bin, ['serve', String(port)], { stdio: ['inherit', 'pipe', 'inherit'] });
  children.push(serve);
  serve.on('error', (e) => { console.error(e.message); process.exit(1); });
  serve.on('exit', (code) => { console.error('Tailscale Serve stopped.'); process.exit(code || 1); });

  let out = '';
  let shown = false;
  serve.stdout.setEncoding('utf8');
  serve.stdout.on('data', (d) => {
    // Until the route is up, pass output through: it may contain a link to enable HTTPS.
    if (shown) return;
    out += d;
    if (!out.includes(`https://${host}`)) { process.stdout.write(d); return; }
    shown = true;
    const link = `https://${host}/#token=${hub.TOKEN}`;
    console.log(`\nClaude Hub, reachable from your Tailscale devices\n  Phone: ${link}\n`);
    require('qrcode-terminal').generate(link, { small: true });
    console.log('Turn on Tailscale on your phone, then scan. The link gives full control of this computer. Do not share it.\nKeep the computer plugged in with the lid open. Press Ctrl+C to stop remote access.');
  });
}

module.exports = { remote };
