import type { RouteConfig } from '../../router'
import { sendPushInput } from './schema'

export const corgeCloudPushRoutes: Record<'cloud.push.send', Partial<RouteConfig>> = {
  'cloud.push.send': {
    input: sendPushInput,
    handler: ({ corge, input, signal }) => corge.cloud.push.send(input, { signal })
  }
}
