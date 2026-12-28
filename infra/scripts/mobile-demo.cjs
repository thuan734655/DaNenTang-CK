// Windows demo supervisor. Only the demo Compose project and its own children are stopped.
const fs = require('node:fs')
const http = require('node:http')
const net = require('node:net')
const os = require('node:os')
const crypto = require('node:crypto')
const { execFileSync, spawn, spawnSync } = require('node:child_process')
const { setTimeout: sleep } = require('node:timers/promises')
const [platform, action, arg] = process.argv.slice(2)
const usb = platform === 'usb'
const android = usb || platform === 'wifi'
const label = android ? (usb ? 'Android USB' : 'Android Wi-Fi') : 'iOS'
const startFile = 'start-nutriguard-' + platform + '.bat'
// Retain the Compose name and control pipe to reuse the existing team database
// and prevent two launchers from competing for Metro.
const useDevBuild = android || arg === 'dev' || process.argv[5] === 'dev'
const mobileRoot = useDevBuild ? 'mobile' : 'mobile/expo-go'
const pipe = '\\\\.\\pipe\\nutriguard-ios-' + crypto.createHash('sha256').update(process.cwd().toLowerCase()).digest('hex').slice(0, 16)
const compose = ['compose', '-p', 'nutriguard-ios', '--env-file', '.env', '-f', 'infra/team/docker-compose.team.yml']
const children = new Set()
const servers = []
const sockets = new Set()
let offline = false, stopping = false, ownsStack = false, ready = false

function run(bin, args, cwd = '.') {
  const result = spawnSync(bin, args, { cwd, stdio: 'inherit' })
  if (result.error || result.status !== 0) throw result.error || Error(bin + ' ' + args.join(' ') + ' failed')
}
function launch(bin, args, cwd, env = process.env) {
  const child = spawn(bin, args, { cwd, env, stdio: 'inherit' })
  children.add(child)
  child.on('error', fail)
  child.on('exit', code => {
    children.delete(child)
    if (!stopping) fail(Error(bin + ' exited: ' + code))
  })
}
function stop() {
  if (stopping) return
  stopping = true
  for (const server of servers) server.close()
  for (const socket of sockets) socket.destroy()
  for (const child of children) {
    if (child.pid && child.exitCode === null) {
      try { run('taskkill', ['/PID', String(child.pid), '/T', '/F']) }
      catch (e) { console.error(e.message); process.exitCode = 1 }
    }
  }
  if (ownsStack) {
    try { run('docker', [...compose, 'stop']) }
    catch (e) { console.error(e.message); process.exitCode = 1 }
  }
}
function fail(e) {
  if (stopping) return
  console.error(e.message)
  if (action === 'start' && e.code !== 'EADDRINUSE') {
    try {
      fs.mkdirSync('.local', { recursive: true })
      fs.writeFileSync('.local/demo-start-error.txt', new Date().toLocaleString() + ' - ' + e.message)
    } catch {}
  }
  process.exitCode = 1
  stop()
}
function listen(server, ...args) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(...args, () => { servers.push(server); resolve() })
  })
}
function gateway(ip, port, target, allowed) {
  const server = http.createServer((req, res) => {
    // FastAPI checks account state via the Keycloak admin API on this PC.
    const localAdmin = target === 18080 && req.socket.remoteAddress === ip &&
      req.url.startsWith('/admin/realms/nutriguard-dev/')
    if (offline || !(localAdmin || allowed.test(req.url))) return res.writeHead(403).end()
    const upstream = http.request({
      hostname: '127.0.0.1', port: target, path: req.url, method: req.method,
      headers: { ...req.headers, host: ip + ':' + port, connection: 'close' }
    }, response => {
      res.writeHead(response.statusCode, response.headers)
      response.pipe(res)
    })
    upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end() })
    res.on('close', () => upstream.destroy())
    req.pipe(upstream)
  })
  server.on('connection', socket => {
    if (offline) return socket.destroy()
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  return listen(server, port, ip)
}
async function waitFor(url, issuer) {
  for (let i = 0; i < 90 && !stopping; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000) })
      if (res.ok && (!issuer || (await res.json()).issuer === issuer)) return
    } catch {}
    await sleep(1000)
  }
  throw Error('Chua san sang: ' + url)
}
function showDemo(ip) {
  const realm = require('../keycloak/realm-dev.json')
  const scheme = require('../../mobile/app.json').expo.scheme
  const metro = 'http://' + ip + ':8081'
  const link = useDevBuild
    ? scheme + '://expo-development-client/?url=' + encodeURIComponent(metro)
    : 'exp://' + ip + ':8081'
  console.log('\n========== NUTRIGUARD | DEMO ' + label + ' ==========')
  for (const [label, username] of [['Mobile', 'family-dev-001'], ['Admin ', 'admin-dev'], ['Duyet ', 'clinical-reviewer-001']]) {
    const user = realm.users.find(u => u.enabled && u.username === username)
    const password = user?.credentials?.find(c => c.type === 'password')?.value
    console.log(label + ' | User: ' + username + ' | Pass: ' + (password || '(xem realm-dev.json)'))
  }
  console.log('Web Admin (PC) : http://localhost:5173')
  console.log('Swagger   (PC) : http://127.0.0.1:8000/docs')
  console.log('API  (Mobile)  : http://' + ip + ':18000/health')
  console.log('Metro (Mobile)  : ' + metro)
  console.log(useDevBuild ? 'NutriGuard Development Build' : 'Expo Go | SDK 58 | Khong ho tro OCR ONNX')
  if (usb) {
    console.log('USB: mo NutriGuard Development Build tren thiet bi da ket noi ADB.')
    return
  }
  if (android) console.log('Mo NutriGuard Development Build SDK 54, quet QR hoac nhap ' + metro)
  console.log('Cung Wi-Fi | ' + link)
  require(require.resolve('qrcode-terminal', { paths: [require('node:path').resolve(mobileRoot)] })).generate(link, { small: true })
  console.log('Giu cua so nay mo. Ctrl+C de dung demo.\n')
}
function control(socket) {
  socket.setTimeout(3000, () => socket.destroy())
  socket.on('error', () => {})
  socket.once('data', data => {
    const mode = data.toString().trim()
    if (mode === 'stop') {
      stop()
      return socket.end(process.exitCode ? 'ERROR: Kiem tra cua so Start' : 'Da dung demo ' + label)
    }
    if (!ready) return socket.end('Dang khoi dong...')
    if (mode === 'toggle') offline = !offline
    if (mode === 'online' || mode === 'offline') offline = mode === 'offline'
    if (offline) for (const s of sockets) s.destroy()
    socket.end(offline ? 'OFFLINE - API va dang nhap da ngat, Metro van chay' : 'ONLINE - da mo ket noi API va dang nhap')
  })
}
async function ensureDocker() {
  const engineReady = () => {
    const result = spawnSync('docker', ['info', '--format', '{{.OSType}}'], {
      encoding: 'utf8', timeout: 5000, windowsHide: true
    })
    return result.status === 0 && result.stdout.trim() === 'linux'
  }
  if (engineReady()) return
  console.log('Dang mo Docker Desktop va cho Linux Engine san sang (toi da 3 phut)...')
  run('docker', ['desktop', 'start', '--detach'])
  const deadline = Date.now() + 180000
  while (!stopping && Date.now() < deadline) {
    await sleep(2500)
    if (stopping) break
    if (engineReady()) {
      console.log('Docker Engine da san sang.')
      return
    }
  }
  throw Error('Docker Linux Engine chua san sang. Kiem tra thong bao trong Docker Desktop va chay docker info.')
}
// Expo Go returns to the LAN address, whereas a native build uses nutriguard://.
async function registerExpoCallback(ip) {
  const base = 'http://127.0.0.1:18080'
  async function request(path, options = {}) {
    const res = await fetch(base + path, {
      ...options, redirect: 'error', signal: AbortSignal.timeout(10000)
    })
    if (!res.ok) throw Error('Keycloak Expo callback: HTTP ' + res.status)
    return res.status === 204 ? null : res.json()
  }
  const token = await request('/realms/master/protocol/openid-connect/token', {
    method: 'POST', body: new URLSearchParams({
      client_id: 'admin-cli', grant_type: 'password',
      username: process.env.KEYCLOAK_ADMIN || 'admin',
      password: process.env.KEYCLOAK_ADMIN_PASSWORD
    })
  })
  const headers = { Authorization: 'Bearer ' + token.access_token }
  const path = '/admin/realms/nutriguard-dev/clients'
  const clients = await request(path + '?clientId=nutriguard-mobile', { headers })
  const client = clients.find(c => c.clientId === 'nutriguard-mobile')
  if (!client) throw Error('Thieu client nutriguard-mobile')
  const callback = 'exp://' + ip + ':8081/--/auth/callback'
  if (!client.redirectUris.includes(callback)) {
    await request(path + '/' + client.id, {
      method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ redirectUris: [...client.redirectUris, callback] })
    })
  }
}
async function start() {
  const interfaces = os.networkInterfaces()
  const ips = Object.values(interfaces).flat().filter(n =>
    n.family === 'IPv4' && !n.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(n.address)
  ).map(n => n.address)
  const wifi = Object.entries(interfaces).filter(([name]) => /wi-?fi|wlan/i.test(name))
    .flatMap(([, list]) => list.map(n => n.address)).filter(addr => ips.includes(addr))
  const ip = usb ? '127.0.0.1' : (arg !== 'dev' && arg) || (wifi.length === 1 ? wifi[0] : ips.length === 1 && ips[0])
  if (!usb && !ips.includes(ip)) throw Error('Chon IPv4 Wi-Fi cua PC: ' + startFile + ' <IP>\n' + ips.join(', '))
  try {
    await listen(net.createServer(control), pipe)
  } catch (e) {
    if (e.code === 'EADDRINUSE') e.message = 'Demo dang chay. Dung phien cu bang stop-nutriguard.bat truoc khi doi thiet bi.'
    throw e
  }
  fs.rmSync('.local/demo-start-error.txt', { force: true })
  console.log('Demo ' + label + ': ' + ip + ' - Giu cua so Start mo trong suot buoi demo.')
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  for (const file of ['.env', '.venv/Scripts/python.exe']) if (!fs.existsSync(file)) throw Error('Thieu ' + file)
  Object.assign(process.env, {
    TEAM_KC_PORT: '127.0.0.1:18080', TEAM_PG_PORT: '55432',
    KEYCLOAK_ADMIN_PASSWORD: process.env.KEYCLOAK_ADMIN_PASSWORD || crypto.randomBytes(24).toString('hex'),
    ADMIN_DEV_PORT: '8000', PYTHONUTF8: '1', REACT_NATIVE_PACKAGER_HOSTNAME: ip,
    EXPO_PUBLIC_CATALOG_MODE: 'api', EXPO_PUBLIC_API_BASE_URL: 'http://' + ip + ':18000',
    EXPO_PUBLIC_OIDC_CLIENT_ID: 'nutriguard-mobile',
    NUTRIGUARD_OIDC_ISSUER: 'http://' + ip + ':18081/realms/nutriguard-dev'
  })
  const issuer = process.env.EXPO_PUBLIC_OIDC_ISSUER = process.env.NUTRIGUARD_OIDC_ISSUER
  run('docker', [...compose, 'config', '--quiet'])
  await ensureDocker()
  for (const port of [8000, 5173, 8081]) {
    const probe = net.createServer()
    await listen(probe, port)
    probe.close()
    servers.pop()
  }
  for (const [cwd, cli] of [[mobileRoot, 'expo/bin/cli'], ['admin-web', 'vite/bin/vite.js']]) {
    if (!fs.existsSync(cwd + '/node_modules/' + cli)) {
      console.log('Dang cai thu vien ' + cwd + '...')
      run('cmd.exe', ['/d', '/c', 'npm ci'], cwd)
    }
  }
  fs.mkdirSync('.local/dataset-objects', {recursive: true})
  for (const file of fs.readdirSync('infra/team/dataset-objects')) {
    const dest = '.local/dataset-objects/' + file
    if (!fs.existsSync(dest)) fs.copyFileSync('infra/team/dataset-objects/' + file, dest)
  }
  await gateway(ip, 18000, 8000, /^\/(health$|v1\/(catalog|knowledge|mobile|sync)\/)/)
  await gateway(ip, 18081, 18080, /^\/(realms\/nutriguard-dev\/|resources\/)/)
  ownsStack = true
  run('docker', [...compose, 'up', '-d', '--wait'])
  await waitFor(issuer + '/.well-known/openid-configuration', issuer)
  if (!useDevBuild) await registerExpoCallback(ip)
  const signing = JSON.parse(execFileSync('.venv/Scripts/python.exe', ['-m', 'backend.scripts.demo_signing'], {
    encoding: 'utf8', windowsHide: true
  }))
  launch('.venv/Scripts/python.exe', ['-m', 'backend.scripts.admin_dev'], '.', {
    ...process.env, NUTRIGUARD_LOCAL_DEMO: '1'
  })
  await waitFor(process.env.EXPO_PUBLIC_API_BASE_URL + '/health')
  launch(process.execPath, ['node_modules/vite/bin/vite.js'], 'admin-web')
  await waitFor('http://localhost:5173/')
  const runtime = useDevBuild ? ['--dev-client', '--scheme', require('../../mobile/app.json').expo.scheme] : ['--go']
  // Non-interactive Metro leaves QR rendering to showDemo.
  const metroEnv = { ...process.env, CI: '1', EXPO_PUBLIC_KB_KEY_ID: signing.keyId,
    EXPO_PUBLIC_KB_PUBLIC_KEY_B64: signing.publicKey }
  delete metroEnv.KB_SIGNING_PRIVATE_KEY_B64
  launch(process.execPath, ['node_modules/expo/bin/cli', 'start', ...runtime, usb ? '--localhost' : '--lan', '--port', '8081', '--clear'], mobileRoot, metroEnv)
  await waitFor('http://127.0.0.1:8081/status')
  showDemo(ip)
  ready = true
  if (usb) {
    const phone = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
      'infra/scripts/start-usb.ps1', '-PhoneOnly', ...process.argv.slice(4)], { stdio: 'inherit' })
    children.add(phone)
    phone.on('error', e => console.error(e.message))
    phone.on('exit', code => {
      children.delete(phone)
      if (code && !stopping) console.error('USB chua ket noi. Web Admin van chay. De doi sang Wi-Fi, dung phien nay roi chay start-nutriguard-wifi.bat.')
    })
  }
}
function send(mode) {
  const socket = net.connect(pipe, () => socket.write(mode))
  socket.on('data', data => { console.log(data.toString()); if (data.toString().startsWith('ERROR')) process.exitCode = 1 })
  socket.on('error', e => {
    if (e.code !== 'ENOENT') return fail(e)
    console.log('Launcher NutriGuard khong chay.')
    if (fs.existsSync('.local/demo-start-error.txt')) {
      console.log('Loi Start gan nhat: ' + fs.readFileSync('.local/demo-start-error.txt', 'utf8'))
    }
    if (mode === 'stop') {
      console.log('Kiem tra va dung rieng Docker cua demo...')
      process.env.KEYCLOAK_ADMIN_PASSWORD ||= crypto.randomBytes(24).toString('hex')
      try { run('docker', [...compose, 'stop']) } catch (err) { fail(err) }
    } else if (mode !== 'status') {
      fail(Error('Mo ' + startFile + ' va giu cua so mo. Cho Metro san sang truoc khi chuyen che do.'))
    }
  })
}
if (['help', '--help', '/?', '-help'].includes(arg?.toLowerCase())) {
  console.log('start-nutriguard-wifi.bat [IPv4] (Android SDK 54)\nstart-nutriguard-usb.bat [-SkipInstall] [-SkipPhone] [-Serial ID]\nstart-nutriguard-ios.bat [IPv4] [dev]\ntoggle-offline-' + platform + '.bat [online|offline|status]\nstop-nutriguard.bat')
} else if (action === 'stop' || (action === 'start' && ['stop','-stop'].includes(arg?.toLowerCase()))) send('stop')
else if (action === 'start') start().catch(fail)
else if (action === 'toggle' && (!arg || ['online', 'offline', 'status'].includes(arg))) send(arg || 'toggle')
else fail(Error('Dung: toggle-offline-' + platform + '.bat [online|offline|status]'))
