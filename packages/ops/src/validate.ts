import { validateProfile } from './configuration.ts'
import { run } from './profile.ts'

await run('config:validate', validateProfile)
