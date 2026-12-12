export interface User {
  id: string;
  isAdmin: boolean;
}

export interface WorkspaceRepo {
  remove(id: string): Promise<boolean>;
}

export async function deleteWorkspace(
  user: User,
  workspaceId: string,
  repo: WorkspaceRepo,
): Promise<{ deleted: boolean }> {
  if (!user.isAdmin) {
    throw new Error('Forbidden');
  }
  const removed = await repo.remove(workspaceId);
  return { deleted: removed };
}
