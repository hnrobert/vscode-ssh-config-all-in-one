#!/usr/bin/env node
// Watchdog for SSH Config All In One port-forward tunnels.
//
// Tunnel ssh processes are spawned detached so they survive extension-host
// restarts (Reload Window, closing a window). This watchdog watches the VS
// Code main process: when it exits, every recorded tunnel is killed, so
// tunnels follow the application process instead of any single window.
//
// Usage: node watchdog.js <tunnelsDir> <vscodeMainPid> [recordPath]
//
// recordPath is the file that advertises this watchdog to the extension
// hosts, which reuse a live watchdog instead of spawning one per activation.

const fs = require('node:fs')
const path = require('node:path')

const tunnelsDir = process.argv[2]
const mainPid = Number(process.argv[3])
const recordPath = process.argv[4]

if (!tunnelsDir || !mainPid)
  process.exit(1)

function readOwnRecord() {
  if (!recordPath)
    return undefined
  try {
    return JSON.parse(fs.readFileSync(recordPath, 'utf8'))
  }
  catch {
    // missing or unreadable: keep guarding
    return undefined
  }
}

// True once another watchdog of the same VS Code run owns the record, which
// makes this one redundant (two hosts racing to spawn at the same moment).
function superseded() {
  const rec = readOwnRecord()
  return !!rec && rec.mainPid === mainPid && rec.pid !== process.pid
}

const timer = setInterval(() => {
  if (superseded()) {
    clearInterval(timer)
    process.exit(0)
  }

  let alive = true
  try {
    process.kill(mainPid, 0)
  }
  catch {
    alive = false
  }
  if (alive)
    return

  clearInterval(timer)
  // Drop the advertisement, but only while it still names this process —
  // a newer VS Code run may already have claimed the slot.
  if (readOwnRecord()?.pid === process.pid) {
    try {
      fs.rmSync(recordPath, { force: true })
    }
    catch {}
  }
  try {
    for (const f of fs.readdirSync(tunnelsDir)) {
      if (!f.endsWith('.json'))
        continue
      try {
        const rec = JSON.parse(fs.readFileSync(path.join(tunnelsDir, f), 'utf8'))
        if (rec.pid) {
          try {
            process.kill(rec.pid)
          }
          catch {}
        }
      }
      catch {}
      try {
        fs.rmSync(path.join(tunnelsDir, f), { force: true })
      }
      catch {}
    }
  }
  catch {}
  process.exit(0)
}, 5000)
