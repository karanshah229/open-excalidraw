import { z } from 'zod'

export const expectedRevision = z
  .number()
  .int()
  .nonnegative()
  .optional()
  .describe('Optimistic concurrency revision check.')
