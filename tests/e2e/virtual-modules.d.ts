declare module '@app-entry' {
  import type { Hono } from 'hono'
  import type { AppEnv } from '../../src/config'

  export const devApp: Hono<AppEnv>
  export const app: Hono<AppEnv>
}
