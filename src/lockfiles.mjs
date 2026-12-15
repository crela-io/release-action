// Finds the lockfiles of your repository that the Crela review reads for the SBOM and the CVE check.
//
// They travel in the ZIP under crela-sbom/, next to your build and not inside it: Crela splits them
// off before the build is stored, and buyers never get them. Your build itself is not changed.

import { lstat } from 'node:fs/promises'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'

/** The names Crela accepts under crela-sbom/ (the same list as the server, tested). */
export const LOCKFILE_NAMES = [
  'Cargo.lock', 'go.mod', 'go.sum', 'vcpkg.json', 'conanfile.lock', 'pubspec.lock',
  'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'npm-shrinkwrap.json', 'bun.lock',
  'requirements.txt', 'Pipfile.lock', 'poetry.lock', 'uv.lock', 'pdm.lock',
  'pom.xml', 'build.gradle', 'build.gradle.kts',
]

const SBOM_DIR = 'crela-sbom'

/** Where "auto" looks: the repository root and the Rust part of a Tauri app. */
const AUTO_DIRS = ['', 'src-tauri']

const NAMES = new Set(LOCKFILE_NAMES.map((n) => n.toLowerCase()))
const REQUIREMENTS_VARIANT = /^requirements[-_.][^/\\]*\.txt$/i
const isLockfileName = (/** @type {string} */ name) => NAMES.has(name.toLowerCase()) || REQUIREMENTS_VARIANT.test(name)
const posix = (/** @type {string} */ path) => path.split(sep).join('/')
const isInside = (/** @type {string} */ dir, /** @type {string} */ path) => {
  const rel = relative(dir, path)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/**
 * @typedef {import('./zip.mjs').BuildFile} BuildFile
 * @typedef {{ mode: 'auto' | 'none' | 'list', paths: string[] }} LockfileSpec
 */

/**
 * The input "lockfiles": "auto" (or empty), "none", or repository paths separated by lines or commas.
 * @param {string} value
 * @returns {LockfileSpec}
 */
export function parseLockfilesInput(value) {
  const mode = value.trim().toLowerCase()
  if (mode === '' || mode === 'auto') return { mode: 'auto', paths: [] }
  if (mode === 'none') return { mode: 'none', paths: [] }
  return { mode: 'list', paths: value.split(/[\n,]/).map((p) => p.trim()).filter(Boolean) }
}

/**
 * The lockfiles to add, as ZIP entries under crela-sbom/<path in the repository>.
 *
 * @param {LockfileSpec} spec
 * @param {string} workspace the repository root
 * @param {string} buildDir the build folder; nothing inside it is added a second time
 * @returns {Promise<BuildFile[]>}
 */
export async function findLockfiles(spec, workspace, buildDir) {
  if (spec.mode === 'none') return []
  const root = resolve(workspace)
  const explicit = spec.mode === 'list'
  const wanted = explicit
    ? spec.paths
    : AUTO_DIRS.flatMap((dir) => LOCKFILE_NAMES.map((name) => (dir ? `${dir}/${name}` : name)))

  /** @type {BuildFile[]} */
  const found = []
  for (const path of wanted) {
    const abs = resolve(root, path)
    if (!isInside(root, abs)) throw new Error(`Input "lockfiles": "${path}" must be a path inside the repository.`)
    if (explicit && !isLockfileName(basename(abs))) {
      throw new Error(`Input "lockfiles": "${path}" is not a lockfile Crela reads. Accepted names: ${LOCKFILE_NAMES.join(', ')}, requirements-*.txt.`)
    }
    const info = await lstat(abs).catch(() => null)
    if (!info?.isFile()) {
      if (explicit) throw new Error(`Input "lockfiles": "${path}" does not exist in the repository (or is not a regular file).`)
      continue
    }
    if (isInside(resolve(buildDir), abs)) continue
    found.push({ rel: `${SBOM_DIR}/${posix(relative(root, abs))}`, abs, size: info.size, mode: info.mode, mtime: info.mtime })
  }
  return found
}
