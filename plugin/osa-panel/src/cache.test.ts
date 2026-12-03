import { assert, mockHost, mount, stored, test } from 'orca/testing'
import * as main from './panel'
import { CACHE_MAX_BYTES, CACHE_VERSION, cachePreview, migrateCache } from './cache'
import type { Snapshot, RunView } from './protocol'

export function oversizedSnapshot(runCount = 4): Snapshot {
  const runs: RunView[] = Array.from({ length: runCount }, (_, r) => ({
    runId: `run_${r}`, name: `Run ${r}`, objective: '真实需求背景'.repeat(200), project: 'project', handle: '',
    updatedAt: new Date(Date.UTC(2026, 10, r + 1)).toISOString(), activeTaskCount: 223,
    tasks: Array.from({ length: 223 }, (_, t) => ({
      id: `task_${r}_${t}`, title: `任务 ${r}/${t} ${'需求摘要'.repeat(30)}`, status: 'pending',
      spec: '任务背景资料'.repeat(250), result: '执行结果'.repeat(100),
      updatedAt: new Date(Date.UTC(2026, 10, r + 1, 0, t)).toISOString(), dispatchId: `ctx_${r}_${t}`, assignee: '',
    })),
    workers: Array.from({ length: 223 }, (_, t) => ({
      dispatchId: `ctx_${r}_${t}`, taskId: `task_${r}_${t}`, state: 'running', liveness: 'live',
      agent: 'codex', terminal: `term_${r}_${t}`, terminalState: 'active', workspace: 'ws',
    })),
    messages: Array.from({ length: 223 }, (_, t) => ({
      id: `msg_${r}_${t}`, taskId: `task_${r}_${t}`, dispatchId: `ctx_${r}_${t}`, from: `term_${r}_${t}`, to: `run:run_${r}`,
      subject: '执行消息', body: '消息正文'.repeat(150), type: 'status', unread: false,
      createdAt: new Date(Date.UTC(2026, 10, r + 1, 0, t)).toISOString(),
    })),
    completedTasks: Array.from({ length: 223 }, (_, t) => ({ id: `done_${r}_${t}`, dispatchId: `done_ctx_${r}_${t}` })),
  }))
  return { runs, workspaces: [{ id: 'ws', name: 'Workspace', path: '/workspace', project: 'project', projectName: 'Project' }],
    currentWorkspace: 'ws', currentProject: 'project', more: false, warnings: [] }
}
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length

test('892-task multi-megabyte snapshot must fit a 250000-byte cache budget', () => {
  const input = oversizedSnapshot()
  const preview = cachePreview(input)
  console.log('Oversized regression bytes:', bytes(input), 'cache:', bytes(preview))
  assert.ok(bytes(input) > 2_000_000)
  assert.ok(preview, 'large snapshots must produce a usable cache, not null')
  assert.ok(bytes(preview) <= 250_000)
  assert.ok(bytes({ version: CACHE_VERSION, value: preview }) < 262144)
  console.log('Version-wrapped bytes:', bytes({ version: CACHE_VERSION, value: preview }))
  assert.equal(preview.runs[0].runId, 'run_3')
  assert.equal(preview.runs.length, 1)
  assert.equal(preview.cache?.truncated, true)
  assert.equal(preview.cache?.omittedRuns, 3)
  for (const [field, omitted] of [['tasks', 'omittedTasks'], ['messages', 'omittedMessages'], ['workers', 'omittedWorkers'], ['completedTasks', 'omittedCompletedTasks']] as const) {
    assert.equal(preview.cache?.[omitted], input.runs.reduce((n, run) => n + (run[field]?.length || 0), 0) - preview.runs.reduce((n, run) => n + (run[field]?.length || 0), 0))
  }
  assert.ok(preview.runs[0].tasks.some(task => task.id === 'task_3_222'))
  assert.ok(preview.runs[0].messages.some(message => message.id === 'msg_3_222'))
  assert.ok(preview.runs[0].workers.some(worker => worker.taskId === 'task_3_222'))
  const kept = new Set(preview.runs[0].tasks.map(task => task.id))
  const sorted = [...input.runs[3].tasks].reverse()
  assert.deepEqual(sorted.filter(task => kept.has(task.id)).map(task => task.id), sorted.slice(0, kept.size).map(task => task.id))
  const keptMessages = new Set(preview.runs[0].messages.map(message => message.id))
  assert.deepEqual([...input.runs[3].messages].reverse().filter(message => keptMessages.has(message.id)).map(message => message.id), [...input.runs[3].messages].reverse().slice(0, keptMessages.size).map(message => message.id))
  assert.ok(preview.runs[0].workers.every(worker => kept.has(worker.taskId) || preview.runs[0].messages.some(message => message.dispatchId === worker.dispatchId)))
  assert.equal(input.runs.length, 4)
  assert.equal(input.runs[3].tasks.length, 223)
  assert.equal(input.runs[3].completedTasks?.length, 223)
  assert.equal('cache' in input, false)
})

test('small snapshots are unchanged, including full text, ordering and completion identifiers', () => {
  const input = oversizedSnapshot(1)
  input.runs[0].tasks = input.runs[0].tasks.slice(0, 2)
  input.runs[0].messages = input.runs[0].messages.slice(0, 2)
  input.runs[0].workers = input.runs[0].workers.slice(0, 2)
  assert.ok(bytes(input) < CACHE_MAX_BYTES)
  assert.equal(cachePreview(input), input)
  assert.deepEqual(cachePreview(input), input)
  assert.equal(cachePreview(input).cache, undefined)
})

test('whole Runs are dropped oldest-first, independent of source order; visible scope takes priority', () => {
  const input = oversizedSnapshot(4)
  for (const run of input.runs) {
    run.tasks = run.tasks.slice(0, 80)
    run.messages = run.messages.slice(0, 80)
    run.workers = run.workers.slice(0, 80)
  }
  input.runs = [input.runs[1], input.runs[3], input.runs[0], input.runs[2]]
  const preview = cachePreview(input)
  assert.ok(preview.runs.length > 0 && preview.runs.length < 4)
  assert.deepEqual(preview.runs.map(run => run.runId), ['run_3', 'run_2', 'run_1', 'run_0'].slice(0, preview.runs.length))
  assert.equal(preview.runs[0].tasks.length, 80)
  assert.equal(preview.runs[0].messages.length, 80)
  assert.equal(preview.runs[0].workers.length, 80)
  assert.deepEqual(preview.runs[0].completedTasks, input.runs[1].completedTasks)
  const scoped = cachePreview(input, ['run_0'])
  assert.equal(scoped.runs[0].runId, 'run_0')
  assert.ok(bytes(scoped) <= CACHE_MAX_BYTES)
})

test('large workspace catalogs cannot crowd out newest Run records or exceed the value budget', () => {
  const input = oversizedSnapshot(1)
  input.workspaces.push(...Array.from({ length: 1500 }, (_, index) => ({ ...input.workspaces[0], id: `old_workspace_${index}`, name: '历史工作区'.repeat(30), path: '/old/'.repeat(100) })))
  const preview = cachePreview(input)
  assert.ok(bytes(preview) <= CACHE_MAX_BYTES)
  assert.ok(bytes({ version: CACHE_VERSION, value: preview }) < 262144)
  assert.equal(preview.runs[0].runId, 'run_0')
  assert.ok(preview.runs[0].tasks.some(task => task.id === 'task_0_222'))
  assert.equal(preview.cache?.omittedWorkspaces, input.workspaces.length - preview.workspaces.length)
  assert.equal(preview.cache?.omittedTasks, 223 - preview.runs[0].tasks.length)
})

test('legacy cache without metadata migrates, and invalid legacy values default to null', () => {
  const input = oversizedSnapshot(0)
  assert.equal(migrateCache(input), input)
  assert.equal(migrateCache(null), null)
  assert.equal(migrateCache({ runs: [] }), null)
  const migrated = migrateCache(oversizedSnapshot())!
  assert.ok(bytes(migrated) <= CACHE_MAX_BYTES)
  assert.equal(migrated.cache?.truncated, true)
})

test('trimmed cache first paint is explicit; refresh restores all rows and completion/group totals', async () => {
  const input = oversizedSnapshot()
  // Real panels hide completed tickets; avoid the host's separate 5000-node tree
  // limit while still caching 892 tickets and checking 892 completion markers.
  for (const run of input.runs) for (const task of run.tasks.slice(0, -8)) task.status = 'completed'
  const preview = cachePreview(input)
  let firstTree = ''
  const wrapped = { ...main, default: () => {
    const tree = main.default()
    if (!firstTree) firstTree = JSON.stringify(tree)
    return tree
  } }
  const panel = await mount(wrapped, { persisted: { workspace: { 'last-snapshot': stored(preview, CACHE_VERSION) } }, host: mockHost({ requests: {
    'osa-tasks.list': () => new Promise<Snapshot>(resolve => setTimeout(() => resolve(input), 100)),
  } }) })
  try {
    assert.match(firstTree, /缓存已裁剪/)
    assert.match(firstTree, /缓存预览 · 统计等待刷新/)
    assert.equal(firstTree.includes('已完成 '), false)
    await new Promise(resolve => setTimeout(resolve, 150))
    await panel.rerender()
    assert.ok(panel.find({ type: 'Text', text: '32 / 32 项待办' }))
    assert.ok(panel.find({ type: 'Text', text: '已完成 892' }))
    assert.equal(panel.findAll({ type: 'ListItem' }).filter(item => item.label?.startsWith('任务 ')).length, 32)
    assert.ok(panel.find({ type: 'Text', text: '32' }))
    assert.equal(JSON.stringify(panel.tree()).includes('缓存已裁剪'), false)
    assert.equal(panel.find({ type: 'Callout' }), null)
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
    const persisted = panel.persisted.workspace['last-snapshot']
    assert.ok(persisted)
    assert.ok(bytes(persisted) < 262144)
  } finally { await panel.unmount() }
})
