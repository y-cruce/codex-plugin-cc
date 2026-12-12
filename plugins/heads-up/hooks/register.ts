import type { EngineInterface, On } from 'claude-code'
import {
  asksAboutNotes,
  buildExplainPrompt,
  buildProposePrompt,
  DEFAULT_TAG,
  fitCards,
  lineKey,
  parseExplanation,
  parseProposal,
  respondDraft,
  switchNote,
  tagOf,
} from './prompt.ts'
import type { DebugCheck, ExplanationCard, NoteTag } from './prompt.ts'
import {
  renderAsked,
  renderExplained,
  renderExplaining,
  renderFailed,
  renderOffer,
  renderWithDebug,
  viewActions,
} from './view.ts'
import type { AbovePromptUI, StoredView, ViewActionId } from './view.ts'

export const CHECK_EVERY = 6
export const CLEAR_AFTER_PROMPTS = 2
export const TYPED_PAST_FREE = 2
export const LOOKS_TO_SKIP_MAX = 16
export const HISTORY_MAX = 50
export const OFFERED_MAX = 20
export const SESSIONS_MAX = 32
export const CHECKS_KEPT = 3
export const ASKED_MS = 20_000
export const SHOWN_KEEP_MS = 259_200_000
export const PLUGIN_NAME = 'heads-up'
export const BUILTIN_PLUGIN_NAME = 'cc-plugin-you-should-know'
export const DEBUG_ENV = 'HEADS_UP_DEBUG'

const RESPOND_BOX_BUSY = '输入框里还有内容。请先发送或清空，然后再试。'
const RESPOND_BLOCKED = '当前有弹窗未关闭。请先处理或关闭后再试。'
const RESPOND_NOT_FILLED = '无法把这条提示填入输入框。如果框里有内容，请先发送或清空后再试。'
const RESPOND_NOT_SENT = '没能把这条提示发到主对话，可以再点一次。'

const UNANSWERED_OUTCOMES: Record<string, string> = {
  'nothing-to-fork': 'none',
  'empty-reply': 'none',
  'api-error': 'api_error',
  aborted: 'aborted',
}

type TimerHandle = { cancel: () => void }

type SessionEntry = {
  id: string
  askedTurn?: string
  offeredTurn?: string
  tag?: NoteTag
  view?: StoredView
  checked?: number
  checks?: DebugCheck[]
}

type PendingPrompt = {
  origin: string
  count: number
}

type RuntimeState = {
  inFlightPropose: Set<string>
  inFlightExplain: Set<string>
  inFlightRespond: Set<string>
  askedTimers: Map<string, TimerHandle>
  pendingPrompts: Map<string, PendingPrompt>
  endedSessions: Set<string>
  classicOtherSessions: Set<string>
  seenSurfaces: Set<string>
  bridgeSessions: Set<string>
  sessionOffered: Map<string, string[]>
  builtinActive: Map<string, boolean>
  aboutOpen: Map<string, string>
}

function createRuntimeState(): RuntimeState {
  return {
    inFlightPropose: new Set<string>(),
    inFlightExplain: new Set<string>(),
    inFlightRespond: new Set<string>(),
    askedTimers: new Map<string, TimerHandle>(),
    pendingPrompts: new Map<string, PendingPrompt>(),
    endedSessions: new Set<string>(),
    classicOtherSessions: new Set<string>(),
    seenSurfaces: new Set<string>(),
    bridgeSessions: new Set<string>(),
    sessionOffered: new Map<string, string[]>(),
    builtinActive: new Map<string, boolean>(),
    aboutOpen: new Map<string, string>(),
  }
}

export function storedCount(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0
}

export function looksToSkipAfter(typedPast: number): number {
  return typedPast <= TYPED_PAST_FREE ? 0 : Math.min(LOOKS_TO_SKIP_MAX, 2 ** (typedPast - TYPED_PAST_FREE - 1))
}

function readStringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

function isDebugCheck(value: unknown): value is DebugCheck {
  if (!value || typeof value !== 'object') return false
  const c = value as Record<string, unknown>
  return Number.isFinite(c.number) && Number.isFinite(c.step) && Number.isFinite(c.latencyMs) && Number.isFinite(c.at) && typeof c.outcome === 'string'
}

function readChecks(value: unknown): DebugCheck[] {
  return Array.isArray(value) ? value.filter(isDebugCheck).slice(-CHECKS_KEPT) : []
}

function isStoredView(value: unknown): value is StoredView {
  if (!value || typeof value !== 'object') return false
  const v = value as Record<string, unknown>
  switch (v.kind) {
    case 'offer':
      return typeof v.line === 'string' && typeof v.shownAt === 'number'
    case 'explaining':
      return typeof v.line === 'string' && typeof v.iteration === 'number'
    case 'explained':
      return typeof v.line === 'string' && typeof v.text === 'string' && typeof v.iteration === 'number' && typeof v.shownAt === 'number'
    case 'asked':
      return typeof v.line === 'string' && typeof v.shownAt === 'number'
    case 'failed':
      return v.reason === 'explain'
    default:
      return false
  }
}

function isOpenView(view: StoredView | undefined): view is Extract<StoredView, { kind: 'offer' | 'explained' }> {
  return view?.kind === 'offer' || view?.kind === 'explained'
}

function isSameShowing(a: StoredView | undefined, b: StoredView | undefined): boolean {
  return isOpenView(a) && isOpenView(b) && a.kind === b.kind && a.shownAt === b.shownAt
}

function isUnattendedInFlight(view: StoredView | undefined, sessionId: string, inFlight: ReadonlySet<string>): boolean {
  return view?.kind === 'explaining' && !inFlight.has(sessionId)
}

function readSessions(value: unknown): SessionEntry[] {
  if (!Array.isArray(value)) return []
  const out: SessionEntry[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    if (typeof rec.id !== 'string') continue
    const checks = readChecks(rec.checks)
    out.push({
      id: rec.id,
      ...(typeof rec.askedTurn === 'string' ? { askedTurn: rec.askedTurn } : {}),
      ...(typeof rec.offeredTurn === 'string' ? { offeredTurn: rec.offeredTurn } : {}),
      ...(typeof rec.tag === 'string' ? { tag: tagOf(rec.tag) } : {}),
      ...(isStoredView(rec.view) ? { view: rec.view } : {}),
      ...(typeof rec.checked === 'number' ? { checked: storedCount(rec.checked) } : {}),
      ...(checks.length > 0 ? { checks } : {}),
    })
  }
  return out
}

function findSession(entries: readonly SessionEntry[], sessionId: string): SessionEntry | undefined {
  return entries.find((entry) => entry.id === sessionId)
}

export function upsertSession(entries: readonly SessionEntry[], nextEntry: SessionEntry, now = Date.now()): SessionEntry[] {
  const rest = entries.filter((entry) => entry.id !== nextEntry.id)
  const excess = 1 + rest.length - SESSIONS_MAX
  if (excess <= 0) return [nextEntry, ...rest]
  const isProtected = (entry: SessionEntry) =>
    isOpenView(entry.view) && entry.view.shownAt !== undefined && now - entry.view.shownAt < SHOWN_KEEP_MS
  const oldestFirst = [...rest].reverse()
  const evicted = new Set([
    ...oldestFirst.filter((entry) => !isProtected(entry)),
    ...oldestFirst.filter(isProtected),
  ].slice(0, excess))
  return [nextEntry, ...rest.filter((entry) => !evicted.has(entry))]
}

function clearSessionViewInList(entries: readonly SessionEntry[], sessionId: string): SessionEntry[] {
  return entries.map((entry) => {
    if (entry.id !== sessionId) return entry
    const copy = { ...entry }
    delete copy.view
    return copy
  })
}

function aboutKeyOf(view: { line: string; shownAt?: number }): string {
  return `${view.shownAt ?? 'unstamped'} ${view.line}`
}

function drawsBand(surfaces: readonly string[], seenSurfaces: ReadonlySet<string>): boolean {
  return surfaces.some((surface) => surface === 'terminal' || seenSurfaces.has(surface))
}

function isBandWatched(surfaces: readonly string[], seenSurfaces: ReadonlySet<string>, isBridge: boolean): boolean {
  const filtered = isBridge ? surfaces.filter((s) => s !== 'terminal') : surfaces
  return drawsBand(filtered, seenSurfaces)
}

function isPersonPrompt(originKind: string): boolean {
  return originKind === 'composer' || originKind === 'bridge'
}

function parseBoolEnv(raw: string | undefined): boolean {
  return raw !== undefined && ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase())
}

async function isDebugEnabled(engine: EngineInterface): Promise<boolean> {
  try {
    return parseBoolEnv(await engine.env.get('HEADS_UP_DEBUG'))
  } catch {
    return false
  }
}

async function isCloudSession(engine: EngineInterface): Promise<boolean> {
  try {
    return parseBoolEnv(await engine.env.get('CLAUDE_CODE_REMOTE'))
  } catch {
    return false
  }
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

function toggleAboutOpen(state: RuntimeState, sessionId: string, key: string): void {
  const current = state.aboutOpen.get(sessionId)
  if (current === key) state.aboutOpen.delete(sessionId)
  else state.aboutOpen.set(sessionId, key)
}

async function updateSession(engine: EngineInterface, sessionId: string, patch: Partial<SessionEntry>): Promise<void> {
  const sessions = readSessions(await engine.store.get('sessions'))
  const current = findSession(sessions, sessionId) ?? { id: sessionId }
  const updated: SessionEntry = { ...current, ...patch, id: sessionId }
  if (patch.view === undefined && 'view' in patch) delete updated.view
  await engine.store.set('sessions', upsertSession(sessions, updated))
}

async function clearView(engine: EngineInterface, sessionId: string): Promise<void> {
  try {
    await updateSession(engine, sessionId, { view: undefined })
    engine.ui.invalidate('ui.render')
  } catch {
    // Ignore background store errors.
  }
}

async function markKnown(engine: EngineInterface, line: string): Promise<void> {
  const known = readStringList(await engine.store.get('known'))
  if (!known.some((item) => item.toLowerCase() === line.toLowerCase())) {
    await engine.store.set('known', [...known, line].slice(-HISTORY_MAX))
  }
}

async function markKnownAndClear(engine: EngineInterface, sessionId: string, line: string): Promise<void> {
  try {
    await markKnown(engine, line)
  } catch {
    // Clearing the view still proceeds even if persisting known fails.
  } finally {
    await clearView(engine, sessionId)
  }
}

async function resetBackoff(engine: EngineInterface): Promise<void> {
  try {
    if (storedCount(await engine.store.get('typedPastInARow')) > 0) {
      await engine.store.set('typedPastInARow', 0)
      await engine.store.set('looksToSkip', 0)
    }
  } catch {
    // Ignore store errors when resetting backoff.
  }
}

async function expireAsked(engine: EngineInterface, state: RuntimeState, sessionId: string): Promise<void> {
  state.askedTimers.delete(sessionId)
  try {
    const sessions = readSessions(await engine.store.get('sessions'))
    if (findSession(sessions, sessionId)?.view?.kind !== 'asked') return
    await clearView(engine, sessionId)
  } catch {
    // Ignore errors on timeout cleanup.
  }
}

async function enterAsked(engine: EngineInterface, state: RuntimeState, sessionId: string, line: string, iteration?: number): Promise<void> {
  try {
    await updateSession(engine, sessionId, {
      view: {
        kind: 'asked',
        line,
        ...(iteration !== undefined ? { iteration } : {}),
        shownAt: Date.now(),
      },
    })
    engine.ui.invalidate('ui.render')
    state.askedTimers.get(sessionId)?.cancel()
    state.askedTimers.set(sessionId, engine.clock.after(ASKED_MS, () => {
      void expireAsked(engine, state, sessionId)
    }))
  } catch {
    // Ignore errors when entering asked state.
  }
}

async function showExplained(engine: EngineInterface, state: RuntimeState, sessionId: string, line: string, text: string, iteration: number): Promise<void> {
  try {
    await updateSession(engine, sessionId, {
      view: { kind: 'explained', line, text, iteration, shownAt: Date.now() },
    })
    state.pendingPrompts.delete(sessionId)
    engine.ui.invalidate('ui.render')
  } catch {
    // Ignore store errors.
  }
}

async function showFailedExplain(engine: EngineInterface, sessionId: string): Promise<void> {
  try {
    await updateSession(engine, sessionId, { view: { kind: 'failed', reason: 'explain' } })
    engine.ui.invalidate('ui.render')
  } catch {
    // Ignore store errors.
  }
}

async function explainFallback(engine: EngineInterface, state: RuntimeState, sessionId: string, line: string): Promise<void> {
  if (state.inFlightExplain.has(sessionId)) return
  state.inFlightExplain.add(sessionId)
  try {
    await updateSession(engine, sessionId, { view: { kind: 'explaining', line, iteration: 1 } })
    engine.ui.invalidate('ui.render')
    const reply = await engine.model.fork({ prompt: buildExplainPrompt(line) }).catch(() => undefined)
    const text = reply?.isAnswered ? reply.text.trim() : ''
    if (reply?.isAnswered && parseExplanation(text).length > 0) {
      await showExplained(engine, state, sessionId, line, text, 1)
    } else {
      await showFailedExplain(engine, sessionId)
    }
  } catch {
    await showFailedExplain(engine, sessionId)
  } finally {
    state.inFlightExplain.delete(sessionId)
  }
}

async function respondInMainSession(
  engine: EngineInterface,
  state: RuntimeState,
  sessionId: string,
  surface: string,
  line: string,
  cards: readonly ExplanationCard[],
  tag: NoteTag,
): Promise<void> {
  if (state.inFlightRespond.has(sessionId)) return
  state.inFlightRespond.add(sessionId)
  try {
    const draftText = respondDraft(line, cards, tag)
    const existing = await engine.prompt.read().catch(() => undefined)
    const trimmed = existing?.text.trim() ?? ''
    const canAppend = surface === 'desktop' && trimmed !== '' && !/^[/!]/.test(trimmed)

    if (!canAppend && trimmed !== '') {
      engine.ui.toast(RESPOND_BOX_BUSY)
      engine.ui.invalidate('ui.render')
      return
    }

    const filled = await engine.prompt.fill(
      canAppend
        ? { text: `\n\n${draftText}\n\n`, mode: 'append' }
        : { text: `${draftText}\n\n`, mode: 'replace' },
    ).catch(() => undefined)

    if (filled?.isFilled === true) {
      await resetBackoff(engine)
      await markKnownAndClear(engine, sessionId, line)
      return
    }

    if (trimmed !== '') {
      engine.ui.toast(RESPOND_BOX_BUSY)
      engine.ui.invalidate('ui.render')
      return
    }

    if (filled?.refusal !== 'no_composer') {
      engine.ui.toast(filled?.refusal === 'dialog' ? RESPOND_BLOCKED : RESPOND_NOT_FILLED)
      engine.ui.invalidate('ui.render')
      return
    }

    const submitted = await engine.prompt.submit({ text: draftText }).catch(() => undefined)
    if (submitted === undefined || submitted.drop !== undefined) {
      engine.ui.toast(RESPOND_NOT_SENT)
      engine.ui.invalidate('ui.render')
      return
    }
    await resetBackoff(engine)
    await markKnownAndClear(engine, sessionId, line)
  } catch {
    // Ignore errors in background button callback.
  } finally {
    state.inFlightRespond.delete(sessionId)
  }
}

async function cleanupUnattendedView(engine: EngineInterface, state: RuntimeState, sessionId: string): Promise<StoredView | null> {
  const sessions = readSessions(await engine.store.get('sessions'))
  const entry = findSession(sessions, sessionId)
  const view = entry?.view
  if (isUnattendedInFlight(view, sessionId, state.inFlightExplain)) {
    await updateSession(engine, sessionId, { view: undefined })
    engine.ui.invalidate('ui.render')
    return null
  }
  return view ?? null
}

async function handleMainStep(
  engine: EngineInterface,
  state: RuntimeState,
  stepIndex: number,
  turnId: string,
  surfaces: readonly string[],
): Promise<void> {
  let lockedSessionId: string | null = null
  try {
    const sessionId = await engine.session.id()
    state.endedSessions.delete(sessionId)

    const pending = stepIndex === 0 ? state.pendingPrompts.get(sessionId) : undefined
    if (stepIndex === 0) state.pendingPrompts.delete(sessionId)

    if (await isBuiltinRegistered(engine, state, sessionId)) return

    let sessions = readSessions(await engine.store.get('sessions'))
    let entry = findSession(sessions, sessionId)
    let view: StoredView | null = entry?.view ?? null

    if (isUnattendedInFlight(view ?? undefined, sessionId, state.inFlightExplain)) {
      view = await cleanupUnattendedView(engine, state, sessionId)
      sessions = readSessions(await engine.store.get('sessions'))
      entry = findSession(sessions, sessionId)
    }

    if (stepIndex === 0) {
      if (view?.kind === 'asked') {
        state.askedTimers.get(sessionId)?.cancel()
        state.askedTimers.delete(sessionId)
        await clearView(engine, sessionId)
      }
      if (isOpenView(view ?? undefined) && pending !== undefined) {
        const freshSessions = readSessions(await engine.store.get('sessions'))
        const freshEntry = findSession(freshSessions, sessionId)
        const freshView = freshEntry?.view
        if (!isOpenView(freshView) || !isSameShowing(freshView, view ?? undefined)) return
        const survived = storedCount(freshView.promptsSurvived) + pending.count
        const keep = freshView.kind === 'explained' || survived < CLEAR_AFTER_PROMPTS
        const nextEntry: SessionEntry = { ...(freshEntry ?? { id: sessionId }), id: sessionId }
        if (keep) nextEntry.view = { ...freshView, promptsSurvived: survived }
        else delete nextEntry.view
        await engine.store.set('sessions', upsertSession(freshSessions, nextEntry))
        if (keep) return
        engine.ui.invalidate('ui.render')
        const typedPast = storedCount(await engine.store.get('typedPastInARow')) + 1
        await engine.store.set('typedPastInARow', typedPast)
        await engine.store.set('looksToSkip', looksToSkipAfter(typedPast))
      }
      return
    }

    const skip = !(stepIndex > 0 && stepIndex % CHECK_EVERY === 0)
      || (turnId !== '' && entry?.offeredTurn === turnId)
      || view !== null
      || !isBandWatched(surfaces, state.seenSurfaces, state.bridgeSessions.has(sessionId))
    if (skip) return

    if (state.inFlightPropose.has(sessionId)) return

    const toSkip = Math.min(LOOKS_TO_SKIP_MAX, storedCount(await engine.store.get('looksToSkip')))
    if (toSkip > 0) {
      await engine.store.set('looksToSkip', toSkip - 1)
      return
    }

    state.inFlightPropose.add(sessionId)
    lockedSessionId = sessionId

    await updateSession(engine, sessionId, { askedTurn: turnId })

    const seen = readStringList(await engine.store.get('seen'))
    const known = readStringList(await engine.store.get('known'))
    const offered = state.sessionOffered.get(sessionId) ?? []
    const knownKeys = new Set(known.map(lineKey))
    const offeredKnown = offered.filter((item) => knownKeys.has(lineKey(item)))
    const debugEnabled = await isDebugEnabled(engine)

    const startedAt = Date.now()
    let outcome = 'error'

    try {
      const reply = await engine.model.fork({ prompt: buildProposePrompt(offered, offeredKnown) })
      if (reply.isAnswered === false) {
        outcome = UNANSWERED_OUTCOMES[reply.reason] ?? 'api_error'
      } else {
        const parsed = parseProposal(reply.text)
        if (parsed.kind !== 'line') {
          outcome = parsed.kind === 'none' ? 'none' : 'parse_failed'
        } else {
          const key = lineKey(parsed.line)
          const nextOffered = [...offered.filter((item) => lineKey(item) !== key), parsed.line].slice(-OFFERED_MAX)
          if ([...seen, ...known].some((item) => lineKey(item) === key)) {
            state.sessionOffered.set(sessionId, nextOffered)
            outcome = 'deduped'
          } else {
            const latestSessions = readSessions(await engine.store.get('sessions'))
            const latest = findSession(latestSessions, sessionId)
            const isDue = latest?.askedTurn === turnId && !state.endedSessions.has(sessionId)
            if (!isDue) {
              outcome = 'stale'
            } else {
              await engine.store.set('seen', [...seen, parsed.line].slice(-HISTORY_MAX))
              await engine.store.set('sessions', upsertSession(latestSessions, {
                ...(latest ?? { id: sessionId }),
                id: sessionId,
                offeredTurn: turnId,
                tag: parsed.tag,
                view: {
                  kind: 'offer',
                  line: parsed.line,
                  ...(parsed.explanation !== undefined ? { explanation: parsed.explanation } : {}),
                  shownAt: Date.now(),
                },
              }))
              state.sessionOffered.set(sessionId, nextOffered)
              state.pendingPrompts.delete(sessionId)
              engine.ui.invalidate('ui.render')
              outcome = 'shown'
            }
          }
        }
      }
    } catch {
      outcome = 'error'
    }

    if (debugEnabled) {
      try {
        const latestSessions = readSessions(await engine.store.get('sessions'))
        const latest = findSession(latestSessions, sessionId)
        const nextNum = (latest?.checked ?? 0) + 1
        const nextChecks = [...readChecks(latest?.checks), {
          number: nextNum,
          step: stepIndex,
          outcome,
          latencyMs: Date.now() - startedAt,
          at: Date.now(),
        }].slice(-CHECKS_KEPT)
        await updateSession(engine, sessionId, { checked: nextNum, checks: nextChecks })
        engine.ui.invalidate('ui.render')
      } catch {
        // Ignore debug write errors.
      }
    }
  } catch {
    // Background observer stays silent on errors.
  } finally {
    if (lockedSessionId !== null) state.inFlightPropose.delete(lockedSessionId)
  }
}

type ViewActionContext = {
  sessionId: string
  surface: string
  tag: NoteTag
  view: StoredView
  parsedCards?: readonly ExplanationCard[]
}

async function runViewAction(
  engine: EngineInterface,
  state: RuntimeState,
  ctx: ViewActionContext,
  actionId: ViewActionId,
): Promise<void> {
  const { sessionId, surface, tag, view } = ctx
  try {
    if (view.kind === 'offer') {
      if (actionId === 'learn_more') {
        await resetBackoff(engine)
        if (view.explanation !== undefined && parseExplanation(view.explanation).length > 0) {
          await showExplained(engine, state, sessionId, view.line, view.explanation, 1)
        } else {
          await explainFallback(engine, state, sessionId, view.line)
        }
        return
      }
      if (actionId === 'known') {
        await resetBackoff(engine)
        await markKnownAndClear(engine, sessionId, view.line)
        return
      }
      if (actionId === 'toggle_about') {
        toggleAboutOpen(state, sessionId, aboutKeyOf(view))
        engine.ui.invalidate('ui.render')
        return
      }
      if (actionId === 'dismiss') {
        await resetBackoff(engine)
        await enterAsked(engine, state, sessionId, view.line)
      }
      return
    }

    if (view.kind === 'explained') {
      if (actionId === 'understood') {
        await resetBackoff(engine)
        await markKnownAndClear(engine, sessionId, view.line)
        return
      }
      if (actionId === 'chat') {
        const cards = ctx.parsedCards ?? parseExplanation(view.text)
        await respondInMainSession(engine, state, sessionId, surface, view.line, cards, tag)
        return
      }
      if (actionId === 'dismiss') {
        await resetBackoff(engine)
        await enterAsked(engine, state, sessionId, view.line, view.iteration)
      }
      return
    }

    if (view.kind === 'asked') {
      state.askedTimers.get(sessionId)?.cancel()
      state.askedTimers.delete(sessionId)
      if (actionId === 'helpful') {
        await resetBackoff(engine)
        await markKnownAndClear(engine, sessionId, view.line)
        return
      }
      if (actionId === 'not_relevant' || actionId === 'not_understood') {
        await resetBackoff(engine)
        await clearView(engine, sessionId)
        return
      }
      if (actionId === 'dismiss') {
        await expireAsked(engine, state, sessionId)
      }
      return
    }

    if (view.kind === 'failed' && actionId === 'failed_ok') {
      await clearView(engine, sessionId)
    }
  } catch {
    // Never propagate errors from background view actions.
  }
}

type PromptSubmitOutcome =
  | { kind: 'pass' }
  | { kind: 'context'; context: string[] }
  | { kind: 'drop'; drop: string }

async function handlePromptSubmit(
  engine: EngineInterface,
  state: RuntimeState,
  event: { text: string; origin: { kind: string }; command?: unknown; context?: readonly string[] },
): Promise<PromptSubmitOutcome> {
  if (!isPersonPrompt(event.origin.kind)) return { kind: 'pass' }
  try {
    const surfaces = await engine.session.surfaces()
    if (!Array.isArray(surfaces) || surfaces.length === 0) return { kind: 'pass' }
    const sessionId = await engine.session.id()
    if (await isBuiltinRegistered(engine, state, sessionId)) return { kind: 'pass' }

    if (event.command === undefined) {
      const normalized = event.text.trim().normalize('NFKC')
      if (/^[0-9]$/.test(normalized)) {
        const sessions = readSessions(await engine.store.get('sessions'))
        const entry = findSession(sessions, sessionId)
        let view: StoredView | null = entry?.view ?? null
        if (isUnattendedInFlight(view ?? undefined, sessionId, state.inFlightExplain)) {
          view = await cleanupUnattendedView(engine, state, sessionId)
        }
        if (view !== null) {
          const userType = await engine.env.get('USER_TYPE').catch(() => undefined)
          const showAbout = userType !== 'external'
          const isAboutOpen = showAbout && view.kind === 'offer' && state.aboutOpen.get(sessionId) === aboutKeyOf(view)
          const matched = viewActions(view, { showAbout, isAboutOpen }).find((action) => action.hotkey === normalized)
          if (matched) {
            const surface = surfaces.includes('desktop') ? 'desktop' : (surfaces[0] ?? 'desktop')
            const tag: NoteTag = entry?.tag ?? DEFAULT_TAG
            void runViewAction(engine, state, { sessionId, surface, tag, view }, matched.id)
            return {
              kind: 'drop',
              drop: `heads-up：已按「${matched.label}」。只发送一个数字会按下提示上的对应按钮，不会发给 Claude。`,
            }
          }
        }
      }
    }

    const prevCount = state.pendingPrompts.get(sessionId)?.count ?? 0
    state.pendingPrompts.set(sessionId, { origin: event.origin.kind, count: prevCount + 1 })
    if (event.origin.kind === 'bridge') state.bridgeSessions.add(sessionId)
    else state.bridgeSessions.delete(sessionId)

    if (
      event.command === undefined
      && asksAboutNotes(event.text)
      && isBandWatched(surfaces, state.seenSurfaces, event.origin.kind === 'bridge')
    ) {
      const isCloud = await isCloudSession(engine)
      return { kind: 'context', context: [...(event.context ?? []), switchNote(isCloud ? 'cloud' : 'app')] }
    }
  } catch {
    // Never fail user prompt submission.
  }
  return { kind: 'pass' }
}

async function handleDetach(engine: EngineInterface, state: RuntimeState): Promise<void> {
  try {
    const active = new Set<string>(await engine.session.surfaces())
    for (const surface of state.seenSurfaces) {
      if (!active.has(surface)) state.seenSurfaces.delete(surface)
    }
  } catch {
    // Ignore detach lookup errors.
  }
}

async function handleSessionEnd(engine: EngineInterface, state: RuntimeState, sessionId: string, reason: string): Promise<void> {
  if ((reason === 'other' && !state.classicOtherSessions.delete(sessionId)) || reason === 'unload') return
  state.endedSessions.add(sessionId)
  state.bridgeSessions.delete(sessionId)
  state.sessionOffered.delete(sessionId)
  state.builtinActive.delete(sessionId)
  state.inFlightExplain.delete(sessionId)
  state.aboutOpen.delete(sessionId)
  state.askedTimers.get(sessionId)?.cancel()
  state.askedTimers.delete(sessionId)
  try {
    const sessions = readSessions(await engine.store.get('sessions'))
    const view = findSession(sessions, sessionId)?.view
    if (isOpenView(view)) {
      await engine.store.set('sessions', clearSessionViewInList(sessions, sessionId))
    }
  } catch {
    // Ignore store cleanup errors on session end.
  }
}

async function handleRenderAbovePrompt(
  engine: EngineInterface,
  state: RuntimeState,
  ui: AbovePromptUI,
  surface: string,
  props: { hasSurvey?: boolean; bodyColumns?: number },
): Promise<{ handled: false } | { handled: true; element: ReturnType<typeof renderOffer> }> {
  const sessionId = await engine.session.id()
  state.seenSurfaces.add(surface)
  if (await isBuiltinRegistered(engine, state, sessionId)) return { handled: false }

  let sessions = readSessions(await engine.store.get('sessions'))
  let entry = findSession(sessions, sessionId)
  let view: StoredView | null = entry?.view ?? null

  if (isUnattendedInFlight(view ?? undefined, sessionId, state.inFlightExplain)) {
    view = await cleanupUnattendedView(engine, state, sessionId)
    sessions = readSessions(await engine.store.get('sessions'))
    entry = findSession(sessions, sessionId)
  }

  if (props.hasSurvey && view?.kind !== 'explained') return { handled: false }

  const tag: NoteTag = entry?.tag ?? DEFAULT_TAG
  const debugEnabled = await isDebugEnabled(engine)
  const debugChecks = debugEnabled ? readChecks(entry?.checks) : []
  const userType = await engine.env.get('USER_TYPE').catch(() => undefined)
  const isExternal = userType === 'external'

  let body: ReturnType<typeof renderOffer> | null = null

  if (view !== null) {
    let clicked = false
    const dispatchAction = (ctx: ViewActionContext) => (actionId: ViewActionId) => {
      if (actionId !== 'toggle_about') {
        if (clicked) return
        clicked = true
      }
      void runViewAction(engine, state, ctx, actionId)
    }

    if (view.kind === 'explaining') {
      body = renderExplaining(ui)
    } else if (view.kind === 'failed') {
      body = renderFailed(ui, view, dispatchAction({ sessionId, surface, tag, view }))
    } else if (view.kind === 'asked') {
      body = renderAsked(ui, {
        view,
        onAction: dispatchAction({ sessionId, surface, tag, view }),
      })
    } else if (view.kind === 'explained') {
      const parsedCards = parseExplanation(view.text)
      const cards = fitCards(parsedCards, props.bodyColumns)
      body = renderExplained(ui, {
        tag,
        view,
        cards,
        surface,
        onAction: props.hasSurvey ? null : dispatchAction({ sessionId, surface, tag, view, parsedCards }),
      })
    } else if (view.kind === 'offer') {
      const aboutKey = aboutKeyOf(view)
      const aboutOpenValue = state.aboutOpen.get(sessionId)
      const showAbout = !isExternal
      body = renderOffer(ui, {
        tag,
        view,
        surface,
        showAbout,
        isAboutOpen: showAbout && aboutOpenValue === aboutKey,
        onAction: dispatchAction({ sessionId, surface, tag, view }),
      })
    }
  }

  if (debugChecks.length > 0 && !props.hasSurvey) {
    return { handled: true, element: renderWithDebug(ui, debugChecks, body) }
  }
  if (body !== null) return { handled: true, element: body }
  return { handled: false }
}

export function register(on: On) {
  const state = createRuntimeState()

  on('prompt.submit', async ($, e, next) => {
    const outcome = await handlePromptSubmit($, state, e)
    if (outcome.kind === 'drop') return { drop: outcome.drop }
    return next(outcome.kind === 'context' ? { ...e, context: outcome.context } : e)
  })

  on('turn.step', async function* ($, e, next) {
    if (e.agentId === undefined) {
      void $.session.surfaces().then(async (surfaces) => {
        if (!Array.isArray(surfaces) || surfaces.length === 0) return
        if (drawsBand(surfaces, state.seenSurfaces)) {
          await handleMainStep($, state, e.index, e.turnId ?? '', surfaces)
        }
      }).catch(() => {})
    }
    return yield* next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    try {
      const ui = $.ui.resolve(e) as AbovePromptUI
      const result = await handleRenderAbovePrompt($, state, ui, e.surface, e.props)
      return result.handled ? result.element : next(e)
    } catch {
      return next(e)
    }
  })

  on('session.detach', async ($, e, next) => {
    await handleDetach($, state)
    return next(e)
  })

  on('classic.SessionEnd', { reason: 'other' }, ($, e, next) => {
    state.classicOtherSessions.add(e.session_id)
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    await handleSessionEnd($, state, e.sessionId, e.reason)
    return next(e)
  })
}
