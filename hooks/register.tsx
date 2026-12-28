import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Activity, AnsiDoc, Meter } from '../types'

const activity = atom(
  { plugin: 'skynet-panel', key: 'activity' } as const,
  { agents: 0, background: [], minute: 0 } as Activity,
  { shape: 'activity-2' },
)

// The one poll interval; replaced on every session.start.
let ticker: { cancel: () => void } | null = null

const meter = atom(
  { plugin: 'skynet-panel', key: 'meter' } as const,
  { limits: [], contextPercent: null } as Meter,
  { shape: 'meter-1' },
)

const LABELS: Record<string, string> = {
  five_hour: '5h limit',
  seven_day: '7d limit',
  spend_limit: 'Spend',
}

const GREY = 'rgb(135,135,140)'
const RED_EMPTY = 'rgb(62,26,32)'

// Thin line: a filled stretch and an empty stretch, drawn in two colors.
function bar(percent: number, width: number): { full: string; rest: string } {
  const n = Math.max(0, Math.min(width, Math.round((percent / 100) * width)))
  return { full: '━'.repeat(n), rest: '─'.repeat(width - n) }
}

// Only dim shades of red; the fill deepens a little as usage grows.
function redShade(percent: number): string {
  const t = Math.max(0, Math.min(1, percent / 100))
  return rgb(Math.round(125 + 70 * t), Math.round(34 + 8 * t), Math.round(44 + 6 * t))
}

// Bar colors by usage: < 70 green, < 90 yellow, otherwise red (unchanged).
function barColors(percent: number): { fill: string; empty: string } {
  if (percent < 70) return { fill: rgb(60, 140, 80), empty: rgb(24, 50, 32) }
  if (percent < 90) return { fill: rgb(190, 160, 50), empty: rgb(58, 50, 22) }
  return { fill: redShade(percent), empty: RED_EMPTY }
}

function until(iso: string | undefined, now: number): string {
  if (!iso) return ''
  const mins = Math.max(0, Math.round((Date.parse(iso) - now) / 60000))
  if (mins >= 1440) return `${Math.floor(mins / 1440)}d${Math.floor((mins % 1440) / 60)}h`
  if (mins >= 60) return `${Math.floor(mins / 60)}h${mins % 60}m`
  return `${mins}m`
}

const PANE = 'skynet-panel'
const LOGO = 'skynet-logo-2.ansi.txt'
const doc = atom({ plugin: 'skynet-panel', key: 'doc' } as const, null as AnsiDoc | null, {
  shape: 'doc-1',
})

type Style = {
  color?: string
  backgroundColor?: string
  bold?: boolean
  dimColor?: boolean
  italic?: boolean
  underline?: boolean
  inverse?: boolean
  strikethrough?: boolean
}
type Span = { text: string; style: Style }

const BASIC = [
  [0, 0, 0], [205, 49, 49], [13, 188, 121], [229, 229, 16],
  [36, 114, 200], [188, 63, 188], [17, 168, 205], [229, 229, 229],
  [102, 102, 102], [241, 76, 76], [35, 209, 139], [245, 245, 67],
  [59, 142, 234], [214, 112, 214], [41, 184, 219], [255, 255, 255],
]

const rgb = (r: number, g: number, b: number) => `rgb(${r},${g},${b})`

function color256(n: number): string {
  if (n < 16) {
    const [r = 0, g = 0, b = 0] = BASIC[n] ?? []
    return rgb(r, g, b)
  }
  if (n >= 232) {
    const v = 8 + (n - 232) * 10
    return rgb(v, v, v)
  }
  const i = n - 16
  const lv = (x: number) => (x === 0 ? 0 : 55 + x * 40)
  return rgb(lv(Math.floor(i / 36)), lv(Math.floor(i / 6) % 6), lv(i % 6))
}

function applySgr(style: Style, params: number[]): Style {
  let s = { ...style }
  if (params.length === 0) params = [0]
  for (let i = 0; i < params.length; i++) {
    const p = params[i] ?? 0
    if (p === 0) s = {}
    else if (p === 1) s.bold = true
    else if (p === 2) s.dimColor = true
    else if (p === 3) s.italic = true
    else if (p === 4) s.underline = true
    else if (p === 7) s.inverse = true
    else if (p === 9) s.strikethrough = true
    else if (p === 22) { s.bold = false; s.dimColor = false }
    else if (p === 23) s.italic = false
    else if (p === 24) s.underline = false
    else if (p === 27) s.inverse = false
    else if (p === 29) s.strikethrough = false
    else if ((p >= 30 && p <= 37) || (p >= 90 && p <= 97)) {
      s.color = color256(p >= 90 ? p - 90 + 8 : p - 30)
    } else if ((p >= 40 && p <= 47) || (p >= 100 && p <= 107)) {
      s.backgroundColor = color256(p >= 100 ? p - 100 + 8 : p - 40)
    } else if (p === 39) delete s.color
    else if (p === 49) delete s.backgroundColor
    else if (p === 38 || p === 48) {
      const key = p === 38 ? 'color' : 'backgroundColor'
      const [, mode, a = 0, b = 0, c = 0] = params.slice(i, i + 5)
      if (mode === 5) {
        s[key] = color256(a)
        i += 2
      } else if (mode === 2) {
        s[key] = rgb(a, b, c)
        i += 4
      }
    }
  }
  return s
}

// Carries the style across lines so a color opened on one line continues.
function parseLines(lines: string[]): Span[][] {
  let style: Style = {}
  const re = /\x1b\[([0-9;:]*)([A-Za-z])|\x1b[^[]|[\x00-\x08\x0b-\x1a\x1c-\x1f\x7f]/g
  return lines.map(line => {
    const spans: Span[] = []
    let last = 0
    let m: RegExpExecArray | null
    re.lastIndex = 0
    while ((m = re.exec(line))) {
      if (m.index > last) spans.push({ text: line.slice(last, m.index), style })
      last = m.index + m[0].length
      if (m[2] === 'm') {
        style = applySgr(style, (m[1] ?? '').split(/[;:]/).filter(x => x !== '').map(Number))
      }
    }
    if (last < line.length) spans.push({ text: line.slice(last), style })
    return spans
  })
}

type Ctx = EngineInterface

// Loads the bundled logo into the doc atom. Called from session.start and,
// as a fallback, from ui.render, because session.start does not run again on
// a resumed session or after /reload-plugins.
async function loadLogo($: Ctx): Promise<AnsiDoc | null> {
  let loaded: AnsiDoc
  try {
    const text = await $.fs.read(`${$.plugin.root}/${LOGO}`)
    const lines = text.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n')
    loaded = { path: LOGO, lines, top: 0 }
  } catch {
    // No logo: the pane still shows the usage block.
    return null
  }
  try {
    await update($, doc, () => loaded)
  } catch {
    // Persisting failed (e.g. during render); still show what we read.
  }
  return loaded
}

// The id of the background task a tool call left running, if any.
function startedTask(tool: string, result: unknown): string | undefined {
  if (typeof result !== 'object' || result === null) return undefined
  const r = result as { backgroundTaskId?: unknown; taskId?: unknown }
  const id = tool === 'Monitor' || tool === 'Workflow' ? r.taskId : r.backgroundTaskId
  return typeof id === 'string' && id !== '' ? id : undefined
}

// The ids of tasks a notification says have ended. A monitor's event carries
// no status: that monitor is still running.
function endedTasks(text: string): string[] {
  return [...text.matchAll(/<task-notification>[\s\S]*?<\/task-notification>/g)].flatMap(([block]) => {
    const id = /<task-id>([^<]+)<\/task-id>/.exec(block)?.[1]?.trim()
    return id && /<status>\s*(completed|failed|killed|stopped)\s*<\/status>/.test(block) ? [id] : []
  })
}

async function addTask($: Ctx, id: string): Promise<void> {
  await update($, activity, a =>
    a.background.includes(id) ? a : { ...a, background: [...a.background, id] },
  )
}

async function removeTasks($: Ctx, ids: string[]): Promise<void> {
  if (ids.length === 0) return
  await update($, activity, a => ({ ...a, background: a.background.filter(id => !ids.includes(id)) }))
}

type InFlight = readonly { id: string; type: string }[] | undefined

// The engine's own list of in-flight work, given at each stop, replaces what
// was tracked. Agents are left out: the poll counts them.
async function syncTasks($: Ctx, tasks: InFlight): Promise<void> {
  if (!tasks) return
  const agents = new Set((await $.agent.list()).map(a => a.id))
  const background = tasks
    .filter(t => t.type !== 'subagent' && t.type !== 'teammate' && !agents.has(t.id))
    .map(t => t.id)
  await update($, activity, a => ({ ...a, background }))
}

// Starts the poll interval if it is not running. Also called from
// ui.render, because after /clear session.end can cancel the ticker that the
// new session.start just created. It writes, and so redraws, only when the
// agent count changes or a minute passes (for the time until reset).
function ensureTicker($: Ctx): void {
  if (ticker) return
  ticker = $.clock.every(1000, async () => {
    try {
      const agents = (await $.agent.list()).filter(a => a.status === 'running' || a.status === 'pending').length
      const minute = Math.floor((await $.clock.now()) / 60000)
      const a = await read($, activity)
      if (a.agents === agents && a.minute === minute) return
      await update($, activity, cur => ({ ...cur, agents, minute }))
    } catch {
      // Skip this tick; the next one retries.
    }
  })
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'ansi',
      description: 'Skynet panel: /ansi <file> shows an ANSI file, /ansi +N or -N scrolls',
    })
    // Show the bundled logo in the pane at the start of every session.
    await loadLogo($)
    void $.ui.open({ id: PANE, title: 'Skynet', columns: 30, placement: 'widget' })

    // One interval: counts active agents.
    ticker?.cancel()
    ticker = null
    ensureTicker($)
    return next(e)
  })

  on('session.end', async (_$, e, next) => {
    ticker?.cancel()
    ticker = null
    return next(e)
  })

  // Background shells, monitors and workflows: added when the call that starts
  // one returns, removed when it is stopped or its notification arrives.
  on('tool.call', async ($, e, next) => {
    const out = await next(e)
    try {
      if (out.deny === undefined && !out.isError) {
        const id = startedTask(e.tool, out.result)
        if (id) await addTask($, id)
        if (e.tool === 'TaskStop') {
          const stopped = (out.result as { task_id?: string } | undefined)?.task_id
          if (stopped) await removeTasks($, [stopped])
        }
      }
    } catch {
      // The count is corrected at the next stop.
    }
    return out
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.origin.kind === 'task-notification') {
      try {
        await removeTasks($, endedTasks(e.text))
      } catch {
        // The count is corrected at the next stop.
      }
    }
    return next(e)
  })

  on('classic.Stop', async ($, e, next) => {
    await syncTasks($, e.background_tasks).catch(() => {})
    return next(e)
  })

  on('classic.SubagentStop', async ($, e, next) => {
    await syncTasks($, e.background_tasks).catch(() => {})
    return next(e)
  })

  on('command.run', { command: 'ansi' }, async ($, e) => {
    const arg = e.args.trim()
    const scroll = /^([+-])(\d+)$/.exec(arg)

    if (scroll) {
      const delta = Number(scroll[2] ?? 0) * (scroll[1] === '-' ? -1 : 1)
      await update($, doc, d =>
        d ? { ...d, top: Math.max(0, Math.min(d.lines.length - 1, d.top + delta)) } : d,
      )
      return { text: `Scrolled ${arg}.` }
    }

    if (arg) {
      const path = arg.replace(/^["']|["']$/g, '')
      let text: string
      try {
        text = await $.fs.read(path)
      } catch (err) {
        return { text: `Cannot read ${path}: ${(err as Error).message}` }
      }
      const lines = text.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n')
      await update($, doc, () => ({ path, lines, top: 0 }))
    }

    await $.ui.open({ id: PANE, title: 'Skynet', columns: 30, placement: 'widget' })
    return { text: arg ? `Showing ${arg}.` : 'Skynet pane opened. Use /ansi <file> to load another file.' }
  })

  on('session.measure', async ($, e, next) => {
    await update($, meter, () => ({
      limits: e.rateLimits.map(l => ({
        kind: l.kind,
        percentUsed: l.percentUsed,
        ...(l.resetsAt ? { resetsAt: l.resetsAt } : {}),
      })),
      contextPercent: e.context.percent ?? null,
    }))
    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    ensureTicker($)
    const d = (await read($, doc)) ?? (await loadLogo($))
    const m = await read($, meter)
    const act = await read($, activity)
    const tasks = act.agents + act.background.length
    const now = await $.clock.now()
    let model = ''
    try {
      model = (await $.session.model()) || ''
    } catch {
      // No model line if it cannot be resolved.
    }

    const usage = (
      <Box flexDirection="column" marginTop={1}>
        {model !== '' && (
          <Box marginBottom={1}>
            <Text color={GREY} wrap="truncate-end">
              {model} <Text color={redShade(100)}>armed</Text>
            </Text>
          </Box>
        )}
        <Text color={GREY}>Usage limits</Text>
        {m.limits.length === 0 && <Text color={GREY}>No limit data yet</Text>}
        {m.limits.map(l => {
          const b = bar(l.percentUsed, 28)
          const c = barColors(l.percentUsed)
          return (
            <Box flexDirection="column">
              <Text color={GREY} wrap="truncate-end">
                {LABELS[l.kind] ?? l.kind} {l.percentUsed}% {until(l.resetsAt, now) && `· ${until(l.resetsAt, now)}`}
              </Text>
              <Text>
                <Text color={c.fill}>{b.full}</Text>
                <Text color={c.empty}>{b.rest}</Text>
              </Text>
            </Box>
          )
        })}
        {m.contextPercent !== null && (
          <Box flexDirection="column">
            <Text color={GREY}>Context {m.contextPercent}%</Text>
            <Text>
              <Text color={barColors(m.contextPercent).fill}>{bar(m.contextPercent, 28).full}</Text>
              <Text color={barColors(m.contextPercent).empty}>{bar(m.contextPercent, 28).rest}</Text>
            </Text>
          </Box>
        )}
        <Box marginTop={1}>
          {tasks > 0 ? (
            <Text color={GREY} wrap="truncate-end">{`${tasks} terminators active `}<Text color={redShade(100)}>⌖</Text></Text>
          ) : (
            <Text color={GREY} wrap="truncate-end">searching for targets...</Text>
          )}
        </Box>
      </Box>
    )

    if (!d) {
      return (
        <Box flexDirection="column">
          <Text color={GREY}>No file loaded. Use /ansi {'<file>'}.</Text>
          {usage}
        </Box>
      )
    }

    // Rows left for the graphic after the usage block.
    const usageRows = 1 + 1 + Math.max(1, m.limits.length) * 2 + (m.contextPercent !== null ? 2 : 0) + (model !== '' ? 2 : 0) + 2
    const room = Math.max(1, (e.viewport?.rows ?? 24) - 5 - usageRows)
    const shown = parseLines(d.lines.slice(0, d.top + room)).slice(d.top)

    return (
      <Box flexDirection="column">
        {shown.map(spans => (
          <Text wrap="truncate-end">
            {spans.length === 0
              ? ' '
              : spans.map(s => <Text {...s.style}>{s.text}</Text>)}
          </Text>
        ))}
        {usage}
      </Box>
    )
  })
}
