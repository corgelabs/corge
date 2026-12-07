import type { RouteConfig } from '../router'
import { codeExecuteInput, codeSearchInput } from './schema'

export const corgeCodeRoutes: Record<'code.search' | 'code.execute', Partial<RouteConfig>> = {
  'code.search': {
    input: codeSearchInput,
    handler: ({ corge, input, userId, role, callerAuth, signal }) =>
      corge.code.search(input, {
        userId,
        role,
        ...(callerAuth.scopes ? { callerScopes: callerAuth.scopes } : {}),
        signal
      })
  },
  'code.execute': {
    input: codeExecuteInput,
    handler: ({ corge, input, userId, role, callerAuth, signal }) =>
      corge.code.execute(input, {
        userId,
        role,
        ...(callerAuth.scopes ? { callerScopes: callerAuth.scopes } : {}),
        signal
      })
  }
}
