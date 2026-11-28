// The RxDB workspace database: schemas, migrations and the one-time import of the previous
// localStorage store. RxDbWorkspaceStore (index.ts) is its only user.
import { addRxPlugin, createRxDatabase } from 'rxdb'
import { getRxStorageLocalstorage } from 'rxdb/plugins/storage-localstorage'
import { getRxStorageDexie } from 'rxdb/plugins/storage-dexie'
import { RxDBMigrationSchemaPlugin } from 'rxdb/plugins/migration-schema'
import type { RxDatabase, RxJsonSchema } from 'rxdb'
import type { Board, BoardDocument, Project } from './index'

type RxCollections = { projects: unknown; boards: unknown }
const DATABASE_NAME = 'agentic-whiteboard-v2'
const LEGACY_DATABASE_NAME = 'agentic-whiteboard-v1'

addRxPlugin(RxDBMigrationSchemaPlugin)

const projectSchema: RxJsonSchema<Project> = {
  title: 'project schema',
  version: 1,
  primaryKey: 'id',
  type: 'object',
  properties: {
    id: { type: 'string', maxLength: 100 },
    name: { type: 'string' },
    ownerId: { type: 'string' },
    members: { type: 'array', items: { type: 'object', additionalProperties: true } },
    deletedAt: { type: ['string', 'null'] },
    revision: { type: 'number' },
    createdAt: { type: 'string' },
    updatedAt: { type: 'string' },
  },
  required: ['id', 'name', 'ownerId', 'members', 'createdAt', 'updatedAt'],
}

const boardSchema: RxJsonSchema<BoardDocument> = {
  title: 'board schema',
  version: 3,
  primaryKey: 'id',
  type: 'object',
  properties: {
    id: { type: 'string', maxLength: 100 },
    projectId: { type: 'string' },
    name: { type: 'string' },
    active: { type: 'boolean' },
    createdAt: { type: 'string' },
    updatedAt: { type: 'string' },
    syncStatus: { type: 'string' },
    revision: { type: 'number', minimum: 0 },
    baseRevision: { type: 'number', minimum: 0 },
    cloudRevisionId: { type: 'string' },
    cloudGeneration: { type: 'number', minimum: 0 },
    cloudVersionId: { type: 'string' },
    cloudRestoreFence: { type: 'number', minimum: 0 },
    cloudNameRevision: { type: 'number', minimum: 0 },
    cloudScenePending: { type: 'boolean' },
    syncAttempts: { type: 'number', minimum: 0 },
    nextSyncAt: { type: ['string', 'null'] },
    lastSyncError: { type: ['string', 'null'] },
    formatVersion: { type: 'number' },
    scene: { type: 'object', additionalProperties: true },
  },
  required: [
    'id',
    'projectId',
    'name',
    'active',
    'createdAt',
    'updatedAt',
    'syncStatus',
    'revision',
    'baseRevision',
    'syncAttempts',
    'nextSyncAt',
    'lastSyncError',
    'formatVersion',
    'scene',
  ],
}

let databasePromise: Promise<RxDatabase<RxCollections>> | undefined

export const database = () => {
  databasePromise ??= createRxDatabase<RxCollections>({
    name: DATABASE_NAME,
    storage: getRxStorageDexie(),
    multiInstance: true,
    // Closes a stale instance left behind by Vite hot reload without weakening
    // RxDB's production duplicate-database safety checks.
    closeDuplicates: true,
  }).then(async (instance) => {
    await instance.addCollections({
      projects: {
        schema: projectSchema,
        migrationStrategies: {
          1: (project: Project) => ({
            ...project,
            deletedAt: project.deletedAt ?? null,
            revision: project.revision ?? 0,
          }),
        },
      },
      boards: {
        schema: boardSchema,
        migrationStrategies: {
          1: (document: BoardDocument) => ({ ...document, active: document.active ?? true }),
          2: (document: BoardDocument) => document,
          3: (document: BoardDocument) => document,
        },
      },
    })
    await migrateLegacyLocalStorage(instance)
    return instance
  })
  return databasePromise
}

export const plain = <T>(document: { toJSON: () => T }) => document.toJSON()
export const toBoard = (document: BoardDocument): Board => {
  const { formatVersion: _formatVersion, ...board } = document
  return board
}

export const normalizedBoard = (
  document: Omit<BoardDocument, 'revision' | 'baseRevision' | 'syncAttempts' | 'nextSyncAt' | 'lastSyncError'> &
    Partial<BoardDocument>,
): BoardDocument => ({
  ...document,
  active: document.active ?? true,
  syncStatus: document.syncStatus === 'synced' ? 'synced' : 'local-only',
  revision: document.revision ?? 0,
  baseRevision: document.baseRevision ?? document.revision ?? 0,
  syncAttempts: document.syncAttempts ?? 0,
  nextSyncAt: document.nextSyncAt ?? null,
  lastSyncError: document.lastSyncError ?? null,
})

/** One-time, non-destructive import of the previous RxDB localStorage store. */
async function migrateLegacyLocalStorage(instance: RxDatabase<RxCollections>) {
  const existing = await (instance.boards as any).findOne().exec()
  if (existing) return
  const legacy = await createRxDatabase<RxCollections>({
    name: LEGACY_DATABASE_NAME,
    storage: getRxStorageLocalstorage(),
    multiInstance: false,
  })
  try {
    const { active: _active, ...legacyProperties } = boardSchema.properties
    await legacy.addCollections({
      projects: {
        schema: {
          ...projectSchema,
          version: 0,
          properties: Object.fromEntries(
            Object.entries(projectSchema.properties).filter(([key]) => key !== 'deletedAt' && key !== 'revision'),
          ),
        },
      },
      boards: {
        schema: {
          ...boardSchema,
          version: 0,
          properties: legacyProperties,
          required: ['id', 'projectId', 'name', 'createdAt', 'updatedAt', 'syncStatus', 'formatVersion', 'scene'],
        },
      },
    })
    const [projects, boards] = await Promise.all([
      (legacy.projects as any).find().exec(),
      (legacy.boards as any).find().exec(),
    ])
    await Promise.all(projects.map((project: any) => (instance.projects as any).insert(plain<Project>(project))))
    await Promise.all(boards.map((board: any) => (instance.boards as any).insert(normalizedBoard(plain<any>(board)))))
  } catch {
    // A missing or incompatible legacy store must not block a new workspace.
  } finally {
    await legacy.close()
  }
}
