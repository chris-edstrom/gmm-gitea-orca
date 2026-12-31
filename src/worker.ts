// Everything with access: the servers, the tokens, Git and Orca's workspaces. Panels only ask.
import { execFile } from 'node:child_process'
import type { OrcaWorkerApi } from 'orca/worker'
import * as actions from './actions'
import * as gitea from './gitea'
import { listMirrors } from './mirrors'
import type { AgentChoice, AgentInput, AgentsAnswer, ConnectInput, Header, Instance, Links, ProjectOption, RepoLookup, Result, StartInput, WorkspaceLink } from './protocol'
import { cleanHeaders, CODEBERG, gitRemoteArgs, guessUrl, isCheckout, isOtherForge, labelOf, matchRemotes, normalizeBaseUrl, ownRemote, parseRemote, parseRemotes, type Remote, sameRepo } from './remote'
import { createWatcher } from './watcher'

const INSTANCES = 'instances'
const LINKS = 'links'
const GIT_TIMEOUT_MS = 5_000
const GIT_AT_ONCE = 8
/** A server updated meanwhile is noticed after this long. */
const VERSION_TTL_MS = 10 * 60_000

const tokenKey = (id: string) => `token.${id}`
const headersKey = (id: string) => `headers.${id}`
/** Orca's plugin host API takes at most this many prompt characters; longer prompts go through the CLI. */
const HOST_PROMPT_MAX = 4_096
/** How long listing agents may take. */
const CLI_TIMEOUT_MS = 15_000
/** Used when Orca's CLI cannot be asked, so the form still works. */
const FALLBACK_AGENTS: AgentChoice[] = [
  { id: 'claude', name: 'Claude Code', default: false },
  { id: 'codex', name: 'Codex', default: false },
  { id: 'gemini', name: 'Gemini', default: false },
  { id: 'antigravity', name: 'Antigravity', default: false },
  { id: 'opencode', name: 'OpenCode', default: false },
  { id: 'cursor', name: 'Cursor', default: false },
  { id: 'copilot', name: 'GitHub Copilot', default: false },
  { id: 'grok', name: 'Grok', default: false },
  { id: 'qwen-code', name: 'Qwen Code', default: false },
  { id: 'droid', name: 'Droid', default: false },
  { id: 'kimi', name: 'Kimi', default: false },
  { id: 'pi', name: 'Pi', default: false },
  { id: 'hermes', name: 'Hermes', default: false },
  { id: 'omp', name: 'OMP', default: false }
]

/** Never rejects: a folder without Git, or one that is gone, has no remotes. */
function readRemotes(path: string): Promise<Remote[]> {
  return new Promise((resolve) => {
    execFile('git', gitRemoteArgs(path), { timeout: GIT_TIMEOUT_MS }, (error, stdout) =>
      resolve(error ? [] : parseRemotes(stdout))
    )
  })
}

async function mapLimited<T, R>(items: T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  const lane = async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await run(items[index])
    }
  }
  await Promise.all(Array.from({ length: limit }, lane))
  return results
}

const isLocal = (hostId: string | null | undefined) => !hostId || hostId === 'local'

type CliAnswer = {
  ok?: boolean
  result?: unknown
  error?: { message?: string; data?: { nextSteps?: unknown } }
}

/** A CLI script (a `.js`/`.mjs` file) runs through Node, so it can be stubbed in tests on every platform. */
function cliInvocation(args: string[]): { command: string; args: string[] } {
  const configured = process.env.ORCA_CLI_COMMAND
  if (configured && /\.(?:[cm]?js|ts)$/i.test(configured)) return { command: process.execPath, args: [configured, ...args] }
  return { command: configured || 'orca', args }
}

/** Runs the `orca` CLI and reads its `--json` answer, even when it exits with an error. */
function runCli(args: string[], timeoutMs = CLI_TIMEOUT_MS): Promise<CliAnswer> {
  return new Promise((resolve, reject) => {
    const { command, args: full } = cliInvocation(args)
    execFile(command, full, { timeout: timeoutMs, maxBuffer: 1 << 20 }, (error, stdout) => {
      try {
        const parsed = JSON.parse(stdout) as CliAnswer
        if (parsed && typeof parsed === 'object') return resolve(parsed)
      } catch {}
      if (error) reject(error)
      else reject(new Error('Orca returned no answer.'))
    })
  })
}

function cliError(answer: CliAnswer): string {
  const steps = Array.isArray(answer.error?.data?.nextSteps) ? (answer.error?.data?.nextSteps as unknown[]) : []
  const next = steps.filter((step): step is string => typeof step === 'string').join(' ')
  return [answer.error?.message ?? 'Orca refused.', next].filter(Boolean).join(' ')
}

/** The agents Orca can start on this host, as `orca agent installed` lists them. */
async function installedAgents(): Promise<AgentsAnswer> {
  try {
    const answer = await runCli(['agent', 'installed', '--json'])
    if (answer.ok !== true) throw new Error(cliError(answer))
    const result = answer.result as { agents?: unknown } | undefined
    const rows = Array.isArray(result?.agents) ? result.agents : []
    const agents = rows
      .filter((row): row is AgentChoice => typeof row?.id === 'string' && row.id !== '' && typeof row?.name === 'string')
      .map(({ id, name, default: isDefault }) => ({ id, name, default: isDefault === true }))
    if (agents.length === 0) throw new Error('Orca listed no agents.')
    return { agents, warning: null }
  } catch (error) {
    return { agents: FALLBACK_AGENTS, warning: `Orca did not say which agents it can start (${messageOf(error)}). These are the usual ones.` }
  }
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : 'Something went wrong.')

async function settle<T>(run: () => Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, value: await run() }
  } catch (error) {
    return { ok: false, error: messageOf(error) }
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  const starting = new Map<string, Promise<WorkspaceLink>>()
  const versions = new Map<string, { version: actions.Version; at: number }>()

  async function saved(): Promise<Instance[]> {
    return ((await orca.storage.get(INSTANCES)) as Instance[] | null) ?? []
  }

  /** Codeberg is always there: its public repositories need no account. */
  async function instances(): Promise<Instance[]> {
    const list = await saved()
    return list.some((instance) => instance.url === CODEBERG.url) ? list : [...list, CODEBERG]
  }

  async function saveInstances(list: Instance[]): Promise<void> {
    await orca.storage.set(INSTANCES, list)
    orca.panels.post('instances.changed', await instances())
  }

  async function open(id: string): Promise<{ instance: Instance; server: gitea.Server }> {
    const instance = (await instances()).find((entry) => entry.id === id)
    if (!instance) throw new Error('That server is no longer connected.')
    const token = instance.login ? await orca.secrets.get(tokenKey(id)) : null
    return { instance, server: { url: instance.url, token, headers: await savedHeaders(instance) } }
  }

  async function openActions(id: string): Promise<{ server: gitea.Server; version: actions.Version }> {
    const { server } = await open(id)
    const known = versions.get(id)
    if (known && Date.now() - known.at < VERSION_TTL_MS) return { server, version: known.version }
    const version = await actions.getVersion(server)
    versions.set(id, { version, at: Date.now() })
    return { server, version }
  }

  async function savedHeaders(instance: Instance | undefined): Promise<Header[]> {
    if (!instance?.headerNames?.length) return []
    return JSON.parse((await orca.secrets.get(headersKey(instance.id))) ?? '[]')
  }

  async function connect(input: ConnectInput): Promise<Instance> {
    const url = normalizeBaseUrl(input.url)
    const known = (await saved()).find((instance) => instance.url === url)
    const token = input.token.trim() || (known?.login ? await orca.secrets.get(tokenKey(known.id)) : null)
    const headers = input.headers ? cleanHeaders(input.headers) : await savedHeaders(known)
    const server = { url, token, headers }
    let login: string | null = null
    if (token || headers.length > 0) {
      const { status } = await orca.host.call('secrets.protection')
      if (status !== 'os-keyring') {
        throw new Error('Orca found no system keyring to encrypt the token and headers with. On Linux, install and unlock GNOME Keyring or KWallet, then restart Orca.')
      }
    }
    if (token) login = await gitea.getLogin(server)
    else await gitea.checkVersion(server)
    // Only helps to recognize SSH remotes on another host name, so a token without the scope still connects.
    const sshUrl = await gitea.getSshUrl(server).catch(() => null)
    const id = known?.id ?? (url === CODEBERG.url ? CODEBERG.id : crypto.randomUUID())
    const instance: Instance = { id, url, label: labelOf(url), login, sshHost: (sshUrl && parseRemote('', sshUrl)?.host) || null, headerNames: headers.map(({ name }) => name), ...(known?.allowChanges && known.login === login ? { allowChanges: true } : {}) }
    if (token) await orca.secrets.set(tokenKey(id), token)
    else await orca.secrets.delete(tokenKey(id))
    if (headers.length > 0) await orca.secrets.set(headersKey(id), JSON.stringify(headers))
    else await orca.secrets.delete(headersKey(id))
    versions.delete(id)
    watcher.retry(id)
    const list = await saved()
    await saveInstances(known ? list.map((entry) => (entry.id === id ? instance : entry)) : [...list, instance])
    return instance
  }

  async function disconnect(id: string): Promise<null> {
    await orca.secrets.delete(tokenKey(id))
    await orca.secrets.delete(headersKey(id))
    await watcher.forgetServer(id)
    await saveInstances((await saved()).filter((instance) => instance.id !== id))
    return null
  }

  async function allowChanges(id: string, allow: boolean): Promise<null> {
    await saveInstances((await saved()).map((instance) => (instance.id === id ? { ...instance, allowChanges: allow } : instance)))
    return null
  }

  /** For what changes a server: refuses until the person allows it there. */
  async function openForChanges(id: string): Promise<{ server: gitea.Server }> {
    const { instance, server } = await open(id)
    if (!instance.allowChanges) throw new Error(`Changes are off for ${instance.label}. Turn them on under Servers.`)
    return { server }
  }

  async function lookup(workspaceId: string | null): Promise<RepoLookup> {
    if (!workspaceId) return { kind: 'no-workspace' }
    const { workspaces } = await orca.host.call('workspace.list')
    const workspace = workspaces.find((row) => row.id === workspaceId)
    if (!workspace) return { kind: 'no-workspace' }
    if (!isLocal(workspace.hostId)) return { kind: 'remote-host' }
    const remotes = await readRemotes(workspace.path)
    if (remotes.length === 0) return { kind: 'no-remote' }
    const repos = matchRemotes(remotes, await instances())
    if (repos.length > 0) return { kind: 'found', repos, own: ownRemote(remotes, repos), branch: workspace.branch }
    const remote = remotes.find((entry) => !isOtherForge(entry.hostname)) ?? remotes[0]
    return { kind: 'unmatched', host: remote.hostname, url: guessUrl(remote) }
  }

  /** Git projects to start from, those with the repository among their remotes first. */
  async function projects(instanceId: string, fullName: string): Promise<ProjectOption[]> {
    const [{ projects: rows }, servers] = await Promise.all([orca.host.call('project.list'), instances()])
    const options = await mapLimited(
      rows.filter((row) => row.kind === 'git'),
      GIT_AT_ONCE,
      async (row) => {
        const repos = isLocal(row.hostId) ? matchRemotes(await readRemotes(row.path), servers) : []
        const known = repos.find((repo) => repo.instanceId === instanceId && sameRepo(repo.fullName, fullName))
        return { id: row.id, name: row.name, hostId: row.hostId, remote: known?.remote ?? null }
      }
    )
    return options.sort((a, b) => Number(b.remote !== null) - Number(a.remote !== null) || a.name.localeCompare(b.name))
  }

  async function storedLinks(): Promise<Links> {
    return ((await orca.storage.get(LINKS)) as Links | null) ?? {}
  }

  // Read and write in turn, so two starts that end together both keep their link.
  let linkQueue: Promise<unknown> = Promise.resolve()
  function changeLinks(change: (links: Links) => Links): Promise<Links> {
    const run = linkQueue.then(async () => {
      const before = await storedLinks()
      const after = change(before)
      if (after !== before) {
        await orca.storage.set(LINKS, after)
        orca.panels.post('links.changed', after)
      }
      return after
    })
    linkQueue = run.catch(() => undefined)
    return run
  }

  /** The links whose workspace still exists. */
  async function links(): Promise<Links> {
    const { workspaces, truncated } = await orca.host.call('workspace.list')
    const alive = new Set(workspaces.map((row) => row.id))
    return changeLinks((all) => {
      const kept = Object.entries(all).filter(([, link]) => alive.has(link.workspaceId))
      // A cut list does not prove that a workspace is gone.
      return truncated || kept.length === Object.keys(all).length ? all : Object.fromEntries(kept)
    })
  }

  /** Long prompts go through the CLI, whose runtime call does not have the plugin host's 4096-character cap. */
  async function createWithCli({ projectId, hostId, name, base, agent, prompt }: StartInput & { agent: string }): Promise<string> {
    const args = ['worktree', 'create', '--project', projectId, '--name', name, '--agent', agent, '--prompt', prompt, '--activate', '--json']
    if (hostId) args.push('--host', hostId)
    if (base) args.push('--base-branch', base)
    // Setup hooks can run for minutes before Orca starts the agent.
    const answer = await runCli(args, 300_000)
    if (answer.ok !== true) throw new Error(cliError(answer))
    const worktree = (answer.result as { worktree?: { id?: unknown; identity?: { key?: unknown } } } | undefined)?.worktree
    const identity = typeof worktree?.identity?.key === 'string' ? worktree.identity.key : null
    const id = identity ? `identity:${identity}` : typeof worktree?.id === 'string' ? worktree.id : null
    if (!id) throw new Error('Orca started the agent but did not say which workspace it made.')
    return id
  }

  async function create({ key, projectId, hostId, name, base, agent, prompt }: StartInput): Promise<WorkspaceLink> {
    const long = agent !== null && prompt.length > HOST_PROMPT_MAX
    let workspaceId: string
    if (long && agent) {
      workspaceId = await createWithCli({ key, projectId, hostId, name, base, agent, prompt })
    } else {
      ;({ workspaceId } = await orca.host.call('workspace.create', {
        projectId,
        ...(hostId ? { hostId } : {}),
        name,
        ...(base ? { baseBranch: base } : {}),
        ...(agent ? { agent, prompt } : {}),
        open: true
      }))
    }
    const link = { workspaceId, name }
    await changeLinks((all) => ({ ...all, [key]: link }))
    return link
  }

  /** A second press while the first one runs gets the same workspace. */
  function start(input: StartInput): Promise<WorkspaceLink> {
    const running = starting.get(input.key)
    if (running) return running
    const run = create(input).finally(() => starting.delete(input.key))
    starting.set(input.key, run)
    return run
  }

  /** The selector `orca worktree show` and `orca agent launch` take for a workspace id. */
  async function worktreeSelector(workspaceId: string): Promise<string> {
    if (/^(?:identity|folder|id):/.test(workspaceId)) return workspaceId
    if (workspaceId.includes('::')) return `id:${workspaceId}`
    const { workspaces } = await orca.host.call('workspace.list')
    const row = workspaces.find((workspace) => workspace.id === workspaceId)
    return row ? `path:${row.path}` : workspaceId
  }

  /** Checked here because the person can focus or switch something else while the form is open. */
  async function startAgent({ instanceId, fullName, branch, workspaceId, agent, prompt }: AgentInput): Promise<null> {
    if (!isCheckout(await lookup(workspaceId), { instanceId, fullName }, branch)) {
      throw new Error(`That workspace is not on ${branch} of ${fullName}. Start the agent in a new workspace.`)
    }
    if (prompt.length > HOST_PROMPT_MAX) {
      const answer = await runCli(['agent', 'launch', '--worktree', await worktreeSelector(workspaceId), '--agent', agent, '--prompt', prompt, '--json'], 60_000)
      if (answer.ok !== true) throw new Error(cliError(answer))
    } else {
      await orca.host.call('agent.launch', { workspaceId, agent, prompt })
    }
    await orca.host.call('workspace.open', { workspaceId })
    return null
  }

  async function openWorkspace(key: string): Promise<null> {
    const link = (await links())[key]
    if (!link) throw new Error('That workspace no longer exists. You can start a new one.')
    await orca.host.call('workspace.open', { workspaceId: link.workspaceId })
    return null
  }

  const watcher = createWatcher(orca, async ({ instanceId, fullName }) => {
    const { server, version } = await openActions(instanceId)
    const [runs, mirrors] = await Promise.allSettled([
      actions.listRuns(server, version, { instanceId, fullName, branch: null, failed: false, page: 1 }),
      listMirrors(server, fullName)
    ])
    return {
      runs: runs.status === 'fulfilled' ? runs.value.runs : null,
      mirrors: mirrors.status === 'fulfilled' ? mirrors.value : null,
      problems: [runs, mirrors].flatMap((part) => (part.status === 'rejected' ? [messageOf(part.reason)] : []))
    }
  })

  orca.panels.handle('watch.list', () => settle(watcher.list))
  orca.panels.handle('watch.set', ({ instanceId, fullName, on }) => settle(() => watcher.set({ instanceId, fullName }, on)))
  orca.panels.handle('instances.list', () => settle(instances))
  orca.panels.handle('agents.installed', () => settle(installedAgents))
  orca.panels.handle('instances.connect', (input) => settle(() => connect(input)))
  orca.panels.handle('instances.disconnect', ({ id }) => settle(() => disconnect(id)))
  orca.panels.handle('instances.allowChanges', ({ id, allow }) => settle(() => allowChanges(id, allow)))
  orca.panels.handle('repo.lookup', ({ workspaceId }) => settle(() => lookup(workspaceId)))
  orca.panels.handle('issues.list', (query) =>
    settle(async () => {
      const { instance, server } = await open(query.instanceId)
      return gitea.listIssues(server, instance.login, query)
    })
  )
  orca.panels.handle('issues.facets', ({ instanceId, fullName }) =>
    settle(async () => gitea.listFacets((await open(instanceId)).server, fullName))
  )
  orca.panels.handle('issue.get', ({ instanceId, fullName, number }) =>
    settle(async () => gitea.getIssue((await open(instanceId)).server, fullName, number))
  )
  orca.panels.handle('issue.create', ({ instanceId, fullName, title, body }) =>
    settle(async () => gitea.createIssue((await openForChanges(instanceId)).server, fullName, title, body))
  )
  orca.panels.handle('issue.comment', ({ instanceId, fullName, number, body }) =>
    settle(async () => {
      await gitea.addComment((await open(instanceId)).server, fullName, number, body)
      return null
    })
  )
  orca.panels.handle('issue.setState', ({ instanceId, fullName, number, state }) =>
    settle(async () => gitea.setState((await open(instanceId)).server, fullName, number, state))
  )
  orca.panels.handle('runs.list', (query) =>
    settle(async () => {
      const { server, version } = await openActions(query.instanceId)
      return actions.listRuns(server, version, query)
    })
  )
  orca.panels.handle('run.get', ({ instanceId, fullName, id }) =>
    settle(async () => {
      const { server, version } = await openActions(instanceId)
      return actions.getRun(server, version, fullName, id)
    })
  )
  orca.panels.handle('run.failure', ({ instanceId, fullName, id }) =>
    settle(async () => {
      const { server, version } = await openActions(instanceId)
      return actions.getFailure(server, version, fullName, id)
    })
  )
  orca.panels.handle('job.log', ({ instanceId, fullName, jobId }) =>
    settle(async () => {
      const { server, version } = await openActions(instanceId)
      return actions.getLog(server, version, fullName, jobId)
    })
  )
  orca.panels.handle('run.rerun', ({ instanceId, fullName, id, jobId }) =>
    settle(async () => {
      await openForChanges(instanceId)
      const { server, version } = await openActions(instanceId)
      await actions.rerun(server, version, fullName, id, jobId)
      return null
    })
  )
  orca.panels.handle('run.cancel', ({ instanceId, fullName, id }) =>
    settle(async () => {
      const { server } = await openForChanges(instanceId)
      await actions.cancel(server, fullName, id)
      return null
    })
  )
  orca.panels.handle('runners.list', ({ instanceId, fullName }) => settle(async () => actions.listRunners((await open(instanceId)).server, fullName)))
  orca.panels.handle('mirrors.list', ({ instanceId, fullName }) => settle(async () => listMirrors((await open(instanceId)).server, fullName)))
  orca.panels.handle('projects.list', ({ instanceId, fullName }) => settle(() => projects(instanceId, fullName)))
  orca.panels.handle('links.list', () => settle(links))
  orca.panels.handle('workspace.start', (input) => settle(() => start(input)))
  orca.panels.handle('agent.start', (input) => settle(() => startAgent(input)))
  orca.panels.handle('workspace.open', ({ key }) => settle(() => openWorkspace(key)))
  watcher.start()
}
