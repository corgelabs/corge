import { after, before } from 'node:test'
import { registerAuthSuite } from './e2e/auth'
import { registerChatOpenAiSuite } from './e2e/chat-openai'
import { registerFilesAttachmentsSuite } from './e2e/files-attachments'
import { setupE2e, teardownE2e } from './e2e/helpers'
import { registerRoutesMcpSuite } from './e2e/routes-mcp'
import { registerSdkEmailsPaymentsSuite } from './e2e/sdk-emails-payments'

before(setupE2e)
after(teardownE2e)

registerAuthSuite()
registerFilesAttachmentsSuite()
registerRoutesMcpSuite()
registerChatOpenAiSuite()
registerSdkEmailsPaymentsSuite()
