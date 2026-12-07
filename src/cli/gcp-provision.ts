import { applicationDefault } from 'firebase-admin/app'
import { CORGE_CONFIG, type CorgeConfig } from '../config'
import { resolveEnvScopedKey } from '../utils'

const REQUIRED_APIS = [
  'documentai.googleapis.com',
  'generativelanguage.googleapis.com',
  'apikeys.googleapis.com',
  'secretmanager.googleapis.com',
  'cloudtasks.googleapis.com'
] as const

const GEMINI_KEY_DISPLAY_NAME = 'corge-gemini-decisions-key'
const GCP_FETCH_TIMEOUT_MS = 15_000

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

type GcpHeaders = Record<string, string>

const gcpFetch = (url: string, init?: RequestInit): Promise<Response> =>
  fetch(url, { ...init, signal: init?.signal ?? AbortSignal.timeout(GCP_FETCH_TIMEOUT_MS) })

const ensureGoogleApisEnabled = async (project: string, headers: GcpHeaders): Promise<void> => {
  const enabled = new Set<string>()
  let pageToken = ''
  do {
    const url = `https://serviceusage.googleapis.com/v1/projects/${project}/services?filter=state:ENABLED&pageSize=200${
      pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''
    }`
    const res = await gcpFetch(url, { headers })
    if (!res.ok) break
    const data = (await res.json()) as {
      services?: { name?: string; config?: { name?: string } }[]
      nextPageToken?: string
    }
    for (const s of data.services ?? []) {
      const id = s.config?.name || s.name?.split('/').pop()
      if (id) enabled.add(id)
    }
    pageToken = data.nextPageToken ?? ''
  } while (pageToken)

  const missing = REQUIRED_APIS.filter((api) => !enabled.has(api))
  if (missing.length === 0) return

  console.log(`i  gcp: enabling required APIs (${missing.join(', ')})...`)
  const enableRes = await gcpFetch(`https://serviceusage.googleapis.com/v1/projects/${project}/services:batchEnable`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ serviceIds: missing })
  })
  if (!enableRes.ok) {
    console.warn(`⚠  gcp: batchEnable returned ${enableRes.status}: ${await enableRes.text()}`)
    return
  }
  let op = (await enableRes.json()) as { name?: string; done?: boolean }
  for (let i = 0; i < 40 && !op.done && op.name; i++) {
    await sleep(1_500)
    const poll = await gcpFetch(`https://serviceusage.googleapis.com/v1/${op.name}`, { headers })
    if (poll.ok) op = (await poll.json()) as { name?: string; done?: boolean }
  }
  await sleep(2_500)
  console.log('✔  gcp: required APIs enabled')
}

const ensureDocAiProcessor = async (project: string, headers: GcpHeaders, config: CorgeConfig): Promise<void> => {
  const loc = config.ai.vertex.docAiLocation || 'eu'
  const displayName = config.ai.vertex.docAiProcessorDisplayName || 'corge-ocr'
  if (config.ai.vertex.docAiProcessorId) return
  const parentUrl = `https://${loc}-documentai.googleapis.com/v1/projects/${project}/locations/${loc}/processors`

  let listData: { processors?: { name?: string; displayName?: string; type?: string; state?: string }[] } | undefined
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await gcpFetch(`${parentUrl}?pageSize=100`, { headers })
    if (res.ok) {
      listData = (await res.json()) as typeof listData
      break
    }
    if (attempt < 3) await sleep(2_000)
    else {
      console.warn(`⚠  documentai: failed to list processors (${res.status}): ${await res.text()}`)
      return
    }
  }

  const existing = (listData?.processors ?? []).find(
    (p) => p.type === 'OCR_PROCESSOR' && p.displayName === displayName && p.state === 'ENABLED'
  )
  if (existing) return

  console.log(`i  documentai: creating OCR_PROCESSOR "${displayName}" in ${loc}...`)
  const createRes = await gcpFetch(parentUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({ displayName, type: 'OCR_PROCESSOR' })
  })
  if (!createRes.ok) {
    console.warn(`⚠  documentai: failed to create processor (${createRes.status}): ${await createRes.text()}`)
    return
  }
  const created = (await createRes.json()) as { name?: string }
  console.log(`✔  documentai: provisioned ${created.name ?? displayName}`)
}

const ensureSecretRuntimeIam = async (
  project: string,
  secretId: string,
  versionResourceName: string | undefined,
  headers: GcpHeaders,
  config: CorgeConfig
): Promise<void> => {
  const projectNumber = /^projects\/(\d+)\//.exec(versionResourceName ?? '')?.[1]
  const targetMembers = new Set<string>()
  if (projectNumber) targetMembers.add(`serviceAccount:${projectNumber}-compute@developer.gserviceaccount.com`)
  if (config.serviceAccount) targetMembers.add(`serviceAccount:${config.serviceAccount}`)
  if (targetMembers.size === 0) return

  const policyUrl = `https://secretmanager.googleapis.com/v1/projects/${project}/secrets/${secretId}`
  const getRes = await gcpFetch(`${policyUrl}:getIamPolicy`, { headers })
  if (!getRes.ok) return
  const policy = (await getRes.json()) as {
    version?: number
    etag?: string
    bindings?: { role: string; members: string[] }[]
  }
  const bindings = policy.bindings ?? []
  let accessor = bindings.find((b) => b.role === 'roles/secretmanager.secretAccessor')
  if (!accessor) {
    accessor = { role: 'roles/secretmanager.secretAccessor', members: [] }
    bindings.push(accessor)
  }
  let changed = false
  for (const m of targetMembers) {
    if (!accessor.members.includes(m)) {
      accessor.members.push(m)
      changed = true
    }
  }
  if (!changed) return

  await gcpFetch(`${policyUrl}:setIamPolicy`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ policy: { ...policy, bindings } })
  })
}

const findOrCreateGeminiApiKey = async (project: string, headers: GcpHeaders): Promise<string> => {
  const keysBase = `https://apikeys.googleapis.com/v2/projects/${project}/locations/global/keys`
  const listKeysRes = await gcpFetch(`${keysBase}?pageSize=100`, { headers })
  if (listKeysRes.ok) {
    const listKeysData = (await listKeysRes.json()) as {
      keys?: { name?: string; displayName?: string; deleteTime?: string }[]
    }
    const found = (listKeysData.keys ?? []).find(
      (k) => k.displayName === GEMINI_KEY_DISPLAY_NAME && !k.deleteTime && k.name
    )
    if (found?.name) return found.name
  }

  const createKeyRes = await gcpFetch(keysBase, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      displayName: GEMINI_KEY_DISPLAY_NAME,
      restrictions: { apiTargets: [{ service: 'generativelanguage.googleapis.com' }] }
    })
  })
  if (!createKeyRes.ok) {
    console.warn(`⚠  gemini: failed to create GCP API key (${createKeyRes.status}): ${await createKeyRes.text()}`)
    return ''
  }
  let op = (await createKeyRes.json()) as { name?: string; done?: boolean; response?: { name?: string } }
  for (let i = 0; i < 30 && !op.done && op.name; i++) {
    await sleep(1_000)
    const poll = await gcpFetch(`https://apikeys.googleapis.com/v2/${op.name}`, { headers })
    if (poll.ok) op = (await poll.json()) as typeof op
  }
  return op.response?.name ?? ''
}

const storeGeminiSecretVersion = async (
  project: string,
  keyString: string,
  headers: GcpHeaders,
  config: CorgeConfig
): Promise<void> => {
  const createSecretRes = await gcpFetch(
    `https://secretmanager.googleapis.com/v1/projects/${project}/secrets?secretId=GEMINI_API_KEY`,
    { method: 'POST', headers, body: JSON.stringify({ replication: { automatic: {} } }) }
  )
  if (!createSecretRes.ok && createSecretRes.status !== 409) {
    console.warn(`⚠  gemini: failed to create GEMINI_API_KEY secret (${createSecretRes.status})`)
    return
  }

  const addVerRes = await gcpFetch(
    `https://secretmanager.googleapis.com/v1/projects/${project}/secrets/GEMINI_API_KEY:addVersion`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ payload: { data: Buffer.from(keyString, 'utf8').toString('base64') } })
    }
  )
  if (!addVerRes.ok) {
    console.warn(`⚠  gemini: failed to add GEMINI_API_KEY version (${addVerRes.status}): ${await addVerRes.text()}`)
    return
  }
  const addedVer = (await addVerRes.json()) as { name?: string }
  await ensureSecretRuntimeIam(project, 'GEMINI_API_KEY', addedVer.name, headers, config)
  console.log('✔  gemini: stored GEMINI_API_KEY in GCP Secret Manager')
}

const ensureGeminiApiKeySecret = async (project: string, headers: GcpHeaders, config: CorgeConfig): Promise<void> => {
  const secretCheck = await gcpFetch(
    `https://secretmanager.googleapis.com/v1/projects/${project}/secrets/GEMINI_API_KEY/versions/latest:access`,
    { headers }
  )
  if (secretCheck.ok) {
    const existingSecret = (await secretCheck.json()) as { name?: string; payload?: { data?: string } }
    if (existingSecret.payload?.data) {
      await ensureSecretRuntimeIam(project, 'GEMINI_API_KEY', existingSecret.name, headers, config)
      return
    }
  }

  console.log('i  gemini: provisioning restricted GEMINI_API_KEY for Generative Language / Decisions API...')
  const keyResourceName = await findOrCreateGeminiApiKey(project, headers)
  if (!keyResourceName) {
    console.warn('⚠  gemini: API key creation returned empty resource name')
    return
  }
  const keyStrRes = await gcpFetch(`https://apikeys.googleapis.com/v2/${keyResourceName}/keyString`, { headers })
  if (!keyStrRes.ok) {
    console.warn(`⚠  gemini: failed to read keyString (${keyStrRes.status}): ${await keyStrRes.text()}`)
    return
  }
  const { keyString } = (await keyStrRes.json()) as { keyString?: string }
  if (keyString) await storeGeminiSecretVersion(project, keyString, headers, config)
}

const listExistingCloudQueues = async (parentLoc: string, headers: GcpHeaders): Promise<Set<string> | undefined> => {
  const existing = new Set<string>()
  let pageToken = ''
  do {
    const url = `https://cloudtasks.googleapis.com/v2/${parentLoc}/queues?pageSize=100${
      pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''
    }`
    const res = await gcpFetch(url, { headers })
    if (!res.ok) return undefined
    const data = (await res.json()) as { queues?: { name?: string }[]; nextPageToken?: string }
    for (const q of data.queues ?? []) {
      if (q.name) existing.add(q.name)
    }
    pageToken = data.nextPageToken ?? ''
  } while (pageToken)
  return existing
}

const ensureCloudTasksQueues = async (
  project: string,
  target: 'prod' | 'dev',
  headers: GcpHeaders,
  config: CorgeConfig
): Promise<void> => {
  const region = config.region
  const parentLoc = `projects/${project}/locations/${region}`
  const existing = await listExistingCloudQueues(parentLoc, headers)
  if (!existing) return

  const shardsCount = Math.max(1, config.tasks.defaultShardsCount)
  const baseQueueId = target === 'prod' ? `${project}-tasks` : `${project}-tasks-dev`
  const toCreate: Array<{
    name: string
    rateLimits: { maxDispatchesPerSecond: number; maxConcurrentDispatches: number }
    retryConfig: { maxAttempts: number; minBackoff: string; maxBackoff: string }
  }> = []

  for (let idx = 1; idx < shardsCount; idx++) {
    const name = `${parentLoc}/queues/${baseQueueId}-${String(idx).padStart(2, '0')}`
    if (!existing.has(name)) {
      toCreate.push({
        name,
        rateLimits: { maxDispatchesPerSecond: 500, maxConcurrentDispatches: 1000 },
        retryConfig: { maxAttempts: config.tasks.maxAttempts, minBackoff: '2s', maxBackoff: '20s' }
      })
    }
  }

  if (config.cloud.tasks.enabled !== false) {
    const isDev = target === 'dev'
    const customQueue = resolveEnvScopedKey(config.cloud.tasks.queue, isDev)
    const scheduledQueueId = customQueue ?? `${project}-scheduled${isDev ? '-dev' : ''}`
    const scheduledName = `${parentLoc}/queues/${scheduledQueueId}`
    if (!existing.has(scheduledName)) {
      toCreate.push({
        name: scheduledName,
        rateLimits: {
          maxDispatchesPerSecond: config.cloud.tasks.maxDispatchesPerSecond,
          maxConcurrentDispatches: config.cloud.tasks.maxConcurrentDispatches
        },
        retryConfig: { maxAttempts: config.cloud.tasks.maxAttempts, minBackoff: '5s', maxBackoff: '60s' }
      })
    }
  }

  if (toCreate.length === 0) return
  console.log(`i  cloudtasks: provisioning ${toCreate.length} queue(s) in ${region}...`)
  await Promise.all(
    toCreate.map(async (queueBody) => {
      const res = await gcpFetch(`https://cloudtasks.googleapis.com/v2/${parentLoc}/queues`, {
        method: 'POST',
        headers,
        body: JSON.stringify(queueBody)
      })
      if (!res.ok && res.status !== 409) {
        console.warn(`⚠  cloudtasks: failed to create ${queueBody.name} (${res.status}): ${await res.text()}`)
      }
    })
  )
}

export const provisionCorgeGcpInfra = async (
  project: string,
  target: 'prod' | 'dev',
  config: CorgeConfig = CORGE_CONFIG
): Promise<void> => {
  const { access_token } = await applicationDefault().getAccessToken()
  if (!access_token) return
  const headers: GcpHeaders = {
    Authorization: `Bearer ${access_token}`,
    'Content-Type': 'application/json',
    'x-goog-user-project': project
  }

  const activeAiProviders = [
    ...new Set([config.ai.provider, ...(config.ai.fallbackProviders ?? []).slice(0, 2)])
  ]
  const usesVertex = activeAiProviders.includes('vertex')

  await ensureGoogleApisEnabled(project, headers)
  await Promise.all([
    ...(usesVertex
      ? [ensureDocAiProcessor(project, headers, config), ensureGeminiApiKeySecret(project, headers, config)]
      : []),
    ensureCloudTasksQueues(project, target, headers, config)
  ])
}
