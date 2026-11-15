// Entry point GitHub Actions starts (action.yml, runs.main).

import { main } from './src/main.mjs'

process.exitCode = await main(process.env, (line) => console.log(line))
