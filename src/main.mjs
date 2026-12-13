// Reads the inputs from the environment, runs the release (or the Crela Check) and reports the result the way the
// GitHub Actions runner expects it (outputs file, step summary, ::error:: command, exit code).

import { appendFileSync } from 'node:fs'
import { run, ActionError } from './run.mjs'

export const INPUT_NAMES = [
  'tool-id', 'api-key', 'path', 'version', 'os', 'arch', 'confirm-build-declarations',
  'change-message', 'entrypoint', 'channel', 'precheck-only', 'lockfiles', 'api-base',
  'mode', 'project-name', 'repo-url', 'wait-minutes',
]

/** Workflow commands end at a line break, so a multi-line message is escaped. */
const escapeCommand = (/** @type {string} */ text) => text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')

const SUMMARY = {
  submitted: 'was submitted to Crela. The review is running; a tool that is already on sale keeps selling its current version until this one is approved.',
  skipped: 'had already been uploaded to Crela. Nothing was submitted.',
  prechecked: 'passed the Crela precheck and was not submitted (precheck-only).',
  checked: 'was checked by the Crela Check (static review phases only, not the full review). Nothing was submitted.',
}

/**
 * @param {NodeJS.ProcessEnv} env
 * @param {(line: string) => void} print
 * @returns {Promise<number>} exit code
 */
export async function main(env, print) {
  /** @type {Record<string, string | undefined>} */
  const inputs = {}
  for (const name of INPUT_NAMES) inputs[name] = env[`INPUT_${name.toUpperCase()}`]
  try {
    const result = await run({ inputs, log: print, tempRoot: env.RUNNER_TEMP || undefined, workspace: env.GITHUB_WORKSPACE || undefined })
    if (env.GITHUB_OUTPUT) {
      appendFileSync(env.GITHUB_OUTPUT, Object.entries(result.outputs).map(([name, value]) => `${name}=${value}\n`).join(''))
    }
    if (env.GITHUB_STEP_SUMMARY) {
      const report = result.outputs['report-url'] ? ` Outcome: ${result.outputs.outcome}. Report: ${result.outputs['report-url']}` : ''
      appendFileSync(env.GITHUB_STEP_SUMMARY, `**Crela:** version ${result.outputs.version} ${SUMMARY[result.status]}${report}\n`)
    }
    return 0
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    print(`::error::${escapeCommand(e instanceof ActionError ? message : `Unexpected error: ${message}`)}`)
    return 1
  }
}
