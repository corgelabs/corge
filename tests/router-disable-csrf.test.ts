import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { corge } from '../src/index'

describe('disabled built-in routes/groups & public corge.auth.enforceCookieCsrf', () => {
  test('disabledBuiltinGroups omits routes while keeping health and explicitly re-enabled routes', async () => {
    process.env.SDK_API_KEY = 'test-disable-routes-key'
    const { app } = corge.createApp({
      disabledBuiltinGroups: ['files', 'chat', 'openai', 'auth'],
      corgeRouteOverrides: {
        'auth.jwks': { disabled: false },
        'emails.logs': { disabled: true }
      },
      routes: corge.define.routes({
        'csrf-probe': corge.define.route({
          mode: 'rest',
          method: 'POST',
          path: '/csrf-probe',
          auth: 'public',
          mcp: false,
          handler: ({ c }) => {
            corge.auth.enforceCookieCsrf(c)
            return { ok: true }
          }
        })
      })
    })

    assert.equal((await app.request('http://localhost/api/health')).status, 200)
    assert.equal((await app.request('http://localhost/api/files')).status, 404)
    assert.equal((await app.request('http://localhost/api/chats')).status, 404)
    assert.equal((await app.request('http://localhost/api/v1/models')).status, 404)
    assert.equal((await app.request('http://localhost/api/auth/sign-in/email', { method: 'POST' })).status, 404)
    assert.equal((await app.request('http://localhost/api/emails/logs')).status, 404)
    assert.notEqual((await app.request('http://localhost/api/.well-known/jwks.json')).status, 404)

    const crossOrigin = await app.request('http://localhost/api/csrf-probe', {
      method: 'POST',
      headers: {
        origin: 'https://evil.example',
        'content-type': 'application/json'
      },
      body: '{}'
    })
    assert.equal(crossOrigin.status, 403)

    const badContentType = await app.request('http://localhost/api/csrf-probe', {
      method: 'POST',
      headers: {
        origin: 'http://localhost',
        'content-type': 'text/plain'
      },
      body: 'hi'
    })
    assert.equal(badContentType.status, 415)

    const valid = await app.request('http://localhost/api/csrf-probe', {
      method: 'POST',
      headers: {
        origin: 'http://localhost',
        'content-type': 'application/json'
      },
      body: '{}'
    })
    assert.equal(valid.status, 200)
    assert.deepEqual(await valid.json(), { ok: true })
  })
})
