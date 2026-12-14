import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { applicationDefault } from 'firebase-admin/app'
import { CORGE_CONFIG, type CorgeConfig } from '../config'
import { resolveEnvScopedKey } from '../utils'

const BASE_REQUIRED_APIS = ['secretmanager.googleapis.com', 'cloudtasks.googleapis.com'] as const
const VERTEX_REQUIRED_APIS = [
  'aiplatform.googleapis.com',
  'documentai.googleapis.com',
  'generativelanguage.googleapis.com',
  'apikeys.googleapis.com'
] as const

const GEMINI_KEY_DISPLAY_NAME = 'corge-gemini-decisions-key'
const GCP_FETCH_TIMEOUT_MS = 15_000

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

type GcpHeaders = Record<string, string>

const gcpFetch = (url: string, init?: RequestInit): Promise<Response> =>
  fetch(url, { ...init, signal: init?.signal ?? AbortSignal.timeout(GCP_FETCH_TIMEOUT_MS) })

const ensureGoogleApisEnabled = async (project: string, headers: GcpHeaders, usesVertex: boolean): Promise<void> => {
  const encProject = encodeURIComponent(project)
  const enabled = new Set<string>()
  let pageToken = ''
  do {
    const url = `https://serviceusage.googleapis.com/v1/projects/${encProject}/services?filter=state:ENABLED&pageSize=200${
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

  const requiredApis = usesVertex ? [...BASE_REQUIRED_APIS, ...VERTEX_REQUIRED_APIS] : [...BASE_REQUIRED_APIS]
  const missing = requiredApis.filter((api) => !enabled.has(api))
  if (missing.length === 0) return

  console.log(`i  gcp: enabling required APIs (${missing.join(', ')})...`)
  const enableRes = await gcpFetch(`https://serviceusage.googleapis.com/v1/projects/${encProject}/services:batchEnable`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ serviceIds: missing })
  })
  if (!enableRes.ok) {
    console.warn(`⚠  gcp: batchEnable returned ${enableRes.status}: ${await enableRes.text()}`)
    return
  }
  let op = (await enableRes.json()) as { name?: string; done?: boolean; error?: { message?: string } }
  for (let i = 0; i < 40 && !op.done && op.name; i++) {
    await sleep(1_500)
    const poll = await gcpFetch(`https://serviceusage.googleapis.com/v1/${op.name}`, { headers })
    if (poll.ok) op = (await poll.json()) as typeof op
  }
  if (op.error) {
    console.warn(`⚠  gcp: batchEnable failed: ${op.error.message ?? JSON.stringify(op.error)}`)
    return
  }
  if (!op.done && op.name) {
    console.warn('⚠  gcp: batchEnable timed out waiting for LRO completion; continuing')
  }
  await sleep(2_500)
  console.log('✔  gcp: required APIs enabled')
}

const ensureDocAiProcessor = async (project: string, headers: GcpHeaders, config: CorgeConfig): Promise<void> => {
  const loc = config.ai.vertex.docAiLocation || 'eu'
  const displayName = config.ai.vertex.docAiProcessorDisplayName || 'corge-ocr'
  if (config.ai.vertex.docAiProcessorId) return
  const encLoc = encodeURIComponent(loc)
  const encProject = encodeURIComponent(project)
  const parentUrl = `https://${encLoc}-documentai.googleapis.com/v1/projects/${encProject}/locations/${encLoc}/processors`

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

  const policyUrl = `https://secretmanager.googleapis.com/v1/projects/${encodeURIComponent(project)}/secrets/${encodeURIComponent(secretId)}`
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

  const setRes = await gcpFetch(`${policyUrl}:setIamPolicy`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ policy: { ...policy, bindings } })
  })
  if (!setRes.ok) {
    console.warn(`⚠  secretmanager: failed to set IAM policy on ${secretId} (${setRes.status}): ${await setRes.text()}`)
  }
}

const findOrCreateGeminiApiKey = async (project: string, headers: GcpHeaders): Promise<string> => {
  const keysBase = `https://apikeys.googleapis.com/v2/projects/${encodeURIComponent(project)}/locations/global/keys`
  let pageToken = ''
  do {
    const url = `${keysBase}?pageSize=100${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`
    const listKeysRes = await gcpFetch(url, { headers })
    if (!listKeysRes.ok) break
    const listKeysData = (await listKeysRes.json()) as {
      keys?: { name?: string; displayName?: string; deleteTime?: string }[]
      nextPageToken?: string
    }
    const found = (listKeysData.keys ?? []).find(
      (k) => k.displayName === GEMINI_KEY_DISPLAY_NAME && !k.deleteTime && k.name
    )
    if (found?.name) return found.name
    pageToken = listKeysData.nextPageToken ?? ''
  } while (pageToken)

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
  let op = (await createKeyRes.json()) as {
    name?: string
    done?: boolean
    error?: { message?: string }
    response?: { name?: string }
  }
  for (let i = 0; i < 30 && !op.done && op.name; i++) {
    await sleep(1_000)
    const poll = await gcpFetch(`https://apikeys.googleapis.com/v2/${op.name}`, { headers })
    if (poll.ok) op = (await poll.json()) as typeof op
  }
  if (op.error) {
    console.warn(`⚠  gemini: API key creation failed: ${op.error.message ?? JSON.stringify(op.error)}`)
    return ''
  }
  if (!op.done && op.name) {
    console.warn('⚠  gemini: API key creation timed out waiting for LRO completion')
  }
  return op.response?.name ?? ''
}

const storeSecretVersion = async (
  project: string,
  secretId: string,
  secretValue: string,
  headers: GcpHeaders,
  config: CorgeConfig,
  label: string
): Promise<void> => {
  const encProject = encodeURIComponent(project)
  const encSecret = encodeURIComponent(secretId)
  const createSecretRes = await gcpFetch(
    `https://secretmanager.googleapis.com/v1/projects/${encProject}/secrets?secretId=${encSecret}`,
    { method: 'POST', headers, body: JSON.stringify({ replication: { automatic: {} } }) }
  )
  if (!createSecretRes.ok && createSecretRes.status !== 409) {
    console.warn(`⚠  ${label}: failed to create ${secretId} secret (${createSecretRes.status})`)
    return
  }

  const addVerRes = await gcpFetch(
    `https://secretmanager.googleapis.com/v1/projects/${encProject}/secrets/${encSecret}:addVersion`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ payload: { data: Buffer.from(secretValue, 'utf8').toString('base64') } })
    }
  )
  if (!addVerRes.ok) {
    console.warn(`⚠  ${label}: failed to add ${secretId} version (${addVerRes.status}): ${await addVerRes.text()}`)
    return
  }
  const addedVer = (await addVerRes.json()) as { name?: string }
  await ensureSecretRuntimeIam(project, secretId, addedVer.name, headers, config)
  console.log(`✔  ${label}: stored ${secretId} in GCP Secret Manager`)
}

const ensureManagedSecret = async (
  project: string,
  secretId: string,
  label: string,
  generateValue: () => Promise<string | undefined> | string,
  headers: GcpHeaders,
  config: CorgeConfig
): Promise<void> => {
  const secretCheck = await gcpFetch(
    `https://secretmanager.googleapis.com/v1/projects/${encodeURIComponent(project)}/secrets/${encodeURIComponent(secretId)}/versions/latest:access`,
    { headers }
  )
  if (secretCheck.ok) {
    const existingSecret = (await secretCheck.json()) as { name?: string; payload?: { data?: string } }
    if (existingSecret.payload?.data) {
      await ensureSecretRuntimeIam(project, secretId, existingSecret.name, headers, config)
      return
    }
  }

  const value = await generateValue()
  if (value) await storeSecretVersion(project, secretId, value, headers, config, label)
}

const ensureGeminiApiKeySecret = (project: string, headers: GcpHeaders, config: CorgeConfig): Promise<void> =>
  ensureManagedSecret(
    project,
    'GEMINI_API_KEY',
    'gemini',
    async () => {
      console.log('i  gemini: provisioning restricted GEMINI_API_KEY for Generative Language / Decisions API...')
      const keyResourceName = await findOrCreateGeminiApiKey(project, headers)
      if (!keyResourceName) {
        console.warn('⚠  gemini: API key creation returned empty resource name')
        return undefined
      }
      const keyStrRes = await gcpFetch(`https://apikeys.googleapis.com/v2/${keyResourceName}/keyString`, { headers })
      if (!keyStrRes.ok) {
        console.warn(`⚠  gemini: failed to read keyString (${keyStrRes.status}): ${await keyStrRes.text()}`)
        return undefined
      }
      const { keyString } = (await keyStrRes.json()) as { keyString?: string }
      return keyString
    },
    headers,
    config
  )

const ensureAuthCryptoSecrets = (project: string, headers: GcpHeaders, config: CorgeConfig): Promise<void[]> =>
  Promise.all([
    ensureManagedSecret(
      project,
      'DPOP_NONCE_SECRET',
      'auth',
      () => {
        console.log('i  auth: provisioning dedicated DPOP_NONCE_SECRET in GCP Secret Manager...')
        return randomBytes(32).toString('base64url')
      },
      headers,
      config
    ),
    ensureManagedSecret(
      project,
      'AUTH_SIGNING_KEY',
      'auth',
      () => {
        console.log('i  auth: provisioning dedicated Ed25519 AUTH_SIGNING_KEY in GCP Secret Manager...')
        return generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
      },
      headers,
      config
    )
  ])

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
  const parentLoc = `projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(region)}`
  const existing = await listExistingCloudQueues(parentLoc, headers)
  if (!existing) return

  const shardsCount = Math.max(1, config.tasks.defaultShardsCount)
  const baseQueueId =
    target === 'prod'
      ? config.queueBaseNames?.prod || `${project}-tasks`
      : config.queueBaseNames?.dev || `${project}-tasks-dev`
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
        retryConfig: { maxAttempts: Math.max(config.tasks.maxAttempts, 5), minBackoff: '5s', maxBackoff: '30s' }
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
        retryConfig: { maxAttempts: Math.max(config.cloud.tasks.maxAttempts, 5), minBackoff: '5s', maxBackoff: '60s' }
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

export type FirestoreDatabaseEdition = 'STANDARD' | 'ENTERPRISE'

const detectFirestoreDatabaseEdition = async (
  project: string,
  databaseId: string,
  headers: GcpHeaders
): Promise<FirestoreDatabaseEdition | undefined> => {
  try {
    const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(project)}/databases/${encodeURIComponent(databaseId)}`
    const res = await gcpFetch(url, { headers })
    if (!res.ok) return undefined
    const { databaseEdition } = (await res.json()) as { databaseEdition?: string }
    return databaseEdition === 'ENTERPRISE' || databaseEdition === 'STANDARD' ? databaseEdition : undefined
  } catch { return undefined }
}

export const provisionCorgeGcpInfra = async (
  project: string,
  target: 'prod' | 'dev',
  config: CorgeConfig = CORGE_CONFIG,
  databaseId?: string
): Promise<{ firestoreEdition?: FirestoreDatabaseEdition }> => {
  const { access_token } = await applicationDefault().getAccessToken()
  if (!access_token) return {}
  const headers: GcpHeaders = { Authorization: `Bearer ${access_token}`, 'Content-Type': 'application/json', 'x-goog-user-project': project }
  const usesVertex = [...new Set([config.ai.provider, ...(config.ai.fallbackProviders ?? []).slice(0, 2)])].includes('vertex')

  await ensureGoogleApisEnabled(project, headers, usesVertex)
  const [, firestoreEdition] = await Promise.all([
    Promise.all([
      ensureAuthCryptoSecrets(project, headers, config),
      ...(usesVertex ? [ensureDocAiProcessor(project, headers, config), ensureGeminiApiKeySecret(project, headers, config)] : []),
      ensureCloudTasksQueues(project, target, headers, config)
    ]),
    databaseId ? detectFirestoreDatabaseEdition(project, databaseId, headers) : Promise.resolve(undefined)
  ])
  return { firestoreEdition }
}
