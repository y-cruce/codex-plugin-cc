import type { EngineInterface, On } from 'claude-code'
import { buildExplainPrompt, buildProposePrompt, normalizeKey, parseProposal } from './prompt.ts'
import { renderAbovePrompt } from './view.ts'
import type { AbovePromptUI, RenderView, StoredView } from './view.ts'

export const CHECK_EVERY = 6
export const HISTORY_MAX = 50
export const SESSIONS_MAX = 32
export const BUILTIN_PLUGIN_NAME = 'cc-plugin-you-should-know'

type SessionEntry = {
  id: string
  offeredTurn?: string
  view?: StoredView
}

type RuntimeState = {
  inFlightPropose: Set<string>
  inFlightExplain: Set<string>
  builtinActive: Map<string, boolean>
  endedSessions: Set<string>
}

function createRuntimeState(): RuntimeState {
  return {
    inFlightPropose: new Set<string>(),
    inFlightExplain: new Set<string>(),
    builtinActive: new Map<string, boolean>(),
    endedSessions: new Set<string>(),
  }
}

function readStringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

function isStoredView(value: unknown): value is StoredView {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Record<string, unknown>
  if (typeof candidate.line !== 'string' || typeof candidate.shownAt !== 'number') return false
  if (candidate.kind === 'offer' || candidate.kind === 'failed') return true
  return candidate.kind === 'explained' && typeof candidate.text === 'string'
}

function readSessions(value: unknown): SessionEntry[] {
  if (!Array.isArray(value)) return []
  const out: SessionEntry[] = []
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue
    const record = entry as Record<string, unknown>
    if (typeof record.id !== 'string') continue
    out.push({
      id: record.id,
      ...(typeof record.offeredTurn === 'string' ? { offeredTurn: record.offeredTurn } : {}),
      ...(isStoredView(record.view) ? { view: record.view } : {}),
    })
  }
  return out
}

function findSession(entries: readonly SessionEntry[], sessionId: string): SessionEntry | undefined {
  return entries.find((entry) => entry.id === sessionId)
}

function upsertSession(entries: readonly SessionEntry[], nextEntry: SessionEntry): SessionEntry[] {
  const rest = entries.filter((entry) => entry.id !== nextEntry.id)
  return [nextEntry, ...rest].slice(0, SESSIONS_MAX)
}

function appendUnique(list: readonly string[], line: string): string[] {
  const key = normalizeKey(line)
  if (list.some((item) => normalizeKey(item) === key)) return [...list]
  return [...list, line].slice(-HISTORY_MAX)
}

async function isBuiltinRegistered(engine: EngineInterface, state: RuntimeState, sessionId: string): Promise<boolean> {
  const cached = state.builtinActive.get(sessionId)
  if (cached !== undefined) return cached
  let active = false
  try {
    const result = await engine.state.get({ plugin: 'engine', key: 'plugins' })
    const plugins = result?.value
    if (Array.isArray(plugins)) {
      active = plugins.some((item) => Boolean(item) && typeof item === 'object' && (item as { name?: unknown }).name === BUILTIN_PLUGIN_NAME)
    }
  } catch {
    active = false
  }
  state.builtinActive.set(sessionId, active)
  return active
}

async function updateSession(engine: EngineInterface, sessionId: string, patch: Partial<SessionEntry>): Promise<void> {
  const sessions = readSessions(await engine.store.get('sessions'))
  const current = findSession(sessions, sessionId) ?? { id: sessionId }
  const updated: SessionEntry = { ...current, ...patch, id: sessionId }
  if (patch.view === undefined && 'view' in patch) delete updated.view
  await engine.store.set('sessions', upsertSession(sessions, updated))
}

async function clearView(engine: EngineInterface, state: RuntimeState, sessionId: string): Promise<void> {
  state.inFlightExplain.delete(sessionId)
  try {
    await updateSession(engine, sessionId, { view: undefined })
    engine.ui.invalidate('ui.render')
  } catch {
    // Ignore store errors on background UI dismiss.
  }
}

async function markKnown(engine: EngineInterface, state: RuntimeState, sessionId: string, line: string): Promise<void> {
  try {
    const known = readStringList(await engine.store.get('known'))
    await engine.store.set('known', appendUnique(known, line))
  } catch {
    // Ignore store errors on background UI action.
  }
  await clearView(engine, state, sessionId)
}

async function explainLine(engine: EngineInterface, state: RuntimeState, sessionId: string, line: string): Promise<void> {
  if (state.inFlightExplain.has(sessionId)) return
  state.inFlightExplain.add(sessionId)
  engine.ui.invalidate('ui.render')
  try {
    const reply = await engine.model.fork({ prompt: buildExplainPrompt(line), effort: 'low' })
    if (state.endedSessions.has(sessionId)) return
    const sessions = readSessions(await engine.store.get('sessions'))
    const currentView = findSession(sessions, sessionId)?.view
    if (!currentView || currentView.line !== line) return
    const text = reply?.isAnswered ? reply.text.trim() : ''
    if (text !== '') {
      await updateSession(engine, sessionId, {
        view: { kind: 'explained', line, text, shownAt: Date.now() },
      })
    } else {
      await updateSession(engine, sessionId, {
        view: { kind: 'failed', line, shownAt: Date.now() },
      })
    }
  } catch {
    if (!state.endedSessions.has(sessionId)) {
      try {
        const sessions = readSessions(await engine.store.get('sessions'))
        const currentView = findSession(sessions, sessionId)?.view
        if (currentView && currentView.line === line) {
          await updateSession(engine, sessionId, {
            view: { kind: 'failed', line, shownAt: Date.now() },
          })
        }
      } catch {}
    }
  } finally {
    state.inFlightExplain.delete(sessionId)
    engine.ui.invalidate('ui.render')
  }
}

async function maybePropose(engine: EngineInterface, state: RuntimeState, turnId: string): Promise<void> {
  let lockedSessionId: string | null = null
  try {
    const surfaces = await engine.session.surfaces()
    if (!Array.isArray(surfaces) || surfaces.length === 0) return

    const sessionId = await engine.session.id()
    state.endedSessions.delete(sessionId)
    if (state.inFlightPropose.has(sessionId)) return
    if (await isBuiltinRegistered(engine, state, sessionId)) return

    const initialSessions = readSessions(await engine.store.get('sessions'))
    const initial = findSession(initialSessions, sessionId)
    if (initial?.view || (turnId && initial?.offeredTurn === turnId)) return

    state.inFlightPropose.add(sessionId)
    lockedSessionId = sessionId

    const seen = readStringList(await engine.store.get('seen'))
    const known = readStringList(await engine.store.get('known'))
    const reply = await engine.model.fork({
      prompt: buildProposePrompt(seen, known),
      effort: 'low',
    })
    if (!reply?.isAnswered || state.endedSessions.has(sessionId)) return

    const parsed = parseProposal(reply.text)
    if (parsed.kind !== 'line') return

    const latestSeen = readStringList(await engine.store.get('seen'))
    const latestKnown = readStringList(await engine.store.get('known'))
    const key = normalizeKey(parsed.line)
    if ([...latestSeen, ...latestKnown].some((item) => normalizeKey(item) === key)) return

    const latestSessions = readSessions(await engine.store.get('sessions'))
    const latest = findSession(latestSessions, sessionId)
    if (latest?.view || (turnId && latest?.offeredTurn === turnId)) return

    await engine.store.set('seen', appendUnique(latestSeen, parsed.line))
    await engine.store.set('sessions', upsertSession(latestSessions, {
      ...(latest ?? { id: sessionId }),
      id: sessionId,
      ...(turnId ? { offeredTurn: turnId } : {}),
      view: { kind: 'offer', line: parsed.line, shownAt: Date.now() },
    }))
    engine.ui.invalidate('ui.render')
  } catch {
    // Background observer stays silent on surface, fork, or store errors.
  } finally {
    if (lockedSessionId !== null) state.inFlightPropose.delete(lockedSessionId)
  }
}

export function register(on: On) {
  const state = createRuntimeState()

  on('turn.step', async function* ($, e, next) {
    if (e.agentId === undefined && e.index > 0 && e.index % CHECK_EVERY === 0) {
      void maybePropose($, state, e.turnId ?? '')
    }
    return yield* next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    try {
      const sessionId = await $.session.id()
      if (await isBuiltinRegistered($, state, sessionId)) return next(e)

      const sessions = readSessions(await $.store.get('sessions'))
      const stored = findSession(sessions, sessionId)?.view
      if (!stored) return next(e)
      if (e.props.hasSurvey && stored.kind !== 'explained') return next(e)

      const view: RenderView = state.inFlightExplain.has(sessionId) && stored.kind !== 'explained'
        ? { kind: 'explaining', line: stored.line }
        : stored

      return renderAbovePrompt($.ui.resolve(e) as AbovePromptUI, view, {
        onLearnMore: () => { void explainLine($, state, sessionId, stored.line) },
        onKnown: () => { void markKnown($, state, sessionId, stored.line) },
        onDismiss: () => { void clearView($, state, sessionId) },
      })
    } catch {
      return next(e)
    }
  })

  on('session.end', async ($, e, next) => {
    if (e.reason !== 'unload') {
      state.endedSessions.add(e.sessionId)
      state.builtinActive.delete(e.sessionId)
      state.inFlightExplain.delete(e.sessionId)
      try {
        const sessions = readSessions(await $.store.get('sessions'))
        if (findSession(sessions, e.sessionId)?.view) {
          await updateSession($, e.sessionId, { view: undefined })
        }
      } catch {}
    }
    return next(e)
  })
}
