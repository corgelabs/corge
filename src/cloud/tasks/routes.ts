import type { RouteConfig } from '../../router'
import { cloudTaskIdParams, listCloudTasksQuery, scheduleCloudTaskInput } from './schema'

export const corgeCloudTaskRoutes: Record<
  'cloud.tasks.schedule' | 'cloud.tasks.list' | 'cloud.tasks.status' | 'cloud.tasks.cancel',
  Partial<RouteConfig>
> = {
  'cloud.tasks.schedule': {
    input: scheduleCloudTaskInput,
    handler: ({ corge, input, userId, role, callerAuth }) =>
      corge.cloud.tasks.schedule(input, {
        userId,
        role,
        ...(callerAuth.scopes ? { callerScopes: callerAuth.scopes } : {})
      })
  },
  'cloud.tasks.list': {
    query: listCloudTasksQuery,
    handler: ({ corge, query }) => corge.cloud.tasks.list(query)
  },
  'cloud.tasks.status': {
    params: cloudTaskIdParams,
    handler: ({ corge, params }) => corge.cloud.tasks.status(params.taskId)
  },
  'cloud.tasks.cancel': {
    params: cloudTaskIdParams,
    handler: ({ corge, params }) => corge.cloud.tasks.cancel(params.taskId)
  }
}
