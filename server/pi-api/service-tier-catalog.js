import { createHash } from 'node:crypto'
import { supportedServiceTiers } from '../../lib/ultrafast.js'
import { readServiceTierCatalog, saveServiceTierCatalog } from './service-tiers.js'

const clientVersion = '0.177.4'
const refreshInterval = 5 * 60 * 1000
const retryInterval = 30 * 1000
const catalogs = new Map()

function modelRoute(model) {
  return JSON.stringify([model.provider, model.api, model.id, model.baseUrl, model.headers])
}

function parseCatalog(models) {
  if (!Array.isArray(models)) throw new Error('Invalid service-tier catalog')
  return new Map(models.map(({ slug, service_tiers = [] }) => {
    if (typeof slug !== 'string' || !slug || !Array.isArray(service_tiers)
      || service_tiers.some(tier => typeof tier?.id !== 'string')) {
      throw new Error('Invalid service-tier catalog')
    }
    return [slug, service_tiers.map(tier => tier.id)]
  }))
}

async function fetchCatalog(url, headers) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(5000), redirect: 'error' })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error('Service-tier catalog is unavailable')
  }
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > 8 * 1024 * 1024) throw new Error('Service-tier catalog is too large')
    chunks.push(chunk)
  }
  return parseCatalog(JSON.parse(Buffer.concat(chunks).toString()).models)
}

async function waitForCatalog(promise, signal) {
  if (!signal) return promise
  signal.throwIfAborted()
  let abort
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        abort = () => reject(signal.reason)
        signal.addEventListener('abort', abort, { once: true })
      }),
    ])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

function cachedCatalog(key) {
  const memoryKey = `${process.env.LEYLINE_MEMORY_DIR || ''}\0${key}`
  if (catalogs.has(memoryKey)) return catalogs.get(memoryKey)
  const entry = { models: undefined, nextRefresh: 0, pending: undefined }
  try {
    const saved = readServiceTierCatalog(key)
    if (saved && Number.isFinite(saved.fetchedAt)) {
      entry.models = parseCatalog(saved.models)
      entry.nextRefresh = saved.fetchedAt + refreshInterval
    }
  } catch {}
  catalogs.set(memoryKey, entry)
  if (catalogs.size > 64) catalogs.delete(catalogs.keys().next().value)
  return entry
}

export function createServiceTierCatalog(runtime) {
  const routes = new Map()
  const refreshes = new Map()

  async function loadModel(model, { signal, force, resolution }) {
    const route = modelRoute(model)
    try {
      const authSignal = AbortSignal.any([signal, AbortSignal.timeout(5000)].filter(Boolean))
      resolution ??= await runtime.getAuth(model, { signal: authSignal })
      if (!resolution?.auth.apiKey) throw new Error('Codex authentication is unavailable')
      const { auth } = resolution
      const claims = JSON.parse(Buffer.from(auth.apiKey.split('.')[1], 'base64url').toString())
      const accountId = claims['https://api.openai.com/auth']?.chatgpt_account_id
      if (typeof accountId !== 'string' || !accountId) throw new Error('Codex account is unavailable')
      const url = new URL(auth.baseUrl || model.baseUrl)
      const base = url.pathname.replace(/\/+$/, '').replace(/\/codex\/responses$/, '/codex')
      url.pathname = `${base.endsWith('/codex') ? base : `${base}/codex`}/models`
      url.searchParams.set('client_version', clientVersion)
      const headers = new Headers({ originator: 'pi' })
      for (const [name, value] of Object.entries(auth.headers || {})) {
        if (value !== null) headers.set(name, value)
      }
      headers.set('Authorization', `Bearer ${auth.apiKey}`)
      headers.set('ChatGPT-Account-Id', accountId)
      const identityHeaders = [...headers].filter(([name]) => name !== 'authorization').sort()
      const key = createHash('sha256').update(JSON.stringify([
        model.provider, model.api, url.href, claims.sub, accountId, identityHeaders,
      ])).digest('hex')
      const entry = cachedCatalog(key)
      routes.set(route, entry)
      if (process.env.PI_OFFLINE === undefined && !entry.pending && (force || Date.now() >= entry.nextRefresh)) {
        entry.pending = fetchCatalog(url, headers).then(models => {
          entry.models = models
          const fetchedAt = Date.now()
          entry.nextRefresh = fetchedAt + refreshInterval
          try {
            saveServiceTierCatalog(key, [...models].map(([slug, tiers]) => ({
              slug, service_tiers: tiers.map(id => ({ id })),
            })), fetchedAt)
          } catch {}
        }).catch(() => {
          entry.nextRefresh = Date.now() + retryInterval
        }).finally(() => { entry.pending = undefined })
      }
      if (entry.pending) await waitForCatalog(entry.pending, signal)
      return supportedServiceTiers(model, true, entry.models ? entry.models.get(model.id) || [] : undefined)
    } catch {
      routes.delete(route)
      signal?.throwIfAborted()
      return supportedServiceTiers(model, true)
    }
  }

  async function refreshModel(model, options) {
    const route = modelRoute(model)
    while (refreshes.has(route)) await waitForCatalog(refreshes.get(route).catch(() => {}), options.signal)
    options.signal?.throwIfAborted()
    const pending = loadModel(model, options)
    refreshes.set(route, pending)
    try {
      return await pending
    } finally {
      refreshes.delete(route)
    }
  }

  function getServiceTiers(model) {
    const subscription = model && runtime.isUsingSubscription(model.provider)
    const catalog = model?.provider === 'openai-codex' && subscription
      ? routes.get(modelRoute(model))?.models : undefined
    return supportedServiceTiers(model, subscription, catalog ? catalog.get(model.id) || [] : undefined)
  }

  return {
    getServiceTiers,
    async refreshServiceTiers({ model, signal, resolution, force = false } = {}) {
      signal?.throwIfAborted()
      if (!runtime.isUsingSubscription('openai-codex') && !resolution) {
        routes.clear()
        return getServiceTiers(model)
      }
      if (process.env.PI_OFFLINE !== undefined && !resolution) return getServiceTiers(model)
      const models = model ? [model] : runtime.getModels('openai-codex')
      const unique = new Map(models.filter(model => model.provider === 'openai-codex'
        && model.api === 'openai-codex-responses').map(model => [modelRoute(model), model]))
      const tiers = await Promise.all([...unique.values()].map(model => refreshModel(model, { signal, force, resolution })))
      return model ? tiers[0] || getServiceTiers(model) : undefined
    },
  }
}
