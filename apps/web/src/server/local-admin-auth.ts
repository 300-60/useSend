import { createHash, scrypt, timingSafeEqual } from "node:crypto";
import { env } from "~/env";
import { db } from "~/server/db";
import { getRedis, redisKey } from "~/server/redis";

const LIMIT_SCRIPT = `local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],300) end; return n`;
const LIMIT_KEY = redisKey("local-admin-auth:attempts:v1");

/** An explicitly enabled, self-hosted, single-administrator login. */
export function localAdminEnabled() {
  return !env.NEXT_PUBLIC_IS_CLOUD && Boolean(env.LOCAL_ADMIN_USERNAME && env.LOCAL_ADMIN_PASSWORD_HASH && env.ADMIN_EMAIL);
}
export function localAdminVersion() {
  return createHash("sha256").update(env.LOCAL_ADMIN_PASSWORD_HASH ?? "").digest("hex");
}
function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => scrypt(password, salt, 32, {N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024}, (error, key) => error ? reject(error) : resolve(key as Buffer)));
}
export async function matchesLocalPassword(password: string, encoded: string) {
  const parts = encoded.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt" || !/^[A-Za-z0-9_-]{22}$/.test(parts[1] ?? "") || !/^[A-Za-z0-9_-]{43}$/.test(parts[2] ?? "")) return false;
  const salt=Buffer.from(parts[1]!, "base64url"), expected=Buffer.from(parts[2]!, "base64url");
  if (salt.length !== 16 || expected.length !== 32 || Buffer.byteLength(password)>256) return false;
  const actual=await derive(password,salt);
  return timingSafeEqual(actual,expected);
}
async function bounded<T>(p: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([p,new Promise<never>((_,reject)=> { timer=setTimeout(()=>reject(new Error("auth store unavailable")),2000); })]); }
  finally { if (timer) clearTimeout(timer); }
}
export async function authorizeLocalAdmin(credentials?: Record<string, string> | null) {
  if (!localAdminEnabled()) return null;
  const username=credentials?.username, password=credentials?.password;
  if (typeof username!=="string" || typeof password!=="string" || username.length>256 || password.length>256) return null;
  try {
    const redis=getRedis();
    const count=Number(await bounded(redis.eval(LIMIT_SCRIPT,1,LIMIT_KEY)));
    if (!Number.isSafeInteger(count) || count>8) return null;
    const sameName=timingSafeEqual(createHash("sha256").update(username).digest(),createHash("sha256").update(env.LOCAL_ADMIN_USERNAME!).digest());
    const samePassword=await matchesLocalPassword(password,env.LOCAL_ADMIN_PASSWORD_HASH!);
    if (!sameName || !samePassword) return null;
    const user=await db.user.findUnique({where:{email:env.ADMIN_EMAIL!}});
    if (!user || user.isWaitlisted) return null;
    await bounded(redis.del(LIMIT_KEY));
    return { ...user, isAdmin: true };
  } catch { return null; }
}
