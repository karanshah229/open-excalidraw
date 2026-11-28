/**
 * Download-token revocation (security finding #11).
 *
 * Firebase Storage token URLs (`?alt=media&token=…`) bypass the Storage rules. Any reader of a board
 * can learn the tokens of its objects (getMetadata returns them; an upload response returns them;
 * a metadata read mints one when none exists), so a reader who is later removed could keep
 * downloading the board's images and scene objects. The client never uses token URLs (it reads with
 * getBytes, which is rule-checked), so whenever a board's set of readers may have shrunk this
 * strips every token under `boards/{boardId}/`. Readers who still have access can mint a fresh
 * token through a rule-checked read; revoked readers cannot.
 */
import { getStorage } from 'firebase-admin/storage'
import { getFirestore } from 'firebase-admin/firestore'
import { logger } from 'firebase-functions'
import { onDocumentWritten } from 'firebase-functions/v2/firestore'
import { inBatches } from './iterate.js'
import { firestoreFunctionRegion } from './params.js'
import { listObjectsPage, unlessMissing } from './storage-io.js'

type Policy = Record<string, unknown> | undefined

const emails = (policy: Policy) =>
  Array.isArray(policy?.invitedEmails) ? (policy.invitedEmails as unknown[]).map(String) : []

/**
 * True when a sharing-policy write (boardShares or projectShares) may have removed read access from
 * someone: deleted or soft-deleted, link sharing turned off, an invitee removed, project
 * inheritance turned off, or the binding (owner/project) changed. Role downgrades keep read access.
 */
export function readAccessNarrowed(before: Policy, after: Policy): boolean {
  if (!before || !after) return Boolean(before)
  const kept = new Set(emails(after))
  return (
    (!before.deletedAt && Boolean(after.deletedAt)) ||
    (before.generalAccess === 'anyone_with_link' && after.generalAccess !== 'anyone_with_link') ||
    emails(before).some((email) => !kept.has(email)) ||
    (before.inheritProjectAccess !== false && after.inheritProjectAccess === false) ||
    (before.ownerId ?? '') !== (after.ownerId ?? '') ||
    (before.projectId ?? '') !== (after.projectId ?? '')
  )
}

function emulatorOrigin(): string | null {
  const host = process.env.FIREBASE_STORAGE_EMULATOR_HOST
  if (!host) return null
  return /^https?:\/\//.test(host) ? host : `http://${host}`
}

/**
 * Removes every download token of one object. Returns the number of tokens removed.
 *
 * Production: tokens live in the GCS custom metadata key `firebaseStorageDownloadTokens`; setting it
 * to null deletes the key. The Storage emulator does not model that (it keeps tokens in its own
 * list and ignores the null), so under the emulator the same effect goes through its admin
 * `delete_token` endpoint, which, like the console's "revoke", leaves one fresh unknown token.
 */
type StorageFile = ReturnType<ReturnType<ReturnType<typeof getStorage>['bucket']>['file']>

/** The object's download tokens; none when the object is gone. */
async function downloadTokens(file: StorageFile): Promise<string[]> {
  const tokens = file.getMetadata().then(([metadata]) =>
    String(metadata.metadata?.firebaseStorageDownloadTokens ?? '')
      .split(',')
      .map((token) => token.trim())
      .filter(Boolean),
  )
  return unlessMissing(tokens, [])
}

async function deleteEmulatorTokens(emulator: string, file: StorageFile, tokens: string[]): Promise<void> {
  const object = `${emulator}/v0/b/${file.bucket.name}/o/${encodeURIComponent(file.name)}`
  for (const token of tokens) {
    const response = await fetch(`${object}?delete_token=${encodeURIComponent(token)}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer owner' },
    })
    if (!response.ok && response.status !== 404)
      throw new Error(`emulator delete_token failed for ${file.name}: ${response.status}`)
  }
}

async function revokeObjectTokens(path: string): Promise<number> {
  const file = getStorage().bucket().file(path)
  const tokens = await downloadTokens(file)
  if (!tokens.length) return 0
  const emulator = emulatorOrigin()
  if (emulator) await deleteEmulatorTokens(emulator, file, tokens)
  else await file.setMetadata({ metadata: { firebaseStorageDownloadTokens: null } })
  return tokens.length
}

/** Strips the download tokens of every object under `boards/{boardId}/` (files and scenes). */
export async function revokeBoardDownloadTokens(boardId: string): Promise<{ objects: number; tokens: number }> {
  if (!/^[\w-]{1,160}$/.test(boardId)) throw new Error('Invalid board id.')
  let pageToken: string | undefined
  let objects = 0
  let tokens = 0
  do {
    const page = await listObjectsPage(`boards/${boardId}/`, 200, pageToken)
    await inBatches(page.objects, 16, async (object) => {
      // Read the count first: `tokens += await ...` would read `tokens` before the await and lose updates.
      const removed = await revokeObjectTokens(object.path)
      tokens += removed
      objects++
    })
    pageToken = page.nextPageToken
  } while (pageToken)
  return { objects, tokens }
}

/** Boards whose policy names this project (they may inherit its readers). */
export async function revokeProjectDownloadTokens(projectId: string): Promise<{ boards: number; tokens: number }> {
  const boards = await getFirestore().collection('boardShares').where('projectId', '==', projectId).select().get()
  let tokens = 0
  for (const board of boards.docs) tokens += (await revokeBoardDownloadTokens(board.id)).tokens
  return { boards: boards.size, tokens }
}

const triggerOptions = { region: firestoreFunctionRegion, timeoutSeconds: 300, retry: true } as const

export const revokeBoardTokensOnAccessChange = onDocumentWritten(
  { document: 'boardShares/{boardId}', ...triggerOptions },
  async (event) => {
    if (!readAccessNarrowed(event.data?.before?.data(), event.data?.after?.data())) return
    const result = await revokeBoardDownloadTokens(event.params.boardId)
    logger.info('v2-revoke-download-tokens', { boardId: event.params.boardId, ...result })
  },
)

export const revokeProjectTokensOnAccessChange = onDocumentWritten(
  { document: 'projectShares/{projectId}', ...triggerOptions },
  async (event) => {
    if (!readAccessNarrowed(event.data?.before?.data(), event.data?.after?.data())) return
    const result = await revokeProjectDownloadTokens(event.params.projectId)
    logger.info('v2-revoke-download-tokens', { projectId: event.params.projectId, ...result })
  },
)
