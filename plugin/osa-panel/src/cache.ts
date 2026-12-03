import { blockedQuestion, isSystemReceipt } from './protocol'
import type { Snapshot, RunView } from './protocol'

export const CACHE_VERSION = 4
// Decimal 250 KB, not 250 KiB: leaves >12 KB for Orca's version/value envelope
// below its hard 256 KiB (262144 UTF-8 bytes) per-value limit.
export const CACHE_MAX_BYTES = 250_000
export interface CacheInfo {
  truncated: boolean
  omittedRuns: number; omittedTasks: number; omittedMessages: number
  omittedWorkers: number; omittedCompletedTasks: number; omittedWorkspaces: number; omittedWarnings: number
}
export type CachedSnapshot = Snapshot & { cache?: CacheInfo }
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length
const newest = (a: string, b: string) => (Date.parse(b) || 0) - (Date.parse(a) || 0)

// Find the longest recent prefix without serializing once per discarded record.
function fittingPrefix<T>(items: T[], build: (items: T[]) => CachedSnapshot): CachedSnapshot {
  let low = 0, high = items.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (bytes(build(items.slice(0, mid))) <= CACHE_MAX_BYTES) low = mid
    else high = mid - 1
  }
  return build(items.slice(0, low))
}

export function cachePreview(data: CachedSnapshot, priorityRunIds: string[] = []): CachedSnapshot {
  if (bytes(data) <= CACHE_MAX_BYTES) return data
  const count = (runs: RunView[], field: 'tasks' | 'messages' | 'workers' | 'completedTasks') => runs.reduce((sum, run) => sum + (run[field]?.length || 0), 0)
  const mark = (preview: Snapshot): CachedSnapshot => ({ ...preview, cache: {
    truncated: true,
    omittedRuns: (data.cache?.omittedRuns || 0) + data.runs.length - preview.runs.length,
    omittedTasks: (data.cache?.omittedTasks || 0) + count(data.runs, 'tasks') - count(preview.runs, 'tasks'),
    omittedMessages: (data.cache?.omittedMessages || 0) + count(data.runs, 'messages') - count(preview.runs, 'messages'),
    omittedWorkers: (data.cache?.omittedWorkers || 0) + count(data.runs, 'workers') - count(preview.runs, 'workers'),
    omittedCompletedTasks: (data.cache?.omittedCompletedTasks || 0) + count(data.runs, 'completedTasks') - count(preview.runs, 'completedTasks'),
    omittedWorkspaces: (data.cache?.omittedWorkspaces || 0) + data.workspaces.length - preview.workspaces.length,
    omittedWarnings: (data.cache?.omittedWarnings || 0) + data.warnings.length - preview.warnings.length,
  } })
  const priority = new Set(priorityRunIds)
  let preview = mark({ ...data, runs: data.runs.map(run => ({ ...run,
    name: run.name.slice(0, 160), objective: run.objective.slice(0, 80),
    tasks: run.tasks.map(task => ({ ...task, title: task.title.slice(0, 160), spec: '', result: '',
      resultTitle: (task.resultTitle || task.result).slice(0, 80), ...(task.searchMatch ? { searchMatch: task.searchMatch.slice(0, 80) } : {}),
      ...(task.status === 'blocked' ? { blockedQuestion: (task.blockedQuestion || blockedQuestion(task)).slice(0, 160) } : {}) })),
    messages: run.messages.map(message => ({ ...message, subject: message.subject.slice(0, 120), body: message.body.slice(0, 80), systemReceipt: isSystemReceipt(message) })),
  })).sort((a, b) => Number(priority.has(b.runId)) - Number(priority.has(a.runId)) || newest(a.updatedAt, b.updatedAt)),
    workspaces: data.workspaces.map(workspace => ({ ...workspace, name: workspace.name.slice(0, 160), path: workspace.path.slice(0, 200), projectName: workspace.projectName.slice(0, 160) })),
    warnings: data.warnings.map(warning => warning.slice(0, 160)),
  })
  if (bytes(preview) <= CACHE_MAX_BYTES) return preview

  // Keep whole Runs (and all their associations) before dropping the oldest Run.
  const base = preview
  preview = fittingPrefix(base.runs, runs => mark({ ...base, runs }))
  if (preview.runs.length) return preview

  // A single large Run: keep its newest task/message records with their workers.
  // Completion identifiers have no timestamp; omit the set rather than invent recency
  // or replace it with a numeric total. Cached totals are never authoritative in UI.
  const run = base.runs[0]
  if (run) {
    const records = [
      ...run.tasks.map(task => ({ task, message: undefined, at: task.updatedAt })),
      ...run.messages.map(message => ({ task: undefined, message, at: message.createdAt })),
    ].sort((a, b) => newest(a.at, b.at))
    preview = fittingPrefix(records, records => {
      const tasks = records.flatMap(record => record.task ? [record.task] : [])
      const messages = records.flatMap(record => record.message ? [record.message] : [])
      const taskIds = new Set(tasks.map(task => task.id))
      const dispatchIds = new Set([...tasks.map(task => task.dispatchId), ...messages.map(message => message.dispatchId)].filter(Boolean))
      const terminals = new Set(messages.flatMap(message => [message.from, message.to]).filter(Boolean))
      const workers = run.workers.filter(worker => taskIds.has(worker.taskId) || dispatchIds.has(worker.dispatchId) || terminals.has(worker.terminal))
      return mark({ ...base, runs: [{ ...run, tasks, messages, workers, completedTasks: [] }] })
    })
    if (bytes(preview) <= CACHE_MAX_BYTES) return preview
  }

  // Workspace catalogs can also exceed the budget. Prefer associations of the
  // newest Run and the focused workspace, then retain only the fitting prefix.
  const workspaceIds = new Set([data.currentWorkspace, ...(run?.workers.map(worker => worker.workspace) || [])])
  const workspaces = [...base.workspaces].sort((a, b) => Number(workspaceIds.has(b.id)) - Number(workspaceIds.has(a.id)))
  const smallBase = { ...base, workspaces: [], warnings: [], currentWorkspace: '', currentProject: '' }
  // Reserve space for recent records before spending it on the workspace catalog.
  // Recursion removes all catalog/header data; if only an oversized Run header
  // remains, the empty snapshot is the bounded fallback.
  const content = base.workspaces.length || base.warnings.length || base.currentWorkspace || base.currentProject
    ? cachePreview(mark(smallBase), priorityRunIds) : mark({ ...smallBase, runs: [] })
  return fittingPrefix(workspaces, workspaces => mark({ ...smallBase, runs: content.runs, workspaces }))
}

export function migrateCache(value: unknown): CachedSnapshot | null {
  if (!value || typeof value !== 'object') return null
  const data = value as Snapshot
  if (!Array.isArray(data.runs) || !Array.isArray(data.workspaces) || !Array.isArray(data.warnings)) return null
  if (!data.runs.every(run => Array.isArray(run.tasks) && Array.isArray(run.messages) && Array.isArray(run.workers))) return null
  return cachePreview(data)
}
