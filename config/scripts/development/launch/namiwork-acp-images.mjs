import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const imageExtensions = new Map([
  ['image/gif', 'gif'],
  ['image/jpeg', 'jpg'],
  ['image/png', 'png'],
  ['image/webp', 'webp']
])
const maxImageBytes = 20 * 1024 * 1024

export function isPromptBlock(block) {
  if (block?.type === 'text') {
    return typeof block.text === 'string'
  }
  if (block?.type !== 'image' || !imageExtensions.has(block.mimeType)) {
    return false
  }
  const { data } = block
  return (
    typeof data === 'string' &&
    data.length > 0 &&
    data.length % 4 === 0 &&
    !/[^A-Za-z0-9+/]/.test(data.replace(/={1,2}$/, '')) &&
    Buffer.byteLength(data, 'base64') <= maxImageBytes
  )
}

export function writePromptImages(images) {
  if (images.length === 0) {
    return { files: [], cleanup: () => {} }
  }
  // Native --file consumes local paths. Keep each explicit attachment out of
  // the worktree and alive until the native process finishes reading it.
  const folder = mkdtempSync(join(tmpdir(), 'orca-namiwork-images-'))
  const files = []
  const cleanup = () => {
    for (const file of files) {
      try {
        unlinkSync(file)
      } catch {
        // The failed write or the native process can leave no file to remove.
      }
    }
    try {
      rmdirSync(folder)
    } catch {
      // The cleanup should not hide the native turn result.
    }
  }
  try {
    for (const image of images) {
      const file = join(folder, `image-${files.length + 1}.${imageExtensions.get(image.mimeType)}`)
      files.push(file)
      writeFileSync(file, Buffer.from(image.data, 'base64'), { mode: 0o600, flag: 'wx' })
    }
    return { files, cleanup }
  } catch (failure) {
    cleanup()
    throw failure
  }
}
