import type { EngineInterface, PromptSubmitInput, Register } from 'claude-code'

export type Level = 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export type Ceiling = 'high' | 'xhigh' | 'max'
type Label = 'routine' | 'hard' | 'very hard'

const ORDER: readonly Level[] = ['low', 'medium', 'high', 'xhigh', 'max']
const rank = (level: Level) => ORDER.indexOf(level)
const lower = (a: Level, b: Level) => (rank(a) <= rank(b) ? a : b)

// Shorter requests ("yes", "go on") continue the earlier work, so they keep its level.
const MIN_REQUEST_LENGTH = 15
const REQUEST_ROOM = 1500
const PREVIOUS_ROOM = 300
// How long a turn's first request waits for the classifier before it goes out at the session's level.
const WAIT_MS = 4000

export const LABELS: readonly Label[] = ['routine', 'hard', 'very hard']

/** What a label raises the turn to: routine nothing, hard high, very hard the ceiling. */
export function labelLevel(label: string | undefined, ceiling: Ceiling): Level | null {
  if (label === 'hard') return lower('high', ceiling)
  if (label === 'very hard') return ceiling
  return null
}

export function isTypedRequest(e: Pick<PromptSubmitInput, 'text' | 'origin' | 'command' | 'isMeta'>): boolean {
  const text = e.text.trim()
  // `sdk` is how T3 Code and other Agent SDK hosts send what the person typed.
  return ['composer', 'bridge', 'sdk'].includes(e.origin.kind) && !e.command && !e.isMeta && !text.startsWith('/') && text.length >= MIN_REQUEST_LENGTH
}

export function classifierText(previous: string | undefined, request: string): string {
  return [
    'Classify how much reasoning a coding agent needs for the new request from its user.',
    '- routine: a question, a lookup, a status check, running a command, a small or mechanical edit, a follow-up that continues work already understood.',
    '- hard: a change across several files, debugging a failure whose cause is unclear, a code review, a plan or design with trade-offs.',
    '- very hard: a bug earlier attempts did not fix, a security-sensitive change, architecture across systems, or a request saying the work is stuck or failed again.',
    'When unsure, answer routine.',
    '',
    ...(previous ? [`The user's previous request, for context: ${previous.slice(0, PREVIOUS_ROOM)}`, ''] : []),
    `New request: ${request.slice(0, REQUEST_ROOM)}`,
  ].join('\n')
}

export function ceilingOption(value: unknown): Ceiling {
  return value === 'high' || value === 'xhigh' || value === 'max' ? value : 'xhigh'
}

/** The level to send instead of the session's, or undefined to send the session's own. */
export function raisedLevel(floor: Level, picked: Level | null): Level | undefined {
  return picked && rank(picked) > rank(floor) ? picked : undefined
}

const isLevel = (value: unknown): value is Level => typeof value === 'string' && (ORDER as readonly string[]).includes(value)

/** The level for one request: null, the session's own, when the classifier fails or names no label. */
async function classify($: EngineInterface, request: string, earlier: string | undefined, ceiling: Ceiling): Promise<Level | null> {
  const label = await $.model.classify(classifierText(earlier, request), [...LABELS], { model: 'haiku' }).catch(() => undefined)
  return labelLevel(label, ceiling)
}

export const register: Register = (on, options) => {
  const ceiling = ceilingOption(options.ceiling)
  // A prompt on its way in: the text it entered with once its prompt hooks passed it, whether the person
  // typed it, and whether it was sent while no turn ran, so the turn it starts begins before `next` resolves.
  type Entry = { text: string; isTyped: boolean; isEntering: boolean }
  let entries: Entry[] = []
  // Each main-loop turn's level, settled or still being classified: keyed by turn id, so a result lands on its own turn only.
  let turns = new Map<string, Promise<Level | null>>()
  // The latest classified request and its level: what a short follow-up or an untyped turn inherits.
  let previous: string | undefined
  let last: Promise<Level | null> = Promise.resolve(null)
  let shownFor: string | undefined
  // Main-loop turns started and not yet complete.
  let active = new Set<string>()

  const reset = () => {
    entries = []
    turns = new Map()
    active = new Set()
    previous = undefined
    last = Promise.resolve(null)
  }

  on('prompt.submit', async ($, e, next) => {
    // Every prompt is noted, typed or not, so a turn another plugin or a notice starts is not taken for a typed one.
    const entry: Entry = { text: e.text.trim(), isTyped: isTypedRequest(e), isEntering: e.turnId === undefined }
    entries.push(entry)
    const forget = () => (entries = entries.filter(x => x !== entry))
    try {
      const answer = await next(e)
      // A prompt a hook dropped never starts a turn and is never sent to the classifier.
      if (answer.drop !== undefined) forget()
      else entry.text = answer.text.trim()
      return answer
    } catch (error) {
      forget()
      throw error
    } finally {
      entry.isEntering = false
    }
  }).catch(($, e, next) => next(e))

  on('turn.start', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    const text = e.text.trim()
    // Every prompt waiting so far ends here: it starts this turn, joined the request before it
    // (prompts queued together go out as one, the turn carrying the last), or was delivered into the
    // running turn, which raises no turn.start of its own. Only one still entering is kept.
    // A continuation carries no prompt, so it leaves the waiting ones for the turn that does.
    if (!text) {
      active.add(e.turnId)
      turns.set(e.turnId, last)
      return next(e)
    }
    const waiting = entries
    entries = waiting.filter(x => x.isEntering)
    // A prompt sent while no turn ran starts its turn before its hook chain returns, so the one entering
    // is this turn's, whatever a hook below rewrote. Otherwise the turn's text, the prompt as every prompt
    // hook left it, names it: the last of those queued, which go out together. Only one prompt enters
    // at a time: Claude Code holds a plugin's `$.prompt.submit`, a background task's notice and a peer
    // session's message until the turn of a prompt still in its hooks has completed (checked live on
    // v2.1.332; plugin prompts in the terminal and -p, the others in the terminal), so none overtakes it.
    const entering = waiting.find(x => x.isEntering)
    const index = entering ? waiting.indexOf(entering) : waiting.findLastIndex(x => x.text === text)
    const entry = waiting[index]
    if (entry) entries = entries.filter(x => x !== entry)
    if (entry?.isTyped) {
      // A typed request queued just before this one went out with it, so it is the context. Before a
      // prompt sent while idle, one still waiting went into an earlier turn instead and is not.
      const before = entering ? undefined : waiting[index - 1]
      const earlier = before?.isTyped && !before.isEntering ? before.text : previous
      previous = text
      last = classify($, text, earlier, ceiling).catch(() => null)
    }
    active.add(e.turnId)
    turns.set(e.turnId, last)
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    // Claude Code keeps a turn's first level for its later steps, so only the first is rewritten.
    // Subagents keep the effort their definition or caller gave them; a model without levels gets none.
    if (e.index !== 0 || e.agentId !== undefined || !isLevel(e.effort)) return yield* next(e)
    const picked = turns.get(e.turnId)
    turns.delete(e.turnId)
    let level: Level | undefined
    if (picked) {
      // A classifier still running past WAIT_MS sends this turn at the session's level.
      const settled = await Promise.race([picked, $.clock.sleep(WAIT_MS).then(() => null)]).catch(() => null)
      level = raisedLevel(e.effort, settled)
    }
    // A turn interrupted while it waited has ended: its status would outlive it.
    if (level && active.has(e.turnId)) {
      shownFor = e.turnId
      $.ui.status(`effort: ${level} (auto)`)
    }
    return yield* next(level ? { ...e, effort: level } : e)
  })

  on('turn.complete', async ($, e, next) => {
    turns.delete(e.turnId)
    active.delete(e.turnId)
    if (e.agentId === undefined && shownFor === e.turnId) {
      shownFor = undefined
      $.ui.status(undefined)
    }
    return next(e)
  })

  // /clear ends the session too: a classifier still running for it resolves into maps no longer read.
  on('session.end', async ($, e, next) => {
    reset()
    shownFor = undefined
    $.ui.status(undefined)
    return next(e)
  })
}
