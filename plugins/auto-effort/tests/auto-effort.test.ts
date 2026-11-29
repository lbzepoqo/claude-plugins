import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

import { ceilingOption, classifierText, isTypedRequest, labelLevel, raisedLevel } from '../hooks/register'

const composer = { kind: 'composer' } as const

test('only requests the person typed are classified, from the terminal, a phone or an SDK host such as T3 Code', () => {
  const request = 'debug why the login test fails on CI'
  expect(isTypedRequest({ text: request, origin: composer })).toBe(true)
  expect(isTypedRequest({ text: request, origin: { kind: 'bridge' } })).toBe(true)
  expect(isTypedRequest({ text: request, origin: { kind: 'sdk' } })).toBe(true)
  expect(isTypedRequest({ text: request, origin: { kind: 'task-notification' } })).toBe(false)
  expect(isTypedRequest({ text: request, origin: composer, isMeta: true })).toBe(false)
  expect(isTypedRequest({ text: '/review the whole branch please', origin: composer })).toBe(false)
  expect(isTypedRequest({ text: 'yes, go ahead', origin: composer })).toBe(false)
})

test('routine raises nothing, hard raises to high and very hard to the ceiling', () => {
  expect(labelLevel('routine', 'xhigh')).toBeNull()
  expect(labelLevel('hard', 'xhigh')).toBe('high')
  expect(labelLevel('very hard', 'xhigh')).toBe('xhigh')
  expect(labelLevel('very hard', 'max')).toBe('max')
  expect(labelLevel('hard', 'high')).toBe('high')
  expect(labelLevel('very hard', 'high')).toBe('high')
  expect(labelLevel(undefined, 'xhigh')).toBeNull()
  expect(labelLevel('impossible', 'xhigh')).toBeNull()
})

test('the level is raised above the session level only', () => {
  expect(raisedLevel('medium', 'high')).toBe('high')
  expect(raisedLevel('medium', null)).toBeUndefined()
  // A level the person set is the floor: the plugin never lowers it.
  expect(raisedLevel('xhigh', 'high')).toBeUndefined()
  expect(raisedLevel('max', 'xhigh')).toBeUndefined()
})

test('the ceiling setting takes high, xhigh or max, else xhigh', () => {
  expect(ceilingOption('max')).toBe('max')
  expect(ceilingOption('high')).toBe('high')
  expect(ceilingOption('low')).toBe('xhigh')
  expect(ceilingOption(undefined)).toBe('xhigh')
})

test('the classifier reads the previous request, cut short, then the new one', () => {
  const text = classifierText('x'.repeat(500), 'fix the flaky login test')
  expect(text).toContain(`previous request, for context: ${'x'.repeat(300)}\n`)
  expect(text.endsWith('New request: fix the flaky login test')).toBe(true)
  expect(classifierText(undefined, 'fix it')).not.toContain('previous request')
})

const HARD = 'debug why the login test fails on CI only'
const ROUTINE = 'what does the README say about installing'

type Seen = { sent: unknown[]; status: unknown[]; classified: string[]; clock: ReturnType<typeof mock.clock> }
type Label = string | undefined | Promise<string | undefined>
type World = {
  /** What a prompt hook below this plugin does to the text: a rewrite, or a drop. */
  below?: (text: string) => { text: string } | { drop: string }
}

const gate = () => {
  let release!: () => void
  const wait = new Promise<void>(resolve => (release = resolve))
  return { wait, release }
}

/**
 * Stands in for the engine: a prompt sent while no turn runs starts its turn before `prompt.submit`
 * resolves, with the text the prompt hooks left, as Claude Code does. Turns are numbered t1, t2, ...
 */
const world = ($: Engine, on: On, label: (text: string) => Label, options: World = {}): Seen => {
  const seen: Seen = { sent: [], status: [], classified: [], clock: mock.clock(on) }
  let turns = 0
  on('session.id', () => ({ value: 's1' }) as never)
  on('model.classify', async (_, e) => {
    const text = String((e as { text?: unknown }).text)
    seen.classified.push(text)
    // Labels are chosen by the new request, which ends the text; the previous one is only context.
    return { value: await label(text.slice(text.lastIndexOf('New request: '))) } as never
  })
  on('prompt.submit', async (_, e) => {
    const answer = options.below?.(e.text) ?? { text: e.text }
    if ('drop' in answer) return answer as never
    if (e.turnId === undefined) await $.turn.start({ text: answer.text, turnId: `t${++turns}` })
    return answer as never
  })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('ui.status', (_, e) => {
    seen.status.push((e as { text?: unknown }).text)
    return { value: undefined } as never
  })
  on('session.end', (_, e) => ({ sessionId: (e as { sessionId?: string }).sessionId }) as never)
  on('turn.complete', (_, e) => ({ text: (e as { answer?: string }).answer ?? '' }) as never)
  on('turn.step', async function* (_, e) {
    seen.sent.push(e.effort)
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], usage: null } as never
  })
  return seen
}

const prompt = ($: Engine, text: string, extra: { kind?: 'composer' | 'task-notification' | 'scheduled-trigger'; turnId?: string } = {}) =>
  $.prompt.submit({ text, origin: { kind: extra.kind ?? 'composer' }, wait: extra.turnId !== undefined, ...(extra.turnId ? { turnId: extra.turnId } : {}) } as never)

const step = async ($: Engine, turnId: string, index: number, effort: string | null = 'medium', agentId?: string) => {
  const stream = $.turn.step({ turnId, index, model: 'claude-opus-5-5', ...(effort ? { effort } : {}), messageCount: 10 + index, ...(agentId ? { agentId } : {}) } as never)
  for await (const _ of stream) void _
}

const complete = ($: Engine, turnId: string) =>
  $.turn.complete({ turnId, reason: 'answer', answer: '', durationMs: 10, isAborted: false } as never)

test('a hard request raises its turn, the status line clears when it ends, and a routine one stays at the session level', async ($, on) => {
  const seen = world($, on, text => (text.includes(ROUTINE) ? 'routine' : 'hard'))
  await prompt($, HARD)
  await step($, 't1', 0)
  // Claude Code keeps the first step's level; a later step goes out as it came, a level the person set mid-turn included.
  await step($, 't1', 1)
  await step($, 't1', 2, 'max')
  await complete($, 't1')
  await prompt($, ROUTINE)
  await step($, 't2', 0)
  expect(seen.sent).toEqual(['high', 'medium', 'max', 'medium'])
  expect(seen.status).toEqual(['effort: high (auto)', undefined])
  // The second request is judged with the first as context.
  expect(seen.classified[1]).toContain(`previous request, for context: ${HARD}`)
})

test('a short follow-up and a turn no typed request started keep the last level', async ($, on) => {
  const seen = world($, on, () => 'very hard')
  await prompt($, 'the deploy still fails after the last two fixes')
  await step($, 't1', 0)
  await prompt($, 'yes go on')
  await step($, 't2', 0)
  await $.turn.start({ text: 'Background task finished with exit code 0', turnId: 'bg' })
  await step($, 'bg', 0)
  expect(seen.sent).toEqual(['xhigh', 'xhigh', 'xhigh'])
  expect(seen.classified.length).toBe(1)
})

test('subagents, models without levels and a session level above the pick are left alone', async ($, on) => {
  const seen = world($, on, () => 'hard')
  await prompt($, 'review the auth changes across the three services')
  await step($, 't1', 0, 'medium', 'agent-1')
  await step($, 't1', 0, null)
  // A first step without a level uses up the turn's pick: its later steps are not raised.
  await step($, 't1', 1)
  await prompt($, 'review the billing changes across the three services')
  await step($, 't2', 0, 'xhigh')
  expect(seen.sent).toEqual(['medium', undefined, 'medium', 'xhigh'])
})

test('a session at low stays at low for a routine request', async ($, on) => {
  const seen = world($, on, () => 'routine')
  await prompt($, ROUTINE)
  await step($, 't1', 0, 'low')
  expect(seen.sent).toEqual(['low'])
})

test('very hard requests run at the ceiling, max included', { options: { ceiling: 'max' } }, async ($, on) => {
  const seen = world($, on, () => 'very hard')
  await prompt($, 'the deploy still fails after the last two fixes')
  await step($, 't1', 0)
  expect(seen.sent).toEqual(['max'])
})

test('a failed or unreadable classification sends the turn at the session level, not the previous pick', async ($, on) => {
  const labels = ['hard', 'reject', 'hard', 'no label']
  let calls = 0
  const seen = world($, on, () => {
    const label = labels[calls++]
    if (label === 'reject') throw new Error('overloaded')
    return label === 'no label' ? 'impossible' : label
  })
  for (const [i, request] of ['refactor the parser into a module', 'refactor the lexer into a module', 'refactor the printer into a module', 'refactor the checker into a module'].entries()) {
    await prompt($, request)
    await step($, `t${i + 1}`, 0)
  }
  expect(seen.sent).toEqual(['high', 'medium', 'high', 'medium'])
})

test('each result lands on its own turn when an earlier classifier finishes last', async ($, on) => {
  const slow = gate()
  const seen = world($, on, async text => {
    if (!text.includes(HARD)) return 'routine'
    await slow.wait
    return 'hard'
  })
  await prompt($, HARD)
  await prompt($, ROUTINE)
  await step($, 't2', 0)
  slow.release()
  await step($, 't1', 0)
  expect(seen.sent).toEqual(['medium', 'high'])
})

test('a prompt queued behind a running turn leaves that turn alone and gets its own wait', async ($, on) => {
  const queued = gate()
  const seen = world($, on, async text => {
    if (text.includes(HARD)) return 'hard'
    await queued.wait
    return 'very hard'
  })
  await prompt($, HARD)
  // Typed while t1 runs: the engine queues it, and it starts its own turn once t1 is done.
  await prompt($, ROUTINE, { turnId: 't1' })
  await step($, 't1', 0)
  await complete($, 't1')
  await $.turn.start({ text: ROUTINE, turnId: 'queued' })
  const sending = step($, 'queued', 0)
  queued.release()
  await sending
  expect(seen.sent).toEqual(['high', 'xhigh'])
})

test('a prompt delivered into the running turn is not taken for a later turn with the same text', async ($, on) => {
  const seen = world($, on, text => (text.endsWith(HARD) ? 'very hard' : 'routine'))
  await prompt($, ROUTINE)
  // Typed while t1 runs, then handed to t1's next request: no turn of its own starts for it.
  await prompt($, HARD, { turnId: 't1' })
  await step($, 't1', 0)
  await step($, 't1', 1)
  await complete($, 't1')
  // A scheduled trigger later sends the same text while the session is idle.
  await prompt($, HARD, { kind: 'scheduled-trigger' })
  await step($, 't2', 0)
  expect(seen.sent).toEqual(['medium', 'medium', 'medium'])
  expect(seen.classified.length).toBe(1)
})

test('prompts queued together are judged once, by the last, with the one before as context', async ($, on) => {
  const seen = world($, on, text => (text.endsWith(HARD) ? 'hard' : 'routine'))
  await prompt($, ROUTINE)
  await prompt($, 'also check the release notes for typos', { turnId: 't1' })
  await prompt($, HARD, { turnId: 't1' })
  await step($, 't1', 0)
  await complete($, 't1')
  await $.turn.start({ text: HARD, turnId: 'queued' })
  await step($, 'queued', 0)
  // Nothing is left waiting: a notice that starts the next turn inherits, and nothing more is judged.
  await prompt($, 'Background task finished with exit code 0', { kind: 'task-notification' })
  await step($, 't2', 0)
  expect(seen.sent).toEqual(['medium', 'high', 'high'])
  expect(seen.classified.length).toBe(2)
  expect(seen.classified[1]).toContain('previous request, for context: also check the release notes for typos')
})

test('a turn interrupted while it waits for its classifier leaves no status behind', async ($, on) => {
  const slow = gate()
  const seen = world($, on, async () => {
    await slow.wait
    return 'hard'
  })
  await prompt($, HARD)
  const sending = step($, 't1', 0)
  await complete($, 't1')
  slow.release()
  await sending
  expect(seen.status).toEqual([])
})

test('a prompt delivered into the running turn is not context for the next request', async ($, on) => {
  const seen = world($, on, () => 'routine')
  await prompt($, ROUTINE)
  await prompt($, 'also check the release notes for typos', { turnId: 't1' })
  await step($, 't1', 0)
  await complete($, 't1')
  await prompt($, HARD)
  expect(seen.classified[1]).toContain(`previous request, for context: ${ROUTINE}`)
})

test('a continuation before a queued request leaves that request to its own turn', async ($, on) => {
  const seen = world($, on, text => (text.endsWith(HARD) ? 'very hard' : 'routine'))
  await prompt($, ROUTINE)
  await prompt($, HARD, { turnId: 't1' })
  await step($, 't1', 0)
  await complete($, 't1')
  await $.turn.start({ text: '', turnId: 'continued' })
  await step($, 'continued', 0)
  await $.turn.start({ text: HARD, turnId: 'queued' })
  await step($, 'queued', 0)
  expect(seen.sent).toEqual(['medium', 'medium', 'xhigh'])
})

test('a prompt a hook below dropped is never classified and raises nothing', async ($, on) => {
  const seen = world($, on, () => 'hard', { below: text => (text === HARD ? { drop: 'blocked' } : { text }) })
  expect((await prompt($, HARD)).drop).toBe('blocked')
  await $.turn.start({ text: 'Scheduled check-in', turnId: 'scheduled' })
  await step($, 'scheduled', 0)
  expect(seen.classified).toEqual([])
  expect(seen.sent).toEqual(['medium'])
})

test('the classifier reads the prompt as the hooks below rewrote it', async ($, on) => {
  const seen = world($, on, () => 'hard', { below: text => ({ text: text.replace('CI', '[masked]') }) })
  await prompt($, HARD)
  await step($, 't1', 0)
  expect(seen.classified[0]).toContain('debug why the login test fails on [masked] only')
  expect(seen.classified[0]).not.toContain(' CI ')
  expect(seen.sent).toEqual(['high'])
})

test('a new session starts again at the session level, and the old classifier cannot reach it', async ($, on) => {
  const old = gate()
  let calls = 0
  const seen = world($, on, async () => {
    if (++calls > 1) return 'routine'
    await old.wait
    return 'very hard'
  })
  await prompt($, HARD)
  await $.session.end({ sessionId: 's1', reason: 'clear' } as never)
  old.release()
  await $.turn.start({ text: 'Background task finished', turnId: 'after-clear' })
  await step($, 'after-clear', 0)
  await prompt($, ROUTINE)
  await step($, 't2', 0)
  expect(seen.sent).toEqual(['medium', 'medium'])
})

test('the first step waits up to 4 seconds for its classifier, then goes out at the session level', async ($, on) => {
  const slow = gate()
  const seen = world($, on, async () => {
    await slow.wait
    return 'very hard'
  })
  const clock = seen.clock
  await prompt($, HARD)
  const sending = step($, 't1', 0)
  await clock.advance(3999)
  expect(seen.sent).toEqual([])
  await clock.advance(1)
  await sending
  expect(seen.sent).toEqual(['medium'])
  slow.release()
  await clock.settle()
})

test('a classifier that answers inside the wait supplies the first step', async ($, on) => {
  const slow = gate()
  const seen = world($, on, async () => {
    await slow.wait
    return 'very hard'
  })
  const clock = seen.clock
  await prompt($, HARD)
  const sending = step($, 't1', 0)
  await clock.advance(1000)
  expect(seen.sent).toEqual([])
  slow.release()
  await sending
  expect(seen.sent).toEqual(['xhigh'])
})
