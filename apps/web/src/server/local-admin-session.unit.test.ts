import { describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  env: { NEXT_PUBLIC_IS_CLOUD: false, LOCAL_ADMIN_USERNAME: 'admin', LOCAL_ADMIN_PASSWORD_HASH: 'first', ADMIN_EMAIL: 'admin@example.test' },
  findUnique: vi.fn(),
}));
vi.mock('~/env', () => ({ env: mocks.env }));
vi.mock('~/server/db', () => ({ db: { user: { findUnique: mocks.findUnique } } }));
vi.mock('~/server/mailer', () => ({ sendSignUpEmail: vi.fn() }));
vi.mock('~/server/platform-admin', () => ({ isPlatformAdmin: vi.fn().mockResolvedValue(true) }));
vi.mock('@auth/prisma-adapter', () => ({ PrismaAdapter: () => ({}) }));
vi.mock('~/server/redis', () => ({ redisKey: (s: string) => s, getRedis: vi.fn() }));
import { authOptions } from './auth';

describe('local session', () => {
  it('uses an exclusive credentials provider with JWT sessions', () => {
    expect(authOptions.providers).toHaveLength(1);
    expect(authOptions.providers[0]).toMatchObject({ type: 'credentials', options: { id: 'local-admin' } });
    expect(authOptions.session).toMatchObject({ strategy: 'jwt', maxAge: 28800 });
  });
  it('invalidates an existing token after password rotation', async () => {
    const jwt = authOptions.callbacks!.jwt!;
    const user = { id: 1, email: 'admin@example.test' };
    const token = await jwt({ token: {}, user } as never);
    expect(token.localUserId).toBe(1);
    mocks.env.LOCAL_ADMIN_PASSWORD_HASH = 'rotated';
    await expect(jwt({ token } as never)).rejects.toThrow('expired');
  });
  it('refuses a session if the user has been removed or waitlisted', async () => {
    const session = authOptions.callbacks!.session!;
    mocks.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 1, email: 'admin@example.test', isWaitlisted: true });
    const args = { session: {}, token: { localUserId: 1 } };
    await expect(session(args as never)).rejects.toThrow('unavailable');
    await expect(session(args as never)).rejects.toThrow('unavailable');
  });
});
