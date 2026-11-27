import { WorkspaceLoading } from './workspace-loading'

/** A board loads as one scene object, so there is no progress to report. */
export function BoardLoading() {
  return <WorkspaceLoading message="Loading board…" />
}
