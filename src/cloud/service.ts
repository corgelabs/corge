import * as sqlOps from 'drizzle-orm'
import * as pgCore from 'drizzle-orm/pg-core'
import type { Corge } from '../index'
import { CloudDbService, getRegisteredCloudDbs, registerCloudDbs, type CloudDbProxy } from './db'
import { CloudPushService } from './push'
import { CloudTasksService } from './tasks'

/**
 * Facade for GCP / Cloud infrastructure utilities (`corge.cloud.*`):
 * - `corge.cloud.db.<alias>` (Cloud SQL / PostgreSQL + Drizzle)
 * - `corge.cloud.tasks.*` (Dedicated-queue Cloud Tasks scheduler & executor)
 * - `corge.cloud.push.*` (Generic FCM HTTP v1 push notifications)
 */
export class CloudService {
  readonly #dbService: CloudDbService
  readonly db: CloudDbProxy
  readonly tasks: CloudTasksService
  readonly push: CloudPushService
  readonly pg = pgCore
  readonly ops = sqlOps

  constructor(corgeClient: Corge) {
    this.#dbService = new CloudDbService(corgeClient)
    this.db = this.#dbService.createProxy()
    this.tasks = new CloudTasksService(corgeClient)
    this.push = new CloudPushService(corgeClient)
  }

  listDbs = (): string[] => this.#dbService.listDbs()
  closeAllDbs = (): Promise<void> => this.#dbService.closeAllDbs()

  get internals() {
    return {
      registerCloudDbs,
      getRegisteredCloudDbs,
      setTestDb: this.#dbService.setTestDb,
      clearTestDbs: this.#dbService.clearTestDbs,
      tasks: this.tasks.internals,
      push: this.push.internals
    }
  }
}
