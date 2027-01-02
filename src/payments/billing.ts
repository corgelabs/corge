import type { EntryId, SelectModel } from '../db'
import type { Corge } from '../index'
import { resolveEnvScopedKey } from '../utils'
import {
  buildDodoCartOrCustom,
  buildPaddleItem,
  buildStripeLineItem,
  idempotencyPaymentKey,
  isPaymentFailoverEligible,
  type PaymentProviderClient
} from './providers'
import {
  createCheckoutInput,
  createInvoiceInput,
  createPaymentLinkInput,
  directChargeInput,
  type ChargeResult,
  type CheckoutSessionResult,
  type CreateCheckoutInput,
  type CreateInvoiceInput,
  type CreatePaymentLinkInput,
  type DirectChargeInput,
  type InvoiceResult,
  type PaymentCallOptions,
  type PaymentLinkResult,
  type PaymentProvider,
  type ResolvedPurchaseItem
} from './schema'
import type { PaymentsSubscriptionsEngine } from './subscriptions'
import { appendQueryParam, resolveAllowedPaymentUrl, resolvePurchaseItem } from './utils'

export class PaymentsBillingEngine {
  readonly #corge: Corge
  readonly #providers: PaymentProviderClient
  readonly #subs: PaymentsSubscriptionsEngine

  constructor(corgeClient: Corge, providers: PaymentProviderClient, subs: PaymentsSubscriptionsEngine) {
    this.#corge = corgeClient
    this.#providers = providers
    this.#subs = subs
  }

  #resolveItem = (rawInput: Parameters<typeof resolvePurchaseItem>[0], userId: string): ResolvedPurchaseItem => {
    const res = resolvePurchaseItem(
      rawInput,
      userId,
      Boolean(this.#corge.env.isDev),
      this.#corge.config.payments.defaultCurrency
    )
    if ('error' in res) return this.#corge.errors.httpError(400, res.error, 'INVALID_PAYMENT_ITEM')
    return res
  }

  createCheckout = async (rawInput: CreateCheckoutInput, opts?: PaymentCallOptions): Promise<CheckoutSessionResult> => {
    const parsed = createCheckoutInput.parse(rawInput)
    const userId = opts?.userId ?? this.#corge.userId
    const item = this.#resolveItem(parsed, userId)
    const cfgUrls = this.#corge.config.payments.urls
    const successUrl = resolveAllowedPaymentUrl(this.#corge, parsed.successUrl, cfgUrls.successUrl, 'https://localhost/success')
    const cancelUrl = resolveAllowedPaymentUrl(this.#corge, parsed.cancelUrl, cfgUrls.cancelUrl, 'https://localhost/cancel')
    const idemKey = idempotencyPaymentKey('chk', parsed.idempotencyKey, userId)

    return this.#providers.runWithFailover(opts?.provider, async (provider) => {
      const { providerCustomerId } = await this.#subs.ensureCustomer(userId, provider, parsed.locale, opts?.customer)
      if (this.#providers.getCreds(provider).isSyntheticDev) {
        const checkoutId = `chk_dev_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`
        return { checkoutId, url: appendQueryParam(successUrl, 'session_id', checkoutId), provider }
      }
      if (provider === 'stripe') {
        const res = await this.#providers.stripeCall(
          'POST',
          '/checkout/sessions',
          {
            mode: item.kind === 'plan' ? 'subscription' : 'payment',
            customer: providerCustomerId,
            success_url: successUrl,
            cancel_url: cancelUrl,
            ...(parsed.locale ? { locale: parsed.locale } : {}),
            line_items: [buildStripeLineItem(item)],
            metadata: item.metadata,
            ...(item.kind === 'plan'
              ? { subscription_data: { metadata: item.metadata } }
              : { payment_intent_data: { metadata: item.metadata } })
          },
          idemKey
        )
        return {
          checkoutId: String(res.id ?? `cs_${Date.now()}`),
          url: String(res.url ?? appendQueryParam(successUrl, 'session_id', String(res.id ?? ''))),
          provider: 'stripe',
          ...(typeof res.expires_at === 'number' ? { expiresAt: new Date(res.expires_at * 1000).toISOString() } : {})
        }
      }
      if (provider === 'dodo') {
        const res = await this.#providers.dodoCall(
          'POST',
          '/checkouts',
          {
            customer: { customer_id: providerCustomerId },
            return_url: successUrl,
            ...(parsed.locale ? { customization: { force_language: parsed.locale } } : {}),
            ...buildDodoCartOrCustom(item),
            metadata: item.metadata
          },
          idemKey
        )
        const checkoutId = String(res.checkout_id ?? res.session_id ?? res.id ?? `chk_${Date.now()}`)
        return {
          checkoutId,
          url: String(res.checkout_url ?? res.payment_link ?? res.url ?? appendQueryParam(successUrl, 'session_id', checkoutId)),
          provider: 'dodo'
        }
      }
      const { txnId, url } = await this.#providers.createPaddleCheckoutTransaction(providerCustomerId, item, successUrl, idemKey, parsed.locale)
      return { checkoutId: txnId, url, provider: 'paddle' }
    })
  }

  #createProviderPaymentLink = async (
    provider: PaymentProvider,
    providerCustomerId: string,
    item: ResolvedPurchaseItem,
    returnUrl: string,
    idemKey?: string,
    locale?: string
  ): Promise<PaymentLinkResult> => {
    if (this.#providers.getCreds(provider).isSyntheticDev) {
      const paymentLinkId = `pl_dev_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`
      return { paymentLinkId, url: appendQueryParam(returnUrl, 'payment_link', paymentLinkId), provider }
    }
    if (provider === 'stripe') {
      if (!item.stripePriceId) {
        return this.#corge.errors.httpError(
          400, 'Stripe payment links require a configured providers.stripe.priceId on the catalog item', 'STRIPE_PRICE_REQUIRED'
        )
      }
      const { userId: _creatorUid, ...reusableMeta } = item.metadata
      const res = await this.#providers.stripeCall(
        'POST', '/payment_links',
        {
          line_items: [{ price: item.stripePriceId, quantity: item.quantity }],
          after_completion: { type: 'redirect', redirect: { url: returnUrl } },
          metadata: reusableMeta,
          ...(item.kind === 'plan' ? { subscription_data: { metadata: reusableMeta } } : { payment_intent_data: { metadata: reusableMeta } })
        },
        idemKey
      )
      return {
        paymentLinkId: String(res.id ?? `plink_${Date.now()}`),
        url: String(res.url ?? appendQueryParam(returnUrl, 'payment_link', String(res.id ?? ''))),
        provider: 'stripe'
      }
    }
    if (provider === 'dodo') {
      const res =
        item.kind === 'plan'
          ? await this.#providers.dodoCall(
              'POST', '/subscriptions',
              { payment_link: true, customer: { customer_id: providerCustomerId }, product_id: item.dodoProductId ?? item.id, quantity: item.quantity, return_url: returnUrl, metadata: item.metadata },
              idemKey
            )
          : await this.#providers.dodoCall(
              'POST', '/payments',
              { payment_link: true, customer: { customer_id: providerCustomerId }, return_url: returnUrl, ...buildDodoCartOrCustom(item), metadata: item.metadata },
              idemKey
            )
      const paymentLinkId = String(res.subscription_id ?? res.payment_id ?? res.id ?? `plink_${Date.now()}`)
      return {
        paymentLinkId,
        url: String(res.payment_link ?? res.url ?? appendQueryParam(returnUrl, 'payment_link', paymentLinkId)),
        provider: 'dodo'
      }
    }
    const { txnId, url } = await this.#providers.createPaddleCheckoutTransaction(providerCustomerId, item, returnUrl, idemKey, locale)
    return { paymentLinkId: txnId, url, provider: 'paddle' }
  }

  createPaymentLink = async (rawInput: CreatePaymentLinkInput, opts?: PaymentCallOptions): Promise<PaymentLinkResult> => {
    const parsed = createPaymentLinkInput.parse(rawInput)
    const userId = opts?.userId ?? this.#corge.userId
    const item = this.#resolveItem(parsed, userId)
    const returnUrl = resolveAllowedPaymentUrl(
      this.#corge, parsed.returnUrl, this.#corge.config.payments.urls.returnUrl, 'https://localhost/billing'
    )
    const idemKey = idempotencyPaymentKey('pl', parsed.idempotencyKey, userId)
    return this.#providers.runWithFailover(opts?.provider, async (provider) => {
      const { providerCustomerId } = await this.#subs.ensureCustomer(userId, provider, parsed.locale, opts?.customer)
      return this.#createProviderPaymentLink(provider, providerCustomerId, item, returnUrl, idemKey, parsed.locale)
    })
  }

  #createPaddleInvoice = async (
    providerCustomerId: string,
    item: ResolvedPurchaseItem,
    totalAmount: number,
    daysUntilDue: number,
    returnUrl: string,
    idemKey?: string
  ): Promise<InvoiceResult> => {
    const pCfg = this.#corge.config.payments.paddle
    const configuredCheckoutUrl = resolveEnvScopedKey(pCfg.checkoutUrl, Boolean(this.#corge.env.isDev))
    const created = await this.#providers.paddleCall<{ id?: string; checkout?: { url?: string } }>(
      'POST',
      '/transactions',
      {
        collection_mode: 'manual',
        status: 'billed',
        customer_id: providerCustomerId,
        items: [buildPaddleItem(item, pCfg.taxCategory)],
        billing_details: { enable_checkout: true, payment_terms: { interval: 'day', frequency: daysUntilDue } },
        custom_data: item.metadata,
        ...(configuredCheckoutUrl ? { checkout: { url: configuredCheckoutUrl } } : {})
      },
      idemKey
    )
    const invoiceId = String(created.id ?? `txn_${Date.now()}`)
    const sep = returnUrl.includes('?') ? '&' : '?'
    const hostedInvoiceUrl = String(created.checkout?.url ?? `${returnUrl}${sep}_ptxn=${invoiceId}`)
    let pdfUrl: string | undefined
    try {
      const pdfRes = await this.#providers.paddleCall<{ url?: string }>('GET', `/transactions/${invoiceId}/invoice`)
      if (pdfRes?.url) pdfUrl = String(pdfRes.url)
    } catch {}
    return {
      invoiceId, status: 'open', amount: totalAmount, currency: item.currency, hostedInvoiceUrl,
      ...(pdfUrl ? { pdfUrl } : {}), provider: 'paddle'
    }
  }

  #createStripeInvoice = async (
    providerCustomerId: string, item: ResolvedPurchaseItem, totalAmount: number, daysUntilDue: number, idemKey?: string
  ): Promise<InvoiceResult> => {
    let draftInvoiceId: string | undefined
    try {
      const draft = await this.#providers.stripeCall(
        'POST', '/invoices',
        {
          customer: providerCustomerId, collection_method: 'send_invoice', days_until_due: daysUntilDue,
          pending_invoice_items_behavior: 'exclude', metadata: item.metadata
        },
        idemKey
      )
      const invId = String(draft.id ?? `in_${Date.now()}`)
      if (typeof draft.id === 'string') draftInvoiceId = draft.id
      await this.#providers.stripeCall(
        'POST', '/invoiceitems',
        { customer: providerCustomerId, invoice: invId, amount: totalAmount, currency: item.currency, description: item.name },
        idemKey ? `${idemKey}:item` : undefined
      )
      const finalized = await this.#providers.stripeCall(
        'POST', `/invoices/${invId}/finalize`, undefined, idemKey ? `${idemKey}:finalize` : undefined
      )
      return {
        invoiceId: invId, status: 'open', amount: totalAmount, currency: item.currency,
        hostedInvoiceUrl: String(finalized.hosted_invoice_url ?? `https://invoice.stripe.com/i/${invId}`),
        ...(finalized.invoice_pdf ? { pdfUrl: String(finalized.invoice_pdf) } : {}), provider: 'stripe'
      }
    } catch (err) {
      if (draftInvoiceId && !isPaymentFailoverEligible(err)) {
        await this.#providers.stripeCall('DELETE', `/invoices/${draftInvoiceId}`).catch(() =>
          this.#providers.stripeCall('POST', `/invoices/${draftInvoiceId}/void`).catch(() => {})
        )
      }
      throw err
    }
  }

  createInvoice = async (rawInput: CreateInvoiceInput, opts?: PaymentCallOptions): Promise<InvoiceResult> => {
    const parsed = createInvoiceInput.parse(rawInput)
    const userId = opts?.userId ?? this.#corge.userId
    const item = this.#resolveItem(parsed, userId)
    const totalAmount = item.amount * item.quantity
    const idemKey = idempotencyPaymentKey('inv', parsed.idempotencyKey, userId)
    const returnUrl = resolveAllowedPaymentUrl(
      this.#corge, undefined, this.#corge.config.payments.urls.returnUrl, 'https://localhost/billing'
    )

    return this.#providers.runWithFailover(
      opts?.provider,
      async (provider) => {
        const { providerCustomerId } = await this.#subs.ensureCustomer(userId, provider, undefined, opts?.customer)
        if (this.#providers.getCreds(provider).isSyntheticDev) {
          const invoiceId = `inv_dev_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`
          return {
            invoiceId, status: 'open', amount: totalAmount, currency: item.currency,
            hostedInvoiceUrl: `https://localhost/invoices/${invoiceId}`,
            pdfUrl: `https://localhost/invoices/${invoiceId}.pdf`, provider
          }
        }
        if (provider === 'stripe') {
          return this.#createStripeInvoice(providerCustomerId, item, totalAmount, parsed.daysUntilDue, idemKey)
        }
        if (provider === 'dodo') {
          const { baseUrl } = this.#providers.getCreds('dodo')
          const res = await this.#providers.dodoCall(
            'POST',
            '/payments',
            {
              payment_link: true, generate_invoice: true, customer: { customer_id: providerCustomerId },
              ...buildDodoCartOrCustom(item),
              metadata: item.metadata
            },
            idemKey
          )
          const invoiceId = String(res.payment_id ?? res.invoice_id ?? res.id ?? `inv_${Date.now()}`)
          return {
            invoiceId, status: 'open', amount: totalAmount, currency: item.currency,
            hostedInvoiceUrl: String(res.payment_link ?? res.hosted_invoice_url ?? `${baseUrl}/invoices/${invoiceId}`),
            pdfUrl: String(res.pdf_url ?? `${baseUrl.replace(/\/+$/, '')}/invoices/payments/${invoiceId}`),
            provider: 'dodo'
          }
        }
        return this.#createPaddleInvoice(providerCustomerId, item, totalAmount, parsed.daysUntilDue, returnUrl, idemKey)
      },
      { allowAmbiguousTimeout: false }
    )
  }

  #chargePaddle = async (
    providerCustomerId: string,
    item: ResolvedPurchaseItem,
    totalAmount: number,
    returnUrl: string,
    idemKey?: string
  ): Promise<ChargeResult> => {
    const { txnId, url } = await this.#providers.createPaddleCheckoutTransaction(providerCustomerId, item, returnUrl, idemKey)
    return { chargeId: txnId, status: 'requires_action', amount: totalAmount, currency: item.currency, provider: 'paddle', checkoutUrl: url }
  }

  charge = async (rawInput: DirectChargeInput, opts?: PaymentCallOptions): Promise<ChargeResult> => {
    const parsed = directChargeInput.parse(rawInput)
    const userId = opts?.userId ?? this.#corge.userId
    const item = this.#resolveItem(parsed, userId)
    const totalAmount = item.amount * item.quantity
    const idemKey = idempotencyPaymentKey('chg', parsed.idempotencyKey, userId)
    const returnUrl = resolveAllowedPaymentUrl(
      this.#corge, undefined, this.#corge.config.payments.urls.returnUrl, 'https://localhost/billing'
    )

    const existingCust = await this.#subs.readCustomer(userId)
    const pinnedOverride: PaymentProvider | undefined =
      opts?.provider ?? (parsed.paymentMethodId && existingCust?.activeProvider ? existingCust.activeProvider : undefined)

    return this.#providers.runWithFailover(
      pinnedOverride,
      async (provider) => {
        const { providerCustomerId } = await this.#subs.ensureCustomer(userId, provider, undefined, opts?.customer)
        if (this.#providers.getCreds(provider).isSyntheticDev) {
          const chargeId = idemKey ? `chg_dev_${idemKey.slice(4, 20)}` : `chg_dev_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`
          if (item.kind === 'product') await this.#subs.applyProductGrants(userId, item.id, chargeId, item.quantity)
          return { chargeId, status: 'succeeded', amount: totalAmount, currency: item.currency, provider }
        }
        if (provider === 'stripe') {
          const res = await this.#providers.stripeCall<{
            id?: string; status?: string; next_action?: { redirect_to_url?: { url?: string } }; client_secret?: string
          }>(
            'POST', '/payment_intents',
            {
              customer: providerCustomerId, amount: totalAmount, currency: item.currency, description: item.name,
              ...(parsed.paymentMethodId ? { payment_method: parsed.paymentMethodId, confirm: true, off_session: true } : {}),
              metadata: item.metadata
            },
            idemKey
          )
          const chargeId = String(res.id ?? `pi_${Date.now()}`)
          const status = res.status === 'succeeded' ? 'succeeded' : res.status === 'canceled' ? 'failed' : 'requires_action'
          if (status === 'succeeded' && item.kind === 'product') await this.#subs.applyProductGrants(userId, item.id, chargeId, item.quantity)
          return {
            chargeId, status, amount: totalAmount, currency: item.currency, provider: 'stripe',
            ...(res.next_action?.redirect_to_url?.url ? { checkoutUrl: String(res.next_action.redirect_to_url.url) } : {}),
            ...(res.client_secret ? { clientSecret: String(res.client_secret) } : {})
          }
        }
        if (provider === 'dodo') {
          const res = await this.#providers.dodoCall(
            'POST', '/payments',
            {
              customer: { customer_id: providerCustomerId },
              payment_link: !parsed.paymentMethodId,
              ...(parsed.paymentMethodId ? { payment_method_id: parsed.paymentMethodId } : {}),
              ...buildDodoCartOrCustom(item),
              metadata: item.metadata
            },
            idemKey
          )
          const chargeId = String(res.payment_id ?? res.id ?? `pay_${Date.now()}`)
          const status = res.status === 'succeeded' ? 'succeeded' : res.status === 'failed' ? 'failed' : 'requires_action'
          if (status === 'succeeded' && item.kind === 'product') await this.#subs.applyProductGrants(userId, item.id, chargeId, item.quantity)
          return {
            chargeId, status, amount: totalAmount, currency: item.currency, provider: 'dodo',
            ...(res.payment_link ? { checkoutUrl: String(res.payment_link) } : {})
          }
        }
        return this.#chargePaddle(providerCustomerId, item, totalAmount, returnUrl, idemKey)
      },
      { allowAmbiguousTimeout: false }
    )
  }
}
