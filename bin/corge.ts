import { buildConsumerApp, buildStandaloneServer } from '../src/cli/builder'
import { deployConsumerApp } from '../src/cli/deployer'
import { runDevServer } from '../src/cli/dev-server'
import { runWithGcpEnv } from '../src/cli/env'
import { initConsumerProject, linkCorge, runTestSuite, runTypeCheck, unlinkCorge } from '../src/cli/init'

const [command, ...rest] = process.argv.slice(2)

switch (command) {
  case 'dev':
    await runDevServer()
    break
  case 'build': {
    const eqTarget = rest.find((a) => a.startsWith('--target='))?.slice('--target='.length)
    const idxTarget = rest.indexOf('--target')
    const target = eqTarget ?? (idxTarget !== -1 ? rest[idxTarget + 1] : undefined)
    if (target === 'node') await buildStandaloneServer()
    else await buildConsumerApp()
    break
  }
  case 'deploy':
    await deployConsumerApp(rest[0] as 'prod' | 'dev' | undefined)
    break
  case 'test':
    await runTestSuite(rest[0])
    break
  case 'check':
    runTypeCheck()
    break
  case 'init':
    initConsumerProject()
    break
  case 'link':
    linkCorge(rest[0])
    break
  case 'unlink':
    unlinkCorge()
    break
  case 'env': {
    const sep = rest.indexOf('--')
    const secrets = sep === -1 ? [] : rest.slice(0, sep)
    const cmd = sep === -1 ? rest : rest.slice(sep + 1)
    if (cmd.length === 0) {
      console.error('Usage: corge env [SECRET_NAMES...] -- <command...>')
      process.exit(1)
    }
    process.exit(await runWithGcpEnv(cmd, secrets))
    break
  }
  default:
    console.log(
      [
        'Corge CLI (@corgelabs/corge)',
        '',
        'Commands:',
        '  corge dev                  Start local Hono dev server with GCP Secret Manager + watch mode',
        '  corge build [--target=node] Bundle src/index.ts into dist/index.cjs (or standalone dist/server.mjs)',
        '  corge deploy <prod|dev>    Guard branch, provision GCP infra, merge base rules/indexes & deploy',
        '  corge test [baseUrl]       Bundle and execute E2E contract test suite (optional live URL)',
        '  corge check                Run tsc --noEmit in workspace',
        '  corge init                 Scaffold consumer project structure',
        '  corge link [path]          Link local corgelabs/corge checkout into node_modules',
        '  corge unlink               Restore published @corgelabs/corge from npm',
        '  corge env [SECRETS] -- cmd Run command with GCP Secret Manager env vars injected'
      ].join('\n')
    )
    if (command && command !== '--help' && command !== '-h') {
      process.exit(1)
    }
}
