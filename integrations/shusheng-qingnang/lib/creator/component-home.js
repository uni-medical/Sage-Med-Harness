import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {lstat, mkdir, readdir, readFile, writeFile} from 'node:fs/promises'
import {homedir} from 'node:os'
import {join, resolve} from 'node:path'
import {guardPath} from './paths.js'

const hash = value => createHash('sha256').update(value).digest('hex')

export function componentHome(root, entryId, {platform = process.platform, home = homedir()} = {}) {
  if (platform === 'win32' && /^(mcp|cli|skill):/.test(entryId)) {
    return join(home, '.dsh-med-creator', 'c', hash(resolve(root)).slice(0, 16), hash(entryId).slice(0, 24))
  }
  return join(resolve(root), 'ecosystem-state', 'component-homes', hash(entryId))
}

function ownership(root, entryId) {
  const type = /^(mcp|cli):[^\s]+$/.exec(entryId)?.[1]
  assert(type, 'Expected a local MCP or CLI Entry')
  return {
    home: componentHome(root, entryId),
    expected: {schemaVersion: 1, kind: 'qingnang-creator-' + type, creatorRoot: resolve(root), entryId},
  }
}

export const componentOwnerPath = home => join(home, '.qingnang-component-home.json')

export async function readComponentReceipt(path, root, maximum = 4 * 1024 * 1024) {
  guardPath(path, root)
  const info = await lstat(path)
  assert(info.isFile() && info.size <= maximum, 'Invalid component receipt file')
  return JSON.parse(await readFile(path, 'utf8'))
}

export async function verifiedComponentHome(root, entryId) {
  const {home, expected} = ownership(root, entryId)
  const actual = await readComponentReceipt(componentOwnerPath(home), home, 16 * 1024)
  assert.deepEqual(actual, expected, 'Component home belongs to another Creator or Entry')
  return home
}

/** Publish owner metadata before the native installer enters the local cache. */
export async function prepareComponentHome(root, entryId) {
  const {home, expected} = ownership(root, entryId)
  assert(process.platform !== 'win32' || !entryId.startsWith('mcp:') || home.length <= 140,
    'MCP cache path exceeds the Windows launcher budget; a shorter Windows home is required')
  const path = componentOwnerPath(home)
  guardPath(path, home)
  await mkdir(home, {recursive: true})
  if (!await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error })) {
    assert((await readdir(home)).length === 0, 'Component cache requires an empty or owned directory')
    try { await writeFile(path, JSON.stringify(expected) + '\n', {flag: 'wx', mode: 0o600}) }
    catch (error) { if (error.code !== 'EEXIST') throw error }
  }
  return verifiedComponentHome(root, entryId)
}
