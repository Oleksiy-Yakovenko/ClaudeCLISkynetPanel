export type AnsiDoc = { path: string; lines: string[]; top: number }
export type Limit = { kind: string; percentUsed: number; resetsAt?: string }
export type Meter = { limits: Limit[]; contextPercent: number | null }
// `background` holds the ids of running tasks that are not agents (shells,
// monitors, workflows); `minute` redraws the time until reset.
export type Activity = { agents: number; background: string[]; minute: number }

declare module 'claude-code' {
  interface PluginState {
    'skynet-panel': {
      doc: Shaped<AnsiDoc | null>
      meter: Shaped<Meter>
      activity: Shaped<Activity>
    }
  }
}
