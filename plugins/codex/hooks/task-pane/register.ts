import type { EngineInterface, On } from 'claude-code'
import { executorView } from '../../scripts/lib/executor-view.mjs'
import { admitDirector, bindDirector, directorIngress, forwardDirectorEvents } from '../director-channel/register.ts'
import type { DirectorChannel, DirectorEvent } from '../director-channel/register.ts'
import { companionEnv, DELIVERY, directorTools, discard, scratch, startDirectorTools } from '../director-tools/register.ts'
import type { DirectorTools } from '../director-tools/register.ts'
import { clip } from '../live-tool-row/format.ts'
import { isOver, PANE_USER_PREFIX } from '../live-tool-row/view.ts'
import type { LiveView } from '../live-tool-row/view.ts'
import { DESKTOP_TOP_KEY, desktopPaneBody } from './desktop-pane.ts'
import { composerRows, hasActiveRound, paneBody } from './pane.ts'
import type { PaneView } from './pane.ts'
import { activityState, activityRequests, activityText, finishActivity } from './activity.ts'
import type { ActivityState, ActivityEntry, ActivityRequest } from './activity.ts'
import { shouldDropRelayEnd, startRemoteRelay } from '../remote-relay/register.ts'
import type { RemoteRelay } from '../remote-relay/register.ts'

type Thread = { id: string; recordId: string; jobId: string; label: string | null; status: string; startedAt: string | null; endedAt?: string | null
  activeRoundId: string | null; latestRoundId: string; sessionIds: string[]; viewPath: string; historyAvailable?: boolean; directorPush?: boolean; live?: boolean }
type Job = { id: string; recordId?: string; sessionId?: string; workspaceRoot?: string; status: LiveView['status']; label?: string; title?: string
  startedAt?: string; createdAt?: string; completedAt?: string; request?: { prompt?: string } }
// `floor` is the committed seq when this ledger rebuilt the job's cursor from
// the start: an ending at or below it was already history then.
type Receipt = { cursor?: string; terminal?: string; floor?: string }
type Ledger = Record<string, Receipt>
type Monitor = { armedAt: number; checkedAt?: number; taskId?: string; ended?: boolean }
type Hold = { armedAt: number; checkedAt?: number; taskId?: string }
type Delivery = 'steer' | 'queue' | 'interrupt'
type Notice = { text: string; error?: boolean }

function briefText(prompt: string | undefined): string | null {
  if (typeof prompt !== 'string' || !prompt.trim()) return null
  const marker = prompt.lastIndexOf('---- Brief ----')
  if (marker >= 0) return prompt.slice(marker + '---- Brief ----'.length).trim() || null
  const note = prompt.indexOf('\n---- Director note ----')
  return (note < 0 ? prompt : prompt.slice(0, note)).trim() || null
}
type State = {
  cwd: string
  home: string
  tmp: string
  script: string
  sessionId: string
  key: string
  push: boolean
  discovering: Promise<void> | null
  jobFiles: Map<string, { mtime: number; job: Job; resuming: boolean }>
  provisional: Set<string>
  roots: Set<string>
  paths: Map<string, string>
  mtimes: Map<string, number>
  views: Map<string, LiveView>
  ledger: Ledger
  // The ledger as the store last took it.
  saved: string
  ticks: number
  // Shared with the director tools. Their dispatch raises `pending`: a job may
  // have started, so the next poll rescans for it rather than waiting its turn.
  tools: DirectorTools
  since: number
  busy: boolean
  booting: Promise<string | undefined> | null
  startError?: string
  now: number
  pendingWrites: Map<string, unknown>
  writing: boolean
  polling: Promise<void> | null
  pushing: Promise<void> | null
  generation: number
  epoch: number
  forgotten: Set<string>
  answering: boolean
  requestMtime: number
  hasSurface: boolean
  opened: boolean
  // Placed or asked for by the person; an unasked open can wait undrawn.
  shown: boolean
  dismissed: boolean
  selected: string | null
  // The element the pane's focus ring was last put on, to tell Tab off the
  // last task from Shift+Tab coming round from the pane's close mark.
  ring: string | undefined
  // Folds in the trace the reader opened, by thread and fold.
  expanded: Set<string>
  followed: Set<string>
  unreadable: Map<string, number>
  owners: Map<string, string[]>
  rootIds: Map<string, Set<string>>
  // Sessions moved to the background as this one: their jobs are this session's.
  continued: Set<string>
  // Other sessions already asked about. continued-in is written right after the
  // background session is spawned, before it starts, and names a session made
  // on the spot: one not continued here at the first ask never will be.
  asked: Set<string>
  pending: { jobId: string; cwd: string; text: string; type?: string; notificationId?: string; delivery?: any; fallback?: boolean }[]
  worker: string
  toEnd: boolean
  pinned: boolean
  clock: string
  monitors: Map<string, Monitor>
  monitorProbeFailures: Set<string>
  retiredMonitors: Set<string>
  // Every watch this pane armed in this session, ended or not: its ending is
  // reported after the entry in `monitors` may already have been replaced.
  ownedMonitors: Set<string>
  leaving: boolean
  liveRoots: Set<string>
  // The director channel's files for this Claude Code process (see
  // scripts/director-channel.mjs), '' until found.
  channel: string
  channelOn: boolean
  director?: DirectorChannel
  // Host Claude Code >= 2.1.335 supports $.prompt.submit({ wait: false }),
  // letting the mod push both mid-turn and idle without channels or Monitors.
  midTurnSubmit: boolean
  modPush: boolean
  // A probe is on its way (the server says so): lines wait for it, and no
  // Monitor is armed in the meantime.
  channelHold: boolean
  // The background shell that keeps an active /goal waiting while jobs run
  // and the channel, not a Monitor, carries their events (see holdGoal).
  hold: Hold | null
  instance: string
  replaced: boolean
  timers: { cancel(): void }[]
  // Whether this session has a /goal set, as far as the pane can tell; no
  // goal, no hold (see goalCommand).
  goal: boolean
  summaries: boolean
  activities: ActivityState
  activitySaved: string
  // When the companion last listed this session's threads; 0 lists next poll.
  listedAt: number
  desktop: boolean
  // Desktop scroll-stability state: bucket keeps total minHeight constant while
  // streaming; frozen holds the trace/plan snapshot while the user scrolls up.
  desktopBucket: { task: string; rows: number } | null
  desktopFrozen: { task: string; view: PaneView } | null
  // The rows first reported for the shown task. Desktop measures a tree only
  // once drawn, so until that changes it is the previous task's height.
  desktopMeasured: { task: string | null; rows: number } | null
  // Measured top row of real trace content inside the padded bucket (blank rows above Brief).
  desktopTop: { task: string; row: number } | null
  desktopProbing: boolean
  paneFocused: boolean
  paneColumns: number
  paneRows: number
  // Per-recordId composer state kept in memory: drafts update on every edit
  // without redrawing, while seeds and inputRevs change only on task switch,
  // pane close, or send completion so periodic redraws keep typing and cursor.
  drafts: Map<string, string>
  seeds: Map<string, string>
  inputRevs: Map<string, number>
  inputRows: Map<string, number>
  sending: Map<string, Delivery>
  notices: Map<string, Notice>
}

const PANE = 'codex_tasks'
const MESSAGE_TIMEOUT_MS = 300_000
const DONE = ['completed', 'failed', 'cancelled']
// The events a director must act on: the same set `dispatch.sh follow`
// stops at. Everything else is progress the pane already shows.
const ACTIONABLE = ['director.notified', 'question.opened', 'job.completed', 'job.failed']
// A question is answered from its line alone, so it keeps its options and the
// context the executor wrote into it; other lines stay short.
const QUESTION_CLIP = 1600

// What wakes the director is the event, not its body: a question and an ending
// both arrive with no text of their own, and what they are about lives in the
// view the companion keeps. Dropping the ones that came in empty cost a whole
// class of push -- every structured question went unreported.
export function pushLine(
  label: string,
  event: { type: string; text?: string },
  view?: Pick<LiveView, 'pendingQuestion' | 'lastMessage'>,
): string | null {
  // A question with neither text of its own nor an open question in the view
  // has nothing to say. Whether it is still open is the caller's call, from
  // the events: the view is written a moment after the event is committed, so
  // a poll in between saw the question but not the view, and dropped it.
  if (event.type === 'question.opened' && !view?.pendingQuestion && !(event.text ?? '').trim()) return null
  const detail = (event.text ?? '').trim()
    || (event.type === 'question.opened' ? view?.pendingQuestion?.text ?? '' : '')
    || (event.type.startsWith('job.') ? view?.lastMessage?.text ?? '' : '')
  return `${label} · ${event.type}${detail ? `: ${clip(detail, event.type === 'question.opened' ? QUESTION_CLIP : 300)}` : ''}`
}

export function shouldDropMonitorExpiry(text: string, owned: ReadonlySet<string>): boolean {
  const taskId = /<task-id>([^<]+)<\/task-id>/.exec(text)?.[1]
  // Expiry needs no action even after the last job left the pane, or a reload
  // replaced its watch. Match the whole event so a batch cannot lose job events.
  return Boolean(taskId && owned.has(taskId)
    && /<event>\[Monitor (?:expired after [^\n<]*|timed out — re-arm if needed\.|timed out(?: with no events delivered)?\.[^\n<]*)\]<\/event>/.test(text))
}

// An `events` stream the pane armed ends on its own once the repository has been
// quiet: it prints IDLE_EXIT, and the host then reports the stream ended. Both
// woke the director, and IDLE_EXIT tells it to re-arm -- a second watch beside
// the one the pane arms again on its next live job, so every event came twice.
// A failed script or a stop is still reported.
export function shouldDropMonitorEnd(text: string, owned: ReadonlySet<string>): boolean {
  const taskId = /<task-id>([^<]+)<\/task-id>/.exec(text)?.[1]
  if (!taskId || !owned.has(taskId)) return false
  if (/<status>(?:failed|killed)<\/status>/.test(text)) return false
  // The host can attach its last stdout batch to the terminal notification.
  const body = /<event>([\s\S]*?)<\/event>/.exec(text)?.[1]
  if (body !== undefined) return body.split('\n').every(line => line.startsWith('IDLE_EXIT '))
  return /<summary>Monitor ".*" (?:stream ended|ended without producing output)/.test(text)
}
const RESCAN_TICKS = 15
// Consecutive failures before retrying only on the periodic rescan.
const BACKOFF_FAILURES = 5
// A plugin's own prompt runs once the session is idle, so a job that finishes
// or asks a question during a long turn waits for the end of it. A background
// task's notification is the one channel that reaches a running turn, and
// `dispatch.sh events` already prints one line per event the director must
// act on: armed as a Monitor, those lines arrive while the turn is still going.
// A task that has ended stays in the pane long enough to be read, then goes.
const KEEP_MS = 360_000
const MONITOR_MS = 1_800_000
const SETTLE_MS = 15_000
const CHECK_MS = 15_000
// With nothing to show, listing threads starts a companion process every poll
// for a session that may never dispatch. Discovery still runs every poll from
// the job files and a dispatch wakes the pane, so the listing can wait.
const IDLE_LIST_MS = 30_000

// Pane controls commit in memory first. A refused store write is retried by the
// timer, so persistence cannot interrupt a command or close the person's pane.
function writeStore($: EngineInterface, state: State, key: string, value: unknown) {
  if (!key) return
  state.pendingWrites.set(key, value)
  $.clock.after(0, () => { void flushStore($, state) })
}

// Reload can retire a module while one of its hooks still awaits next(). The
// host leaves its timers running until that call ends, so each new pane claims
// the session and the old one must stop without releasing the adopted shell.
async function ownsPane($: EngineInterface, state: State): Promise<boolean> {
  if (state.replaced || !state.key || !state.script) return false
  try {
    const instance = await $.store.get(`${state.key}:instance`)
    if (instance === state.instance) return true
    // A new session's key is visible before bindSession finishes claiming it.
    if (state.leaving && instance === undefined) return false
  } catch { return true } // Keep the existing live-state fallback on a failed store read.
  state.replaced = state.leaving = true
  state.epoch += 1
  state.pendingWrites.clear()
  for (const timer of state.timers) timer.cancel()
  state.timers = []
  return false
}

async function flushStore($: EngineInterface, state: State) {
  if (state.writing) return
  state.writing = true
  try {
    if (!await ownsPane($, state)) return
    for (const [key, value] of state.pendingWrites) {
      try {
        await $.store.set(key, value)
        if (state.pendingWrites.get(key) === value) state.pendingWrites.delete(key)
      } catch (error) {
        $.ui.log(`Codex tasks store: ${String(error)}`, { to: 'debug' })
      }
    }
  } finally {
    state.writing = false
  }
}

function readStore($: EngineInterface, key: string) {
  return $.store.get(key).catch(error => {
    $.ui.log(`Codex tasks store: ${String(error)}`, { to: 'debug' })
    return undefined
  })
}

async function generateActivity($: EngineInterface, state: State, request: ActivityRequest) {
  const activities = state.activities
  const epoch = state.epoch
  try {
    if (!await ownsPane($, state)) return
    const result = await $.process.run(['node', `${$.plugin.root}/scripts/activity-summary.mjs`], {
      cwd: state.cwd, timeoutMs: 50000,
      stdin: JSON.stringify({ task: request.task, notes: request.notes, previousSummary: request.previousSummary }),
    })
    if (!await ownsPane($, state) || state.leaving || state.epoch !== epoch) return
    const view = state.views.get(request.threadId)
    if (!view || view.status !== 'running' || isOver(view) || view.pendingQuestion
      || (view.activeRoundId ?? view.jobId) !== request.entry.jobId
      || activities.entries.get(request.threadId) !== request.entry) return
    if (result.exitCode !== 0) throw new Error(result.stderr || 'Qoder activity summary failed')
    const { summary } = JSON.parse(result.stdout) as { summary?: string }
    if (typeof summary !== 'string' || !summary.trim()) throw new Error('Qoder returned no activity summary')
    request.entry.text = summary
    $.ui.invalidate('ui.render')
  } catch (error) {
    $.ui.log(`Codex activity summary: ${error instanceof Error ? error.message : String(error)}`, { to: 'debug' })
  } finally {
    finishActivity(activities, request, await $.clock.now())
    if (state.epoch === epoch && !state.leaving && !state.replaced) {
      saveActivities($, state)
    }
  }
}

function saveActivities($: EngineInterface, state: State) {
  const value = Object.fromEntries(state.activities.entries)
  const serialized = JSON.stringify(value)
  if (serialized === state.activitySaved) return
  state.activitySaved = serialized
  writeStore($, state, `${state.key}:activitySummaries`, value)
}

function updateActivities($: EngineInterface, state: State, views: LiveView[], now: number, liveThreads: ReadonlySet<string>) {
  if (!state.summaries) return
  const requests = activityRequests(state.activities, views, now, liveThreads)
  saveActivities($, state)
  for (const request of requests) void generateActivity($, state, request)
}

// Record the launch before it starts so a new pane can adopt it on reload.
function recordMonitors($: EngineInterface, state: State) {
  const key = `${state.key}:monitors`
  const value = Object.fromEntries(state.monitors)
  state.pendingWrites.set(key, value)
  return $.store.set(key, value).then(() => {
    if (state.pendingWrites.get(key) === value) state.pendingWrites.delete(key)
  }, error => {
    $.ui.log(`Codex tasks store: ${String(error)}`, { to: 'debug' })
    $.clock.after(0, () => { void flushStore($, state) })
  })
}

const OWNED_LIMIT = 50

function recordOwned($: EngineInterface, state: State, taskId: string, key = state.key) {
  state.ownedMonitors.add(taskId)
  for (const old of state.ownedMonitors) {
    if (state.ownedMonitors.size <= OWNED_LIMIT) break
    state.ownedMonitors.delete(old)
  }
  writeStore($, state, `${key}:ownedMonitors`, [...state.ownedMonitors])
}

function stopMonitor($: EngineInterface, state: State, taskId: string, key = state.key) {
  state.retiredMonitors.add(taskId)
  writeStore($, state, `${key}:retiredMonitors`, [...state.retiredMonitors])
  // TaskStop addresses only this process's registry, never another session's shell.
  return new Promise<void>(resolve => {
    $.clock.after(0, () => {
      void $.tool.call({ tool: 'TaskStop', task_id: taskId }).catch((error: unknown) => {
        $.ui.log(`Codex tasks stop monitor ${taskId}: ${String(error)}`, { to: 'debug' })
      }).finally(resolve)
    })
  })
}

function stopMonitors($: EngineInterface, state: State) {
  const monitors = [...state.monitors.values()]
  state.monitors.clear()
  recordMonitors($, state)
  for (const monitor of monitors) if (monitor.taskId) stopMonitor($, state, monitor.taskId)
}

// A failed probe leaves the watch's status unknown. A successful retry
// clears the log suppression for this repository.
async function watching($: EngineInterface, state: State, root: string): Promise<boolean | undefined> {
  let failure: string
  try {
    const found = await $.process.run(['pgrep', '-f', `(codex-worker|dispatch)\\.sh events --cwd ${root} --session ${state.sessionId}`],
      { cwd: state.cwd, timeoutMs: 2000 })
    if (found.exitCode === 1 || (found.exitCode === 0 && found.stdout.trim())) {
      state.monitorProbeFailures.delete(root)
      return found.exitCode === 0
    }
    failure = found.exitCode === 0 ? 'pgrep returned no PID (exit 0)' : `pgrep exit ${found.exitCode}`
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error)
  }
  if (!state.monitorProbeFailures.has(root)) {
    state.monitorProbeFailures.add(root)
    $.ui.log(`Codex tasks monitor probe ${root}: ${failure}`, { to: 'debug' })
  }
  return undefined
}

async function ensureMonitors($: EngineInterface, state: State, live: Set<string>, now: number) {
  const epoch = state.epoch
  const generation = state.generation
  const key = state.key
  const stale = () => state.leaving || state.epoch !== epoch || generation !== state.generation
  for (const root of live) {
    if (stale()) return
    const monitor = state.monitors.get(root)
    // A host ending notice and the age cap both allow a restart without a probe.
    if (!monitor?.ended && (!monitor || now - monitor.armedAt < MONITOR_MS)) {
      if (monitor && (now - monitor.armedAt < SETTLE_MS || now - (monitor.checkedAt ?? 0) < CHECK_MS)) continue
      const present = await watching($, state, root)
      if (stale()) return
      if (monitor) {
        monitor.checkedAt = now
        if (present !== false) continue
      } else if (present) {
        state.monitors.set(root, { armedAt: now })
        await recordMonitors($, state)
        continue
      }
    }
    if (monitor?.taskId) {
      await stopMonitor($, state, monitor.taskId, key)
      if (stale()) return
    }
    const sessionId = state.sessionId
    const armed: Monitor = { armedAt: now }
    state.monitors.set(root, armed)
    // Awaited, or a reload between the arm and the write reads the old set and
    // arms a second monitor for the same repository.
    await recordMonitors($, state)
    if (state.leaving || state.epoch !== epoch || state.sessionId !== sessionId) return
    void $.tool.call({
      tool: 'Monitor',
      command: `bash ${state.worker} events --cwd ${root} --session ${sessionId}`,
      description: `Codex job events in ${root.split('/').at(-1) ?? root}`,
      timeout_ms: MONITOR_MS,
    }).then(async result => {
      const taskId = (result.result as { taskId?: string } | undefined)?.taskId
      if (!taskId) return
      if (state.leaving || state.epoch !== epoch || state.sessionId !== sessionId || state.monitors.get(root) !== armed) {
        return stopMonitor($, state, taskId, key)
      }
      armed.taskId = taskId
      recordOwned($, state, taskId)
      await recordMonitors($, state)
    }).catch((error: unknown) => {
      $.ui.log(`Codex tasks monitor ${root}: ${error instanceof Error ? error.message : String(error)}`, { to: 'debug' })
    })
  }
}

// The channel server is a child of this Claude Code process, as is every
// command the pane runs, so their shared parent names the server's files.
async function channelBase($: EngineInterface, state: State): Promise<string | null> {
  if (state.channel) return state.channel
  const ran = await $.process.run(['sh', '-c', 'echo $PPID'], { timeoutMs: 2000 }).catch(() => null)
  const pid = ran?.exitCode === 0 ? ran.stdout.trim() : ''
  if (!/^\d+$/.test(pid)) return null
  const tmp = ((await $.env.get('TMPDIR')) ?? '').replace(/\/+$/, '') || '/tmp'
  state.channel = `${tmp}/codex-channel/${pid}`
  return state.channel
}

// Claude Code 2.1.335 added `wait: false` on $.prompt.submit so a mod can push
// events into a running turn (entering after in-flight tool calls) as well as
// wake an idle session, removing the need for channels or Monitor fallbacks.
export function supportsMidTurnSubmit(version?: string): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version ?? '')
  if (!match) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  return major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= 335)))
}

// A confirmed channel receives broker events directly. When no channel is
// confirmed and the host supports $.prompt.submit({ wait: false }), the mod
// pushes directly from its poll loop without arming Monitor tools; older hosts
// keep the Monitor fallback. An expired heartbeat restores fallback.
async function routeEvents($: EngineInterface, state: State, live: Set<string>, now: number, fallbackRoots: Set<string>) {
  const base = await channelBase($, state)
  const confirmation = base && await $.fs.exists(`${base}.confirmed.json`) ? JSON.parse(await $.fs.read(`${base}.confirmed.json`)) as { sessionId?: string; until?: number } : null
  const confirmed = Boolean(confirmation && confirmation.sessionId === state.sessionId && (confirmation.until ?? 0) > now)
  const modPush = state.push && state.midTurnSubmit && !confirmed
  if (confirmed || modPush) {
    // Confirmed channels retain Monitor polling only for legacy/undeclared
    // producers; mod-native push covers every root directly.
    let retired = false
    for (const [root, monitor] of state.monitors) {
      // A listing that failed this poll (it can take seconds under load) says
      // nothing about the root; retiring its Monitor rearmed it the next poll.
      if (confirmed && fallbackRoots.has(root) || state.unreadable.has(root)) continue
      state.monitors.delete(root)
      retired = true
      if (monitor.taskId && !monitor.ended) stopMonitor($, state, monitor.taskId)
    }
    if (retired) await recordMonitors($, state)
  }
  state.channelOn = confirmed
  state.modPush = modPush
  state.channelHold = !confirmed && Boolean(base) && await probing($, base!, now)
  if (confirmed) await ensureMonitors($, state, fallbackRoots, now)
  else if (!modPush && !state.channelHold) await ensureMonitors($, state, live, now)
}

async function probing($: EngineInterface, base: string, now: number) {
  try {
    const until = (JSON.parse(await $.fs.read(`${base}.probing.json`)) as { until?: number }).until
    return typeof until === 'number' && now < until
  } catch {
    return false
  }
}

// /goal judges its condition at the end of every turn unless a background
// shell, Monitor or agent is still running; then it waits, and checks in only
// after half an hour. Codex jobs run outside Claude Code, so with the channel
// on and no Monitor armed nothing told it to wait: each turn ended, the goal
// was judged not met, and the next turn began at once to say "still waiting".
// While a job is live this shell stands in for the Monitor. It prints nothing
// and ends when the pane withdraws its session marker after the last job,
// including when the broker sent its ending before the pane reconciled it.
// The shell reads as what it is in the goal's check-in, which quotes it.
// It runs as a Monitor because Code Mode moves Bash into its REPL, where
// $.tool.call cannot reach it; past the cap, the next check arms a new one.
function holdFile(state: State) {
  return state.channel ? `${state.channel}.${state.sessionId}.goal-hold` : null
}

function holdCommand(sessionId: string, file: string) {
  const quoted = "'" + file.replace(/'/g, "'\\''") + "'"
  // Two calls can already be in flight when a reload loses their replies.
  // Only the sibling shell with the lowest PID waits; both follow the same stop marker.
  return `: Codex jobs running, /goal waits for them, the codex plugin stops this when they end; [ "$(pgrep -a -P "$PPID" -f 'the codex plugin stops this when they end.*: ${sessionId}' | awk '$1 ~ /^[0-9]+$/ { print $1 }' | sort -n | head -n 1)" = "$$" ] || exit 0; while [ "$(cat ${quoted} 2>/dev/null)" = true ]; do sleep 1; done; : ${sessionId}`
}

async function holding($: EngineInterface, state: State): Promise<boolean> {
  const epoch = state.epoch
  const found = await $.process.run(['pgrep', '-f', `the codex plugin stops this when they end.*: ${state.sessionId}`],
    { cwd: state.cwd, timeoutMs: 2000 }).catch(() => null)
  // A failed probe keeps the hold: dropping it would let the goal spin.
  return state.epoch !== epoch || state.leaving || !found || found.exitCode !== 1
}

function recordHold($: EngineInterface, state: State) {
  writeStore($, state, `${state.key}:hold`, state.hold)
}

async function releaseHold($: EngineInterface, state: State) {
  const hold = state.hold
  if (!hold || !await ownsPane($, state)) return
  state.hold = null
  recordHold($, state)
  const file = holdFile(state)
  // A reload may have lost the taskId while the Monitor was starting. Its shell can
  // still see this marker, even after the environment awaiting Bash is gone.
  if (file) await $.fs.write(file, 'false').catch(error => {
    $.ui.log(`Codex tasks goal hold: ${String(error)}`, { to: 'debug' })
  })
  if (hold.taskId) stopMonitor($, state, hold.taskId)
}

// The engine tells a plugin nothing of a goal, so the pane follows what it
// can see: `/goal <condition>` sets one, `/goal clear` (or its synonyms) drops
// it, and a resumed session takes the last of those from its transcript. A
// goal also ends unseen once met, and the turn it ends on looks like one whose
// check other background work put off: reading that as met dropped a goal
// still on, and the next job ran with no hold while the goal spun. A met goal
// kept only leaves a hold up while jobs run, as a Monitor was.
const GOAL_CLEAR = ['clear', 'stop', 'off', 'reset', 'none', 'cancel']

export function goalCommand(args: string, text = ''): boolean | undefined {
  if (/^Goal set\b/.test(text)) return true
  if (/^(?:Goal cleared|No goal set)\b/.test(text)) return false
  const condition = args.trim()
  if (!condition || text) return undefined
  return !GOAL_CLEAR.includes(condition.toLowerCase())
}

export function goalFromMessages(messages: { role: string; text: string }[]): boolean | undefined {
  for (const message of [...messages].reverse()) {
    if (message.role !== 'user' || !message.text.includes('<command-name>/goal</command-name>')) continue
    const set = goalCommand(/<command-args>([\s\S]*?)<\/command-args>/.exec(message.text)?.[1] ?? '')
    if (set !== undefined) return set
  }
  return undefined
}

async function setGoal($: EngineInterface, state: State, goal: boolean) {
  if (state.goal === goal) return
  state.goal = goal
  if (state.key) writeStore($, state, `${state.key}:goal`, goal)
  if (!goal) await releaseHold($, state)
  else $.clock.after(0, () => { void poll($, state) })
}

async function holdGoal($: EngineInterface, state: State, active: boolean, sure: boolean, now: number) {
  if (!await ownsPane($, state)) return
  const asyncPush = state.channelOn || state.modPush
  if (!asyncPush || !state.goal || !active) {
    // A listing that failed this poll may have hidden a live job.
    if (sure || !asyncPush || !state.goal) await releaseHold($, state)
    return
  }
  const hold = state.hold
  if (hold && now - hold.armedAt < SETTLE_MS) return
  if (hold) {
    if (now - (hold.checkedAt ?? 0) < CHECK_MS) return
    const present = await holding($, state)
    if (state.hold !== hold) return
    hold.checkedAt = now
    if (present) return
    if (hold.taskId) state.retiredMonitors.add(hold.taskId)
  }
  const epoch = state.epoch
  const sessionId = state.sessionId
  const file = holdFile(state)
  if (!file) return
  const armed: Hold = { armedAt: now }
  state.hold = armed
  await $.fs.write(file, 'true')
  // Publish the claim before the Monitor starts, including while its reply is pending.
  await $.store.set(`${state.key}:hold`, armed)
  if (state.leaving || state.epoch !== epoch || state.hold !== armed) return
  void $.tool.call({
    tool: 'Monitor',
    command: holdCommand(sessionId, file),
    description: 'Codex jobs running (keeps /goal waiting)',
    timeout_ms: MONITOR_MS,
  }).then(async result => {
    if (!await ownsPane($, state)) return
    const taskId = (result.result as { taskId?: string } | undefined)?.taskId
    if (!taskId) return
    if (state.leaving || state.epoch !== epoch || state.sessionId !== sessionId || state.hold !== armed) {
      return stopMonitor($, state, taskId, `${$.plugin.name}:tasks:${sessionId}`)
    }
    armed.taskId = taskId
    recordOwned($, state, taskId)
    recordHold($, state)
  }).catch((error: unknown) => {
    $.ui.log(`Codex tasks goal hold: ${error instanceof Error ? error.message : String(error)}`, { to: 'debug' })
  })
}

// A note the pane delivered is marked read, as the events stream marks the
// ones it prints; left unread, status kept counting it as undelivered.
async function acknowledge($: EngineInterface, state: State, lines: State['pending']) {
  const notes = new Map<string, { cwd: string; ids: string[] }>()
  for (const line of lines) {
    if (!line.notificationId) continue
    const entry = notes.get(line.jobId) ?? { cwd: line.cwd, ids: [] }
    entry.ids.push(line.notificationId)
    notes.set(line.jobId, entry)
  }
  for (const [jobId, { cwd, ids }] of notes) {
    await companion($, state, cwd, ['ack', jobId, '--ids', ids.join(',')]).catch(error => {
      $.ui.log(`Codex tasks ack ${jobId}: ${error instanceof Error ? error.message : String(error)}`, { to: 'debug' })
    })
  }
}

async function companion($: EngineInterface, state: State, cwd: string, args: string[]) {
  const result = await $.process.run(['node', state.script, 'observe', ...args, '--cwd', cwd], {
    cwd, env: { CODEX_COMPANION_SESSION_ID: state.sessionId }, timeoutMs: 5000,
  })
  // observe reports an error as JSON on stdout and leaves stderr empty, so a
  // message taken from stderr alone would name the command and nothing else.
  if (result.exitCode !== 0) {
    const reason = result.stderr.trim() || result.stdout.trim().split('\n')[0] || ''
    throw new Error(reason ? `observe ${args[0]}: ${clip(reason, 200)}` : `observe ${args[0]} failed`)
  }
  return result.stdout
}

function inputKey(state: State, recordId: string) {
  return `codex_input_${recordId}_${state.inputRevs.get(recordId) ?? 0}`
}

function isInputKey(element?: string) {
  return Boolean(element?.startsWith('codex_input_'))
}

function syncSeed(state: State, recordId: string | null) {
  if (recordId) state.seeds.set(recordId, state.drafts.get(recordId) ?? '')
}

function bumpInput(state: State, recordId: string, value: string) {
  const previous = inputKey(state, recordId)
  state.drafts.set(recordId, value)
  state.seeds.set(recordId, value)
  state.inputRevs.set(recordId, (state.inputRevs.get(recordId) ?? 0) + 1)
  if (state.ring === previous) state.ring = inputKey(state, recordId)
}

function viewCwd(state: State, view: LiveView): string {
  const recordId = view.recordId ?? view.jobId
  for (const [root, ids] of state.rootIds) {
    if (ids.has(recordId)) return root
  }
  const jobIds = new Set([view.activeRoundId, view.latestRoundId, view.jobId, ...(view.rounds ?? []).map(round => round.jobId)].filter(Boolean))
  for (const { job } of state.jobFiles.values()) {
    if (job.workspaceRoot && (job.recordId === recordId || jobIds.has(job.id))) return job.workspaceRoot
  }
  return state.cwd
}

function viewDataDir(state: State, view: LiveView): string | null {
  const recordId = view.recordId ?? view.jobId
  const path = state.paths.get(recordId)
  const fromView = path ? /^(.*)\/state\/[^/]+\/(?:thread-records|job-history)\/[^/]+\/live-view\.json$/.exec(path)?.[1] : null
  if (fromView) return fromView
  const jobId = view.activeRoundId ?? view.latestRoundId ?? view.jobId
  for (const [file, { job }] of state.jobFiles) {
    if (job.id === jobId || job.recordId === recordId) {
      return /^(.*)\/state\/[^/]+\/jobs\/[^/]+\.json$/.exec(file)?.[1] ?? null
    }
  }
  return null
}

function settleSentDraft(state: State, recordId: string, clearedOnSubmit: boolean, raw: string) {
  const current = state.drafts.get(recordId) ?? ''
  if (clearedOnSubmit) {
    if (!current) bumpInput(state, recordId, '')
    return
  }
  if (current === raw) bumpInput(state, recordId, '')
  else if (current.startsWith(raw)) bumpInput(state, recordId, current.slice(raw.length).replace(/^\n/, ''))
}

function restoreFailedDraft(state: State, recordId: string, clearedOnSubmit: boolean, raw: string) {
  const current = state.drafts.get(recordId) ?? ''
  const restored = clearedOnSubmit
    ? (current && current !== raw ? `${raw}\n${current}` : raw)
    : (!current || current === raw ? raw : current.startsWith(raw) ? current : `${raw}\n${current}`)
  bumpInput(state, recordId, restored)
}

async function sendPaneMessage($: EngineInterface, state: State, view: LiveView, delivery: Delivery, raw: string, clearedOnSubmit = false) {
  const recordId = view.recordId ?? view.jobId
  if (!state.script || state.replaced || state.leaving || state.sending.has(recordId) || !raw.trim()) return
  const epoch = state.epoch
  const jobId = view.activeRoundId ?? view.latestRoundId ?? view.jobId
  const cwd = viewCwd(state, view)
  const data = viewDataDir(state, view)
  if (clearedOnSubmit) state.drafts.set(recordId, '')
  state.sending.set(recordId, delivery)
  state.notices.delete(recordId)
  $.ui.invalidate('ui.render')
  let file = ''
  try {
    file = await scratch($, { tmp: state.tmp }, '.md', `${PANE_USER_PREFIX}\n${raw}`)
    const ran = await $.process.run(
      ['node', state.script, 'message', jobId, ...DELIVERY[delivery]!, '--prompt-file', file, '--cwd', cwd, '--json'],
      { cwd, timeoutMs: MESSAGE_TIMEOUT_MS, env: await companionEnv($, { companion: state.script, data }) },
    )
    if (state.replaced || state.leaving || state.epoch !== epoch) return
    if (ran.exitCode === 0) {
      settleSentDraft(state, recordId, clearedOnSubmit, raw)
      state.ticks = 0
      state.listedAt = 0
      $.clock.after(0, () => { void discoverRoots($, state).then(() => poll($, state)) })
    } else {
      const detail = ran.stderr.trim().split(/\r?\n/)[0] || ran.stdout.trim().split(/\r?\n/)[0] || `exited with code ${ran.exitCode}`
      const text = delivery === 'interrupt' ? `${detail} (turn may be cancelled; check status)` : detail
      restoreFailedDraft(state, recordId, clearedOnSubmit, raw)
      state.notices.set(recordId, { text, error: true })
    }
  } catch (error) {
    if (state.replaced || state.leaving || state.epoch !== epoch) return
    const detail = error instanceof Error ? error.message : String(error)
    const text = delivery === 'interrupt' ? `${detail} (turn may be cancelled; check status)` : detail
    restoreFailedDraft(state, recordId, clearedOnSubmit, raw)
    state.notices.set(recordId, { text, error: true })
  } finally {
    if (file) await discard($, file)
    if (state.epoch === epoch && !state.replaced && !state.leaving) {
      state.sending.delete(recordId)
      $.ui.invalidate('ui.render')
    }
  }
}

// Bound external calls so one slow root cannot hold every other root behind it.
async function each<T>(items: T[], visit: (item: T) => Promise<void>) {
  let at = 0
  await Promise.all(Array.from({ length: Math.min(4, items.length) }, async () => {
    while (at < items.length) await visit(items[at++]!)
  }))
}

function discoverRoots($: EngineInterface, state: State): Promise<void> {
  if (!state.discovering) {
    const pending = scanRoots($, state).catch(error => {
      $.ui.log(`Codex tasks discovery: ${String(error)}`, { to: 'debug' })
    }).finally(() => { if (state.discovering === pending) state.discovering = null })
    state.discovering = pending
  }
  return state.discovering
}

// Discover from job files independently of the companion poll and Bash output.
// Old session jobs stay cached, but only active/recent roots need another listing.
async function scanRoots($: EngineInterface, state: State) {
  const epoch = state.epoch
  const generation = state.generation
  const stale = () => state.leaving || epoch !== state.epoch || generation !== state.generation
  const now = await $.clock.now()
  const roots = new Set<string>([state.cwd])
  const data = `${state.home}/.claude/plugins/data`
  const stateRoots: string[] = []
  for (const plugin of await $.fs.list(data).catch(() => [])) {
    if (plugin.kind === 'dir') stateRoots.push(`${data}/${plugin.name}/state`)
  }
  stateRoots.push(`${(await $.env.get('TMPDIR')) ?? '/tmp'}/codex-companion`)
  const workspaces: string[] = []
  for (const root of stateRoots) {
    for (const workspace of await $.fs.list(root).catch(() => [])) {
      if (workspace.kind === 'dir') workspaces.push(`${root}/${workspace.name}`)
    }
  }
  const others = new Set<string>()
  const visit = async (directory: string) => {
    for (const file of await $.fs.list(`${directory}/jobs`).catch(() => [])) {
      if (stale()) return
      if (!file.name.endsWith('.json')) continue
      const path = `${directory}/jobs/${file.name}`
      try {
        const mtime = file.kind === 'file' && !file.isLink ? file.mtimeMs : (await $.fs.stat(path)).mtimeMs
        if (mtime < state.since) continue
        const cached = state.jobFiles.get(path)
        const job = cached?.mtime === mtime ? cached.job : JSON.parse(await $.fs.read(path)) as Job
        if (stale()) return
        const entry = { mtime, job, resuming: cached?.resuming ?? false }
        state.jobFiles.set(path, entry)
        if (cached && cached.job.status !== job.status) $.ui.invalidate('ui.render')
        if (!job.workspaceRoot) continue
        if (DONE.includes(job.status) && job.completedAt && Date.parse(job.completedAt) <= now - KEEP_MS) continue
        if (job.sessionId !== state.sessionId && !state.continued.has(job.sessionId ?? '')) {
          if (job.sessionId && !state.asked.has(job.sessionId)) others.add(job.sessionId)
          continue
        }
        roots.add(job.workspaceRoot)
        if (!job.id) continue
        const index = await $.fs.read(`${directory}/job-index/${job.id}.json`)
          .then(text => JSON.parse(text) as { schemaVersion: number; jobId: string; roundId: string; recordId: string }).catch(() => null)
        if (stale()) return
        const bound = index?.schemaVersion === 1 && index.jobId === job.id && index.roundId === job.id && typeof index.recordId === 'string'
        // A continuation can name its thread before the executor binds the round.
        const recordId = bound ? index.recordId : DONE.includes(job.status) ? null : job.recordId
        // Keep the running overlay until the view itself includes this round.
        entry.resuming = !!job.recordId && recordId === job.recordId && job.status === 'running'
        if (entry.resuming !== Boolean(cached?.resuming)) $.ui.invalidate('ui.render')
        const id = recordId ?? job.id
        const known = [...state.views].find(([, view]) => view.jobId === job.id || view.latestRoundId === job.id || view.activeRoundId === job.id)
        const viewPath = `${directory}/${recordId ? 'thread-records' : 'job-history'}/${id}/live-view.json`
        if (recordId || await $.fs.exists(viewPath)) {
          if (stale()) return
          if (id !== job.id) {
            state.views.delete(job.id)
            state.paths.delete(job.id)
            state.mtimes.delete(job.id)
            state.owners.delete(job.id)
            state.provisional.delete(job.id)
          }
          state.provisional.delete(id)
          if (state.paths.get(id) !== viewPath) state.mtimes.delete(id)
          state.paths.set(id, viewPath)
          state.owners.set(id, [state.sessionId])
        } else if (!known || state.provisional.has(job.id)) {
          if (stale()) return
          // Before identity binds there is no view file yet. Show the dispatch
          // immediately, then replace this row with its authoritative record.
          state.provisional.add(job.id)
          state.views.set(job.id, {
            schemaVersion: 1, jobId: job.id, label: job.label ?? job.title ?? job.id, status: job.status,
            executor: executorView(job),
            startedAt: job.startedAt ?? job.createdAt ?? new Date(now).toISOString(), endedAt: job.completedAt ?? null,
            threadId: null, turnId: null, prompt: briefText(job.request?.prompt), activeCommands: [], lastMessage: null,
            files: [], usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, complete: false },
            pendingQuestion: null, history: { continuity: 'legacy', committedSeq: '0' }, tail: [],
          })
          $.ui.invalidate('ui.render')
        }
      } catch { /* a half-written or foreign job file is retried next scan */ }
    }
  }
  await each(workspaces, visit)
  // Another session's jobs may have been dispatched before this one took over
  // its conversation; ask which of those sessions now continue here.
  if (others.size && !stale()) {
    for (const id of others) state.asked.add(id)
    const { sessions } = JSON.parse(await companion($, state, state.cwd, ['continued', '--sessions', [...others].join(',')])
      .catch(() => '{}')) as { sessions?: Record<string, string> }
    const found = Object.entries(sessions ?? {}).filter(([id, latest]) => latest === state.sessionId && !state.continued.has(id))
    if (found.length && !stale()) {
      for (const [id] of found) state.continued.add(id)
      await each(workspaces, visit)
    }
  }
  if (!stale()) {
    state.roots = roots
    await refreshViews($, state, true)
  }
}

// Both history layouts live beside jobs/. Read the active/latest round,
// not the record id: a resumed thread keeps its first round's record id.
function jobFileOf(path: string, view: LiveView) {
  const directory = /^(.*)\/(?:thread-records|job-history)\/[^/]+\/live-view\.json$/.exec(path)?.[1]
  return directory ? `${directory}/jobs/${view.activeRoundId ?? view.latestRoundId ?? view.jobId}.json` : null
}

// The live view is a file the companion rewrites. Once its path is known, a
// stat per tick keeps the pane current without starting a process.
async function refreshViews($: EngineInterface, state: State, reconcile = false) {
  let changed = false
  const generation = state.generation
  for (const [id, path] of state.paths) {
    let jobFile: string | null = null
    try {
      const stat = await $.fs.stat(path)
      if (generation !== state.generation) return
      const cached = state.views.get(id)
      if (stat.mtimeMs === state.mtimes.get(id) && !(reconcile && cached && !DONE.includes(cached.status))) continue
      let view = cached
      let read = false
      try {
        view = JSON.parse(await $.fs.read(path)) as LiveView
        read = true
      } catch (error) {
        // A large/temporarily unreadable view can still be ended by its job.
        if (!cached || !(await $.fs.exists(path))) throw error
      }
      if (generation !== state.generation) return
      if (!view || view.schemaVersion !== 1 || (view.recordId ?? view.jobId) !== id) continue
      const file = jobFileOf(path, view)
      jobFile = file
      if (file) {
        const job = await $.fs.read(file).then(text => JSON.parse(text) as { status: string; completedAt?: string }).catch(async error => {
          // Job results can exceed the host's 4 MiB read cap. Keep a readable
          // live view even then; deletion still removes the row below.
          if (!(await $.fs.exists(file))) throw error
          return null
        })
        if (generation !== state.generation) return
        if (job && DONE.includes(job.status)) {
          view = { ...view, status: job.status as LiveView['status'], activeRoundId: null,
            endedAt: job.completedAt ?? view.endedAt ?? new Date(await $.clock.now()).toISOString() }
        } else if (job && view.history.continuity === 'legacy') {
          view = { ...view, status: job.status as LiveView['status'], endedAt: null }
        }
      }
      if (generation !== state.generation) return
      const owners = state.owners.get(id) ?? (view.rounds ?? []).map(round => round.sessionId).filter((sessionId): sessionId is string => Boolean(sessionId))
      const foreign = owners.length > 0 && !owners.includes(state.sessionId)
      if (state.paths.get(id) !== path) continue
      if (read) state.mtimes.set(id, stat.mtimeMs)
      // A running view is read again every tick for its job's status. Redrawing
      // one that came back the same rebuilds the pane several times a second,
      // which on Desktop jitters the body and flickers a focused field.
      const latest = { ...view, foreign }
      if (cached && JSON.stringify(cached) === JSON.stringify(latest)) continue
      state.views.set(id, latest)
      changed = true
    } catch {
      // The hooks worker transports error messages without Node's error.code.
      // Confirm deletion through fs.exists; unreadable files still keep the row.
      const exists = await $.fs.exists(path) && (!jobFile || await $.fs.exists(jobFile))
      if (generation !== state.generation) return
      if (exists) continue
      if (!state.views.has(id) && !state.paths.has(id)) continue
      state.views.delete(id)
      state.paths.delete(id)
      state.mtimes.delete(id)
      state.owners.delete(id)
      changed = true
    }
  }
  if (changed) $.ui.invalidate('ui.render')
}

function resetRows(state: State) {
  state.generation += 1
  state.roots = new Set([state.cwd])
  state.jobFiles.clear()
  state.provisional.clear()
  state.paths.clear()
  state.mtimes.clear()
  state.views.clear()
  state.owners.clear()
  state.rootIds.clear()
  state.continued.clear()
  state.asked.clear()
  state.forgotten.clear()
  state.unreadable.clear()
  state.liveRoots.clear()
  state.selected = null
  state.expanded.clear()
  state.clock = ''
  state.ticks = 0
  state.listedAt = 0
  state.paneFocused = false
  state.drafts.clear()
  state.seeds.clear()
  state.inputRevs.clear()
  state.inputRows.clear()
  state.sending.clear()
  state.notices.clear()
}

async function bindSession($: EngineInterface, state: State, sessionId: string) {
  if (state.replaced) return
  const epoch = ++state.epoch
  if (state.sessionId && sessionId !== state.sessionId) {
    stopMonitors($, state)
    await releaseHold($, state)
    state.opened = state.shown = false
  }
  state.leaving = true
  state.pushing = null
  state.sessionId = sessionId
  state.dismissed = false
  state.requestMtime = 0
  const key = state.key = `${$.plugin.name}:tasks:${sessionId}`
  resetRows(state)
  state.pending = []
  const ledger = (await readStore($, key) as Ledger | undefined) ?? {}
  const dismissed = await readStore($, `${key}:dismissed`) === true
  const forgotten = (await readStore($, `${key}:forgotten`) ?? []) as string[]
  const now = await $.clock.now()
  const since = (await $.session.usage()).startedAt
  const retired = (await readStore($, `${key}:retiredMonitors`) ?? []) as string[]
  const armed = await readStore($, `${key}:monitors`)
  const owned = (await readStore($, `${key}:ownedMonitors`) ?? []) as string[]
  const summaries = (await readStore($, `${key}:activitySummaries`) ?? {}) as Record<string, ActivityEntry>
  const hold = (await readStore($, `${key}:hold`) ?? null) as Hold | null
  let goal = await readStore($, `${key}:goal`) as boolean | undefined
  if (goal === undefined) goal = goalFromMessages(await Promise.resolve().then(() => $.session.messages()).catch(() => [])) ?? false
  // Reads from an ended session must not install their cache in its successor.
  if (epoch !== state.epoch) return
  await $.store.set(`${key}:instance`, state.instance)
  state.leaving = false
  state.ledger = ledger
  state.saved = JSON.stringify(ledger)
  state.activities = activityState(summaries)
  state.activitySaved = JSON.stringify(summaries)
  if (!state.opened && !state.dismissed) state.dismissed = dismissed
  for (const id of forgotten) state.forgotten.add(id)
  state.now = now
  state.since = since
  for (const id of retired) state.retiredMonitors.add(id)
  writeStore($, state, `${key}:retiredMonitors`, [...state.retiredMonitors])
  state.monitors.clear()
  for (const [root, saved] of Object.entries((armed ?? {}) as Record<string, number | Monitor>)) {
    const monitor = typeof saved === 'number' ? { armedAt: saved } : saved
    if (now - monitor.armedAt < MONITOR_MS) state.monitors.set(root, monitor)
    if (monitor.taskId) state.ownedMonitors.add(monitor.taskId)
  }
  for (const id of owned) state.ownedMonitors.add(id)
  // Probe once even when the record is absent: the old instance's queued store
  // write or Bash reply may have been cancelled by the reload.
  state.hold = hold && typeof hold.armedAt === 'number' ? hold : { armedAt: 0 }
  state.goal = goal === true
  $.ui.invalidate('ui.render')
}

function poll($: EngineInterface, state: State): Promise<void> {
  if (!state.script) return Promise.resolve()
  if (!state.polling) {
    const pending = pollOnce($, state).finally(() => { if (state.polling === pending) state.polling = null })
    state.polling = pending
  }
  return state.polling
}

// Every session's ledger lives in one store file, and a dozen sessions each
// rewriting it every two seconds kept the host's lock busy enough that writes
// failed with "Lock file is already being held". Most rounds change nothing, so
// only a changed ledger is written; a failed write leaves it unsaved and the
// next round tries again, since the ledger in memory is still right.
async function saveLedger($: EngineInterface, state: State) {
  const text = JSON.stringify(state.ledger)
  if (text === state.saved) return
  const key = state.key
  try {
    await $.store.set(key, state.ledger)
    if (state.key === key) state.saved = text
  } catch (error) {
    $.ui.log(`Codex tasks: ledger not saved, retrying next round: ${error instanceof Error ? error.message : String(error)}`, { to: 'debug' })
  }
}

async function pollOnce($: EngineInterface, state: State) {
  try {
    if (state.replaced) return
    let generation = state.generation
    const sessionId = await $.session.id()
    if (generation !== state.generation) return
    if (state.leaving && sessionId === state.sessionId) return
    if (sessionId !== state.sessionId) {
      state.cwd = await $.session.cwd()
      await bindSession($, state, sessionId)
      generation = state.generation
    }
    if (!await ownsPane($, state)) return
    const epoch = state.epoch
    const stale = () => state.leaving || state.epoch !== epoch || state.sessionId !== sessionId || generation !== state.generation
    if (state.tools.pending) {
      state.tools.pending = false
      state.ticks = 0
      state.listedAt = 0
    }
    if (state.ticks % RESCAN_TICKS === 0) await discoverRoots($, state)
    if (stale()) return
    state.ticks += 1
    const now = await $.clock.now()
    if (stale()) return
    state.now = now
    const busy = state.roots.size > 1 || state.liveRoots.size > 0 || state.pending.length > 0
      || state.hold !== null || visibleThreads(state).length > 0
    if (!busy && now - state.listedAt < IDLE_LIST_MS) return
    state.listedAt = now
    const found: { thread: Thread; cwd: string }[] = []
    const returnedByRoot = new Map<string, Set<string>>()
    await each([...state.roots], async root => {
      if ((state.unreadable.get(root) ?? 0) >= BACKOFF_FAILURES && state.ticks % RESCAN_TICKS !== 0) return
      // A worktree removed once its jobs ran is gone for good, and spawning the
      // companion there fails as "spawn node ENOENT", which names node instead
      // of the directory. The rescan brings it back from the job files; this
      // drops it again before anything is spawned.
      const exists = await $.fs.stat(root).then(() => true, () => false)
      if (stale()) return
      if (!exists) {
        state.roots.delete(root)
        return
      }
      try {
        const listed = JSON.parse(await companion($, state, root,
          ['threads', '--json', '--finished-after', String(now - KEEP_MS)])) as { threads: Thread[] }
        if (stale()) return
        state.unreadable.delete(root)
        const threads = listed.threads.filter(thread => thread.sessionIds.includes(state.sessionId))
        returnedByRoot.set(root, new Set(threads.map(thread => thread.id)))
        for (const thread of threads) found.push({ thread, cwd: root })
      } catch (error) {
        if (stale()) return
        // Back off after repeated failures, but keep retrying: a companion can
        // recover without the person having to refresh or reload the pane.
        const failures = (state.unreadable.get(root) ?? 0) + 1
        state.unreadable.set(root, failures)
        if (failures === BACKOFF_FAILURES) {
          $.ui.log(`Codex tasks ${root}: ${error instanceof Error ? error.message : String(error)}`, { to: 'debug' })
        }
      }
    })
    if (stale()) return
    if (!await ownsPane($, state)) return
    // Load replacements off-screen. A slow or failed read must not empty the
    // current pane between removing old rows and reading their replacements.
    const beforeViews = new Map(state.views)
    const beforePaths = new Map(state.paths)
    const rows: State = { ...state, views: new Map(beforeViews), paths: new Map(beforePaths),
      mtimes: new Map(state.mtimes), owners: new Map(state.owners), provisional: new Set(state.provisional) }
    for (const { thread } of found) {
      if (thread.id !== thread.jobId && rows.provisional.delete(thread.jobId)) rows.views.delete(thread.jobId)
      rows.provisional.delete(thread.id)
      if (rows.paths.get(thread.id) !== thread.viewPath) rows.mtimes.delete(thread.id)
      rows.paths.set(thread.id, thread.viewPath)
      rows.owners.set(thread.id, thread.sessionIds)
    }
    await refreshViews($, rows, true)
    if (stale()) return
    for (const [root, ids] of returnedByRoot) {
      if ([...ids].every(id => rows.views.has(id))) continue
      returnedByRoot.delete(root)
      for (const id of state.rootIds.get(root) ?? []) {
        const view = state.views.get(id)
        const path = state.paths.get(id)
        if (view) rows.views.set(id, view)
        if (path) rows.paths.set(id, path)
      }
    }
    // Independent discovery can add or bind a job while these reads await.
    for (const [id, view] of state.views) {
      if (beforeViews.has(id) && beforePaths.get(id) === state.paths.get(id)) continue
      rows.views.set(id, view)
      const path = state.paths.get(id)
      if (path) rows.paths.set(id, path)
      rows.mtimes.delete(id)
      rows.owners.set(id, state.owners.get(id) ?? [])
      if (state.provisional.has(id)) rows.provisional.add(id)
    }
    for (const id of beforeViews.keys()) {
      if (state.views.has(id) || rows.paths.get(id) !== beforePaths.get(id)) continue
      rows.views.delete(id)
      rows.paths.delete(id)
      rows.mtimes.delete(id)
      rows.owners.delete(id)
    }
    const returned = new Set(found.map(({ thread }) => thread.id))
    let dropped = false
    for (const [root, ids] of returnedByRoot) {
      const previous = state.rootIds.get(root) ?? new Set<string>()
      state.rootIds.set(root, ids)
      for (const id of previous) {
        if (ids.has(id) || returned.has(id) || [...state.rootIds].some(([other, owned]) => other !== root && owned.has(id))) continue
        const existed = rows.paths.has(id) || rows.owners.has(id) || rows.mtimes.has(id) || rows.views.has(id)
        rows.paths.delete(id)
        rows.owners.delete(id)
        rows.mtimes.delete(id)
        rows.views.delete(id)
        dropped ||= existed
      }
    }
    const changed = dropped || state.views.size !== rows.views.size
      || [...rows.views].some(([id, view]) => state.views.get(id) !== view)
    if (dropped) generation = ++state.generation
    Object.assign(state, { views: rows.views, paths: rows.paths, mtimes: rows.mtimes,
      owners: rows.owners, provisional: rows.provisional })
    if (changed) $.ui.invalidate('ui.render')
    const ledger: Ledger = { ...state.ledger }
    const lines: { jobId: string; cwd: string; text: string; type: string; notificationId?: string; delivery?: any; fallback?: boolean }[] = []
    if (stale()) return
    // Only a live job needs a Monitor: a finished one's ending is the pane's to
    // push, and a Monitor armed for old rows reported endings long since read.
    state.liveRoots = new Set(found.filter(({ thread }) => thread.live === true).map(entry => entry.cwd))
    const fallbackRoots = new Set(found.filter(({ thread }) => thread.live === true
      && thread.directorPush !== true).map(entry => entry.cwd))
    await routeEvents($, state, state.liveRoots, now, fallbackRoots)
    if (stale()) return
    let dispatched = false
    await each(found, async ({ thread, cwd }) => {
      const job = { id: thread.jobId, label: thread.label, status: thread.status }
      const direct = state.channelOn && thread.directorPush === true
      let view = state.views.get(thread.id)
      // A continuation can be listed before its predecessor's view advances.
      if (view && (view.activeRoundId ?? view.latestRoundId ?? view.jobId) !== job.id) view = undefined
      // Status is independent of replay: a large result/view or a backed-off
      // history read must not keep a row running after the listing ended it.
      if (view && DONE.includes(job.status) && !isOver(view)) {
        view = { ...view, status: job.status as LiveView['status'], activeRoundId: null,
          endedAt: thread.endedAt ?? new Date(now).toISOString() }
        state.views.set(thread.id, view)
        $.ui.invalidate('ui.render')
      }
      // A job dispatched seconds ago is listed before its event history is
      // written, so one failure means "not yet", not "never". Keep trying, and
      // back off only once it has failed a few polls in a row.
      if ((state.unreadable.get(job.id) ?? 0) >= BACKOFF_FAILURES && state.ticks % RESCAN_TICKS !== 0) return
      try {
        // A job already over the first time it is seen ended before this pane
        // existed, or before a reload rebuilt it: there is nothing to wake the
        // director for, so its terminal state is recorded without a line.
        const first = !state.ledger[job.id]
        // Keep the ownership marker defensive even though the root listing
        // above rejects every thread that this session did not dispatch.
        const foreign = thread.sessionIds.length > 0 && !thread.sessionIds.includes(state.sessionId)
        dispatched ||= first && !foreign && thread.live === true
        ledger[job.id] = { ...ledger[job.id] }
        const receipt = ledger[job.id]!
        if (view && Boolean(view.foreign) !== foreign) state.views.set(thread.id, { ...view, foreign })
        // A legacy job predates the event store, and one that died before its
        // first event never opened one: no history is the answer, not a failure
        // worth retrying. Replaying it until the give-up count spends five
        // processes a poll and then reports a permanent fact as an error line.
        if (thread.historyAvailable !== false && !direct) {
          // Read during a director turn as well. A turn can run for half an
          // hour, and a pane that stops reading for it shows a task frozen at
          // whatever it was doing when the turn began, then jumps.
          const args = ['replay', job.id, '--limit', '8']
          if (receipt.cursor) args.push('--after', receipt.cursor)
          const rows = (await companion($, state, cwd, args)).trim().split('\n')
            .flatMap(row => { try { return [JSON.parse(row) as { type: string; seq?: string; text?: string; nextCursor?: string; committedSeq?: string; delivery?: any; payload?: { notificationId?: string; requestId?: string | number } }] } catch { return [] } })
          if (stale()) return
          const events = rows.filter(row => row.seq)
          // A reload whose ledger lost this job rebuilds its cursor from the
          // round's first event, and an old job.failed in that replay read as a
          // new ending. What was committed when the rebuild began is history.
          if (!receipt.cursor && receipt.floor === undefined) {
            const committed = rows.find(row => row.type === 'end')?.committedSeq
            if (committed !== undefined) receipt.floor = committed
          }
          const historical = (seq: string) => receipt.floor !== undefined && BigInt(seq) <= BigInt(receipt.floor)
          // A job that is over has nothing left to wake the director for: its
          // ending is reported by the reconciliation below and the rest is read
          // with `result`. Its events are still consumed so the cursor moves
          // past them -- which is the whole point, since a cursor catching up
          // on a job that finished hours ago would otherwise replay every note
          // and question it ever wrote as though they had just arrived.
          const announce = !DONE.includes(job.status) && !foreign
          // A question answered or withdrawn within the same read is not news.
          const settled = new Set(events.filter(row => row.type === 'question.resolved' || row.type === 'question.closed')
            .map(row => String(row.payload?.requestId)))
          for (const event of events.filter(row => ACTIONABLE.includes(row.type))) {
            // Left unclaimed: the reconciliation below still settles the ending.
            if (event.type.startsWith('job.') && historical(event.seq!)) continue
            // History a rebuilt cursor replays: that question may have been
            // answered long ago.
            if (event.type === 'question.opened') {
              const pending = String(view?.pendingQuestion?.requestId) === String(event.payload?.requestId)
              if (historical(event.seq!) && !pending || settled.has(String(event.payload?.requestId))) continue
            }
            const line = pushLine(job.label ?? job.id, event, view)
            // An ending the reconciliation already reported, from the view, in
            // an earlier poll whose replay did not have the event yet: the
            // event arriving later is the same ending, not a second one.
            const reported = event.type.startsWith('job.') && receipt.terminal === event.type.slice(4)
            // An ending read in the same poll that first lists the job as over
            // is still news if this pane saw the job before: claiming it here
            // without a line left the reconciliation below nothing to report.
            const ending = event.type.startsWith('job.') && !first && !foreign
            const notificationId = event.type === 'director.notified' ? event.payload?.notificationId || undefined : undefined
            if ((announce || ending) && line && !reported) lines.push({ jobId: job.id, cwd, text: line, type: event.type, notificationId, delivery: event.delivery, fallback: thread.directorPush !== true })
            // Claimed here as well, or the reconciliation below reports the same
            // ending a second time once this cursor has moved past it.
            if (event.type.startsWith('job.')) receipt.terminal = event.type.slice(4)
          }
          if (events.length) receipt.cursor = rows.at(-1)?.nextCursor ?? receipt.cursor
        }
        // A job that ends while the director is mid-turn still has to be
        // reported once, so the terminal state is reconciled on its own.
        const status = DONE.includes(view?.status ?? '') ? view!.status : DONE.includes(job.status) ? job.status : ''
        // Cleared only once a round has read the job: clearing it on the way in
        // reset the count every poll, so the failure was never the fifth and the
        // "said once" line was said every two seconds for as long as it failed.
        state.unreadable.delete(job.id)
        if (status && receipt.terminal !== status) {
          if (ACTIONABLE.includes(`job.${status}`) && !direct && !first && !foreign && !lines.some(line => line.jobId === job.id && line.text.includes(`job.${status}`))) {
            const directory = /^(.*)\/(?:thread-records|job-history)\/[^/]+\/live-view\.json$/.exec(state.paths.get(thread.id) ?? '')?.[1]
            const stored = directory ? await $.fs.read(`${directory}/jobs/${job.id}.json`).then(JSON.parse).catch(() => null) : null
            lines.push({ jobId: job.id, cwd, text: `${job.label ?? job.id} · job.${status}: ${clip(view?.lastMessage?.text ?? '', 300)}`, type: `job.${status}`, fallback: thread.directorPush !== true, delivery: directory ? { job: stored ?? { id: job.id, sessionId: state.sessionId }, type: `job.${status}`, stateDir: directory } : null })
          }
          receipt.terminal = status
        }
      } catch (error) {
        if (stale()) return
        const failures = (state.unreadable.get(job.id) ?? 0) + 1
        state.unreadable.set(job.id, failures)
        // Logged when the round backs off, not when it first fails: a job is listed
        // before its first event is written, so an early failure means "not yet"
        // and saying so is noise about something that fixes itself seconds later.
        if (failures === BACKOFF_FAILURES) $.ui.log(`Codex tasks ${job.id}: ${error instanceof Error ? error.message : String(error)}`, { to: 'debug' })
      }
    })
    await refreshViews($, state)
    if (stale()) return
    const ended = new Set(lines.filter(line => line.type.startsWith('job.')).map(line => line.jobId))
    // Live as the fallback Monitors count it: a stale "running" index whose job
    // file is gone held /goal open for good.
    const active = found.some(({ thread }) => {
      if (thread.live !== true) return false
      const view = state.views.get(thread.id)
      // A queued round can still display its predecessor's completed view.
      const sameRound = thread.status !== 'queued' && view && (view.activeRoundId ?? view.latestRoundId ?? view.jobId) === thread.jobId
      return !DONE.includes(thread.status) && !ended.has(thread.jobId) && !(sameRound && isOver(view))
    })
    const sure = [...state.roots].every(root => !state.unreadable.has(root))
    await holdGoal($, state, active, sure, now)
    if (stale()) return
    // Opening an open pane only retitles it, so a task dispatched while another
    // plugin's pane was in front changed nothing on screen. Opened anew, the
    // pane comes forward without taking the keyboard.
    if (dispatched && state.opened && await isBehind($)) {
      await $.ui.close({ id: PANE })
      state.opened = false
    }
    // What the pane would draw, not every view the scan loaded: a repository
    // keeps its finished jobs for weeks, so a fresh session found four threads
    // from a fortnight ago, opened the pane for them, and drew "nothing
    // dispatched yet" -- the list the body works from had dropped them all.
    if (state.hasSurface && visibleThreads(state).length && !state.opened && !state.dismissed) {
      state.opened = true
      const opened = await $.ui.open({ id: PANE, title: 'Codex tasks', closeOnEscape: true, rows: 24, backgroundColor: 'transparent' })
        .catch(error => {
          state.opened = false
          $.ui.log(`Codex tasks pane: ${error instanceof Error ? error.message : String(error)}`, { to: 'debug' })
        })
      if (stale()) return
      if (opened) {
        if (opened.isPlaced === true) state.shown = true
        else $.ui.log(`Codex tasks pane: ${opened.reason}`, { to: 'debug' })
      }
    }
    const liveThreads = new Set(found.filter(({ thread }) => thread.live === true).map(({ thread }) => thread.id))
    updateActivities($, state, visibleThreads(state), now, liveThreads)
    if (!lines.length && !state.pending.length) {
      // Written even with nothing to say: this round still moved cursors and
      // claimed endings, and losing them makes the next round report twice.
      state.ledger = ledger
      await saveLedger($, state)
      if (state.push && state.modPush && !state.channelHold) void flushPush($, state, epoch)
      return
    }
    for (const line of lines) {
      $.ui.toast(clip(line.text, 140), { timeoutMs: 6000 })
      if (['question.opened', 'job.completed', 'job.failed'].includes(line.type)) {
        void $.ui.notify(clip(line.text, 300), { title: 'Codex tasks' }).catch(error => {
          $.ui.log(`Codex tasks notification: ${String(error)}`, { to: 'debug' })
        })
      }
    }
    // A job whose follow row is on screen is reported by its own agent; pushing
    // it again would wake the director twice for one event.
    const mine = [...state.pending, ...lines.filter(line => {
      const monitor = state.monitors.get(line.cwd)
      return !state.followed.has(line.jobId) && (!monitor || monitor.ended || now - monitor.armedAt >= MONITOR_MS)
    })]
    // Held, not cleared: a round that cannot push (a turn is running) used to
    // empty the carry and drop with it every line an earlier refusal had kept.
    // Under modPush, keep every queued item recoverable until accepted or settled.
    const pending = state.channelOn ? mine.filter(line => line.fallback) : mine
    state.pending = state.modPush ? pending : pending.slice(-12)
    state.ledger = ledger
    await saveLedger($, state)
    if (state.push && (!state.busy || state.modPush)) void flushPush($, state, epoch)
  } catch (error) {
    $.ui.log(`Codex tasks: ${error instanceof Error ? error.message : String(error)}`, { to: 'debug' })
  }
}

async function openTasksFromButton($: EngineInterface, state: State) {
  state.opened = true
  state.dismissed = false
  if (state.key) writeStore($, state, `${state.key}:dismissed`, false)
  const opened = await $.ui.open({ id: PANE, title: 'Codex tasks', focus: true, closeOnEscape: true, rows: 24, backgroundColor: 'transparent' })
  state.shown = opened.isPlaced === true
  if (opened.isPlaced === false) $.ui.toast(`Codex tasks · could not show pane: ${opened.reason}`)
}

// `state.shown` says the pane was drawn, not that its tab is the one in front.
async function isBehind($: EngineInterface): Promise<boolean> {
  return (await $.ui.panes()).some(pane => pane.id === PANE && pane.isPlaced && !pane.isShown)
}

function knownStateDirs(state: State): string[] {
  const dirs = new Set<string>()
  for (const file of state.jobFiles.keys()) {
    const idx = file.lastIndexOf('/jobs/')
    if (idx > 0) dirs.add(file.slice(0, idx))
  }
  return [...dirs]
}

async function flushPush($: EngineInterface, state: State, epoch: number): Promise<void> {
  if (state.pushing || !state.push) return state.pushing ?? undefined
  const stale = () => state.leaving || state.epoch !== epoch
  const run = (async () => {
    try {
      if (stale()) return
      // Under modPush, also drain the durable session outbox so events not
      // surfaced by history replay (ACP permission.requested approvals, or
      // completions left unaccepted when a channel expired) are never missed.
      if (state.modPush && !state.channelHold && state.sessionId) {
        const drained = await directorIngress($, 'pending', { sessionId: state.sessionId, stateDirs: knownStateDirs(state) })
          .catch(() => ({ events: [] })) as { events?: (DirectorEvent & { type?: string })[] }
        if (stale()) return
        const queuedIds = new Set(state.pending.map(item => item.delivery?.eventId).filter(Boolean))
        for (const event of drained.events ?? []) {
          if (!event?.eventId || state.followed.has(event.jobId) || queuedIds.has(event.eventId)) continue
          queuedIds.add(event.eventId)
          state.pending.push({ jobId: event.jobId, cwd: event.cwd ?? state.cwd, text: event.text, type: event.type, delivery: event })
        }
      }
      if (stale() || !state.pending.length) return
      if (state.busy && !state.modPush) return
      // A live channel probe only holds events a confirming channel can carry;
      // legacy/fallback items do not need to wait for .probing.json to expire.
      const eligible = state.channelHold ? state.pending.filter(line => line.fallback) : state.pending
      if (!eligible.length) return
      const batch = eligible.slice(0, 6)
      const batchSet = new Set(batch)
      const submit = async (selected: typeof batch) => {
        const text = selected.map(line => line.text).join('\n')
        try {
          return !(await $.prompt.submit(state.modPush ? { text, wait: false } : { text })).drop
        } catch (error) {
          $.ui.log(`Codex tasks push: ${error instanceof Error ? error.message : String(error)}`, { to: 'debug' })
          return false
        }
      }
      const described = batch.filter(line => line.delivery)
      let sent = false
      let settled = false
      if (described.length) {
        const { items } = await directorIngress($, 'reserve', { items: described.map(line => line.delivery), route: 'pane' }) as
          { items: { event: DirectorEvent; reserved: boolean; pending: boolean }[] }
        // The pane descriptor and outbox entry can reserve the same event.
        const reservedEvents = [...new Map(items.filter(item => item?.reserved)
          .map(({ event }) => [event.eventId, event])).values()]
        if (stale()) {
          if (reservedEvents.length) await directorIngress($, 'release', { events: reservedEvents, route: 'pane' }).catch(() => {})
          return
        }
        const reserved = new Set(described.filter((_, i) => items[i]?.reserved))
        settled = items.every(item => !item.pending)
        if (reserved.size) {
          const inFlight = state.director?.inFlight
          for (const event of reservedEvents) inFlight?.add(event.eventId)
          let events: DirectorEvent[] = reservedEvents
          try {
            // Own submits bypass this plugin's prompt hooks; the returned drop
            // is the host's ingress decision for this submit.
            events = await forwardDirectorEvents($, reservedEvents)
            if (stale()) {
              if (events.length) await directorIngress($, 'release', { events, route: 'pane' }).catch(() => {})
              return
            }
            const remaining = new Map(events.map(event => [event.eventId, event]))
            const selected = batch.flatMap(line => {
              if (!line.delivery) return [line]
              if (!reserved.has(line)) return []
              const event = remaining.get(items[described.indexOf(line)]!.event.eventId)
              // Reconciliation and the modPush outbox can resolve to the same event.
              // Consume its text once while keeping both lines in the batch for cleanup.
              if (event && state.modPush) remaining.delete(event.eventId)
              // Submit the full event text, not the clipped pane display summary.
              return event ? [{ ...line, text: event.text || line.text }] : []
            })
            sent = !selected.length || await submit(selected)
            await directorIngress($, sent ? 'accept' : 'release', { events, route: 'pane' }).catch(() => {})
          } finally {
            for (const event of reservedEvents) inFlight?.delete(event.eventId)
          }
        }
      } else {
        if (stale()) return
        sent = await submit(batch)
      }
      if (stale()) return
      if (sent || settled) {
        state.pending = state.pending.filter(item => !batchSet.has(item))
        await acknowledge($, state, batch)
        if (state.pending.some(item => !state.channelHold || item.fallback) && (!state.busy || state.modPush)) {
          $.clock.after(0, () => { void flushPush($, state, epoch) })
        }
      }
    } catch (error) {
      $.ui.log(`Codex tasks push: ${error instanceof Error ? error.message : String(error)}`, { to: 'debug' })
    }
  })().finally(() => {
    if (state.pushing === run) state.pushing = null
  })
  state.pushing = run
  return run
}

// What /codex:tasks and `dispatch.sh pane` share: rebuild the rows from disk,
// find a row, hide one.
async function refreshRows($: EngineInterface, state: State) {
  if (state.leaving) return
  // Invalidate the old readers, but keep their displayed rows until replacements
  // are ready. Its eventual completion cannot release the new poll's slot.
  state.generation += 1
  state.polling = null
  state.discovering = null
  state.jobFiles.clear()
  state.mtimes.clear()
  state.unreadable.clear()
  state.forgotten.clear()
  state.ticks = 0
  state.listedAt = 0
  writeStore($, state, `${state.key}:forgotten`, [])
  await poll($, state)
}

function findRow(threads: LiveView[], wanted: string) {
  const index = Number(wanted)
  if (Number.isInteger(index) && index >= 1 && index <= threads.length) return threads[index - 1]
  return threads.find(view => [view.recordId, view.jobId, view.latestRoundId, view.activeRoundId].includes(wanted))
    ?? threads.find(view => view.label.toLowerCase().includes(wanted.toLowerCase()))
}

async function forgetRow($: EngineInterface, state: State, view: LiveView) {
  const id = view.recordId ?? view.jobId
  state.forgotten.add(id)
  writeStore($, state, `${state.key}:forgotten`, [...state.forgotten])
  if (state.selected === id) {
    syncSeed(state, id)
    state.selected = null
  }
  state.toEnd = true
  $.ui.invalidate('ui.render')
}

// `dispatch.sh pane` runs in a shell, outside this process, so it asks through
// two files (scripts/lib/pane-channel.mjs): it writes a request, and the pane
// answers after its next poll with the rows it is showing.
function channel(state: State, name: 'request' | 'reply') {
  return `${state.home}/.claude/plugins/data/codex-tasks-pane/${state.sessionId}.${name}.json`
}

async function answer($: EngineInterface, state: State) {
  if (state.answering) return
  state.answering = true
  const epoch = state.epoch
  const requestPath = channel(state, 'request')
  const replyPath = channel(state, 'reply')
  try {
    const stat = await $.fs.stat(requestPath).catch(() => null)
    if (epoch !== state.epoch || state.leaving) return
    if (!stat || stat.mtimeMs === state.requestMtime) return
    const request = JSON.parse(await $.fs.read(requestPath)) as { id?: unknown; action?: unknown; target?: unknown }
    if (typeof request.id !== 'string') return
    // A reload starts an instance that has not seen this request yet; the reply
    // on disk says whether the one before it already answered.
    const replied = await $.fs.read(replyPath).then(text => (JSON.parse(text) as { id?: unknown }).id).catch(() => null)
    if (epoch !== state.epoch || state.leaving) return
    if (replied === request.id) {
      state.requestMtime = stat.mtimeMs
      return
    }
    let text = ''
    if (request.action === 'refresh') {
      await refreshRows($, state)
      text = `refreshed · ${visibleThreads(state).length} tasks`
    } else if (request.action === 'forget') {
      const wanted = String(request.target ?? '').trim()
      const match = findRow(visibleThreads(state), wanted)
      if (match) await forgetRow($, state, match)
      text = match ? `forgot ${match.label}` : `no task matches "${wanted}"`
    }
    if (epoch !== state.epoch || state.leaving) return
    const rows = visibleThreads(state).map((view, at) => {
      const id = view.recordId ?? view.jobId
      const path = state.paths.get(id) ?? null
      return { n: at + 1, id, label: view.label, status: view.status, view: path, job: path && jobFileOf(path, view) }
    })
    await $.fs.write(replyPath, `${JSON.stringify({ id: request.id, text, rows, forgotten: [...state.forgotten] })}\n`)
    if (epoch === state.epoch) state.requestMtime = stat.mtimeMs
  } catch (error) {
    $.ui.log(`Codex tasks pane request: ${error instanceof Error ? error.message : String(error)}`, { to: 'debug' })
  } finally {
    state.answering = false
  }
}

// Run once per module environment. The host cancels its timers on reload and
// fires session.start for the new instance; turn.start also retries bootstrap.
function bootstrap($: EngineInterface, state: State, push: boolean): Promise<string | undefined> {
  if (state.replaced || state.script) return Promise.resolve(undefined)
  if (state.booting) return state.booting
  const epoch = state.epoch
  // A timed-out read may still settle later. It initializes only this attempt's
  // state, so it cannot overwrite a retry or install another set of timers.
  const starting: State = {
    ...state, jobFiles: new Map(), provisional: new Set(), discovering: null, paths: new Map(), mtimes: new Map(), views: new Map(), owners: new Map(), rootIds: new Map(),
    forgotten: new Set(), unreadable: new Map(), expanded: new Set(), monitors: new Map(),
    drafts: new Map(), seeds: new Map(), inputRevs: new Map(), inputRows: new Map(), sending: new Map(), notices: new Map(),
  }
  async function initialize() {
    const surfaces = await $.session.surfaces()
    starting.hasSurface = surfaces.length > 0
    starting.push = push
    let version: string | undefined
    try { version = (await $.session.version())?.version } catch {}
    starting.midTurnSubmit = supportsMidTurnSubmit(version)
    if (!starting.hasSurface && (!starting.push || !starting.midTurnSubmit)) {
      throw Object.assign(new Error('no interactive session surface'), { actionRequired: true })
    }
    starting.cwd = await $.session.cwd()
    const home = await $.env.get('HOME')
    if (!home) throw Object.assign(new Error('HOME is unavailable'), { actionRequired: true })
    starting.home = home
    starting.tmp = ((await $.env.get('TMPDIR')) ?? '').replace(/\/+$/, '') || '/tmp'
    const script = `${$.plugin.root}/scripts/codex-companion.mjs`
    if (!await $.fs.exists(script)) throw Object.assign(new Error(`companion is missing: ${script}`), { actionRequired: true })
    // Both current and older skill installations can arm the events monitor.
    for (const worker of ['code-director/scripts/dispatch.sh', 'code-director/scripts/codex-worker.sh',
      'codex-director/scripts/codex-worker.sh'].map(path => `${home}/.claude/skills/${path}`)) {
      if (!await $.fs.exists(worker)) continue
      starting.worker = worker
      break
    }
    if (!starting.worker) throw Object.assign(new Error('dispatch.sh or codex-worker.sh is missing from the director skills'), { actionRequired: true })
    const pane = (await $.ui.panes()).find(pane => pane.id === PANE)
    await bindSession($, starting, await $.session.id())
    starting.opened = Boolean(pane)
    starting.shown = Boolean(pane?.isShown && pane.isPlaced)
    starting.script = script
    return starting
  }
  state.booting = (async () => {
    const timeout = new AbortController()
    try {
      const initialized = await Promise.race([initialize(), $.clock.sleep(5000, { signal: timeout.signal }).then(() => {
        throw new Error('initialization did not finish within 5s; retrying')
      })])
      if (epoch !== state.epoch) {
        $.clock.after(0, () => { if (!state.leaving) void bootstrap($, state, push) })
        return
      }
      const placement = state.opened || state.dismissed
        ? { opened: state.opened, shown: state.shown, dismissed: state.dismissed } : {}
      Object.assign(state, initialized, placement, { script: '', busy: state.busy, booting: state.booting, writing: state.writing, startError: undefined })
      if (placement.opened || placement.dismissed) writeStore($, state, `${state.key}:dismissed`, state.dismissed)
      state.timers.push($.clock.every(500, () => { if (!state.replaced) void refreshViews($, state, true) }))
      state.timers.push($.clock.every(2000, async () => {
        if (!await ownsPane($, state)) return
        void flushStore($, state)
        void discoverRoots($, state).then(() => poll($, state)).then(() => answer($, state))
      }))
      // The clocks move on their own, and nothing else asks for the redraw that
      // shows them: a job that is thinking writes no view file, so the pane would
      // sit at the second of the last event and then jump over the silence.
      // Desktop rebuilds the whole body to redraw it, so its clocks step slower.
      state.timers.push($.clock.every(1000, async () => {
        if (state.replaced || !state.opened) return
        const now = await $.clock.now()
        state.now = now
        if (![...state.views.values()].some(view => !isOver(view))) return
        const clock = String(Math.floor(now / (state.desktop ? 10000 : 1000)))
        if (clock === state.clock) return
        state.clock = clock
        $.ui.invalidate('ui.render')
      }))
      state.script = initialized.script
      void poll($, state)
    } catch (error) {
      if (epoch !== state.epoch) {
        $.clock.after(0, () => { if (!state.leaving) void bootstrap($, state, push) })
        return
      }
      const reason = error instanceof Error ? error.message : String(error)
      $.ui.log(`Codex tasks start: ${reason}`, { to: 'debug' })
      if ((error as { actionRequired?: boolean }).actionRequired) {
        if (state.startError !== reason && state.shown) $.ui.log(`Codex tasks · could not start: ${reason}`)
        state.startError = reason
      }
      else $.clock.after(2000, () => { if (!state.leaving) void bootstrap($, state, push) })
      return reason
    } finally {
      timeout.abort()
    }
  })().finally(() => { state.booting = null })
  return state.booting
}

function runningCount(threads: PaneView[]) {
  return threads.filter(view => view.status === 'running' || view.status === 'waiting-for-answer').length
}

// Every thread visible to this session, newest round first, dropping what ended
// long ago.
function visibleThreads(state: State): PaneView[] {
  const followUps = new Map<string, Job[]>()
  for (const [file, { job, resuming }] of state.jobFiles) {
    if (!job.recordId || (!resuming && job.status !== 'queued')) continue
    const path = `${file.slice(0, file.lastIndexOf('/jobs/'))}/thread-records/${job.recordId}/live-view.json`
    followUps.set(path, [...(followUps.get(path) ?? []), job])
  }
  return [...state.views.values()]
    .filter(view => !state.forgotten.has(view.recordId ?? view.jobId))
    .map((view): PaneView => {
      const path = state.paths.get(view.recordId ?? view.jobId) ?? ''
      // A view can advance before the next job-file scan. Started rounds are
      // no longer queued, even if their cached job still says they are.
      const started = new Set([view.jobId, view.activeRoundId, view.latestRoundId, ...(view.rounds ?? []).map(round => round.jobId)])
      const upcoming = (followUps.get(path) ?? []).filter(job => !started.has(job.id))
      const pending = upcoming.filter(job => job.status === 'queued')
        .sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? ''))
      const queuedPrompts = [...(view.queuedPrompts ?? [])]
      for (const job of pending) {
        if (queuedPrompts.some(prompt => prompt.jobId === job.id)) continue
        const text = briefText(job.request?.prompt)
        if (text) queuedPrompts.push({ jobId: job.id, text })
      }
      return { ...view, activitySummary: state.summaries ? activityText(state.activities, view) : undefined,
        queuedPrompts, queuedCount: pending.length + queuedPrompts.filter(prompt => !prompt.jobId).length,
        ...(upcoming.length && isOver(view) ? { status: upcoming.some(job => job.status === 'running') ? 'running' : 'queued', endedAt: null } : {}) }
    })
    .filter(view => !isOver(view) || !view.endedAt || Date.parse(view.endedAt) > Date.now() - KEEP_MS)
    .sort((a, b) => {
      const latest = (view: LiveView) => view.rounds?.find(round => round.jobId === view.latestRoundId)?.startedAt ?? view.startedAt
      return latest(b).localeCompare(latest(a))
    })
}

// Half a screen (clamped 12–20 rows) absorbs streaming bursts without leaving
// an oversized blank void above Brief; shrink triggers 8 rows past headroom.
const desktopHeadroom = (bodyRows: number) => Math.max(12, Math.min(20, Math.ceil(bodyRows / 2)))
const DESKTOP_SHRINK_HYSTERESIS = 8

export function registerTaskPane(on: On, followed: Set<string> = new Set<string>(), background?: string, push = true, tools: DirectorTools = directorTools(), director?: DirectorChannel, relay?: RemoteRelay, summaries = true) {
  const state: State = {
    cwd: '', home: '', tmp: '/tmp', script: '', sessionId: '', key: '', push,
    discovering: null, jobFiles: new Map(), provisional: new Set(), roots: new Set<string>(), paths: new Map<string, string>(), mtimes: new Map<string, number>(), worker: '',
    owners: new Map<string, string[]>(), rootIds: new Map<string, Set<string>>(), continued: new Set<string>(), asked: new Set<string>(), forgotten: new Set<string>(), generation: 0,
    answering: false, requestMtime: 0, dismissed: false, epoch: 0,
    views: new Map<string, LiveView>(), ledger: {}, saved: '{}',
    ticks: 0, tools, since: 0, busy: false, booting: null, polling: null, pushing: null, now: Date.now(), pendingWrites: new Map(), writing: false, hasSurface: true, opened: false, shown: false, selected: null, ring: undefined, expanded: new Set<string>(),
    followed, unreadable: new Map<string, number>(), pending: [], toEnd: false, pinned: true, clock: '',
    monitors: new Map<string, Monitor>(), monitorProbeFailures: new Set<string>(),
    retiredMonitors: new Set<string>(), ownedMonitors: new Set<string>(), leaving: false,
    liveRoots: new Set<string>(), channel: '', channelOn: false, director, midTurnSubmit: false, modPush: false, channelHold: false, hold: null, goal: false,
    instance: Math.random().toString(36).slice(2), replaced: false, timers: [],
    summaries, activities: activityState(), activitySaved: '{}', listedAt: 0,
    desktop: false, desktopBucket: null, desktopFrozen: null, desktopMeasured: null, desktopTop: null, desktopProbing: false, paneFocused: false, paneColumns: 100, paneRows: 12, drafts: new Map(), seeds: new Map(), inputRevs: new Map(), inputRows: new Map(), sending: new Map(), notices: new Map(),
  }

  on('session.start', async ($, e, next) => {
    if (director) await bindDirector($, director)
    const result = await next(e)
    await startDirectorTools($, tools)
    if (e.isInteractive && relay) startRemoteRelay($, relay)
    if (e.isInteractive || (push && await $.env.get('CLAUDE_CODE_ENTRYPOINT') === 'claude-desktop')) $.clock.after(0, async () => {
      if (state.script && state.leaving) await bindSession($, state, await $.session.id())
      else {
        state.leaving = false
        void bootstrap($, state, push)
      }
    })
    return result
  })
  on('turn.start', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    if (director) await bindDirector($, director)
    state.busy = true
    if (!state.script) $.clock.after(0, () => { void bootstrap($, state, push) })
    return next(e)
  })
  on('prompt.autocomplete', ($, e, next) => {
    const prefix = e.text.slice(0, e.start)
    const message = /^\/codex:message\s+$/.test(prefix)
    if (!message && !/^\/codex:tasks\s+(?:forget\s+)?$/.test(prefix)) return next(e)
    const token = e.token.toLowerCase()
    const suggestions = visibleThreads(state)
      .filter(view => !message || view.status === 'running' && !view.pendingQuestion && !isOver(view))
      .map(view => ({
        text: message ? view.activeRoundId ?? view.jobId : view.recordId ?? view.jobId,
        label: view.label,
        description: view.status,
      }))
      .filter(row => row.text.toLowerCase().includes(token) || row.label.toLowerCase().includes(token))
    return { suggestions }
  })
  on('turn.complete', ($, e, next) => {
    if (!e.agentId) {
      state.busy = false
      $.clock.after(0, () => { void poll($, state) })
      // Reload can lose a Monitor's launch reply and its stored ID. The host
      // keeps the exact command in a detached shell's eval before exec'ing node.
      // Stop only that shell's own group, including its children.
      if (state.channelOn) {
        for (const root of state.roots) {
          if (state.monitors.has(root) || state.unreadable.has(root)) continue
          const command = `bash ${state.worker} events --cwd ${root} --session ${state.sessionId}`
          const quoted = `'${command.replaceAll("'", `'"'"'`)}'`
          const pattern = `eval ${quoted} < /dev/null && pwd -P >| `.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
          $.clock.after(0, () => {
            void $.process.run(['sh', '-c', 'for pid in $(pgrep -f "$1"); do pgid=$(ps -o pgid= -p "$pid"); if [ "$pid" -eq "${pgid:-0}" ]; then kill -TERM -- "-$pid"; fi; done',
              'codex-monitor-stop', pattern], { cwd: state.cwd, timeoutMs: 2000 }).catch((error: unknown) => {
              $.ui.log(`Codex tasks stop monitor ${root}: ${String(error)}`, { to: 'debug' })
            })
          })
        }
      }
    }
    return next(e)
  })
  on('session.end', async ($, e, next) => {
    state.epoch += 1
    state.leaving = true
    state.pushing = null
    resetRows(state)
    state.pending = []
    stopMonitors($, state)
    await releaseHold($, state)
    return next(e)
  })
  on('prompt.submit', async ($, submitted, next) => {
    if (submitted.origin.kind === 'task-notification' && !state.leaving) {
      const taskId = /<task-id>([^<]+)<\/task-id>/.exec(submitted.text)?.[1]
      if (taskId && !state.retiredMonitors.has(taskId) && (/<status>(?:completed|failed|killed|stopped)<\/status>/.test(submitted.text)
        || shouldDropMonitorExpiry(submitted.text, state.ownedMonitors))) {
        for (const monitor of state.monitors.values()) {
          if (monitor.taskId !== taskId || monitor.ended) continue
          monitor.ended = true
          void recordMonitors($, state)
          $.clock.after(0, () => { void poll($, state) })
          break
        }
      }
    }
    const admitted = director ? await admitDirector($, director, submitted) : { event: submitted }
    if ('drop' in admitted) return admitted
    const e = admitted.event
    const result = await (async () => {
      if (e.origin.kind !== 'task-notification') return next(e)
      const taskId = /<task-id>([^<]+)<\/task-id>/.exec(e.text)?.[1]
      if (taskId && state.retiredMonitors.has(taskId)) return { drop: 'Codex monitor belongs to the previous session' }
      if (shouldDropMonitorEnd(e.text, state.ownedMonitors)) return { drop: 'Codex tasks monitor idle exit is re-armed by the pane' }
      if (relay && shouldDropRelayEnd(e.text, relay.owned, relay.retired)) return { drop: 'Codex remote relay watch is re-armed by its mod' }
      if (!shouldDropMonitorExpiry(e.text, state.ownedMonitors)) return next(e)
      return { drop: 'Codex tasks monitor expiry needs no director action' }
    })()
    if (!result?.drop && 'accept' in admitted && admitted.accept) await directorIngress($, 'accept', admitted.accept)
    return result
  })
  // A dispatch creates its job in whatever repository the brief names; waiting
  // for the next rescan would show it up to half a minute late.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const line = String(e.command ?? '')
    const dispatch = /(?:codex-worker|dispatch)\.sh|codex-companion\.mjs/.test(line)
    if (director && dispatch) await bindDirector($, director)
    const result = await next(e)
    if (dispatch) {
      state.ticks = 0
      state.listedAt = 0
      $.clock.after(0, () => { void discoverRoots($, state).then(() => poll($, state)) })
    }
    return result
  })
  // `/codex:tasks` opens and closes the pane and switches its task; answering without next()
  // keeps the command inside the session instead of sending it to the model.
  on('command.run', async ($, e, next) => {
    // Only a fresh tasks call can revive the module the host still routes to.
    // Check before awaiting: an in-flight call must stay retired if replaced.
    if (state.replaced && /(^|:)tasks$/.test(e.command)) {
      state.replaced = state.leaving = false
      state.script = ''
      state.polling = null
    }
    if (director) await bindDirector($, director)
    if (e.command === 'goal') {
      const result = await next(e)
      const goal = goalCommand(e.args, result.text)
      if (goal !== undefined) await setGoal($, state, goal)
      return result
    }
    if (!/(^|:)tasks$/.test(e.command)) return next(e)
    const starting = !state.script
    if (starting) $.clock.after(0, () => { void bootstrap($, state, push) })
    if (state.startError) return { text: `Codex tasks · could not start: ${state.startError}` }
    const sessionId = await $.session.id()
    if (!starting && (state.leaving || sessionId !== state.sessionId)) {
      state.cwd = await $.session.cwd()
      await bindSession($, state, sessionId)
    }
    const args = e.args.trim()
    const refresh = args === 'refresh'
    const forget = /^forget(?:\s|$)/.test(args)
    const wanted = forget ? args.slice('forget'.length).trim() : refresh ? '' : args
    if (forget && !wanted) return { text: 'Usage: /codex:tasks forget <number | part of a task name | task id>' }
    // A poll belongs to the dispatch that started it. Joining a timer's poll
    // spends this command's own budget, even while its companion is waiting.
    if (refresh) $.clock.after(0, async () => {
      await state.booting
      if (!state.script || state.leaving || state.sessionId !== sessionId) return
      await refreshRows($, state)
      $.ui.invalidate('ui.render')
    })
    const threads = visibleThreads(state)
    if (!threads.length && !refresh) {
      $.clock.after(0, () => { void poll($, state) })
    }
    // The pane opens whether or not anything is running: it is where tasks are
    // watched, and asking for it before dispatching one is a fair thing to do.
    // Bare, the command is the pane's switch: it closes a pane in view, and
    // brings forward one behind another plugin's.
    if (!wanted && !refresh && state.shown && !await isBehind($)) {
      state.opened = false
      state.shown = false
      state.dismissed = true
      if (state.key) writeStore($, state, `${state.key}:dismissed`, true)
      await $.ui.close({ id: PANE })
      return { text: 'Codex tasks · closed' }
    }
    if (wanted) {
      const match = findRow(threads, wanted)
      if (!match) return { text: `No task matches "${wanted}". Open tasks: ${threads.map((view, at) => `${at + 1} ${view.label}`).join(', ')}` }
      const id = match.recordId ?? match.jobId
      if (forget) {
        await forgetRow($, state, match)
        return { text: `Codex tasks · forgot ${match.label}` }
      }
      syncSeed(state, state.selected)
      state.selected = id
      state.toEnd = true
    }
    state.opened = true
    state.dismissed = false
    if (state.key) writeStore($, state, `${state.key}:dismissed`, false)
    const opened = await $.ui.open({ id: PANE, title: 'Codex tasks', focus: true, closeOnEscape: true, rows: 24, backgroundColor: 'transparent' })
    state.shown = opened.isPlaced === true
    $.ui.invalidate('ui.render')
    if (opened.isPlaced === false) return { text: `Codex tasks · could not show pane: ${opened.reason}` }
    if (starting) return { text: 'Codex tasks · starting' }
    if (refresh) return { text: 'Codex tasks · refreshing' }
    if (!threads.length) return { text: 'Codex tasks · nothing dispatched from this session yet' }
    const shown = threads.find(view => (view.recordId ?? view.jobId) === state.selected) ?? threads[0]!
    return { text: `Codex tasks · ${shown.label}` }
  })
  // A person's close stops automatic opens for this session, including reloads.
  // Plugin and engine closes leave that choice alone; an explicit open clears it.
  on('ui.close', async ($, e, next) => {
    if (e.id === PANE) {
      state.opened = state.shown = state.paneFocused = false
      for (const [id, value] of state.drafts) state.seeds.set(id, value)
      if (e.origin.kind === 'person') {
        state.dismissed = true
        if (state.key) writeStore($, state, `${state.key}:dismissed`, true)
      }
    }
    return next(e)
  })
  // A sibling mod can embed this button. Codex owns the pane and handles the
  // press directly, including during a turn, without posting a slash command.
  on('ui.render', { plugin: 'codex', component: 'tasksButton', surface: 'desktop' }, ($, e) => {
    const running = runningCount(visibleThreads(state))
    return $.ui.resolve(e).Button({
      key: 'codex_tasks_open', label: running ? `子任务 · ${running} 进行中` : '子任务', variant: 'secondary',
      onPress: () => openTasksFromButton($, state),
    })
  })
  on('ui.render', { component: 'AbovePrompt' }, ($, e, next) => {
    // Same list as the pane's own body: a session with nothing to show had the
    // button sitting under its prompt for as long as it ran.
    const threads = visibleThreads(state)
    if (e.props.hasSurvey || state.shown || !threads.length) return next(e)
    const { Box, Button } = $.ui.resolve(e)
    const running = runningCount(threads)
    const queued = threads.reduce((count, view) => count + (view.queuedCount || Number(view.status === 'queued')), 0)
    const activity = [running ? `${running} running` : '', queued ? `${queued} queued` : ''].filter(Boolean).join(' · ')
    return Box({ children: [Button({
      key: 'codex_tasks_open', plain: true,
      label: `Codex tasks${activity ? ` · ${activity}` : ''}`,
      onPress: () => openTasksFromButton($, state),
    })] })
  })
  // Tab walks the list at the pane's foot and a task is chosen by landing on
  // its row, with no press to follow. The ring takes every button in the pane,
  // and each fold in the trace is one: a trace with a dozen folds put a dozen
  // stops between two tasks. The list is first in the ring (see paneBody), so a
  // move onto a fold goes on to a task instead -- the first when it came on
  // off the last, the last when it came back from the close mark. The
  // arrows are the engine's scroll keys while the pane has rows to scroll, so
  // they move the trace, not the ring.
  on('ui.focus', ($, e, next) => {
    if (e.requestId !== PANE) return next(e)
    if (state.desktop) {
      state.ring = e.element
      return next(e)
    }
    const threads = visibleThreads(state)
    const tabs = threads.map(view => `codex_tab_${view.recordId ?? view.jobId}`)
    const shown = threads.find(view => (view.recordId ?? view.jobId) === state.selected) ?? threads[0]
    const shownId = shown ? (shown.recordId ?? shown.jobId) : null
    const field = shownId ? inputKey(state, shownId) : undefined
    const skip = e.element?.startsWith('codex_fold_') || e.element?.startsWith('codex_act_')
    const element = skip && tabs.length
      ? isInputKey(state.ring) ? tabs[0]! : (field ?? tabs.at(-1)!)
      : e.element
    const wasInput = isInputKey(state.ring)
    const nowInput = isInputKey(element)
    state.ring = element
    const recordId = /^codex_tab_(.+)$/.exec(element ?? '')?.[1]
    let redraw = wasInput !== nowInput
    if (recordId && recordId !== state.selected) {
      syncSeed(state, shownId)
      state.selected = recordId
      state.toEnd = true
      redraw = true
    } else if (nowInput && !wasInput) {
      state.toEnd = true
    }
    if (redraw) $.ui.invalidate('ui.render')
    return next({ ...e, element })
  })
  // Where the window sits is a render prop; how tall the tree is is not, so
  // whether the window is at the end can only be answered here, where the move
  // carries both. The pane rides the end until the reader scrolls off it, and
  // takes it up again where they scroll back down to it.
  on('ui.scroll', { requestId: PANE }, ($, e, next) => {
    if (state.desktop && e.origin.kind !== 'person' && state.desktopProbing) {
      state.desktopProbing = false
      const threads = visibleThreads(state)
      const shown = threads.find(view => (view.recordId ?? view.jobId) === state.selected) ?? threads[0]
      const shownId = shown ? (shown.recordId ?? shown.jobId) : null
      const active = Boolean(shown && hasActiveRound(shown))
      // Ignore unpainted panes (contentRows === 0), pre-bucket trees, and stale pre-shrink trees.
      const staleShrink = Boolean(
        state.desktopBucket &&
        e.contentRows > state.desktopBucket.rows + 1 &&
        e.contentRows === state.desktopMeasured?.rows,
      )
      if (e.contentRows > 0 && shownId && state.desktopBucket?.task === shownId && e.contentRows >= state.desktopBucket.rows - 1 && !staleShrink) {
        const topRow = Math.max(0, e.offset)
        state.desktopTop = { task: shownId, row: topRow }
        if (state.pinned && active) {
          const step = desktopHeadroom(e.bodyRows)
          const realRows = Math.max(0, e.contentRows - topRow)
          if (realRows <= e.bodyRows + 1) {
            state.desktopBucket = null
            state.desktopTop = null
            state.desktopMeasured = { task: shownId, rows: e.contentRows }
            state.toEnd = true
            $.ui.invalidate('ui.render')
          } else if (topRow > step + DESKTOP_SHRINK_HYSTERESIS) {
            state.desktopBucket = { task: shownId, rows: realRows + step }
            state.desktopTop = null
            state.desktopMeasured = { task: shownId, rows: e.contentRows }
            state.toEnd = true
            $.ui.invalidate('ui.render')
          }
        }
      }
      // Return without calling next so the synchronous key-probe never moves the viewport.
      return {}
    }
    const wasPinned = state.pinned
    let clampedOffset: number | undefined
    if (state.desktop) {
      const threads = visibleThreads(state)
      const shown = threads.find(view => (view.recordId ?? view.jobId) === state.selected) ?? threads[0]
      const shownId = shown ? (shown.recordId ?? shown.jobId) : null
      const active = Boolean(shown && hasActiveRound(shown))
      if (e.origin.kind === 'person' && shownId && state.desktopBucket?.task === shownId && state.desktopTop?.task === shownId) {
        const minOffset = Math.min(state.desktopTop.row, Math.max(0, e.contentRows - e.bodyRows))
        if (minOffset > 0 && e.offset < minOffset) clampedOffset = minOffset
      }
      const effectiveOffset = clampedOffset ?? e.offset
      // Desktop rounds the offset but rounds the tree's rows up, so its end can read a row short.
      if (e.origin.kind === 'person') state.pinned = effectiveOffset + 1 >= e.contentRows - e.bodyRows
      if (state.desktopMeasured?.task !== shownId || e.contentRows <= e.bodyRows + 1) state.desktopMeasured = { task: shownId, rows: e.contentRows }
      let redraw = false
      if (wasPinned && !state.pinned && shown && shownId && active) {
        state.desktopFrozen = { task: shownId, view: shown }
      } else if (!wasPinned && state.pinned && (state.desktopFrozen || (state.desktopBucket && !active))) {
        state.desktopFrozen = null
        state.toEnd = true
        redraw = true
      }
      // Tolerate +1 row ceiling rounding on bodyRows too so a 1-screen task
      // (minHeight: bodyRows rounded up to bodyRows + 1) never allocates a bucket.
      if (state.pinned && e.contentRows > e.bodyRows + 1 && e.contentRows !== state.desktopMeasured!.rows && shownId && active) {
        const currentRows = state.desktopBucket?.task === shownId ? state.desktopBucket.rows : 0
        if (currentRows === 0 || e.contentRows > currentRows + 1) {
          state.desktopBucket = { task: shownId, rows: e.contentRows + desktopHeadroom(e.bodyRows) }
          state.desktopTop = null
          state.toEnd = true
          redraw = true
        }
      }
      if (e.contentRows > e.bodyRows + 1 && state.desktopMeasured?.task === shownId && e.contentRows !== state.desktopMeasured.rows) {
        state.desktopMeasured = { task: shownId, rows: -1 }
      }
      if (redraw) $.ui.invalidate('ui.render')
    } else if (e.origin.kind === 'person') {
      state.pinned = e.offset >= e.contentRows - e.bodyRows
    }
    return next(clampedOffset !== undefined ? { ...e, offset: clampedOffset } : e)
  })
  on('ui.render', { component: 'Pane' }, ($, e, next) => {
    if (e.requestId !== PANE) return next(e)
    // A plugin reload gives the open pane a fresh instance; Desktop may never
    // send it an interactive session.start, so drawing the pane starts it.
    if (!state.script && !state.replaced && !state.booting && !state.startError) {
      $.clock.after(0, () => { void bootstrap($, state, push) })
    }
    // An unasked pane waiting for room may now be placed after a resize.
    state.opened = true
    state.shown = true
    const desktop = e.surface === 'desktop'
    state.desktop = desktop
    state.paneFocused = Boolean(e.props.isFocused)
    const threads = visibleThreads(state)
    if (state.selected && !threads.some(view => (view.recordId ?? view.jobId) === state.selected)) {
      syncSeed(state, state.selected)
      state.selected = null
      state.toEnd = true
    }
    const shown = threads.find(view => (view.recordId ?? view.jobId) === state.selected) ?? threads[0]
    const shownId = shown ? (shown.recordId ?? shown.jobId) : null
    const select = (recordId: string) => {
      syncSeed(state, shownId)
      state.selected = recordId
      // A click leaves the ring where Tab last put it, so the next Tab went on
      // from a task other than the one on screen, or landed on it and changed
      // nothing. The ring follows the click.
      state.ring = `codex_tab_${recordId}`
      if (!desktop) void $.ui.focus({ requestId: PANE, key: state.ring }).catch(() => {})
      if (desktop) {
        state.desktopBucket = null
        state.desktopFrozen = null
        state.desktopMeasured = null
        state.desktopTop = null
        state.pinned = true
      }
      // A thread is switched to in order to see what it is doing now, and its
      // trace is drawn whole, so the window starts at the end of it.
      state.toEnd = true
      $.ui.invalidate('ui.render')
    }
    const foldId = (key: string) => `${shownId}:${key}`
    const fold = {
      isOpen: (key: string) => state.expanded.has(foldId(key)),
      toggle: (key: string) => {
        if (!state.expanded.delete(foldId(key))) state.expanded.add(foldId(key))
        $.ui.invalidate('ui.render')
      },
    }
    const ui = $.ui.resolve(e)
    const paneColumns = Math.max(20, e.props.bodyColumns)
    const paneRows = Math.max(6, e.props.scroll?.bodyRows ?? 12)
    const prevPaneRows = state.paneRows
    state.paneColumns = paneColumns
    state.paneRows = paneRows
    const fieldKey = shownId ? inputKey(state, shownId) : ''
    const draftText = shownId ? (state.drafts.get(shownId) ?? state.seeds.get(shownId) ?? '') : ''
    const draftRows = shown && shownId ? composerRows(draftText, paneColumns, paneRows, threads.length, hasActiveRound(shown)) : 1
    if (shownId) state.inputRows.set(shownId, draftRows)
    const composer = !desktop && shown && shownId && 'Input' in ui && ui.Input ? {
      Input: ui.Input,
      key: fieldKey,
      value: state.seeds.get(shownId) ?? '',
      rows: draftRows,
      focused: Boolean(e.props.isFocused && state.ring === fieldKey),
      sending: state.sending.get(shownId),
      notice: state.notices.get(shownId),
      onInput: (value: string) => {
        state.drafts.set(shownId, value)
        const cleared = state.notices.delete(shownId)
        const current = state.views.get(shownId) ?? shown
        const nextRows = composerRows(value, state.paneColumns, state.paneRows, visibleThreads(state).length, hasActiveRound(current))
        const prevRows = state.inputRows.get(shownId) ?? 1
        if (cleared || nextRows !== prevRows) {
          state.inputRows.set(shownId, nextRows)
          $.ui.invalidate('ui.render')
        }
      },
      onSubmit: (value: string) => {
        if (state.sending.has(shownId) || !value.trim()) return
        const current = state.views.get(shownId) ?? shown
        void sendPaneMessage($, state, current, hasActiveRound(current) ? 'steer' : 'queue', value, true)
      },
      onQueue: () => {
        if (!state.paneFocused || state.ring !== inputKey(state, shownId) || state.sending.has(shownId)) return
        const value = state.drafts.get(shownId) ?? ''
        if (!value.trim()) return
        void sendPaneMessage($, state, shown, 'queue', value)
      },
      onInterrupt: () => {
        if (!state.paneFocused || state.ring !== inputKey(state, shownId) || state.sending.has(shownId)) return
        const value = state.drafts.get(shownId) ?? ''
        if (!value.trim()) return
        void sendPaneMessage($, state, shown, 'interrupt', value)
      },
    } : undefined
    const active = Boolean(shown && hasActiveRound(shown))
    if (!desktop || !shownId) {
      state.desktopBucket = null
      state.desktopFrozen = null
      state.desktopMeasured = null
      state.desktopTop = null
    } else {
      if (state.desktopBucket && (state.desktopBucket.task !== shownId || state.desktopBucket.rows <= paneRows || (state.pinned && (!active || paneRows > prevPaneRows)))) {
        state.desktopBucket = null
        state.desktopTop = null
      }
      if (state.desktopFrozen && (state.desktopFrozen.task !== shownId || state.pinned)) {
        state.desktopFrozen = null
      }
      if (state.desktopTop && state.desktopTop.task !== shownId) {
        state.desktopTop = null
      }
    }
    const tree = desktop
      ? desktopPaneBody(ui, {
          threads,
          now: state.now,
          rows: paneRows,
          minRows: state.desktopBucket?.rows,
          frozen: state.desktopFrozen?.view,
          selected: state.selected,
          onSelect: select,
          background,
          fold,
        })
      : paneBody(ui, threads, paneColumns, paneRows, state.now, state.selected, select, background, fold, composer)
    if (desktop && state.desktopBucket && !state.desktopProbing) {
      // Must be issued synchronously inside ui.render (and before to:'end'):
      // Desktop only routes synchronous ui.render scrolls to our ui.scroll hook,
      // whereas timer/await scrolls bypass the hook and actually move the pane.
      state.desktopProbing = true
      const finishProbe = () => { state.desktopProbing = false }
      void $.ui.scroll({ in: PANE, to: { key: DESKTOP_TOP_KEY }, block: 'start' }).then(finishProbe, finishProbe)
    }
    // The status line is the tree's last row and the engine scrolls the whole
    // tree, so a trace that grows carries the status off the bottom of the
    // window. `end` keeps up with a tree that grows until something else moves
    // the window, and the reader moving it is what clears the pin.
    if (state.toEnd || state.pinned) {
      state.toEnd = false
      // Sent from here, not from the press: invalidate only asks for a redraw,
      // so a move made there would land on the trace being replaced.
      void $.ui.scroll({ in: PANE, to: 'end' }).catch(() => {})
    }
    return tree
  })
}
