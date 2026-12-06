import { randomBytes, randomInt, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import type { RuntimeConfig, UserCenterUser, UserCenterTokenRecord, UserCenterIssuedToken, LauncherNetworkLease, LauncherProductUserAccess } from '../types.js';
import { createUserCenterUser, createUserCenterTokenRecord, releaseLauncherNetworkLease, buildLauncherProductUserAccess } from './domain.js';

export interface NativeDeviceAccessInput {
  action: 'get' | 'rotate' | 'revoke' | 'authenticate';
  deploymentId: string;
  deviceCode: string;
  password?: string;
}
export interface NativeDeviceCredential {
  deploymentId: string; deviceCode: string; credentialVersion: number; active: boolean;
  principalId: string | null; salt: string | null; passwordHash: string | null; updatedAt: string;
  attempts: number; windowStartedAt: number;
}
export interface NativeDeviceAccessView {
  schemaVersion: 2; kind: 'native-device-access'; deviceCode: string; active: boolean;
  credentialVersion: number; updatedAt: string | null; accessScope: 'published-services'; password?: string;
}
export type NativeDeviceAccessResult = NativeDeviceAccessView | { issued: UserCenterIssuedToken } | { error: 'NATIVE_DEVICE_DENIED' | 'NATIVE_DEVICE_RATE_LIMITED' };
export interface NativeDeviceSnapshot {
  credential: NativeDeviceCredential | null; users: UserCenterUser[]; tokens: UserCenterTokenRecord[];
  leases: LauncherNetworkLease[]; accesses: LauncherProductUserAccess[];
}
export type NativeDeviceRecordKind = 'native-device-access' | 'iam-user' | 'iam-token' | 'launcher-network-lease' | 'launcher-product-user-access';
export interface NativeDeviceWrite { kind: NativeDeviceRecordKind; id: string; value: object }

/** Called under the product-network and deployment credential locks. No secret enters an audit record. */
export function changeNativeDeviceAccess(config: RuntimeConfig, input: NativeDeviceAccessInput, snapshot: NativeDeviceSnapshot, now = new Date()): { result: NativeDeviceAccessResult; writes: NativeDeviceWrite[] } {
  if (!['get', 'rotate', 'revoke', 'authenticate'].includes(input.action)
    || !/^[A-Za-z0-9_-]{3,128}$/.test(input.deploymentId) || !/^\d{9}$/.test(input.deviceCode)) throw new Error('Invalid native device access request');
  const writes: NativeDeviceWrite[] = [], previous = snapshot.credential;
  const view = (record = previous): NativeDeviceAccessView => ({ schemaVersion: 2, kind: 'native-device-access',
    deviceCode: record?.credentialVersion ? record.deviceCode : input.deviceCode, active: record?.active === true,
    credentialVersion: record?.credentialVersion ?? 0, updatedAt: record?.updatedAt ?? null, accessScope: 'published-services' });
  if (input.action === 'get') return { result: view(), writes };
  if (input.action === 'authenticate') {
    // A single persisted deployment bucket also counts wrong device codes. Restarting cannot reset guesses.
    const started = previous?.windowStartedAt ?? 0;
    const sameWindow = now.getTime() >= started && now.getTime() - started < 5 * 60_000;
    const attempts = sameWindow ? previous?.attempts ?? 0 : 0;
    if (attempts >= 20) return { result: { error: 'NATIVE_DEVICE_RATE_LIMITED' }, writes };
    const record: NativeDeviceCredential = { deploymentId: input.deploymentId, deviceCode: input.deviceCode, active: false,
      credentialVersion: 0, principalId: null, salt: null, passwordHash: null, updatedAt: now.toISOString(), ...previous,
      attempts: attempts + 1, windowStartedAt: sameWindow ? started : now.getTime() };
    writes.push({ kind: 'native-device-access', id: input.deploymentId, value: record });
    const validFormat = typeof input.password === 'string' && /^\d{12}$/.test(input.password);
    const actual = scryptSync(validFormat ? input.password! : '000000000000', record.salt ?? 'unconfigured-native-device', 32);
    const expected = record.passwordHash && /^[a-f0-9]{64}$/.test(record.passwordHash) ? Buffer.from(record.passwordHash, 'hex') : Buffer.alloc(32);
    if (!timingSafeEqual(actual, expected) || !validFormat || !record.active || record.deviceCode !== input.deviceCode)
      return { result: { error: 'NATIVE_DEVICE_DENIED' }, writes };
    // One short-lived nonhuman principal per connection. Its expiry also bounds capability-only leases.
    const principalId = `ndv_${randomUUID().replaceAll('-', '')}`, timestamp = now.toISOString();
    const user: UserCenterUser = { ...createUserCenterUser({ userId: principalId, account: principalId,
      displayName: '设备连接', roleIds: ['qp-native-device'], allowedAppIds: ['mx-h2i'] }, null, null, timestamp),
      nativeDevice: { deploymentId: input.deploymentId, deviceCode: input.deviceCode, credentialVersion: record.credentialVersion,
        accessExpiresAt: new Date(now.getTime() + 8 * 3600_000).toISOString() } };
    writes.push({ kind: 'iam-user', id: principalId, value: user });
    const { access } = buildLauncherProductUserAccess(config.environment, { productId: 'mx-h2i', userId: principalId, blocked: false, requestedBy: 'native-device' }, null, timestamp);
    writes.push({ kind: 'launcher-product-user-access', id: access.accessId, value: access });
    const issued = createUserCenterTokenRecord(config, { subjectKind: 'user', subjectId: user.userId,
      audience: 'mx-sdk', appId: 'mx-h2i', scopes: ['auth.read'], authProvider: 'native-device', ttlSeconds: 8 * 3600 }, `mx-v1-${randomBytes(24).toString('base64url')}`, now);
    writes.push({ kind: 'iam-token', id: issued.record.tokenHash, value: issued.record });
    return { result: { issued }, writes };
  }
  if (previous?.credentialVersion && previous.deviceCode !== input.deviceCode) throw new Error('Native device code does not match the existing deployment');
  const timestamp = now.toISOString();
  // Rotate into a fresh restricted principal. Old capabilities cannot renew a disabled generation.
  for (const user of snapshot.users.filter(item => item.nativeDevice?.deploymentId === input.deploymentId)) {
    writes.push({ kind: 'iam-user', id: user.userId, value: { ...user, status: 'disabled', webSessionsInvalidBefore: timestamp, updatedAt: timestamp } });
    const previousAccess = snapshot.accesses.find(item => item.productId === 'mx-h2i' && item.userId === user.userId) ?? null;
    const { access } = buildLauncherProductUserAccess(config.environment, { productId: 'mx-h2i', userId: user.userId, blocked: true, requestedBy: 'native-device' }, previousAccess, timestamp);
    writes.push({ kind: 'launcher-product-user-access', id: access.accessId, value: access });
    for (const token of snapshot.tokens.filter(item => item.subjectKind === 'user' && item.subjectId === user.userId && !item.revokedAt))
      writes.push({ kind: 'iam-token', id: token.tokenHash, value: { ...token, revokedAt: timestamp } });
    for (const lease of snapshot.leases.filter(item => item.userId === user.userId && item.status === 'active'))
      writes.push({ kind: 'launcher-network-lease', id: lease.leaseId, value: releaseLauncherNetworkLease(lease, { requestedBy: 'native-device' }, timestamp) });
  }
  const version = (previous?.credentialVersion ?? 0) + (input.action === 'rotate' ? 1 : 0);
  const password = input.action === 'rotate' ? Array.from({ length: 12 }, () => randomInt(10)).join('') : undefined;
  const salt = password ? randomBytes(16).toString('hex') : null;
  const credential: NativeDeviceCredential = { deploymentId: input.deploymentId, deviceCode: input.deviceCode, credentialVersion: version,
    active: Boolean(password), principalId: null, salt, passwordHash: password ? scryptSync(password, salt!, 32).toString('hex') : null,
    updatedAt: timestamp, attempts: 0, windowStartedAt: now.getTime() };
  writes.push({ kind: 'native-device-access', id: input.deploymentId, value: credential });
  return { result: { ...view(credential), ...(password ? { password } : {}) }, writes };
}
