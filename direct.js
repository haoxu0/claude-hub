'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline/promises');
const { spawn, spawnSync, execFileSync } = require('child_process');

const DIR = path.join(process.env.CLAUDE_HUB_DIR || path.join(os.homedir(), '.claude-hub'), 'wg');
const CONF = path.join(DIR, 'claudehub.conf');
const PEER = path.join(DIR, 'peer.json');
const MAC_IP = '10.77.0.1';
const PHONE_IP = '10.77.0.2';
const WG_PORT = 51820;

// Runs as root. The tunnel comes down when stdin closes, so it cannot outlive the hub, even after a crash.
const HOLD = `trap '' INT TERM HUP
"$1" "$2" up "$3" >/dev/null || exit 1
cat >/dev/null
"$1" "$2" down "$3" >/dev/null 2>&1`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const BREW_DIRS = ['/opt/homebrew/bin', '/usr/local/bin'];

function findTools(dirs = BREW_DIRS) {
  for (const dir of dirs) {
    const t = { wg: `${dir}/wg`, quick: `${dir}/wg-quick`, bash: `${dir}/bash` };
    if (Object.values(t).every((f) => fs.existsSync(f))) return t;
  }
  return null;
}

async function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.on('SIGINT', () => process.exit(130));
  const answer = await rl.question(question);
  rl.close();
  return answer.trim();
}

async function ensureTools(dirs = BREW_DIRS) {
  const found = findTools(dirs);
  if (found) return found;
  const brew = dirs.map((dir) => `${dir}/brew`).find((f) => fs.existsSync(f));
  if (!brew) throw new Error('WireGuard is not installed. Install Homebrew from https://brew.sh, then run: brew install wireguard-tools');
  const manual = 'WireGuard is not installed. Run: brew install wireguard-tools';
  if (!process.stdin.isTTY) throw new Error(manual);
  if (!/^y(es)?$/i.test(await ask('WireGuard is not installed. Install it with Homebrew? [y/N] '))) throw new Error(manual);
  const { status } = spawnSync(brew, ['install', 'wireguard-tools'], { stdio: 'inherit' });
  const tools = findTools(dirs);
  if (status !== 0 || !tools) throw new Error('Homebrew could not install WireGuard. See the output above.');
  return tools;
}

function writePrivate(file, text) {
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, text, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

async function publicIp() {
  try {
    const ip = (await (await fetch('https://checkip.amazonaws.com', { signal: AbortSignal.timeout(8000) })).text()).trim();
    if (/^\d+(\.\d+){3}$/.test(ip)) return ip;
  } catch { /* below */ }
  throw new Error('Could not find your public IP address. Pass it with --endpoint <ip or hostname>');
}

function lanIp() {
  const lan = Object.entries(os.networkInterfaces()).filter(([name]) => name.startsWith('en'));
  for (const [, list] of lan) for (const i of list) if (i.family === 'IPv4' && !i.internal) return i.address;
  return 'this computer';
}

const hostPort = (host) => (/:\d+$/.test(host) ? host : `${host}:${WG_PORT}`);

/**
 * Create fresh keys for both ends, which revokes any phone paired before.
 * The phone's private key is only returned, never stored on this computer.
 */
function pair(wg, endpoint) {
  const run = (args, input) => execFileSync(wg, args, { input, encoding: 'utf8' }).trim();
  const mac = run(['genkey']);
  const phone = run(['genkey']);
  const psk = run(['genpsk']);
  writePrivate(CONF, `[Interface]
PrivateKey = ${mac}
Address = ${MAC_IP}/32
ListenPort = ${WG_PORT}

[Peer]
PublicKey = ${run(['pubkey'], phone)}
PresharedKey = ${psk}
AllowedIPs = ${PHONE_IP}/32
`);
  writePrivate(PEER, JSON.stringify({ endpoint }));
  // AllowedIPs covers only this computer, so the phone's other traffic does not use the tunnel.
  return `[Interface]
PrivateKey = ${phone}
Address = ${PHONE_IP}/32

[Peer]
PublicKey = ${run(['pubkey'], mac)}
PresharedKey = ${psk}
AllowedIPs = ${MAC_IP}/32
Endpoint = ${endpoint}
PersistentKeepalive = 25
`;
}

const tunnelIsUp = () => Object.values(os.networkInterfaces()).flat().some((i) => i.address === MAC_IP);

async function openTunnel(tools, sudo = 'sudo') {
  if (tunnelIsUp()) throw new Error('The tunnel is already up. Is hub remote --direct running in another terminal?');
  console.log('Opening the tunnel. macOS may ask for your administrator password.');
  // sudo reads the password from the terminal, not from stdin.
  const child = spawn(sudo, ['/bin/sh', '-c', HOLD, 'claude-hub', tools.bash, tools.quick, CONF], { stdio: ['pipe', 'inherit', 'inherit'] });
  child.stdin.on('error', () => {});
  let ended = false;
  const done = new Promise((r) => { child.on('exit', r); child.on('error', r); }).then(() => { ended = true; });
  while (!tunnelIsUp()) {
    if (ended) throw new Error('Could not open the tunnel.');
    await sleep(200);
  }
  return { done, close() { child.stdin.end(); return done; } };
}

function showQr(text) { require('qrcode-terminal').generate(text, { small: true }); }

async function direct({ port = 7788, endpoint, repair = false } = {}) {
  const tools = await ensureTools();
  const target = hostPort(endpoint || await publicIp());
  let known = null;
  try { known = JSON.parse(fs.readFileSync(PEER, 'utf8')); fs.accessSync(CONF); } catch { known = null; }

  if (!known || repair) {
    if (!process.stdin.isTTY) throw new Error('Run this in a terminal to pair your phone.');
    const phoneConf = pair(tools.wg, target);
    console.log(`
Step 1. Forward this port on your router (once):
  UDP ${WG_PORT}  ->  ${lanIp()} (this computer)

Step 2. In the WireGuard app on your phone: Add a tunnel > Create from QR code.
This code is a key to your computer. Do not share or screenshot it.
`);
    showQr(phoneConf);
    await ask('Press Enter when the phone has scanned it. ');
    console.clear();
  } else if (known.endpoint !== target) {
    console.log(`Your public address changed. In the WireGuard app, edit the tunnel's Endpoint to: ${target}\nOr scan a new code with: hub remote --direct --pair\n`);
    writePrivate(PEER, JSON.stringify({ endpoint: target }));
  }

  const tunnel = await openTunnel(tools);
  let closing = false;
  const stop = async (code) => {
    if (closing) return;
    closing = true;
    console.log('\nClosing the tunnel...');
    await Promise.race([tunnel.close(), sleep(8000)]);
    process.exit(code);
  };
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => stop(0));
  tunnel.done.then(() => { if (!closing) { console.error('The tunnel closed unexpectedly.'); process.exit(1); } });

  const hub = require('./server');
  // Listen on the tunnel address only: other devices on the Wi-Fi or internet cannot reach this port.
  await new Promise((ready) => hub.listen({ host: MAC_IP, port, ready }));
  let seen = false;
  hub.server.on('connection', (s) => {
    if (!seen && s.remoteAddress === PHONE_IP) { seen = true; console.log('Phone connected.'); }
  });
  if (fs.existsSync('/usr/bin/caffeinate')) spawn('/usr/bin/caffeinate', ['-is', '-w', String(process.pid)], { stdio: 'ignore' });

  const link = `http://${MAC_IP}:${port}/#token=${hub.TOKEN}`;
  console.log(`\nClaude Hub, reachable through your WireGuard tunnel\n  Phone: ${link}\n`);
  showQr(link);
  console.log(`Turn on the tunnel in the WireGuard app, then scan with the camera. Do not share the link.
Router: UDP ${WG_PORT} -> ${lanIp()}    Public address: ${target}
Keep the computer plugged in with the lid open. Press Ctrl+C to stop remote access.`);
}

module.exports = { direct, pair, openTunnel, findTools, ensureTools, CONF, DIR };
