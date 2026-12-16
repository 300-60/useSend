import { scryptSync } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  env: { NEXT_PUBLIC_IS_CLOUD: false, LOCAL_ADMIN_USERNAME: 'admin', LOCAL_ADMIN_PASSWORD_HASH: '', ADMIN_EMAIL: 'admin@example.test' },
  eval: vi.fn(), del: vi.fn(), findUnique: vi.fn(),
}));
vi.mock('~/env', () => ({ env: mocks.env }));
vi.mock('~/server/db', () => ({ db: { user: { findUnique: mocks.findUnique } } }));
vi.mock('~/server/redis', () => ({ redisKey: (s: string) => s, getRedis: () => ({ eval: mocks.eval, del: mocks.del }) }));
import { authorizeLocalAdmin, localAdminEnabled, localAdminVersion, matchesLocalPassword } from './local-admin-auth';

const salt = Buffer.from('0123456789abcdef');
const password = 'fictional-password';
const hash = `scrypt$${salt.toString('base64url')}$${scryptSync(password, salt, 32).toString('base64url')}`;
const credentials = { username: 'admin', password };
describe('local administrator authentication', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.env.NEXT_PUBLIC_IS_CLOUD = false;
    mocks.env.LOCAL_ADMIN_PASSWORD_HASH = hash;
    mocks.eval.mockResolvedValue(1);
    mocks.del.mockResolvedValue(1);
    mocks.findUnique.mockResolvedValue({ id: 1, email: 'admin@example.test', isWaitlisted: false });
  });
  it('authenticates only the configured existing administrator and clears its limit', async () => {
    expect(await authorizeLocalAdmin(credentials)).toMatchObject({ id: 1, isAdmin: true });
    expect(mocks.findUnique).toHaveBeenCalledWith({ where: { email: 'admin@example.test' } });
    expect(mocks.del).toHaveBeenCalledOnce();
  });
  it('rejects wrong credentials, missing users and waitlisted users', async () => {
    expect(await authorizeLocalAdmin({ ...credentials, password: 'incorrect' })).toBeNull();
    expect(await authorizeLocalAdmin({ ...credentials, username: 'other' })).toBeNull();
    mocks.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({ isWaitlisted: true });
    expect(await authorizeLocalAdmin(credentials)).toBeNull();
    expect(await authorizeLocalAdmin(credentials)).toBeNull();
    expect(mocks.del).not.toHaveBeenCalled();
  });
  it('fails closed on rate limit or unavailable Redis', async () => {
    mocks.eval.mockResolvedValueOnce(9).mockRejectedValueOnce(new Error('unavailable'));
    expect(await authorizeLocalAdmin(credentials)).toBeNull();
    expect(await authorizeLocalAdmin(credentials)).toBeNull();
    expect(mocks.findUnique).not.toHaveBeenCalled();
  });
  it('disables credentials in cloud mode and rejects malformed hashes', async () => {
    mocks.env.NEXT_PUBLIC_IS_CLOUD = true;
    expect(localAdminEnabled()).toBe(false);
    expect(await authorizeLocalAdmin(credentials)).toBeNull();
    expect(await matchesLocalPassword(password, 'malformed')).toBe(false);
  });
  it('changes session version when password hash changes', () => {
    const version = localAdminVersion();
    mocks.env.LOCAL_ADMIN_PASSWORD_HASH = hash + 'changed';
    expect(localAdminVersion()).not.toBe(version);
  });
});
