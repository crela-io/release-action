// Submits a finished build to Crela as a new version of an existing tool, or (mode: check) runs a
// free Crela Check on it: the static review phases only, no listing and no review.
//
// What it does, in this order: read the tool's uploaded versions, pack the build folder (or take
// your ZIP as it is), upload it straight to storage, run the Crela precheck, submit the version.
// Your lockfiles go along under crela-sbom/ for the review; Crela splits them off, buyers never get them.
// What it never does: build, patch, repack or add anything to your build.

import http from 'node:http'
import https from 'node:https'
import { createReadStream } from 'node:fs'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { listBuildFiles, writeZip } from './zip.mjs'
import { findLockfiles, parseLockfilesInput } from './lockfiles.mjs'

/** A problem the workflow author can fix. Its message is shown as the step's error. */
export class ActionError extends Error {}

/** Limits and values the Crela API enforces; checked here first so a mistake costs no upload. */
export const API_RULES = {
  changeMessageMax: 2000,
  os: ['windows', 'linux'],
  archAliases: { x86_64: 'x86_64', x64: 'x86_64', amd64: 'x86_64', aarch64: 'aarch64', arm64: 'aarch64' },
  channels: ['release', 'demo'],
  version: /^\d+\.\d+\.\d+(?:[-+.][\w.-]+)?$/,
  maxZipBytes: 4 * 1024 * 1024 * 1024,
  modes: ['release', 'check'],
  /** The Crela Check takes plain X.Y.Z only. */
  checkVersion: /^\d+\.\d+\.\d+$/,
  projectNameMax: 80,
  checkRepo: /^https:\/\/github\.com\/[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/,
  waitMinutes: { min: 1, max: 60, default: 30 },
}

const DOCS_URL = 'https://crela.io/docs#github-action'
const CHECK_URL = 'https://crela.io/check'
// A check usually takes a few minutes; asking every 15 seconds keeps well inside the request limit.
const CHECK_POLL_SECONDS = 15
const DEFAULT_API_BASE = 'https://crela.io'
const THROTTLE_WAIT_SECONDS = 20
const THROTTLE_RETRIES = 3
// Unpacking and storing a large build can take the server several minutes before it answers.
const REQUEST_TIMEOUT_MS = 30 * 60 * 1000

/**
 * @typedef {Record<string, string | undefined>} Inputs
 * @typedef {'submitted' | 'skipped' | 'prechecked' | 'checked'} Status
 * @typedef {{ status: Status, outputs: Record<string, string> }} RunResult
 * @typedef {{ status: number, body: any, text: string }} Reply
 */

const megabytes = (/** @type {number} */ bytes) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`
const isTrue = (/** @type {string | undefined} */ value) => (value ?? '').trim().toLowerCase() === 'true'
const reason = (/** @type {unknown} */ e) => (e instanceof Error ? e.message : String(e))

/** The API key and the build only travel encrypted; plain http is for a server on this machine (tests). */
function isEncryptedOrLocal(/** @type {URL} */ url) {
  return url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
}

/** The server's own words for a failed call. */
function serverError(/** @type {Reply} */ reply) {
  const message = reply.body?.error ?? reply.body?.message ?? reply.text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300)
  const code = reply.body?.code ? ` ${reply.body.code}` : ''
  return `HTTP ${reply.status}${code}: ${message || 'no details'}`
}

const versionExists = (/** @type {Reply} */ reply) => reply.status === 409 && reply.body?.code === 'VERSION_EXISTS'

/** @param {Inputs} inputs */
function inputReader(inputs) {
  const get = (/** @type {string} */ name) => (inputs[name] ?? '').trim()
  const required = (/** @type {string} */ name, /** @type {string} */ hint = '') => {
    const value = get(name)
    if (!value) throw new ActionError(`Input "${name}" is required${hint}. See ${DOCS_URL}`)
    return value
  }
  return { get, required }
}

/** The address of the Crela API; the key only ever travels encrypted. */
function readApiBase(/** @type {(name: string) => string} */ get) {
  const apiBase = (get('api-base') || DEFAULT_API_BASE).replace(/\/+$/, '')
  let base
  try {
    base = new URL(apiBase)
  } catch {
    throw new ActionError(`Input "api-base" is not a URL: "${apiBase}".`)
  }
  if (!isEncryptedOrLocal(base)) {
    throw new ActionError('Input "api-base" must be an https address. The API key is only ever sent over an encrypted connection.')
  }
  return apiBase
}

/**
 * Validates the inputs before anything is sent.
 * @param {Inputs} inputs
 */
function readConfig(inputs) {
  const { get, required } = inputReader(inputs)
  const mode = (get('mode') || 'release').toLowerCase()
  if (!API_RULES.modes.includes(mode)) throw new ActionError(`Input "mode" must be release or check, got "${mode}".`)
  if (mode === 'check') return readCheckConfig(inputs)

  const apiKey = required('api-key')
  const toolId = required('tool-id')
  const path = required('path')
  const precheckOnly = isTrue(inputs['precheck-only'])

  const version = required('version').replace(/^v(?=\d)/, '')
  if (!API_RULES.version.test(version)) {
    throw new ActionError(`Input "version" must be a version number like 1.4.0 (a leading "v" from a Git tag is fine), got "${get('version')}".`)
  }

  const os = required('os').toLowerCase()
  if (os === 'macos') {
    throw new ActionError('macOS builds are not accepted yet: the Crela launcher runs on Windows and Linux only. Use os: windows or os: linux.')
  }
  if (!API_RULES.os.includes(os)) throw new ActionError(`Input "os" must be windows or linux, got "${os}".`)

  const archInput = (get('arch') || 'x86_64').toLowerCase()
  const arch = /** @type {Record<string, string>} */ (API_RULES.archAliases)[archInput]
  if (!arch) throw new ActionError(`Input "arch" must be x86_64 or aarch64 (x64, amd64 and arm64 also work), got "${archInput}".`)

  const channel = (get('channel') || 'release').toLowerCase()
  if (!API_RULES.channels.includes(channel)) throw new ActionError(`Input "channel" must be release or demo, got "${channel}".`)

  const changeMessage = get('change-message')
  if (changeMessage.length > API_RULES.changeMessageMax) {
    throw new ActionError(`Input "change-message" is ${changeMessage.length} characters long, the maximum is ${API_RULES.changeMessageMax}. It is shown as plain text in the changelog on the product page. Shorten it, for example to the first lines of your release notes.`)
  }

  if (!precheckOnly && !isTrue(inputs['confirm-build-declarations'])) {
    throw new ActionError(`Set confirm-build-declarations: true to submit. With it you confirm the Crela build declarations (Developer Terms § 3 (5)) for every release this workflow submits, not only once. Read them at ${DOCS_URL} first. To only test a build without submitting it, set precheck-only: true.`)
  }

  const apiBase = readApiBase(get)

  return { mode: /** @type {'release'} */ ('release'), apiKey, toolId, path, precheckOnly, version, os, arch, channel, changeMessage, entrypoint: get('entrypoint'), apiBase, lockfiles: parseLockfilesInput(get('lockfiles')) }
}

/**
 * Inputs of mode: check. No tool, no target system and no build declaration: a check creates no
 * listing and starts no review.
 * @param {Inputs} inputs
 */
function readCheckConfig(inputs) {
  const { get, required } = inputReader(inputs)
  const apiKey = required('api-key')
  const path = required('path')
  const projectName = required('project-name', ' with mode: check (the name shown in the report)')
  if (projectName.length > API_RULES.projectNameMax || /[<>\u0000-\u001f]/.test(projectName)) {
    throw new ActionError(`Input "project-name" must be plain text of at most ${API_RULES.projectNameMax} characters.`)
  }
  const version = required('version').replace(/^v(?=\d)/, '')
  if (!API_RULES.checkVersion.test(version)) {
    throw new ActionError(`Input "version" must be X.Y.Z for a check, for example 1.4.0 (a leading "v" from a Git tag is fine), got "${get('version')}".`)
  }
  const repoUrl = get('repo-url').replace(/\/+$/, '')
  if (repoUrl && !API_RULES.checkRepo.test(repoUrl)) {
    throw new ActionError(`Input "repo-url" must look like https://github.com/owner/repo, got "${repoUrl}".`)
  }
  const { min, max } = API_RULES.waitMinutes
  const waitText = get('wait-minutes') || String(API_RULES.waitMinutes.default)
  const waitMinutes = Number(waitText)
  if (!Number.isInteger(waitMinutes) || waitMinutes < min || waitMinutes > max) {
    throw new ActionError(`Input "wait-minutes" must be a whole number from ${min} to ${max}, got "${waitText}".`)
  }
  return {
    mode: /** @type {'check'} */ ('check'), apiKey, path, version, projectName, repoUrl, waitMinutes,
    entrypoint: get('entrypoint'), apiBase: readApiBase(get), lockfiles: parseLockfilesInput(get('lockfiles')),
  }
}

/**
 * One HTTP request over node:http(s). No fetch: its fixed five-minute header timeout is too short
 * for the server to unpack a large build, and a file body must be streamed with a known length.
 *
 * @param {string} url
 * @param {{ method?: string, headers?: Record<string, string>, body?: Buffer | string, file?: string }} [options]
 * @returns {Promise<{ status: number, text: string }>}
 */
function httpRequest(url, options = {}) {
  const target = new URL(url)
  const transport = target.protocol === 'http:' ? http : https
  return new Promise((resolvePromise, reject) => {
    const req = transport.request(target, { method: options.method ?? 'GET', headers: options.headers ?? {} }, (res) => {
      /** @type {Buffer[]} */
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolvePromise({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }))
      res.on('error', reject)
    })
    req.setTimeout(REQUEST_TIMEOUT_MS, () => req.destroy(new Error('timed out')))
    req.on('error', reject)
    if (options.file) {
      const source = createReadStream(options.file)
      source.on('error', (e) => req.destroy(e))
      source.pipe(req)
    } else {
      req.end(options.body)
    }
  })
}

/** multipart/form-data with text fields only; the build itself never travels in a form. */
function formBody(/** @type {Record<string, string>} */ fields) {
  const boundary = `----crela-${randomBytes(12).toString('hex')}`
  const parts = Object.entries(fields).map(([name, value]) =>
    `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`)
  return { body: Buffer.from(`${parts.join('')}--${boundary}--\r\n`, 'utf8'), contentType: `multipart/form-data; boundary=${boundary}` }
}

/**
 * The ZIP to upload: your own ZIP as it is, or your folder packed without changing a file.
 *
 * @param {string} source absolute path of the folder or ZIP
 * @param {import('node:fs').Stats} info
 * @param {{ label: string, filename: string, tempRoot: string, say: (line: string) => void, lockfiles: import('./lockfiles.mjs').LockfileSpec, workspace: string }} options
 * @returns {Promise<{ zipPath: string, zipBytes: number, filename: string, tempDir: string | null }>}
 */
async function prepareZip(source, info, { label, filename, tempRoot, say, lockfiles, workspace }) {
  if (!info.isDirectory()) {
    if (lockfiles.mode === 'list') throw new ActionError('Input "lockfiles" lists files, but path is a .zip file. Lockfiles are only added to a build folder; put them into crela-sbom/ inside your ZIP yourself.')
    say(`Using ${basename(source)} (${megabytes(info.size)}) as it is.`)
    if (lockfiles.mode === 'auto') say('A ZIP file is uploaded as it is, without lockfiles from the repository. If the review asks for one, put it into crela-sbom/ inside your ZIP.')
    return { zipPath: source, zipBytes: info.size, filename: basename(source), tempDir: null }
  }
  const files = await listBuildFiles(source).catch((e) => { throw new ActionError(reason(e)) })
  if (files.length === 0) throw new ActionError(`The folder "${label}" has no files. Point path at the output of your build step.`)
  // Lockfiles for the review (E-0129): only those not already in the build, and never twice.
  const inBuild = new Set(files.map((f) => f.rel.toLowerCase()))
  const locks = (await findLockfiles(lockfiles, workspace, source).catch((e) => { throw new ActionError(reason(e)) }))
    .filter((f) => !inBuild.has(f.rel.toLowerCase()))
  const tempDir = await mkdtemp(join(tempRoot, 'crela-release-'))
  const zipPath = join(tempDir, filename)
  try {
    const packed = await writeZip([...files, ...locks], zipPath)
    say(`Packed ${files.length} files into a ZIP of ${megabytes(packed.zipBytes)}. No file was changed.`)
    if (locks.length > 0) say(`Added for the review: ${locks.map((f) => f.rel).join(', ')}. Crela reads them for the SBOM and CVE check; they are not shipped to buyers.`)
    return { zipPath, zipBytes: packed.zipBytes, filename, tempDir }
  } catch (e) {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {})
    throw new ActionError(`Could not pack "${label}": ${reason(e)}`)
  }
}

/** The build folder or ZIP at `path`. */
async function buildSource(/** @type {string} */ path) {
  const source = resolve(path)
  const info = await stat(source).catch(() => null)
  if (!info) throw new ActionError(`Input "path" points to "${path}", which does not exist. Run the action after your build step and point it at the build output.`)
  if (!info.isDirectory() && !/\.zip$/i.test(source)) throw new ActionError(`Input "path" must be a build folder or a .zip file, got "${path}".`)
  return { source, info }
}

/**
 * Authenticated calls to the Crela API. Wait out the general request limit.
 * @param {string} apiKey
 * @param {(line: string) => void} say
 * @param {(ms: number) => Promise<void>} sleep
 */
function apiClient(apiKey, say, sleep) {
  /**
   * @param {string} url
   * @param {{ method?: string, headers?: Record<string, string>, body?: Buffer | string }} [options]
   * @returns {Promise<Reply>}
   */
  async function api(url, options = {}) {
    for (let attempt = 0; ; attempt++) {
      const res = await httpRequest(url, { ...options, headers: { ...options.headers, Authorization: `Bearer ${apiKey}` } })
        .catch((e) => { throw new ActionError(`Could not reach ${new URL(url).host}: ${reason(e)}`) })
      /** @type {any} */
      let body = null
      try {
        body = JSON.parse(res.text)
      } catch {
        // Not JSON (a maintenance page, an empty body): the caller reports status and text.
      }
      if (res.status === 429 && /too many requests/i.test(res.text) && attempt < THROTTLE_RETRIES) {
        say(`Crela asks to slow down, waiting ${THROTTLE_WAIT_SECONDS} seconds.`)
        await sleep(THROTTLE_WAIT_SECONDS * 1000)
        continue
      }
      if (res.status === 401) {
        throw new ActionError('Crela rejected the API key (HTTP 401). Check the api-key input: it must be an Agent API key of the account that owns the tool, stored as a repository secret. Create one at https://crela.io/dashboard/developer/keys')
      }
      return { status: res.status, body, text: res.text }
    }
  }
  return api
}

/**
 * @param {{ inputs: Inputs, log?: (line: string) => void, sleep?: (ms: number) => Promise<void>, tempRoot?: string, workspace?: string }} options
 * @returns {Promise<RunResult>}
 */
export async function run({ inputs, log = () => {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), tempRoot = tmpdir(), workspace = process.cwd() }) {
  const secret = (inputs['api-key'] ?? '').trim()
  // The key must never reach a log, not even when a server echoes it back in an error.
  const redact = (/** @type {string} */ text) => (secret ? text.split(secret).join('***') : text)
  const say = (/** @type {string} */ line) => log(redact(line))
  try {
    const config = readConfig(inputs)
    return config.mode === 'check'
      ? await check(config, say, sleep, tempRoot, workspace)
      : await submit(config, say, sleep, tempRoot, workspace)
  } catch (e) {
    if (e instanceof ActionError) throw new ActionError(redact(e.message))
    throw new Error(redact(reason(e)))
  }
}

/**
 * @param {Extract<ReturnType<typeof readConfig>, { mode: 'release' }>} config
 * @param {(line: string) => void} say
 * @param {(ms: number) => Promise<void>} sleep
 * @param {string} tempRoot
 * @param {string} workspace
 * @returns {Promise<RunResult>}
 */
async function submit(config, say, sleep, tempRoot, workspace) {
  const { apiKey, toolId, version, os, arch, channel } = config
  const target = `${os}-${arch}${channel === 'demo' ? ' (demo)' : ''}`
  const toolUrl = `${config.apiBase}/api/agent/software/${encodeURIComponent(toolId)}`

  const api = apiClient(apiKey, say, sleep)

  const postForm = (/** @type {string} */ url, /** @type {Record<string, string>} */ fields) => {
    const form = formBody(fields)
    return api(url, { method: 'POST', headers: { 'Content-Type': form.contentType }, body: form.body })
  }

  /** @returns {RunResult} */
  const result = (/** @type {Status} */ status, ids = {}) => ({
    status,
    outputs: { status, skipped: String(status === 'skipped'), version, 'build-id': '', 'tool-review-id': '', ...ids },
  })
  const skipped = () => {
    say(`::notice::Version ${version} for ${target} has already been uploaded to Crela. Nothing to do. Every upload needs a new version number, also after a rejected review.`)
    return result('skipped')
  }

  const { source, info } = await buildSource(config.path)

  say(`Crela release: version ${version} for ${target}, tool ${toolId}.`)

  // 1. Is this version already there? Then a second run of the same release has nothing to do.
  const tool = await api(toolUrl)
  if (tool.status === 404) {
    throw new ActionError(`Crela has no tool "${toolId}" for this API key. tool-id is the id of your software on Crela, shown in the Developer dashboard and returned by GET /api/agent/software.`)
  }
  if (tool.status !== 200) throw new ActionError(`Crela could not read the tool. ${serverError(tool)}`)
  /** @type {{ version: string, os: string, arch: string, channel: string }[]} */
  const builds = Array.isArray(tool.body?.builds) ? tool.body.builds : []
  if (builds.some((b) => b.version === version && b.os === os && b.arch === arch && b.channel === channel)) return skipped()

  // 2. The build: your ZIP as it is, or your folder packed without changing a file.
  const { zipPath, zipBytes, filename, tempDir } = await prepareZip(source, info, {
    label: config.path, filename: `build-${version}-${os}-${arch}.zip`, tempRoot, say, lockfiles: config.lockfiles, workspace,
  })
  try {
    if (zipBytes > API_RULES.maxZipBytes) {
      throw new ActionError(`The ZIP is ${megabytes(zipBytes)}, Crela accepts at most ${megabytes(API_RULES.maxZipBytes)} per build.`)
    }

    // 3. Upload straight to storage. The API key is not sent there, the address is signed.
    const presign = await api(`${config.apiBase}/api/agent/software/presign`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename, file_size_bytes: zipBytes, content_type: 'application/zip' }),
    })
    if (presign.status !== 200 || !presign.body?.upload_url || !presign.body?.storage_path) {
      throw new ActionError(`Crela did not open an upload for the build. ${serverError(presign)}`)
    }
    if (!isEncryptedOrLocal(new URL(presign.body.upload_url))) throw new ActionError('Crela returned an upload address that is not encrypted. Nothing was uploaded.')
    const put = await httpRequest(presign.body.upload_url, {
      method: 'PUT',
      headers: presign.body.headers ?? { 'Content-Type': 'application/zip', 'Content-Length': String(zipBytes) },
      file: zipPath,
    }).catch((e) => { throw new ActionError(`The upload of the build failed: ${reason(e)}`) })
    if (put.status < 200 || put.status >= 300) throw new ActionError(`The upload of the build failed with HTTP ${put.status}. Nothing was submitted.`)
    say('Uploaded the build.')

    // What precheck and submission both say about this build.
    const build = { storage_path: String(presign.body.storage_path), version, os, arch, channel, ...(config.entrypoint && { entrypoint: config.entrypoint }) }

    // 4. Precheck: the same gate a submission passes first, as a dry run for exactly this tool.
    const precheck = await postForm(`${config.apiBase}/api/agent/software/precheck`, { tool_id: toolId, ...build })
    if (versionExists(precheck)) return skipped()
    if (precheck.status !== 200) throw new ActionError(`The Crela precheck could not run. ${serverError(precheck)}`)
    if (precheck.body?.gate !== 'pass') {
      throw new ActionError(`The Crela precheck rejected the build (${precheck.body?.code ?? 'no code'}): ${precheck.body?.message ?? 'no details'}`)
    }
    const detected = [precheck.body.framework && `framework ${precheck.body.framework}`, precheck.body.entrypoint && `entrypoint ${precheck.body.entrypoint}`].filter(Boolean).join(', ')
    say(`Precheck passed${detected ? ` (${detected})` : ''}.`)
    for (const warning of Array.isArray(precheck.body.warnings) ? precheck.body.warnings : []) say(`::warning::${warning}`)

    if (config.precheckOnly) {
      say('::notice::precheck-only is set: the build passed the Crela precheck and was not submitted. The precheck is not the review.')
      return result('prechecked')
    }

    // 5. Submit the version. This starts a review.
    say('You confirmed the Crela build declarations for this release (confirm-build-declarations: true).')
    const submitted = await postForm(`${toolUrl}/build`, {
      ...build,
      confirm_build_declarations: 'true',
      ...(config.changeMessage && { change_message: config.changeMessage }),
    })
    if (versionExists(submitted)) return skipped()
    if (submitted.status !== 200) throw new ActionError(`Crela did not accept the version. ${serverError(submitted)}`)

    const buildId = String(submitted.body?.build_id ?? '')
    say(`::notice::Submitted version ${version} for ${target} to Crela (build ${buildId}). The review starts now. A tool that is already on sale keeps selling its current version until this one is approved.`)
    return result('submitted', { 'build-id': buildId, 'tool-review-id': String(submitted.body?.tool_review_id ?? '') })
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {})
  }
}

const OUTCOME_TEXT = {
  passed: 'passed',
  needs_full_review: 'needs a full review',
  needs_portable_build: 'needs a portable build',
  not_passed: 'did not pass',
}

/** "- title: what to do" for each reason of a report. */
function reasonLines(/** @type {any} */ view) {
  const reasons = Array.isArray(view?.result?.reasons) ? view.result.reasons : []
  return reasons.map((/** @type {{ title?: string, action?: string }} */ r) => `- ${r.title ?? ''}${r.action ? `: ${r.action}` : ''}`).join('\n')
}

/**
 * mode: check. Uploads the build for a Crela Check and waits for the report. Creates no listing,
 * starts no review and changes no file.
 *
 * @param {Extract<ReturnType<typeof readConfig>, { mode: 'check' }>} config
 * @param {(line: string) => void} say
 * @param {(ms: number) => Promise<void>} sleep
 * @param {string} tempRoot
 * @param {string} workspace
 * @returns {Promise<RunResult>}
 */
async function check(config, say, sleep, tempRoot, workspace) {
  const { version } = config
  const api = apiClient(config.apiKey, say, sleep)
  const { source, info } = await buildSource(config.path)
  say(`Crela Check: version ${version} of "${config.projectName}". It runs the static review phases only (malware scan, binary analysis, known vulnerabilities, secrets). The program is not run and no AI looks at it, so it is not the full review. No listing is created.`)

  const { zipPath, zipBytes, filename, tempDir } = await prepareZip(source, info, {
    label: config.path, filename: `check-${version}.zip`, tempRoot, say, lockfiles: config.lockfiles, workspace,
  })
  try {
    if (zipBytes > API_RULES.maxZipBytes) {
      throw new ActionError(`The ZIP is ${megabytes(zipBytes)}, Crela accepts at most ${megabytes(API_RULES.maxZipBytes)} per build.`)
    }
    const created = await api(`${config.apiBase}/api/agent/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        project_name: config.projectName, version, filename, size_bytes: zipBytes,
        ...(config.repoUrl && { repo_url: config.repoUrl }),
        ...(config.entrypoint && { entrypoint: config.entrypoint }),
      }),
    })
    if (created.status !== 201 || !created.body?.check_id || !created.body?.upload_url) {
      throw new ActionError(`Crela did not create the check. ${serverError(created)}`)
    }
    const checkId = String(created.body.check_id)
    const reportUrl = String(created.body.report_url ?? `${CHECK_URL}/${checkId}`)
    if (!isEncryptedOrLocal(new URL(created.body.upload_url))) throw new ActionError('Crela returned an upload address that is not encrypted. Nothing was uploaded.')

    // Straight to storage through the signed address; the API key is not sent there.
    const put = await httpRequest(created.body.upload_url, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/zip', 'Content-Length': String(zipBytes) },
      file: zipPath,
    }).catch((e) => { throw new ActionError(`The upload of the build failed: ${reason(e)}`) })
    if (put.status < 200 || put.status >= 300) throw new ActionError(`The upload of the build failed with HTTP ${put.status}. The check was not started.`)
    say('Uploaded the build. Crela deletes it after the check.')

    const started = await api(`${config.apiBase}/api/agent/check/${encodeURIComponent(checkId)}/start`, { method: 'POST' })
    if (started.status !== 202) throw new ActionError(`Crela did not start the check. ${serverError(started)}`)
    say(`Check started. Report: ${reportUrl}`)

    // Wait for the report. A review of software on Crela always goes first, so a check can wait in line.
    const limitSeconds = config.waitMinutes * 60
    let lastPosition = null
    /** @type {any} */
    let view = null
    for (let waited = 0; ; ) {
      await sleep(CHECK_POLL_SECONDS * 1000)
      waited += CHECK_POLL_SECONDS
      const read = await api(`${config.apiBase}/api/agent/check/${encodeURIComponent(checkId)}`)
      if (read.status !== 200) throw new ActionError(`Crela could not read the check. ${serverError(read)}`)
      view = read.body
      if (view?.status === 'completed' || view?.status === 'failed') break
      const position = view?.queue?.position ?? null
      if (position !== null && position !== lastPosition) {
        say(`Waiting in line, position ${position}.`)
        lastPosition = position
      }
      if (waited >= limitSeconds) {
        throw new ActionError(`The check is still running after ${config.waitMinutes} minutes. It goes on at Crela; read the report at ${reportUrl}`)
      }
    }

    if (view.status === 'failed') {
      throw new ActionError(`The Crela Check could not finish: ${view.error ?? 'no details'} Report: ${reportUrl}`)
    }
    const outcome = String(view.outcome ?? '')
    const outcomeText = /** @type {Record<string, string>} */ (OUTCOME_TEXT)[outcome] ?? outcome
    const reasons = reasonLines(view)
    if (outcome === 'not_passed') {
      throw new ActionError(`The build did not pass the Crela Check.${reasons ? `\n${reasons}` : ''}\nReport: ${reportUrl}`)
    }
    if (outcome === 'passed') {
      say(`::notice::The build passed the Crela Check. Publish the report and get the badge at ${reportUrl}. It is not the full review a submission gets.`)
    } else {
      // A workflow command ends at the line break: the warning stays on one line.
      say(`::warning::The build ${outcomeText}.${reasons ? ` ${reasons.split('\n').join(' ')}` : ''} Report: ${reportUrl}`)
    }
    return {
      status: 'checked',
      outputs: { status: 'checked', skipped: 'false', version, 'build-id': '', 'tool-review-id': '', outcome, 'check-id': checkId, 'report-url': reportUrl },
    }
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {})
  }
}
