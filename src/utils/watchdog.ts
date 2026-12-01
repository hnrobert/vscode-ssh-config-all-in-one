import type { ChildProcess } from 'node:child_process'
import { spawn } from 'node:child_process'
import { closeSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

interface WatchdogRecord {
  /** VS Code main process the watchdog follows. */
  mainPid: number
  /** The watchdog process itself. */
  pid: number
}

export interface WatchdogOptions {
  scriptPath: string
  /** Directory holding the tunnel records the watchdog cleans up. */
  tunnelsDir: string
  /** Directory for the file that advertises the running watchdog. */
  stateDir: string
  /** Pid of the VS Code main process the watchdog should follow. */
  mainPid: number
  execPath: string
  env: NodeJS.ProcessEnv
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  }
  catch {
    return false
  }
}

function readRecord(recordPath: string): WatchdogRecord | undefined {
  try {
    const record = JSON.parse(readFileSync(recordPath, 'utf8')) as Partial<WatchdogRecord> | null
    if (record && typeof record.pid === 'number' && typeof record.mainPid === 'number')
      return record as WatchdogRecord
  }
  catch {
    // missing or unreadable: treated as absent
  }
  return undefined
}

/** Creates `file` only if it does not exist yet; throws EEXIST when it does. */
function writeExclusive(file: string, content: string): void {
  const fd = openSync(file, 'wx')
  try {
    writeFileSync(fd, content)
  }
  finally {
    closeSync(fd)
  }
}

/**
 * Makes sure exactly one tunnel watchdog follows the VS Code main process.
 *
 * `activate` runs again for every extension host (each window, each Reload
 * Window), and a watchdog only exits when VS Code does — so spawning one per
 * activation leaks a process each time. The record file names the live
 * watchdog instead: a host that finds it alive reuses it. Hosts activating
 * at the same moment (a window restore) race for the record with an
 * exclusive create, and the losers stand their child down.
 */
export function ensureWatchdog(options: WatchdogOptions): void {
  const { mainPid } = options
  if (!Number.isInteger(mainPid) || mainPid <= 0)
    return

  const recordPath = join(options.stateDir, 'watchdog.json')
  const guardsThisRun = (record: WatchdogRecord | undefined): boolean =>
    !!record && record.mainPid === mainPid && isAlive(record.pid)

  if (guardsThisRun(readRecord(recordPath)))
    return

  let child: ChildProcess
  try {
    child = spawn(
      options.execPath,
      [options.scriptPath, options.tunnelsDir, String(mainPid), recordPath],
      {
        detached: true,
        stdio: 'ignore',
        env: { ...options.env, ELECTRON_RUN_AS_NODE: '1' },
        windowsHide: true,
      },
    )
  }
  catch {
    // Watchdog is best-effort; tunnels would just outlive VS Code.
    return
  }
  // Without a listener an async spawn failure would surface as an uncaught 'error' event.
  child.on('error', () => {})
  child.unref()
  const pid = child.pid
  if (!pid)
    return

  const claim = JSON.stringify({ mainPid, pid })
  const tryClaim = (): boolean => {
    try {
      writeExclusive(recordPath, claim)
      return true
    }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
        // Exclusive creation unsupported here (some network shares): a plain
        // write still advertises the watchdog, dedupe just becomes best-effort.
        try {
          writeFileSync(recordPath, claim)
        }
        catch {
          // storage unavailable
        }
        return true
      }
      return false
    }
  }

  if (tryClaim())
    return
  // Someone holds the record: honour a live watchdog of this run...
  if (guardsThisRun(readRecord(recordPath))) {
    child.kill()
    return
  }
  // ...otherwise it is stale (a previous VS Code run, or a watchdog that
  // died) and this run takes the slot over.
  rmSync(recordPath, { force: true })
  if (tryClaim())
    return
  if (guardsThisRun(readRecord(recordPath)))
    child.kill()
  else
    writeFileSync(recordPath, claim)
}
