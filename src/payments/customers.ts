import type { EntryId, SelectModel } from '../db'
import type { Corge } from '../index'
import type { PaymentProviderClient } from './providers'
import type { PaymentCustomerIdentity, PaymentProvider } from './schema'

const ACTIVE_SUB_STATUSES = new Set(['active', 'trialing', 'past_due', 'on_hold'])

export type MemoryCustomerStore = Map<string, SelectModel<'payment_customer'>>

const createDefaultCustomerDoc = (
  userId: EntryId,
  defaultPlanId: string,
  customer?: PaymentCustomerIdentity
): SelectModel<'payment_customer'> => {
  const now = new Date()
  const email = customer?.email?.trim() || undefined
  const name = customer?.name?.trim() || undefined
  return {
    id: userId,
    userId,
    ...(email ? { email } : {}),
    ...(name ? { name } : {}),
    planId: defaultPlanId,
    subscriptionStatus: 'none' as const,
    cancelAtPeriodEnd: false,
    bonusAiTokens: 0,
    credits: 0,
    bonusMetrics: {},
    deleted: false,
    createdAt: now,
    updatedAt: now
  }
}

const getCustomerIdField = (provider: PaymentProvider): 'stripeCustomerId' | 'dodoCustomerId' | 'paddleCustomerId' =>
  provider === 'stripe' ? 'stripeCustomerId' : provider === 'dodo' ? 'dodoCustomerId' : 'paddleCustomerId'

const resolveCustomerIdentity = async (
  corge: Corge,
  userId: EntryId,
  doc: SelectModel<'payment_customer'>,
  customer?: PaymentCustomerIdentity
) => {
  const overrideEmail = customer?.email?.trim() || undefined
  const overrideName = customer?.name?.trim() || undefined
  const needsAuthLookup =
    (!overrideEmail || !overrideName) && (!doc.email || !doc.name) && Boolean(corge.config.gcpProject)
  const authUser = needsAuthLookup ? await corge.auth.getUser(userId).catch(() => undefined) : undefined
  const resolvedEmail = overrideEmail ?? doc.email ?? authUser?.email ?? undefined
  const resolvedName = overrideName ?? doc.name ?? authUser?.name ?? undefined
  const customData: Record<string, string> = { ...(customer?.customData ?? {}), userId }
  return {
    overrideEmail,
    overrideName,
    resolvedEmail,
    resolvedName,
    fallbackEmail: resolvedEmail ?? `${userId}@customer.local`,
    fallbackName: resolvedName ?? userId,
    customData
  }
}

export const createProviderPaymentCustomer = async (
  corge: Corge,
  providers: PaymentProviderClient,
  userId: EntryId,
  provider: PaymentProvider,
  doc: SelectModel<'payment_customer'>,
  locale?: string,
  customer?: PaymentCustomerIdentity
): Promise<{ providerCustomerId: string; email?: string; name?: string }> => {
  const devCustomerId = `cus_dev_${provider}_${userId}`
  const overrideEmail = customer?.email?.trim() || undefined
  const overrideName = customer?.name?.trim() || undefined
  if (providers.getCreds(provider).isSyntheticDev) {
    return {
      providerCustomerId: devCustomerId,
      ...(overrideEmail ? { email: overrideEmail } : {}),
      ...(overrideName ? { name: overrideName } : {})
    }
  }

  const id = await resolveCustomerIdentity(corge, userId, doc, customer)
  const custIdemKey = `cust_${provider}_${userId}`
  let providerCustomerId = devCustomerId

  if (provider === 'stripe') {
    const created = await providers.stripeCall(
      'POST',
      '/customers',
      {
        ...(id.resolvedEmail ? { email: id.resolvedEmail } : {}),
        ...(id.resolvedName ? { name: id.resolvedName } : {}),
        metadata: id.customData
      },
      custIdemKey
    )
    providerCustomerId = String(created.id ?? devCustomerId)
  } else if (provider === 'dodo') {
    const created = await providers.dodoCall(
      'POST',
      '/customers',
      { email: id.fallbackEmail, name: id.fallbackName, metadata: id.customData },
      custIdemKey
    )
    providerCustomerId = String(created.customer_id ?? created.id ?? devCustomerId)
  } else {
    providerCustomerId = await createPaddleCustomer(providers, userId, id, locale, custIdemKey, devCustomerId)
  }

  return {
    providerCustomerId,
    ...(id.overrideEmail ? { email: id.overrideEmail } : {}),
    ...(id.overrideName ? { name: id.overrideName } : {})
  }
}

const createPaddleCustomer = async (
  providers: PaymentProviderClient,
  userId: EntryId,
  id: { fallbackEmail: string; fallbackName: string; customData: Record<string, string> },
  locale: string | undefined,
  custIdemKey: string,
  devCustomerId: string
): Promise<string> => {
  try {
    const created = await providers.paddleCall(
      'POST',
      '/customers',
      { email: id.fallbackEmail, name: id.fallbackName, ...(locale ? { locale } : {}), custom_data: id.customData },
      custIdemKey
    )
    return String(created.id ?? devCustomerId)
  } catch (err) {
    if ((typeof err === 'object' && err ? (err as { status?: number }).status : undefined) !== 409) throw err
    const existingList = await providers.paddleCall<Record<string, unknown>[]>(
      'GET',
      `/customers?email=${encodeURIComponent(id.fallbackEmail)}`
    )
    const matched = Array.isArray(existingList)
      ? existingList.find((c) => {
          const cd = c?.custom_data as Record<string, unknown> | undefined
          return typeof cd?.userId === 'string' && cd.userId === userId
        })
      : undefined
    if (!matched?.id) throw err
    return String(matched.id)
  }
}

const ensureMemoryPaymentCustomer = async (
  corge: Corge,
  providers: PaymentProviderClient,
  store: MemoryCustomerStore,
  userId: EntryId,
  provider: PaymentProvider,
  locale?: string,
  customer?: PaymentCustomerIdentity
): Promise<{ doc: SelectModel<'payment_customer'>; providerCustomerId: string }> => {
  const custField = getCustomerIdField(provider)
  let doc = store.get(userId)
  if (!doc) {
    doc = createDefaultCustomerDoc(userId, corge.config.payments.defaultPlanId, customer)
    store.set(userId, doc)
  }
  const existingCusId = doc[custField]
  if (existingCusId) return { doc, providerCustomerId: existingCusId }

  const created = await createProviderPaymentCustomer(corge, providers, userId, provider, doc, locale, customer)
  const keepProvider = Boolean(
    typeof doc.activeProvider === 'string' &&
      typeof doc.subscriptionId === 'string' &&
      !doc.subscriptionId.startsWith('sub_dev_') &&
      ACTIVE_SUB_STATUSES.has(String(doc.subscriptionStatus ?? ''))
  )
  const updated: SelectModel<'payment_customer'> = {
    ...doc,
    [custField]: created.providerCustomerId,
    ...(created.email ? { email: created.email } : {}),
    ...(created.name ? { name: created.name } : {}),
    ...(keepProvider ? {} : { activeProvider: provider }),
    updatedAt: new Date()
  }
  store.set(userId, updated)
  return { doc: updated, providerCustomerId: created.providerCustomerId }
}

export const ensurePaymentCustomer = async (
  corge: Corge,
  providers: PaymentProviderClient,
  memoryStore: MemoryCustomerStore,
  userId: EntryId,
  provider: PaymentProvider,
  locale?: string,
  customer?: PaymentCustomerIdentity
): Promise<{ doc: SelectModel<'payment_customer'>; providerCustomerId: string }> =>
  corge.internals.resilience.singleflight(
    `pay_cust:${provider}:${userId}`,
    async () => {
      if (!corge.config.gcpProject) {
        return ensureMemoryPaymentCustomer(corge, providers, memoryStore, userId, provider, locale, customer)
      }
      const db = corge.db.firestore()
      const custRef = db.collection('payment_customer').doc(userId)
      const custField = getCustomerIdField(provider)
      const existing = await corge.db.read('payment_customer', userId, false, { bypassRbac: true })
      let doc = existing
      if (!doc) {
        const defaults = createDefaultCustomerDoc(userId, corge.config.payments.defaultPlanId, customer)
        await corge.internals.resilience.acquireLimit('firestore')
        await db.runTransaction(async (tx) => {
          const snap = await tx.get(custRef)
          if (!snap.exists || snap.data()?.deleted === true) tx.set(custRef, defaults)
        })
        doc = (await corge.db.read('payment_customer', userId, false, { bypassRbac: true })) ?? defaults
      }
      const existingCusId = doc[custField]
      if (existingCusId) return { doc, providerCustomerId: existingCusId }

      const created = await createProviderPaymentCustomer(corge, providers, userId, provider, doc, locale, customer)
      await corge.internals.resilience.acquireLimit('firestore')
      const updated = await db.runTransaction(async (tx) => {
        const snap = await tx.get(custRef)
        const cur = (snap.exists ? snap.data() : doc) as Record<string, unknown>
        const keepProvider = Boolean(
          typeof cur.activeProvider === 'string' &&
            typeof cur.subscriptionId === 'string' &&
            !cur.subscriptionId.startsWith('sub_dev_') &&
            ACTIVE_SUB_STATUSES.has(String(cur.subscriptionStatus ?? ''))
        )
        const patch: Record<string, unknown> = {
          [custField]: created.providerCustomerId,
          ...(created.email ? { email: created.email } : {}),
          ...(created.name ? { name: created.name } : {}),
          ...(keepProvider ? {} : { activeProvider: provider }),
          updatedAt: new Date()
        }
        tx.set(custRef, patch, { merge: true })
        return { ...doc, ...patch } as SelectModel<'payment_customer'>
      })
      return { doc: updated, providerCustomerId: created.providerCustomerId }
    },
    { scope: 'tenant' }
  )
