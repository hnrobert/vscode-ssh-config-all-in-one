#!/usr/bin/env node
// Tunnel launcher for SSH Config All In One.
//
// Spawned detached by an extension host. It daemonizes the ssh process
// (double detach) so the tunnel escapes the extension host's process tree —
// VS Code kills that tree on Reload Window, which would take a directly
// spawned ssh down with it. The launcher writes the tunnel's record (ssh pid,
// retry counter) so every window can see and control the same tunnel, stamps
// the record once ssh reports the forward is up, and exits. Reconnecting a
// tunnel that died is the extension hosts' job, so nothing stays resident
// next to a running tunnel.
//
// Usage: node launcher.js <tunnelsDir> <safeName> <id> <logPath> <attempts> <sshArgs...>

const { spawn } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const tunnelsDir = process.argv[2]
const safe = process.argv[3]
const id = process.argv[4]
const logPath = process.argv[5]
const attempts = Number(process.argv[6])
const sshArgs = process.argv.slice(7)
const recordPath = path.join(tunnelsDir, `${safe}.json`)

// ssh prints this through LocalCommand once the connection and the forward
// are up — and closes its stdout right after, which is what lets this
// process end while ssh carries on.
const READY_MARKER = 'ssh-tunnels:ready'
// Grace after ssh's stdout closes for its exit status to arrive, so a tunnel
// that dies at once still leaves its exit code in the log.
const EXIT_GRACE_MS = 300
// Whatever ssh does with its pipes, never outlive this. The extension hosts
// rely on it: a launcher pid is only ever signalled within this window.
const MAX_LIFETIME_MS = 120000

if (!tunnelsDir || !safe || !id || !logPath || !Number.isInteger(attempts) || sshArgs.length === 0)
  process.exit(1)

let finished = false
function finish() {
  if (finished)
    return
  finished = true
  setTimeout(() => process.exit(0), EXIT_GRACE_MS)
}

// Lifecycle notes share the tunnel's log file (prefixed) so a failure —
// including one before ssh starts — leaves a trace.
function note(message) {
  try {
    fs.appendFileSync(logPath, `[launcher ${new Date().toISOString()}] ${message}\n`)
  }
  catch {}
}

// Truncate the previous run's leftovers, then leave the startup trace — if
// this process dies before ssh starts, this line is the only evidence.
try {
  fs.closeSync(fs.openSync(logPath, 'w'))
}
catch {}
note(`launcher pid ${process.pid} starting (attempt ${attempts}): ssh ${sshArgs.join(' ')}`)

let fd = 'ignore'
try {
  fd = fs.openSync(logPath, 'a')
} catch {}

const startedAt = Date.now()
const child = spawn('ssh', sshArgs, {
  // stdout carries the LocalCommand ready marker; stderr goes to the log.
  stdio: ['ignore', 'pipe', fd],
  detached: true,
})
if (typeof fd === 'number') {
  try {
    fs.closeSync(fd)
  }
  catch {}
}

function writeRecord(fields) {
  try {
    fs.writeFileSync(recordPath, JSON.stringify(Object.assign({ id, startedAt, attempts, launcherPid: process.pid }, fields)))
  }
  catch {}
}

// This process must not wait for ssh: it ends once ssh's stdout does.
child.unref()

// No ssh to wait for either way: a spawn failure has no stdout to close.
child.on('error', (err) => {
  note(`ssh spawn error: ${err.message}`)
  finish()
})

if (child.pid) {
  writeRecord({ pid: child.pid })
  note(`attempt ${attempts}: ssh pid ${child.pid}, args: ssh ${sshArgs.join(' ')}`)

  // Stamps the record once ssh reports (via LocalCommand on stdout) that the
  // connection and the forward are established — the definitive ready signal.
  child.stdout.on('data', (chunk) => {
    if (String(chunk).includes(READY_MARKER))
      markReady()
  })
  child.stdout.on('end', finish)
  child.stdout.on('close', finish)
  child.stdout.on('error', finish)
  child.on('exit', (code, signal) => note(`ssh exited code=${code} signal=${signal}`))
} else {
  note('spawn failed: ssh returned no pid')
  writeRecord({ pid: 0 })
  finish()
}

function markReady() {
  try {
    const rec = JSON.parse(fs.readFileSync(recordPath, 'utf8'))
    if (rec.pid === child.pid && !rec.ready) {
      rec.ready = true
      fs.writeFileSync(recordPath, JSON.stringify(rec))
    }
    note('tunnel ready (connection and forward established)')
  }
  catch {}
}

setTimeout(() => {
  note('launcher lifetime cap reached, exiting')
  process.exit(0)
}, MAX_LIFETIME_MS)
