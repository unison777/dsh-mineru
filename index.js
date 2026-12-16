/**
 * Host half of the MinerU bundle for DSH 0.3.x.
 *
 * Three contributions:
 * - the embedded `mineru` skill, so any session can load the MinerU workflow on
 *   demand without a copy under `$DSH_HOME/skills`;
 * - a managed MCP server named `mineru`, registered for this plugin's lifetime
 *   through `ctx.mcpManager.register()`. The API key is referenced as
 *   `${credential:MINERU_API_KEY}` so the value never lives in config;
 * - one authenticated JSON endpoint under `/api/mineru/state`, which the
 *   settings page uses to read version facts, save or clear the API key in the
 *   credentials store, and retry runtime detection/registration.
 *
 * If the profile already declares a server named `mineru` (for example the
 * native `mcp-server-mineru` row used by DSH 0.3 setups), the plugin attaches
 * to that server instead of registering a duplicate name.
 *
 * @module @unison777/dsh-mineru
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { detectEnvironment } from './environment.js'

/** Managed server name and tool namespace. */
const SERVER_NAME = 'mineru'
/** Credential reference resolved by mcp-client's `${credential:...}` templates. */
const CREDENTIAL_REF = 'MINERU_API_KEY'
/** Exact Fetch route consumed by the settings page. */
const ROUTE_PATH = '/api/mineru/state'
/** Primary tool used as the connection probe. */
const PRIMARY_TOOL = 'mcp__mineru__mineru_parse'
/** Per-call budget passed to mcp-manager; PDF parsing can wait on the cloud. */
const TOOL_CALL_TIMEOUT_MS = 180000
/** Let sibling server rows (for example `mcp-server-mineru`) register before we do. */
const REGISTRATION_GRACE_MS = 150
/** Upper bound accepted for a pasted key. */
const MAX_KEY_LENGTH = 200
/** Minimum accepted length; MinerU keys are `sk-` plus a long token. */
const MIN_KEY_LENGTH = 10

/** Skill file shipped beside this module. */
const SKILL_URL = new URL('./skill/SKILL.md', import.meta.url)

/** This package's manifest, read once for the version row. */
const PACKAGE_VERSION = (() => {
  try {
    const manifest = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
    return typeof manifest.version === 'string' ? manifest.version : 'unknown'
  } catch {
    return 'unknown'
  }
})()

/** Used when the skill frontmatter cannot be read. */
const FALLBACK_DESCRIPTION =
  'MinerU 文档解析：用 mcp__mineru__* 工具把 PDF、图片和 Office 文档解析成 Markdown（OCR、表格、公式），支持批量、长文档切片和落盘。'

/**
 * Split a SKILL.md document into its frontmatter fields and body.
 * Only flat `key: value` frontmatter is supported, which is all a skill needs.
 *
 * @param source - raw file contents.
 * @returns the description and the instruction body.
 */
function parseSkillDocument(source) {
  const text = source.replace(/^\uFEFF/, '')
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text)
  if (match === null) return { description: FALLBACK_DESCRIPTION, content: text.trim() }
  const meta = {}
  for (const line of match[1].split(/\r?\n/)) {
    const entry = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line)
    if (entry === null) continue
    meta[entry[1]] = entry[2].replace(/^["']/, '').replace(/["']$/, '').trim()
  }
  return {
    description: meta.description !== undefined && meta.description !== '' ? meta.description : FALLBACK_DESCRIPTION,
    content: match[2].trim(),
  }
}

/**
 * Build a JSON response with no caching.
 *
 * @param payload - JSON-serializable body.
 * @param status - HTTP status code.
 * @returns the Fetch response.
 */
function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

/**
 * Failure envelope understood by the settings page.
 *
 * @param code - stable machine-readable code.
 * @param message - operator-facing detail.
 * @returns the Fetch response.
 */
function failure(code, message, details) {
  const error = { code, message }
  if (details !== undefined) error.details = details
  return jsonResponse({ ok: false, error })
}

/**
 * Mask a stored key for display: first three characters and the last four.
 *
 * @param key - stored secret text.
 * @returns the masked hint, or an empty string when no key is stored.
 */
function maskKey(key) {
  const text = typeof key === 'string' ? key.trim() : ''
  if (text === '') return ''
  if (text.length <= 8) return '••••'
  return `${text.slice(0, 3)}…${text.slice(-4)}`
}

/**
 * Read the installed mineru-mcp version by walking up from its entry file.
 *
 * @param entryFile - path to `mineru-mcp/dist/index.js`.
 * @returns the installed mineru-mcp version, or `unknown`.
 */
function mcpVersion(entryFile) {
  if (typeof entryFile !== 'string' || entryFile === '') return 'unknown'
  let directory = dirname(entryFile)
  for (let depth = 0; depth < 4; depth += 1) {
    try {
      const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'))
      if (manifest?.name === 'mineru-mcp') return typeof manifest.version === 'string' ? manifest.version : 'unknown'
    } catch {
      // Keep walking up; the dist directory has no manifest.
    }
    const parent = dirname(directory)
    if (parent === directory) break
    directory = parent
  }
  return 'unknown'
}

/**
 * Whether the composed profile already declares a server named `mineru`.
 * Checking declarations (not just the live manager list) closes the startup
 * race where our plugin could register before a sibling server row does.
 *
 * @param ctx - Host plugin context.
 * @returns true when another row or `servers` entry owns the name.
 */
function hasExternalMineruDeclaration(ctx) {
  const editor = ctx.get('configEditor')
  if (editor === undefined || editor === null || typeof editor.entries !== 'function') return false
  try {
    for (const entry of editor.entries()) {
      const options = entry?.options
      if (options === undefined || options === null) continue
      const config = options.config
      if (options.name === '@deepseek-ai/dsh-mcp-manager/server' && config?.serverName === SERVER_NAME) return true
      if (options.name === '@deepseek-ai/dsh-mcp-client' && config?.serverName === SERVER_NAME) return true
      if (options.name === '@deepseek-ai/dsh-mcp-manager') {
        const servers = config?.servers
        if (servers !== null && typeof servers === 'object') {
          if (typeof servers.get === 'function') {
            const value = servers.get()
            if (value !== null && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, SERVER_NAME)) return true
          } else if (Object.prototype.hasOwnProperty.call(servers, SERVER_NAME)) {
            return true
          }
        }
      }
    }
  } catch {
    // An unavailable config editor falls back to the live manager list below.
  }
  return false
}

/**
 * Own the plugin's attachment to the MCP manager: either this plugin's own
 * registration, or an existing `mineru` server already declared by the profile.
 *
 * @param ctx - Host plugin context.
 * @returns runtime state and a refresh function.
 */
function createRuntime(ctx) {
  const state = {
    scope: undefined,
    manager: undefined,
    registered: false,
    lastError: '',
    boundAt: 0,
  }

  /**
   * Re-probe the runtime, attach to an existing `mineru` server when one is
   * present, otherwise register our own through `ctx.mcpManager`.
   *
   * @returns the environment snapshot rendered by the settings page.
   */
  function refreshEnvironment(allowRegister = true) {
    const detected = detectEnvironment()
    const environment = {
      ready: false,
      node: detected.node,
      nodeSource: detected.nodeSource,
      entry: detected.entry,
      entrySource: detected.entrySource,
      detectedReady: detected.ready,
      reason: detected.reason,
      owned: false,
      attached: false,
    }
    if (state.scope === undefined || state.manager === undefined) {
      if (detected.ready) environment.reason = 'mcp-manager-missing'
      return environment
    }
    let existing
    try {
      existing = state.manager.list().find((view) => view !== null && typeof view === 'object' && view.name === SERVER_NAME)
    } catch {
      existing = undefined
    }
    if (existing !== undefined) {
      if (state.registered === true) {
        state.lastError = ''
        environment.ready = true
        environment.reason = null
        environment.owned = true
        return environment
      }
      // The profile (or another plugin) already owns `mineru`; never fight over
      // the name. Stay attached so the settings page can still manage the key.
      state.registered = false
      state.lastError = ''
      environment.attached = true
      const disabled = existing.status !== null && typeof existing.status === 'object' && existing.status.state === 'disabled'
      environment.ready = !disabled
      environment.reason = disabled ? 'external-disabled' : null
      return environment
    }
    // No server currently uses the name; a previous registration is gone.
    state.registered = false
    if (hasExternalMineruDeclaration(ctx)) {
      // Another row or the manager's own `servers` dictionary owns `mineru`.
      // Stay attached; never race it for the name.
      state.lastError = ''
      environment.attached = true
      environment.ready = connectionStatus(ctx)
      environment.reason = environment.ready ? null : 'external-pending'
      return environment
    }
    if (detected.ready !== true) return environment
    if (allowRegister !== true || Date.now() - state.boundAt < REGISTRATION_GRACE_MS) {
      environment.reason = 'registering'
      return environment
    }
    try {
      state.scope.mcpManager.register(SERVER_NAME, {
        transport: 'stdio',
        command: detected.node,
        args: [detected.entry],
        env: {
          MINERU_API_KEY: '${credential:' + CREDENTIAL_REF + '}',
        },
        toolCallTimeoutMs: TOOL_CALL_TIMEOUT_MS,
      })
      state.registered = true
      state.lastError = ''
      environment.ready = true
      environment.reason = null
      environment.owned = true
      ctx.logger?.info?.(`mineru: registered MCP server from ${detected.nodeSource}/${detected.entrySource}`)
    } catch (error) {
      state.registered = false
      state.lastError = error instanceof Error ? error.message : String(error)
      environment.reason = 'register-failed'
      environment.error = state.lastError
      ctx.logger?.warn?.(`mineru: MCP registration failed (${environment.error})`)
    }
    return environment
  }

  /**
   * Bind to the mcp-manager service for the plugin's lifetime. A restarted
   * manager re-runs this callback and registers the server again.
   *
   * @param scope - child context carrying `mcpManager`.
   */
  function bindManager(scope) {
    state.scope = scope
    state.manager = scope.mcpManager
    state.boundAt = Date.now()
    scope.effect(() => () => {
      if (state.scope !== scope) return
      state.scope = undefined
      state.manager = undefined
      state.registered = false
      state.boundAt = 0
    }, 'mineru: mcp manager binding')
    // Defer until sibling declarations had a chance to register first.
    const timer = setTimeout(() => {
      if (state.scope === scope) refreshEnvironment()
    }, REGISTRATION_GRACE_MS + 20)
    scope.effect(() => () => clearTimeout(timer), 'mineru: registration timer')
  }

  return {
    state,
    refreshEnvironment,
    bindManager,
    canRegister: () => state.scope !== undefined && state.manager !== undefined,
  }
}

/**
 * Read API-key state from the credentials service without exposing the value.
 *
 * @param ctx - Host plugin context.
 * @returns configured/masked key facts and whether the page may edit them.
 */
async function credentialStatus(ctx) {
  const credentials = ctx.get('credentials')
  if (credentials === undefined || credentials === null) {
    return { keyConfigured: false, maskedKey: '', canEdit: false, available: false }
  }
  const available =
    typeof credentials.resolve === 'function' &&
    typeof credentials.set === 'function' &&
    typeof credentials.unset === 'function'
  let keyConfigured = false
  let maskedKey = ''
  let writable = available
  try {
    if (typeof credentials.describe === 'function') {
      const info = await credentials.describe(CREDENTIAL_REF)
      keyConfigured = info?.configured === true
      writable = available && info?.writable !== false
      if (typeof info?.masked === 'string') maskedKey = info.masked
    }
    if (available) {
      const resolved = await credentials.resolve(CREDENTIAL_REF)
      const value = typeof resolved === 'string' ? resolved : resolved?.value
      if (typeof value === 'string' && value.trim() !== '') {
        keyConfigured = true
        if (maskedKey === '') maskedKey = maskKey(value)
      }
    }
  } catch {
    // Treat a failed read as unconfigured; the settings page shows the state.
  }
  return { keyConfigured, maskedKey, canEdit: writable, available }
}

/**
 * Whether the MinerU tool is currently exposed or its managed server connected.
 *
 * @param ctx - Host plugin context.
 * @returns true when the MCP connection answers.
 */
function connectionStatus(ctx) {
  try {
    const tools = ctx.get('tools')
    if (tools !== undefined && tools !== null && typeof tools.get === 'function') {
      if (tools.get(PRIMARY_TOOL) !== undefined) return true
    }
  } catch {
    // Fall through to the manager status below.
  }
  try {
    const manager = ctx.get('mcpManager')
    if (manager !== undefined && manager !== null && typeof manager.list === 'function') {
      const view = manager.list().find((entry) => entry !== null && typeof entry === 'object' && entry.name === SERVER_NAME)
      if (view?.status?.state === 'connected') return true
    }
  } catch {
    // No manager or no status yet.
  }
  return false
}

/**
 * Collect the facts the settings page renders. The key itself is never included.
 *
 * @param ctx - Host plugin context.
 * @param runtime - state returned by {@link createRuntime}.
 * @returns the status payload.
 */
async function readStatus(ctx, runtime) {
  const environment = runtime.refreshEnvironment()
  const credential = await credentialStatus(ctx)
  const managerAvailable = runtime.canRegister()
  return {
    pluginVersion: PACKAGE_VERSION,
    mcpVersion: mcpVersion(environment.entry),
    connected: connectionStatus(ctx),
    keyConfigured: credential.keyConfigured,
    maskedKey: credential.maskedKey,
    environment,
    canConfigure:
      environment.ready !== true &&
      environment.detectedReady === true &&
      managerAvailable,
    canEdit: credential.canEdit,
    entryAvailable: managerAvailable,
  }
}

/**
 * Validate a submitted key.
 *
 * @param value - raw request field.
 * @returns the trimmed key, or a failure response.
 */
function normalizeKey(value) {
  if (value === undefined || value === null) return { key: '' }
  if (typeof value !== 'string') return { error: failure('mineru/invalid-key', 'API key must be a string') }
  const key = value.trim()
  if (key === '') return { key: '' }
  if (key.length < MIN_KEY_LENGTH || key.length > MAX_KEY_LENGTH || /\s/.test(key)) {
    return { error: failure('mineru/invalid-key', 'API key length or characters look wrong') }
  }
  return { key }
}

/**
 * Persist one key or clear the stored one, then return fresh status.
 * An empty key calls `credentials.unset`, allowing an ambient env fallback.
 *
 * @param ctx - Host plugin context.
 * @param runtime - state returned by {@link createRuntime}.
 * @param rawKey - submitted key text; empty clears it.
 * @returns the status payload on success, or a failure response.
 */
async function saveKey(ctx, runtime, rawKey) {
  const normalized = normalizeKey(rawKey)
  if (normalized.error !== undefined) return normalized.error
  const credentials = ctx.get('credentials')
  if (
    credentials === undefined ||
    credentials === null ||
    typeof credentials.set !== 'function' ||
    typeof credentials.unset !== 'function'
  ) {
    return failure('mineru/credentials-missing', 'credentials service is not mounted in this profile')
  }
  try {
    if (normalized.key === '') await credentials.unset(CREDENTIAL_REF)
    else await credentials.set(CREDENTIAL_REF, normalized.key)
  } catch (error) {
    return failure('mineru/save-failed', error instanceof Error ? error.message : String(error))
  }
  return readStatus(ctx, runtime)
}

/**
 * Retry runtime detection and MCP registration once the user asks for it.
 *
 * @param ctx - Host plugin context.
 * @param runtime - state returned by {@link createRuntime}.
 * @returns the refreshed status, or a failure response.
 */
async function configureEnvironment(ctx, runtime) {
  if (!runtime.canRegister()) {
    return failure('mineru/mcp-manager-missing', 'mcp-manager is not mounted in this profile')
  }
  const environment = runtime.refreshEnvironment()
  if (environment.ready === true) return readStatus(ctx, runtime)
  if (environment.detectedReady !== true) {
    const reason = environment.reason ?? 'unknown'
    return failure('mineru/environment-not-ready', `runtime not detected: ${reason}`, { reason })
  }
  if (environment.reason === 'register-failed' && typeof environment.error === 'string') {
    return failure('mineru/configure-failed', environment.error)
  }
  return failure('mineru/environment-not-ready', `runtime not registered: ${String(environment.reason ?? 'unknown')}`, {
    reason: environment.reason ?? 'unknown',
  })
}

/**
 * Dispatch one settings request.
 *
 * @param ctx - Host plugin context.
 * @param runtime - state returned by {@link createRuntime}.
 * @param request - Fetch request from the authenticated `/api` bridge.
 * @returns the Fetch response.
 */
async function handleState(ctx, runtime, request) {
  if (request.method !== 'POST') {
    return failure('mineru/method-not-allowed', 'Only POST is supported')
  }
  let body
  try {
    body = await request.json()
  } catch {
    return failure('mineru/invalid-body', 'Request body must be JSON')
  }
  if (body === null || typeof body !== 'object') {
    return failure('mineru/invalid-body', 'Request body must be a JSON object')
  }
  try {
    if (body.action === 'status') return jsonResponse({ ok: true, value: await readStatus(ctx, runtime) })
    if (body.action === 'save') {
      if (typeof body.apiKey !== 'string') {
        return failure('mineru/invalid-key', 'apiKey must be a string')
      }
      const result = await saveKey(ctx, runtime, body.apiKey)
      return result instanceof Response ? result : jsonResponse({ ok: true, value: result })
    }
    if (body.action === 'configure') {
      const result = await configureEnvironment(ctx, runtime)
      return result instanceof Response ? result : jsonResponse({ ok: true, value: result })
    }
    return failure('mineru/unknown-action', `Unknown action ${String(body.action)}`)
  } catch (error) {
    return failure('mineru/status-failed', error instanceof Error ? error.message : String(error))
  }
}

/** Services this half requires; without a skill registry it stays inactive. */
export const inject = ['skills']

/** Plugin name used in Loader diagnostics. */
export const name = 'mineru'

/**
 * Register the embedded skill, the settings endpoint, and the managed MCP
 * server.
 *
 * @param ctx - Cordis context carrying `ctx.skills`.
 */
export function apply(ctx) {
  let document
  try {
    document = parseSkillDocument(readFileSync(SKILL_URL, 'utf8'))
  } catch (error) {
    ctx.logger?.warn?.(`mineru: skill file unavailable (${String(error)})`)
  }
  if (document !== undefined && document.content !== '') {
    const skill = {
      name: 'mineru',
      description: document.description,
      content: document.content,
      source: '@unison777/dsh-mineru',
    }
    ctx.effect(() => ctx.skills.register(skill), 'mineru: embedded skill')
  } else if (document !== undefined) {
    ctx.logger?.warn?.('mineru: skill file is empty')
  }

  const runtime = createRuntime(ctx)

  ctx.inject(['connection'], (scope) => {
    scope.effect(
      () =>
        scope.connection.fetch.register({
          path: ROUTE_PATH,
          methods: ['POST'],
          requestBody: 'buffered',
          fetch: (request) => handleState(ctx, runtime, request),
        }),
      'mineru: settings endpoint',
    )
  })

  ctx.inject(['mcpManager'], (scope) => {
    runtime.bindManager(scope)
  })
}
