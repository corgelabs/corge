import type { EntryId } from '../db'
import type { Corge } from '../index'
import type { PaymentProviderClient } from './providers'
import {
  createPortalSessionInput,
  type CreatePortalSessionInput,
  type PaymentCallOptions,
  type PaymentProvider,
  type PortalSessionResult
} from './schema'
import { resolveAllowedPaymentUrl } from './utils'

const resolveCustomerId = (
  provider: PaymentProvider,
  cust: Record<string, unknown>
): string | undefined => {
  const key =
    provider === 'stripe'
      ? 'stripeCustomerId'
      : provider === 'dodo'
        ? 'dodoCustomerId'
        : 'paddleCustomerId'
  const val = cust[key]
  return typeof val === 'string' && val.trim() ? val.trim() : undefined
}

const requestProviderPortalUrl = async (
  corge: Corge,
  providers: PaymentProviderClient,
  provider: PaymentProvider,
  customerId: string,
  returnUrl: string,
  subscriptionId?: string
): Promise<string> => {
  if (provider === 'stripe') {
    const res = await providers.stripeCall<{ url?: string }>('POST', '/billing_portal/sessions', {
      customer: customerId,
      return_url: returnUrl
    })
    if (typeof res.url === 'string' && res.url) return res.url
    return corge.errors.httpError(502, 'Stripe portal session URL missing from response', 'BILLING_PORTAL_FAILED')
  }
  if (provider === 'paddle') {
    const hasLiveSub = Boolean(subscriptionId && !subscriptionId.startsWith('sub_dev_'))
    const body = hasLiveSub ? { subscription_ids: [subscriptionId] } : {}
    const res = await providers.paddleCall<{ urls?: { general?: { overview?: string } } }>(
      'POST',
      `/customers/${encodeURIComponent(customerId)}/portal-sessions`,
      body
    )
    const url = res.urls?.general?.overview
    if (typeof url === 'string' && url) return url
    return corge.errors.httpError(502, 'Paddle portal session URL missing from response', 'BILLING_PORTAL_FAILED')
  }
  const res = await providers.dodoCall<{ link?: string; url?: string }>(
    'POST',
    `/customers/${encodeURIComponent(customerId)}/customer-portal/session`,
    {}
  )
  const url = res.link ?? res.url
  if (typeof url === 'string' && url) return url
  return corge.errors.httpError(502, 'Dodo portal session URL missing from response', 'BILLING_PORTAL_FAILED')
}

export const createBillingPortalSession = async (
  corge: Corge,
  providers: PaymentProviderClient,
  rawInput?: CreatePortalSessionInput,
  opts?: PaymentCallOptions
): Promise<PortalSessionResult> => {
  const input = createPortalSessionInput.parse(rawInput ?? {})
  const userId: EntryId = opts?.userId ?? corge.userId
  const returnUrl = resolveAllowedPaymentUrl(
    corge,
    input.returnUrl,
    corge.config.payments.urls.returnUrl,
    'https://localhost/billing'
  )

  const explicitProvider = input.provider ?? opts?.provider
  if (explicitProvider && providers.getCreds(explicitProvider).isSyntheticDev) {
    return {
      url: `https://billing.example.dev/portal/${explicitProvider}/${encodeURIComponent(userId)}`,
      provider: explicitProvider
    }
  }

  await corge.internals.resilience.acquireLimit('firestore')
  const snap = await corge.db.firestore().collection('payment_customer').doc(userId).get()
  const cust = (snap.data() as Record<string, unknown> | undefined) ?? {}
  const activeProvider =
    cust.activeProvider === 'stripe' || cust.activeProvider === 'dodo' || cust.activeProvider === 'paddle'
      ? cust.activeProvider
      : undefined
  const provider = explicitProvider ?? activeProvider ?? providers.resolveProvider()

  if (providers.getCreds(provider).isSyntheticDev) {
    return { url: `https://billing.example.dev/portal/${provider}/${encodeURIComponent(userId)}`, provider }
  }

  const customerId = resolveCustomerId(provider, cust)
  if (!customerId) {
    return corge.errors.httpError(
      404,
      `No ${provider} billing customer record found for this account`,
      'NO_BILLING_CUSTOMER'
    )
  }

  const subscriptionId = typeof cust.subscriptionId === 'string' ? cust.subscriptionId : undefined
  const url = await requestProviderPortalUrl(corge, providers, provider, customerId, returnUrl, subscriptionId)
  return { url, provider }
}
