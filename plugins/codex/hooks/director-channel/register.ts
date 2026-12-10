import type { EngineInterface, Hook } from 'claude-code'
import { deliveryRefs, stripDeliveryTags } from '../../scripts/lib/director-refs.mjs'

const SERVER = 'plugin:codex:director'
const PROBE = 'codex-director-channel-probe'

// A hooks module may import only its own files and 'claude-code', so the
// delivery record on disk is read and written by a script (see its header).
export async function directorIngress($: EngineInterface, command: string, input: unknown) {
  const result = await $.process.run(['node', `${$.plugin.root}/scripts/director-ingress.mjs`, command], { stdin: JSON.stringify(input), timeoutMs: 10000 })
  if (result.exitCode !== 0) throw new Error(result.stderr || `director-ingress ${command} failed`)
  return JSON.parse(result.stdout)
}

type Submit = Parameters<Hook<'prompt.submit'>>[1]
// What the ingress decided: drop the submit, or let `event` through and, once
// the rest of the chain has not dropped it either, run directorIngress('accept')
// with `accept`. Data, not a closure: the scan follows $ only into named functions.
export type Admission = { drop: string } | { event: Submit; accept?: { events: unknown[]; route: string } }
export type DirectorChannel = { pid: string; bound: string; inFlight?: Set<string> }

// Independent of pane bootstrap: /clear and /resume must bind before any job
// event can be consumed, even when the pane has never opened. Claude Code takes
// one hook per event without a matcher from the whole module, so the task pane's
// session.start, turn.start and prompt.submit hooks call bindDirector and
// admitDirector first.
export function directorChannel(): DirectorChannel {
  return { pid: '', bound: '', inFlight: new Set<string>() }
}

// `scripts/director-channel.mjs` exits with this when a confirm did not happen:
// no channel for this Claude process, or the channel answered without
// confirming. Verified there; kept as a number here because the hooks module
// may only import files Claude Code's load scan accepts.
const UNCONFIRMED_EXIT = 3

async function controlDirector($: EngineInterface, director: DirectorChannel, sessionId: string, nonce?: string) {
  if (!director.pid) {
    const ran = await $.process.run(['sh', '-c', 'echo $PPID'], { timeoutMs: 2000 })
    if (ran.exitCode !== 0 || !/^\d+$/.test(ran.stdout.trim())) return
    director.pid = ran.stdout.trim()
  }
  const result = await $.process.run(['node', `${$.plugin.root}/scripts/director-channel.mjs`, nonce ? 'confirm' : 'bind', director.pid, sessionId, ...(nonce ? [nonce] : [])], { timeoutMs: 5000 })
  if (result.exitCode === UNCONFIRMED_EXIT) throw new Error((result.stderr ?? '').trim() || 'The Codex director channel did not confirm')
  if (result.exitCode !== 0) throw new Error(result.stderr || 'Could not bind Codex director channel')
  director.bound = sessionId
}

export async function bindDirector($: EngineInterface, director: DirectorChannel) {
  const sessionId = await $.session.id()
  try {
    // Native lifecycle hooks run where user classic.SessionStart hooks are
    // skipped. Restore ownership even when the command hook exported nothing.
    await $.env.set('CODEX_COMPANION_SESSION_ID', sessionId)
    const transcript = await $.env.get('CODEX_COMPANION_TRANSCRIPT_PATH')
    // Only the command hook supplies the real path. After a session change,
    // transfer must ask for --source rather than use the previous transcript.
    if (transcript && transcript.split(/[/\\]/).at(-1) !== `${sessionId}.jsonl`) {
      await $.env.set('CODEX_COMPANION_TRANSCRIPT_PATH', undefined)
    }
    if (sessionId !== director.bound) await controlDirector($, director, sessionId)
  }
  catch (error) { $.ui.log(String(error), { to: 'debug' }) }
}

export type DirectorEvent = { eventId: string; jobId: string; cwd?: string; text: string; directorAgentId?: string }

// The channel process has no engine API. Its ingress and the pane share this
// delivery step; acceptance means queued at the agent, just as on the main loop.
export async function forwardDirectorEvents($: EngineInterface, events: DirectorEvent[]): Promise<DirectorEvent[]> {
  const remaining: DirectorEvent[] = []
  for (const event of events) {
    if (!event.directorAgentId) { remaining.push(event); continue }
    const text = `Codex event job=${event.jobId} cwd=${event.cwd ?? 'unknown'} eventId=${event.eventId}\n${event.text}`
    let failure: string | undefined
    try {
      const sent = await $.session.send({ to: { agentId: event.directorAgentId }, text })
      if (!sent.isDelivered) failure = sent.reason
    } catch (error) { failure = error instanceof Error ? error.message : String(error) }
    if (failure === undefined) {
      await directorIngress($, 'accept', { events: [event], route: `agent:${event.directorAgentId}` })
      continue
    }
    remaining.push({ ...event, text: `${text}\nDelivery to original director agent ${event.directorAgentId} failed: ${failure}` })
  }
  return remaining
}

export async function admitDirector($: EngineInterface, director: DirectorChannel, e: Submit): Promise<Admission> {
  const channel = e.origin.kind === 'channel' && e.origin.server === SERVER
  if (!channel && e.origin.kind !== 'task-notification') return { event: e }
  const sessionId = await $.session.id()
  const attributes = channel ? /^\s*<channel\b([^>]*)>/.exec(e.text)?.[1] ?? '' : ''
  const nonce = /\bevent="probe"/.test(attributes) && new RegExp(`${PROBE} ([^\\s:<]+)`).exec(e.text)?.[1]
  if (nonce) {
    try {
      await controlDirector($, director, sessionId, nonce)
      return { drop: 'Codex director channel confirmed' }
    }
    catch (error) {
      // A probe the channel never confirmed is not a confirmation. Say so, and
      // leave the reason in the debug log: the channel keeps re-probing.
      const reason = error instanceof Error ? error.message : String(error)
      $.ui.log(`Codex director channel probe failed: ${reason}`, { to: 'debug' })
      return { drop: 'Codex director channel not confirmed' }
    }
  }
  const owner = /\bsession="([^"]+)"/.exec(attributes)?.[1]
  if (owner && owner !== sessionId) return { drop: 'Codex event belongs to another session' }
  const reference = /\bdelivery="([A-Za-z0-9_-]+)"/.exec(attributes)?.[1]
  const refs = channel ? reference ? [reference] : [] : deliveryRefs(e.text)
  if (!refs.length) return { event: e }
  const { known, pending } = await directorIngress($, 'check', { refs, sessionId }) as { known: number; pending: { ref: string; event: DirectorEvent }[] }
  if (!known) return { drop: 'Codex event is unavailable or belongs to another session' }
  if (!pending.length) return { drop: 'Codex event already accepted or question closed' }
  const ready = pending.filter(item => !director.inFlight?.has(item.event.eventId))
  if (!ready.length) return { drop: 'Codex event delivery is in flight' }
  const events = await forwardDirectorEvents($, ready.map(item => item.event))
  if (!events.length) return { drop: 'Codex event sent to its director agent' }
  const failures = events.filter(event => event.directorAgentId)
  let text = e.text.replace(/ delivery="[^"]*"/, '')
  if (!channel) {
    // Monitor stdout carries a short summary and a receipt on one line so the
    // host cannot split their delivery. Read the full text from the event.
    const body = events.map(event => event.text).join('\n')
    text = e.text.includes('<event>') ? e.text.replace(/<event>[\s\S]*?<\/event>/g, () => `<event>${body}</event>`) : body
  } else if (channel && failures.length) {
    text = text.replace(/(<channel\b[^>]*>)[\s\S]*?(<\/channel>)/, (_match, open, close) => `${open}\n${events[0]!.text}\n${close}`)
  }
  // The pane's retired-Monitor filter runs after this. A dropped frame must
  // leave every item pending so channel replay or /resume can recover it.
  return { event: { ...e, text: stripDeliveryTags(text) },
    accept: { events, route: channel ? 'channel' : 'monitor' } }
}
