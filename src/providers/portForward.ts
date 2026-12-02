import type { Disposable, Event, OutputChannel, QuickPickItem, Uri } from 'vscode'
import type { SSHExplorerProvider } from './explorer'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { Socket } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { commands, EventEmitter, window, workspace } from 'vscode'
import { parseSSHConfig } from '../utils/sshConfig'
import { ensureWatchdog } from '../utils/watchdog'

/** `local` = ssh -L (listen locally, forward into the remote network). */
export type ForwardDirection = 'local' | 'remote'

export type ForwardStatus = 'stopped' | 'starting' | 'running' | 'error'

export interface PortForwardRule {
  hostName: string
  direction: ForwardDirection
  /** Port the tunnel listens on (-L: this machine; -R: the remote machine). */
  listenPort: number
  /** Destination host of the forwarded traffic, resolved on the other machine. */
  destHost: string
  /** Destination port of the forwarded traffic. */
  destPort: number
}

/** A rule merged with its runtime state, as consumed by the SSH Tunnels panel. */
export interface ForwardViewRow extends PortForwardRule {
  id: string
  status: ForwardStatus
  message: string | undefined
}

interface Entry {
  status: ForwardStatus
  message: string | undefined
  /** When the entry's current attempt began; records older than this belong to a previous attempt. */
  startedAt: number
  /** Pid of the launcher this window spawned for the current attempt, if any. */
  launcherPid?: number
  /** How that launcher ended, for precise failure reporting. */
  launcherExit?: string
}

interface TunnelRecord {
  id: string
  pid: number
  startedAt: number
  launcherPid?: number
  /** Retries spent in the current sequence (0 = first run); see STABLE_MS. */
  attempts?: number
  /** Set by an extension host once the retries were exhausted. */
  dead?: boolean
  /** Set once ssh reports the connection and forward established. */
  ready?: boolean
}

/** Held by the window that is launching a retry, so several windows never relaunch the same tunnel. */
interface RetryLock {
  id: string
  holder: number
  at: number
  attempt: number
}

/** Printed by ssh's LocalCommand once the tunnel is truly up. */
const READY_MARKER = 'ssh-tunnels:ready'

const CONFIG_KEY = 'portForwards'
const MAX_ATTEMPTS = 3
/** A tunnel that stayed up this long earns a fresh set of retries when it drops. */
const STABLE_MS = 60_000
/** ssh gets this long to report the forward as up before it counts as running regardless. */
const READY_TIMEOUT_MS = 20_000
/** Extra syncs shortly after a launch, so the panel follows a new tunnel closely. */
const SYNC_SOON_MS = [1500, 3000, 4500]
/** A launch that has not produced a live record by then has failed. */
const START_TIMEOUT_MS = 8000
/** A slow launcher (cold helper spawn) is tolerated up to this bound. */
const LAUNCHER_TIMEOUT_MS = 15_000
/** A retry lock whose holder went silent this long ago may be taken over. */
const RETRY_LOCK_TTL_MS = 30_000
/** Launchers never live longer than this, so a pid is only ever theirs within that window. */
const LAUNCHER_MAX_LIFETIME_MS = 120_000
const SYNC_INTERVAL_MS = 5000

export function forwardId(rule: PortForwardRule): string {
  return `${rule.direction}://${rule.listenPort}=>${rule.hostName}:${rule.destHost}:${rule.destPort}`
}

function normalizeRule(raw: unknown): PortForwardRule | undefined {
  if (typeof raw !== 'object' || raw === null)
    return undefined
  const r = raw as Record<string, unknown>
  if (typeof r.hostName !== 'string' || !r.hostName.trim())
    return undefined
  if (r.direction !== 'local' && r.direction !== 'remote')
    return undefined

  let listenPort: unknown
  let destPort: unknown
  let destHost: unknown
  if (r.listenPort !== undefined) {
    listenPort = r.listenPort
    destPort = r.destPort
    destHost = r.destHost
  }
  else {
    // Legacy shape: the address fields doubled as bind address (listen side)
    // and destination host (destination side), swapped by direction.
    listenPort = r.direction === 'local' ? r.localPort : r.remotePort
    destPort = r.direction === 'local' ? r.remotePort : r.localPort
    destHost = r.direction === 'local' ? r.remoteAddress : r.localAddress
  }
  const listen = Number(listenPort)
  const dest = Number(destPort)
  if (!Number.isInteger(listen) || listen < 1 || listen > 65535)
    return undefined
  if (!Number.isInteger(dest) || dest < 1 || dest > 65535)
    return undefined
  return {
    hostName: r.hostName.trim(),
    direction: r.direction,
    listenPort: listen,
    destHost: typeof destHost === 'string' && destHost.trim() ? destHost.trim() : 'localhost',
    destPort: dest,
  }
}

function readRules(): PortForwardRule[] {
  const raw = workspace.getConfiguration('sshConfigAllInOne').get<unknown[]>(CONFIG_KEY, [])
  return (Array.isArray(raw) ? raw : []).map(normalizeRule).filter((r): r is PortForwardRule => r !== undefined)
}

async function writeRules(rules: PortForwardRule[]): Promise<void> {
  await workspace.getConfiguration('sshConfigAllInOne').update(CONFIG_KEY, rules, true)
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  }
  catch {
    return false
  }
}

/** Creates `file` only if it does not exist yet; false when it already does or cannot be written. */
function createExclusive(file: string, content: string): boolean {
  try {
    const fd = openSync(file, 'wx')
    try {
      writeFileSync(fd, content)
    }
    finally {
      closeSync(fd)
    }
    return true
  }
  catch {
    return false
  }
}

/**
 * Keeps persistent `ssh -N -L/-R` tunnels for the configured port forward
 * rules, reconnecting the ones whose ssh process dies.
 *
 * Tunnels follow the VS Code application process, not the window: ssh is
 * launched detached (surviving Reload Window and window closes), every tunnel
 * gets a record file in the extension's shared global storage so all windows
 * see and control the same set, and one watchdog per application kills the
 * tunnels when VS Code exits. Reconnecting is done by the extension hosts
 * themselves — a window relaunches ssh and goes back to polling — so no
 * helper process stays alive next to a running tunnel.
 */
export class PortForwardManager implements Disposable {
  private readonly entries = new Map<string, Entry>()
  private readonly _onDidChange = new EventEmitter<void>()
  private readonly configListener: Disposable
  private readonly syncTimer: ReturnType<typeof setInterval>
  private readonly syncSoon = new Set<ReturnType<typeof setTimeout>>()
  private readonly channel: OutputChannel = window.createOutputChannel('SSH Tunnels')
  private readonly tunnelsDir: string
  private readonly logsDir: string

  constructor(
    private readonly provider: SSHExplorerProvider,
    storageDir: string,
    private readonly extensionUri: Uri,
  ) {
    const stateDir = join(storageDir, 'sshTunnels')
    this.tunnelsDir = join(stateDir, 'tunnels')
    this.logsDir = join(stateDir, 'logs')
    try {
      mkdirSync(this.tunnelsDir, { recursive: true })
      mkdirSync(this.logsDir, { recursive: true })
    }
    catch { /* read-only storage: in-memory operation only */ }

    // One watchdog per VS Code application, shared by every window: this
    // constructor runs for each extension host (every window, every reload).
    ensureWatchdog({
      scriptPath: join(this.extensionUri.fsPath, 'media', 'sshTunnels', 'watchdog.js'),
      tunnelsDir: this.tunnelsDir,
      stateDir,
      mainPid: Number(process.env.VSCODE_PID),
      execPath: process.execPath,
      env: process.env,
    })

    this.configListener = workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('sshConfigAllInOne.portForwards')) {
        this.syncWithSettings()
        this._onDidChange.fire()
      }
    })

    this.syncFromDisk()
    this._onDidChange.fire()
    this.syncTimer = setInterval(() => {
      this.syncFromDisk()
    }, SYNC_INTERVAL_MS)
  }

  get onDidChange(): Event<void> {
    return this._onDidChange.event
  }

  getRules(): PortForwardRule[] {
    return readRules()
  }

  getViewRows(): ForwardViewRow[] {
    return readRules().map((rule) => {
      const id = forwardId(rule)
      const entry = this.entries.get(id)
      return { ...rule, id, status: entry?.status ?? 'stopped', message: entry?.message }
    })
  }

  isActive(id: string): boolean {
    const entry = this.entries.get(id)
    return !!entry && (entry.status === 'running' || entry.status === 'starting')
  }

  toggle(id: string): void {
    if (this.isActive(id))
      this.stop(id)
    else
      void this.start(id)
  }

  async start(id: string): Promise<void> {
    const rule = this.findRule(id)
    if (!rule)
      return
    this.killRecorded(id)

    let args: string[]
    try {
      args = await this.buildArgs(rule)
    }
    catch (err) {
      const message = `Failed to resolve SSH arguments: ${errorMessage(err)}`
      this.entries.set(id, { status: 'error', message, startedAt: Date.now() })
      this.log(`error ${id}: ${message}`)
      this._onDidChange.fire()
      return
    }

    const entry: Entry = { status: 'starting', message: undefined, startedAt: Date.now() }
    this.entries.set(id, entry)
    this.log(`start ${id}: ssh ${args.join(' ')}`)
    this.launch(id, entry, args, 0)
    this._onDidChange.fire()
  }

  stop(id: string): void {
    this.killRecorded(id)
    this.entries.delete(id)
    this.log(`stop ${id}`)
    this._onDidChange.fire()
  }

  async stopAll(): Promise<void> {
    for (const id of [...this.entries.keys()])
      this.stop(id)
  }

  /** Adds a rule to the settings. Returns its id, or undefined on invalid input. */
  async addRule(rule: PortForwardRule, autoStart = true): Promise<string | undefined> {
    const normalized = normalizeRule(rule)
    if (!normalized)
      return undefined
    const rules = readRules()
    const id = forwardId(normalized)
    if (rules.some(r => forwardId(r) === id)) {
      window.showWarningMessage('This port forward already exists.')
      return undefined
    }
    await writeRules([...rules, normalized])
    this._onDidChange.fire()
    if (autoStart)
      await this.start(id)
    return id
  }

  /** Applies a patch; a running tunnel is restarted with the new arguments. */
  async updateRule(id: string, patch: Partial<PortForwardRule>): Promise<void> {
    const rules = readRules()
    const idx = rules.findIndex(r => forwardId(r) === id)
    if (idx === -1)
      return
    const updated = normalizeRule({ ...rules[idx], ...patch })
    if (!updated)
      return
    const wasActive = this.isActive(id)
    this.stop(id)
    const next = [...rules]
    next[idx] = updated
    await writeRules(next)
    this._onDidChange.fire()
    if (wasActive)
      await this.start(forwardId(updated))
  }

  async removeRule(id: string): Promise<void> {
    this.stop(id)
    await writeRules(readRules().filter(r => forwardId(r) !== id))
    this._onDidChange.fire()
  }

  async toggleDirection(id: string): Promise<void> {
    const rule = this.findRule(id)
    if (rule)
      await this.updateRule(id, { direction: rule.direction === 'local' ? 'remote' : 'local' })
  }

  async changeHost(id: string, hostName: string): Promise<void> {
    await this.updateRule(id, { hostName })
  }

  findRule(id: string): PortForwardRule | undefined {
    return readRules().find(r => forwardId(r) === id)
  }

  /**
   * Tunnels outlive this window by design (they follow the application
   * process via the watchdog), so dispose only releases local listeners.
   */
  dispose(): void {
    clearInterval(this.syncTimer)
    for (const timer of this.syncSoon)
      clearTimeout(timer)
    this.syncSoon.clear()
    this.configListener.dispose()
    this.channel.dispose()
    this._onDidChange.dispose()
  }

  /** Everything lands in the "SSH Tunnels" output channel so failures are diagnosable. */
  private log(message: string): void {
    this.channel.appendLine(`[${new Date().toLocaleTimeString()}] ${message}`)
  }

  /**
   * Spawns the launcher for one attempt. The launcher daemonizes ssh (double
   * detach) so the tunnel escapes the extension host's process tree — VS Code
   * kills that tree on Reload Window — writes the tunnel record, stamps it
   * once the forward is up and exits. Its stderr is captured into the tunnel
   * log so a launcher crash is diagnosable.
   */
  private launch(id: string, entry: Entry, args: string[], attempts: number): void {
    this.scheduleSyncSoon()
    try {
      let stderr: number | 'ignore' = 'ignore'
      try {
        stderr = openSync(this.logPath(id), 'a')
      }
      catch { /* log unavailable */ }
      const launcher = spawn(
        process.execPath,
        [
          join(this.extensionUri.fsPath, 'media', 'sshTunnels', 'launcher.js'),
          this.tunnelsDir,
          this.safeName(id),
          id,
          this.logPath(id),
          String(attempts),
          ...args,
        ],
        {
          detached: true,
          stdio: ['ignore', 'ignore', stderr],
          env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
          windowsHide: true,
        },
      )
      if (typeof stderr === 'number')
        closeSync(stderr)
      launcher.unref()
      if (launcher.pid)
        entry.launcherPid = launcher.pid
      launcher.on('error', (err) => {
        entry.launcherExit = `spawn error: ${err.message}`
      })
      launcher.on('exit', (code, signal) => {
        if (!entry.launcherExit)
          entry.launcherExit = `exited code=${code ?? 'none'}${signal ? ` signal=${signal}` : ''}`
      })
    }
    catch (err) {
      this.failLaunch(id, entry, `Failed to spawn tunnel launcher: ${errorMessage(err)}`)
    }
  }

  /**
   * A launch of this window never delivered a live record: the launcher or
   * ssh died before writing one (broken install, spawn failure, storage
   * error). A first launch is reported as failed at once. A retry just moves
   * on to the next attempt, so a launcher that cannot start runs out of
   * retries instead of looping — and only the final give-up is notified.
   */
  private launchFailed(id: string, detail: string): boolean {
    this.log(`error ${id}: ${detail}`)
    this.entries.delete(id)
    this.releaseRetryLock(id)
    const record = this.readRecord(id)
    const rule = this.findRule(id)
    if (record && rule)
      return this.reconnect(id, rule, record)
    this.entries.set(id, { status: 'error', message: detail, startedAt: Date.now() })
    this.notifyFailure(id, detail)
    return true
  }

  private failLaunch(id: string, entry: Entry, message: string): void {
    if (this.entries.get(id) !== entry)
      return
    if (this.launchFailed(id, message))
      this._onDidChange.fire()
  }

  /** The launcher of the current attempt never delivered a tunnel. */
  private launchFailureDetail(id: string, entry: Entry): string {
    const diag = this.diagnosticLine(id)
    if (entry.launcherPid != null && pidAlive(entry.launcherPid))
      return `launcher is running but the tunnel never came up${diag ? ` (last: ${diag})` : ''}`
    const exit = entry.launcherExit ? ` (${entry.launcherExit})` : ''
    return `tunnel did not start — the launcher exited early${exit}${diag ? `: ${diag}` : ' with no output'}`
  }

  /** Extra syncs after a launch, so the panel follows a new or reconnected tunnel closely. */
  private scheduleSyncSoon(): void {
    for (const delay of SYNC_SOON_MS) {
      const timer = setTimeout(() => {
        this.syncSoon.delete(timer)
        this.syncFromDisk()
      }, delay)
      this.syncSoon.add(timer)
    }
  }

  /**
   * Detects ssh's stderr complaints about OUR forward — not the host's own
   * config-declared forwards: a local listener that could not bind, or a
   * remote listener the server refused. Returns the message, or undefined.
   */
  private forwardFailureDetail(rule: PortForwardRule, tail: string): string | undefined {
    if (!tail)
      return undefined
    const lines = tail.split('\n')
    const localPattern = new RegExp(
      `cannot listen to port: ${rule.listenPort}\\b|bind \\[[^\\]]+\\]:${rule.listenPort}: Address already in use`,
    )
    const remotePattern = new RegExp(
      `forwarding failed for listen port ${rule.listenPort}\\b|remote forward failure for: listen ${rule.listenPort}\\b`,
    )
    const idx = lines.findIndex(l => localPattern.test(l) || remotePattern.test(l))
    if (idx === -1)
      return undefined
    const bind = idx > 0 && lines[idx - 1].trim().startsWith('bind [')
      ? `${lines[idx - 1].trim()} — `
      : ''
    return bind + lines[idx].trim()
  }

  /** The most informative log line: an ssh error if present, else the launcher's last note. */
  private diagnosticLine(id: string): string {
    const lines = this.readTail(id).split('\n').map(l => l.trim()).filter(l => l.length > 0)
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].startsWith('[launcher'))
        return lines[i]
    }
    return lines[lines.length - 1] ?? ''
  }

  /**
   * Connects once through a fresh -L tunnel: when the destination service is
   * down, ssh logs "channel N: open failed: connect failed" — surface that
   * instead of showing a healthy light for a dead endpoint. The tunnel is
   * kept (the destination may come back), only the status turns to error.
   */
  private async probeDestination(id: string, entry: Entry): Promise<void> {
    const listenPort = this.findRule(id)?.listenPort
    if (!listenPort)
      return
    await new Promise<void>((resolve) => {
      const socket = new Socket()
      const done = () => {
        socket.destroy()
        resolve()
      }
      socket.setTimeout(1500)
      socket.once('connect', done)
      socket.once('error', done)
      socket.once('timeout', done)
      socket.connect(listenPort, '127.0.0.1')
    })
    setTimeout(() => {
      if (this.entries.get(id) !== entry || entry.status !== 'running')
        return
      const line = this.readTail(id).split('\n').reverse().find(l => /open failed: connect failed/i.test(l))
      if (!line)
        return
      entry.status = 'error'
      entry.message = line.trim()
      // The record predates this failure, so it must not read as a late launch (see syncFromDisk).
      entry.startedAt = Date.now()
      this.log(`error ${id}: destination unreachable — ${line.trim()}`)
      this._onDidChange.fire()
      this.notifyFailure(id, `destination unreachable (${line.trim()})`)
    }, 400)
  }

  /** Surfaces a tunnel failure as a bottom-right notification. */
  private notifyFailure(id: string, detail: string): void {
    const rule = this.findRule(id)
    const where = rule ? ` on ${rule.hostName}` : ''
    void window
      .showErrorMessage(`SSH tunnel${where} failed: ${detail}`, 'Show Output')
      .then((choice) => {
        if (choice === 'Show Output')
          this.channel.show()
      })
  }

  private safeName(id: string): string {
    return createHash('sha1').update(id).digest('hex').slice(0, 16)
  }

  private recordPath(id: string): string {
    return join(this.tunnelsDir, `${this.safeName(id)}.json`)
  }

  private lockPath(id: string): string {
    return join(this.tunnelsDir, `${this.safeName(id)}.retry`)
  }

  private logPath(id: string): string {
    return join(this.logsDir, `${this.safeName(id)}.log`)
  }

  private readRecord(id: string): TunnelRecord | undefined {
    try {
      return JSON.parse(readFileSync(this.recordPath(id), 'utf8')) as TunnelRecord
    }
    catch {
      return undefined
    }
  }

  private readTail(id: string): string {
    try {
      return readFileSync(this.logPath(id), 'utf8').trim().slice(-800)
    }
    catch {
      return ''
    }
  }

  private readRetryLock(id: string): RetryLock | undefined {
    try {
      return JSON.parse(readFileSync(this.lockPath(id), 'utf8')) as RetryLock
    }
    catch {
      return undefined
    }
  }

  /** A retry lock is pending while its window is alive and inside the take-over window. */
  private isRetryPending(lock: RetryLock | undefined): lock is RetryLock {
    return !!lock && pidAlive(lock.holder) && Date.now() - lock.at < RETRY_LOCK_TTL_MS
  }

  /**
   * Takes the retry lock for `id`. Windows that notice the same crash on the
   * same tick race for an exclusive create: one launches the retry, the rest
   * wait. A lock that is left over (its window gone, or silent for too long)
   * is taken over through an atomic rename, so only one window replaces it.
   */
  private claimRetry(id: string, attempt: number): boolean {
    const path = this.lockPath(id)
    const claim = JSON.stringify({ id, holder: process.pid, at: Date.now(), attempt })
    if (createExclusive(path, claim))
      return true
    try {
      renameSync(path, `${path}.${process.pid}.stale`)
      rmSync(`${path}.${process.pid}.stale`, { force: true })
    }
    catch { /* another window just took the stale lock over */ }
    return createExclusive(path, claim)
  }

  private releaseRetryLock(id: string): void {
    rmSync(this.lockPath(id), { force: true })
  }

  /**
   * Drops the retry lock once the launcher it waits for has written its
   * record. A lock newer than the record is still waiting and is kept — a
   * window reading a record from just before another window's claim must not
   * release that claim.
   */
  private releaseSatisfiedRetryLock(id: string, record: TunnelRecord): void {
    const lock = this.readRetryLock(id)
    if (lock && record.startedAt >= lock.at)
      this.releaseRetryLock(id)
  }

  /** Kills the recorded processes for `id` (possibly owned by another window) and drops the record. */
  private killRecorded(id: string): void {
    // A retry in flight must not bring the tunnel back after it is stopped.
    this.releaseRetryLock(id)
    const record = this.readRecord(id)
    if (!record)
      return
    // The launcher only exists for the first moments of a tunnel. Later on
    // its pid may have been reused by an unrelated process, which must not be signalled.
    if (record.launcherPid && Date.now() - record.startedAt < LAUNCHER_MAX_LIFETIME_MS && pidAlive(record.launcherPid)) {
      try {
        process.kill(record.launcherPid)
      }
      catch { /* already gone */ }
    }
    if (record.pid > 0 && !record.dead) {
      try {
        process.kill(record.pid)
      }
      catch { /* already gone */ }
    }
    rmSync(this.recordPath(id), { force: true })
  }

  /**
   * `ssh -N [-F config] -L/-R ... host` — mirrors what VS Code Remote-SSH
   * tunnels do: no shell, detect dead connections via keepalives.
   *
   * Deliberately no `ExitOnForwardFailure=yes`: the host's ssh_config may
   * declare its own forwards (e.g. `RemoteForward 1080 ...` for a proxy),
   * and one of those failing must not kill our dedicated tunnel process.
   * Our own forward is verified from stderr after start instead.
   */
  private async buildArgs(rule: PortForwardRule): Promise<string[]> {
    const args = [
      '-N',
      // DEBUG1 verbosity: without it ssh stays SILENT when a remote forward
      // fails to bind (no ExitOnForwardFailure), which would leave a broken
      // tunnel looking healthy. The forward success/failure lines in the
      // tunnel log are what the start/adopt verification matches against.
      '-v',
      '-o',
      'ConnectTimeout=10',
      '-o',
      'ServerAliveInterval=15',
      '-o',
      'ServerAliveCountMax=4',
      // Never multiplex over (or become) the user's shared ControlMaster
      // connection — another session closing it would take the tunnel down.
      '-o',
      'ControlMaster=no',
      '-o',
      'ControlPath=none',
      // Once ssh has connected AND set up the forward it runs LocalCommand;
      // the marker it prints on stdout is the definitive ready signal the
      // launcher stamps into the tunnel record.
      '-o',
      'PermitLocalCommand=yes',
      '-o',
      `LocalCommand=echo ${READY_MARKER}`,
    ]

    const configFile = await this.resolveConfigFile(rule.hostName)
    if (configFile)
      args.push('-F', configFile)

    const dest = `${rule.destHost || 'localhost'}:${rule.destPort}`
    args.push(rule.direction === 'local' ? '-L' : '-R', `${rule.listenPort}:${dest}`)

    args.push(rule.hostName)
    return args
  }

  /**
   * Points `ssh -F` at the config file that actually defines the host,
   * following Include directives up to the parent file (same resolution as
   * the connect commands). Returns undefined when the default user config
   * already covers the host.
   */
  private async resolveConfigFile(hostName: string): Promise<string | undefined> {
    const hosts = await parseSSHConfig()
    const host = hosts.find(h => h.host === hostName)
    if (!host?.configFile)
      return undefined
    const includedBy = await this.provider.getIncludedBy(host.configFile)
    const file = includedBy && includedBy.length > 0 ? includedBy[0] : host.configFile
    const userConfig = join(homedir(), '.ssh', 'config')
    if (file === userConfig)
      return undefined
    return file
  }

  /**
   * Reconciles in-memory state with the on-disk tunnel records: adopt tunnels
   * started by other windows (or by a previous session before a reload),
   * verify their forward, and reconnect the ones that crashed.
   */
  private syncFromDisk(): void {
    let changed = false
    let files: string[]
    try {
      files = readdirSync(this.tunnelsDir)
    }
    catch {
      return
    }

    for (const file of files) {
      if (!file.endsWith('.json'))
        continue
      let record: TunnelRecord
      try {
        record = JSON.parse(readFileSync(join(this.tunnelsDir, file), 'utf8')) as TunnelRecord
      }
      catch {
        continue
      }
      const id = record.id
      if (!id)
        continue

      // No rule, no tunnel: covers a rule removed while its tunnel was being reconnected.
      const rule = this.findRule(id)
      if (!rule) {
        this.killRecorded(id)
        continue
      }

      // The launcher a retry was waiting for has delivered: that retry is no longer pending.
      this.releaseSatisfiedRetryLock(id, record)

      // Out of retries: every window shows the tunnel as failed until the user restarts or removes it.
      if (record.dead) {
        const message = `gave up after ${MAX_ATTEMPTS} retries: ${this.diagnosticLine(id) || 'ssh exited'}`
        if (this.showError(id, message))
          changed = true
        continue
      }

      if (!pidAlive(record.pid)) {
        // Stopping a tunnel removes its record first, so a record without a
        // live ssh means the tunnel crashed.
        changed = this.reconnect(id, rule, record) || changed
        continue
      }

      changed = this.assess(id, rule, record) || changed
    }

    // A retry lock without a record belongs to a tunnel that was stopped meanwhile.
    for (const file of files) {
      if (!file.endsWith('.retry'))
        continue
      const path = join(this.tunnelsDir, file)
      let lock: RetryLock | undefined
      try {
        lock = JSON.parse(readFileSync(path, 'utf8')) as RetryLock
      }
      catch { /* unreadable lock: dropped below */ }
      if (!lock?.id || !this.readRecord(lock.id))
        rmSync(path, { force: true })
    }

    // A launch this window made that never delivered a live record has failed:
    // the launcher or ssh died before writing anything (spawn failure, storage
    // error). Fail loudly instead of sitting in 'starting' forever; a slow but
    // live launcher is tolerated up to LAUNCHER_TIMEOUT_MS.
    for (const [id, entry] of [...this.entries]) {
      if (entry.status !== 'starting' || entry.launcherPid == null)
        continue
      const record = this.readRecord(id)
      const delivered = !!record && record.startedAt >= entry.startedAt && pidAlive(record.pid)
      if (delivered)
        continue
      const age = Date.now() - entry.startedAt
      if (age > START_TIMEOUT_MS && (!pidAlive(entry.launcherPid) || age > LAUNCHER_TIMEOUT_MS))
        changed = this.launchFailed(id, this.launchFailureDetail(id, entry)) || changed
    }

    if (changed)
      this._onDidChange.fire()
  }

  /** Shows `message` as the tunnel's error; returns whether anything changed. */
  private showError(id: string, message: string): boolean {
    const entry = this.entries.get(id)
    if (entry && entry.status === 'error' && entry.message === message)
      return false
    this.entries.set(id, { status: 'error', message, startedAt: Date.now() })
    this.log(`error ${id}: ${message}`)
    return true
  }

  private showReconnecting(id: string, attempt: number): boolean {
    const message = `reconnecting (${attempt}/${MAX_ATTEMPTS})…`
    const entry = this.entries.get(id)
    if (entry && entry.status === 'starting' && entry.message === message)
      return false
    this.entries.set(id, { status: 'starting', message, startedAt: Date.now() })
    return true
  }

  /**
   * ssh is gone but the tunnel was not stopped, so it crashed: reconnect it.
   * Any open window can do this, which is why the retry count lives in the
   * shared record and the lock decides which window launches — and why no
   * process of its own is needed. Returns whether anything changed.
   */
  private reconnect(id: string, rule: PortForwardRule, record: TunnelRecord): boolean {
    const pending = this.readRetryLock(id)
    if (this.isRetryPending(pending))
      return this.showReconnecting(id, pending.attempt)

    // A tunnel that stayed up for a while starts over instead of running out of retries.
    const attempts = Date.now() - record.startedAt >= STABLE_MS ? 1 : (record.attempts ?? 0) + 1
    if (attempts > MAX_ATTEMPTS) {
      const message = `gave up after ${MAX_ATTEMPTS} retries: ${this.diagnosticLine(id) || 'ssh exited'}`
      // Exactly one window marks the shared record and notifies; the rest pick it up on their next sync.
      if (this.claimRetry(id, attempts)) {
        try {
          writeFileSync(this.recordPath(id), JSON.stringify({ ...record, pid: 0, dead: true }))
        }
        catch { /* storage unavailable: this window still shows the error */ }
        this.releaseRetryLock(id)
        this.notifyFailure(id, message)
      }
      return this.showError(id, message)
    }

    if (!this.claimRetry(id, attempts))
      return this.showReconnecting(id, attempts)

    const entry: Entry = {
      status: 'starting',
      message: `reconnecting (${attempts}/${MAX_ATTEMPTS})…`,
      startedAt: Date.now(),
    }
    this.entries.set(id, entry)
    // Charge the attempt up front, so a retry whose launcher never writes a record still counts.
    try {
      writeFileSync(this.recordPath(id), JSON.stringify({ ...record, attempts }))
    }
    catch { /* the launcher writes the authoritative record anyway */ }
    this.log(`retry ${id}: ssh exited (${this.diagnosticLine(id) || 'no output'}); reconnecting (${attempts}/${MAX_ATTEMPTS})`)
    void this.launchRetry(id, rule, entry, attempts)
    return true
  }

  private async launchRetry(id: string, rule: PortForwardRule, entry: Entry, attempts: number): Promise<void> {
    let args: string[]
    try {
      args = await this.buildArgs(rule)
    }
    catch (err) {
      this.failLaunch(id, entry, `Failed to resolve SSH arguments: ${errorMessage(err)}`)
      return
    }
    if (this.entries.get(id) !== entry)
      return
    this.launch(id, entry, args, attempts)
    this._onDidChange.fire()
  }

  /**
   * ssh is alive: make sure this window's view of the tunnel is right.
   * Returns whether anything changed.
   */
  private assess(id: string, rule: PortForwardRule, record: TunnelRecord): boolean {
    // ssh stays alive when its forward fails to bind (no ExitOnForwardFailure),
    // so a tunnel that looks healthy may be a broken one. Found in the log, it
    // is killed and shown as failed — by whichever window gets there first.
    const failure = this.forwardFailureDetail(rule, this.readTail(id))
    if (failure) {
      const didKill = this.readRecord(id) != null
      this.killRecorded(id)
      this.showError(id, failure)
      if (didKill)
        this.notifyFailure(id, failure)
      return true
    }

    const entry = this.entries.get(id)
    const settled = record.ready || Date.now() - record.startedAt >= READY_TIMEOUT_MS
    if (!entry) {
      // Started by another window or by the session before a reload.
      this.entries.set(id, { status: settled ? 'running' : 'starting', message: undefined, startedAt: Date.now() })
      this.log(`adopt ${id} (pid ${record.pid})`)
      return true
    }
    // A record newer than the entry is the result of the entry's own launch — or
    // of a launch this window had already given up waiting for.
    const freshLaunch = record.startedAt >= entry.startedAt
    if (entry.status === 'error') {
      if (!freshLaunch || !settled)
        return false
    }
    else if (entry.status !== 'starting' || !settled) {
      return false
    }
    entry.status = 'running'
    entry.message = undefined
    if (rule.direction === 'local')
      void this.probeDestination(id, entry)
    return true
  }

  /** Stops tunnels whose rule disappeared from the shared settings. */
  private syncWithSettings(): void {
    const ids = new Set(readRules().map(forwardId))
    for (const id of [...this.entries.keys()]) {
      if (!ids.has(id))
        this.stop(id)
    }
    let files: string[]
    try {
      files = readdirSync(this.tunnelsDir)
    }
    catch {
      return
    }
    for (const file of files) {
      if (!file.endsWith('.json'))
        continue
      try {
        const record = JSON.parse(readFileSync(join(this.tunnelsDir, file), 'utf8')) as TunnelRecord
        if (record.id && !ids.has(record.id))
          this.killRecorded(record.id)
      }
      catch { /* unreadable record: ignore */ }
    }
  }
}

function validatePort(value: string): string | undefined {
  return /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 65535
    ? undefined
    : 'Enter a port between 1 and 65535'
}

interface DirectionPickItem extends QuickPickItem {
  value: ForwardDirection
}

interface PresetPickItem extends QuickPickItem {
  port?: number
}

/** Common services offered as quick fill in the add-forward wizard. */
const QUICK_FILL_PRESETS: readonly { label: string, description: string, port: number }[] = [
  { label: 'Web (HTTP)', description: 'remote web server', port: 80 },
  { label: 'HTTPS', description: 'remote secure web server', port: 443 },
  { label: 'MySQL', description: 'remote MySQL database', port: 3306 },
  { label: 'PostgreSQL', description: 'remote PostgreSQL database', port: 5432 },
  { label: 'Redis', description: 'remote Redis', port: 6379 },
  { label: 'SSH', description: 'remote sshd', port: 22 },
  { label: 'Windows RDP', description: 'remote Windows desktop', port: 3389 },
]

/**
 * Multi-step quick input that creates (and starts) a port forward rule.
 * `presetHostName` comes from the explorer context menu, `presetPort` from
 * the SSH Tunnels panel's quick-add input.
 */
export async function promptAndAddPortForward(
  manager: PortForwardManager,
  presetHostName?: string,
  presetPort?: number,
): Promise<void> {
  const hosts = await parseSSHConfig()
  if (hosts.length === 0) {
    window.showWarningMessage('No SSH hosts found in your config files.')
    return
  }

  let hostName = presetHostName
  if (!hostName || !hosts.some(h => h.host === hostName)) {
    const picked = await window.showQuickPick(
      hosts.map(h => ({ label: h.host, description: h.hostname, detail: h.configFile })),
      { placeHolder: 'Forward through which SSH host?', matchOnDescription: true },
    )
    if (!picked)
      return
    hostName = picked.label
  }

  const title = `Forward Port on ${hostName}`
  const direction = await window.showQuickPick<DirectionPickItem>(
    [
      {
        label: 'Listen Local — ssh -L',
        description: 'Access a remote service from this machine, e.g. browse the remote port 80 at localhost:8080',
        value: 'local',
      },
      {
        label: 'Listen Remote — ssh -R',
        description: 'Expose a local service on the remote machine, e.g. let the remote host reach a local dev server',
        value: 'remote',
      },
    ],
    { title, placeHolder: 'Forward direction', ignoreFocusOut: true },
  )
  if (!direction)
    return

  const presetPick = await window.showQuickPick<PresetPickItem>(
    [
      { label: 'Custom…', description: 'enter the ports manually' },
      ...QUICK_FILL_PRESETS.map(p => ({
        label: p.label,
        description: `${p.description} — pre-fills port ${p.port}`,
        port: p.port,
      })),
    ],
    { title, placeHolder: 'Quick fill — pick a common service, or Custom…', ignoreFocusOut: true },
  )
  if (!presetPick)
    return

  const localPrompt = direction.value === 'local'
    ? 'Port to listen on, on this machine'
    : 'Destination port on this machine'
  const localPortStr = await window.showInputBox({
    title,
    prompt: localPrompt,
    placeHolder: '8080',
    value: presetPick.port ? String(presetPick.port) : (presetPort ? String(presetPort) : ''),
    ignoreFocusOut: true,
    validateInput: validatePort,
  })
  if (!localPortStr)
    return
  const localPort = Number.parseInt(localPortStr, 10)

  const remotePrompt = direction.value === 'local'
    ? 'Destination port on the remote side'
    : 'Port to listen on, on the remote machine'
  const remotePortStr = await window.showInputBox({
    title,
    prompt: remotePrompt,
    value: String(localPort),
    ignoreFocusOut: true,
    validateInput: validatePort,
  })
  if (!remotePortStr)
    return
  const remotePort = Number.parseInt(remotePortStr, 10)

  const rule: PortForwardRule = {
    hostName,
    direction: direction.value,
    listenPort: localPort,
    destHost: 'localhost',
    destPort: remotePort,
  }
  const id = await manager.addRule(rule, true)
  if (!id)
    return

  await commands.executeCommand('vscode-ssh-config-all-in-one.sshTunnels.focus')
  const summary = rule.direction === 'local'
    ? `localhost:${rule.listenPort} → ${rule.destHost}:${rule.destPort} (ssh -L)`
    : `${hostName}:${rule.listenPort} → ${rule.destHost}:${rule.destPort} (ssh -R)`
  window.showInformationMessage(`Port forward started: ${summary}`)
}
