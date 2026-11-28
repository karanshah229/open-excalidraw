/** Runs `task` over `items`, `size` at a time. */
export async function inBatches(items, size, task) {
    for (let index = 0; index < items.length; index += size)
        await Promise.all(items.slice(index, index + size).map(task));
}
/** Every document of `query`, read `pageSize` at a time, optionally starting after a cursor. */
export async function* pagedQuery(query, pageSize, startAfter) {
    let cursor = startAfter ?? null;
    for (;;) {
        const page = await (cursor ? query.startAfter(cursor) : query).limit(pageSize).get();
        yield* page.docs;
        if (page.size < pageSize)
            return;
        cursor = page.docs[page.docs.length - 1];
    }
}
/** The owner of a `users/{ownerId}/projects/{projectId}` document, or null for any other path. */
export function ownerOfProject(ref) {
    const user = ref.parent.parent;
    return user && ref.parent.id === 'projects' && user.parent.id === 'users' ? user.id : null;
}
/** Owner and project of a `users/{ownerId}/projects/{projectId}/boards/{boardId}` document. */
export function ownerBoardOf(ref) {
    const project = ref.parent.parent;
    const ownerId = project ? ownerOfProject(project) : null;
    return project && ownerId ? { ownerId, projectId: project.id } : null;
}
