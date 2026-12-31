/** Bounded, link-safe reading of single record files for hosts that show records on a page. */
import { constants, lstatSync, type Stats } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { ContextContinuationError } from '../core/errors.js'
import { DEADBEEF_ARCHIVE_DIR, TEMPLATE_FILE_NAME, parseRecordFilePath, parseRecordName } from '../core/lifecycle.js'
import type { ResolvedContextPaths } from './records.js'

const PREVIEW_BYTES = 256 * 1024
const OPEN_READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)

function checkedEntry(path: string, kind: 'directory' | 'file'): Stats {
  const entry = lstatSync(path, { throwIfNoEntry: false })
  if (!entry) throw new ContextContinuationError('not-found', 'Record preview file not found.')
  if (kind === 'directory' ? !entry.isDirectory() : !entry.isFile()) {
    throw new ContextContinuationError('outside-context', 'Record preview requires a regular file under a record directory.')
  }
  return entry
}

/** One file of a record, cut off at 256 KiB. `file` is present only when a file other than the README was requested. */
export interface RecordFilePreview {
  readonly ok: true
  readonly action: 'preview'
  readonly file?: string
  readonly text: string
  readonly truncated: boolean
}

/**
 * Read one UTF-8 file of a record for display. Accepts only the exact relative `taskDir` that `list`
 * returns and a path allowed by {@link parseRecordFilePath}, and never follows links.
 */
export async function previewRecord(
  paths: ResolvedContextPaths,
  task: string,
  rawFile?: string,
  signal?: AbortSignal,
): Promise<RecordFilePreview> {
  const record = parseRecordName(task.slice(task.lastIndexOf('/') + 1))
  if (!record) throw new ContextContinuationError('outside-context', 'Invalid record directory.')
  let directory = paths.contextDirAbs
  if (task !== `${paths.contextRef}/${record.name}`) {
    const bucket = [record.year, DEADBEEF_ARCHIVE_DIR].find(value => task === `${paths.archiveBaseRef}/${value}/${record.name}`)
    if (!bucket) throw new ContextContinuationError('outside-context', 'Invalid record directory.')
    directory = join(paths.archiveBaseAbs, bucket)
    checkedEntry(directory, 'directory')
  }
  const recordDir = join(directory, record.name)
  checkedEntry(recordDir, 'directory')
  const segments = rawFile === undefined ? [TEMPLATE_FILE_NAME] : parseRecordFilePath(rawFile)
  if (segments === undefined) throw new ContextContinuationError('outside-context', `Invalid preview file path: ${rawFile}`)
  let file = recordDir
  if (segments.length === 2) {
    file = join(file, segments[0]!)
    checkedEntry(file, 'directory')
  }
  file = join(file, segments.at(-1)!)
  const expected = checkedEntry(file, 'file')
  const handle = await open(file, OPEN_READ_FLAGS)
  try {
    signal?.throwIfAborted()
    const actual = await handle.stat()
    if (!actual.isFile() || actual.dev !== expected.dev || actual.ino !== expected.ino) {
      throw new ContextContinuationError('outside-context', 'Record changed while opening its file.')
    }
    const buffer = Buffer.alloc(PREVIEW_BYTES + 1)
    let length = 0
    while (length < buffer.length) {
      signal?.throwIfAborted()
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length)
      if (bytesRead === 0) break
      length += bytesRead
    }
    signal?.throwIfAborted()
    const truncated = length > PREVIEW_BYTES
    const bytes = buffer.subarray(0, Math.min(length, PREVIEW_BYTES))
    if (bytes.includes(0)) throw new ContextContinuationError('invalid-input', 'Expected a UTF-8 record file.')
    // Streaming skips a trailing partial UTF-8 sequence at the byte cap.
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: truncated })
    return {
      ok: true,
      action: 'preview',
      ...(rawFile === undefined ? {} : { file: rawFile }),
      text,
      truncated,
    }
  } finally {
    await handle.close()
  }
}
