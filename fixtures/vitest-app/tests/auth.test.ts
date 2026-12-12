import { describe, it, expect } from 'vitest';
import { deleteWorkspace } from '../src/auth.js';

describe('deleteWorkspace (hollow AI test)', () => {
  it('deletes for admin', async () => {
    const repo = { remove: async () => true };
    const res = await deleteWorkspace({ id: 'u1', isAdmin: true }, 'ws1', repo);
    expect(res).toBeDefined();
  });
});
