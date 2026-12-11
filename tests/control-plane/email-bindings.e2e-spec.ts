import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../../apps/control-plane/src/app.module';
import { ConsoleTokens } from '../../apps/control-plane/src/config/console-tokens';
import { createControlPlaneDataSource } from '../../apps/control-plane/src/database/data-source';
import { emailAddress, EmailBindings, resolveEmailBinding } from '../../apps/control-plane/src/email/bindings';
import { requiredTestDatabaseUrl } from './test-database';

const db = createControlPlaneDataSource(requiredTestDatabaseUrl());
const tokens = new ConsoleTokens(db, '0'.repeat(64));
const user = { role: 'user', name: '邮箱绑定测试', purpose: '', enabled: true, expiresAt: null, datasetIds: [] };
const mail = new EmailBindings(db);
let app: NestFastifyApplication;
function request(secret: string, path = '', payload?: Record<string, unknown>) {
  return app.inject({ method: payload ? 'POST' : 'GET', url: '/v1/me/email' + path, headers: { authorization: 'Bearer ' + secret }, payload });
}

describe('console email bindings', () => {
  beforeAll(async () => {
    vi.stubEnv('MG_EMAIL_ACCOUNT', 'orders@example.com');
    await db.initialize();
    await db.dropDatabase();
    await db.runMigrations();
    app = await NestFactory.create(AppModule.register({ dataSource: db, adminTokenHash: '0'.repeat(64),
      nodeManager: { requestSelfCheck: vi.fn(), syncReadyVersion: vi.fn() } }), new FastifyAdapter(), { logger: false });
    await app.init();
  });
  beforeEach(async () => { await db.query("DELETE FROM console_tokens WHERE id<>'bootstrap-admin'"); });
  afterAll(async () => { vi.unstubAllEnvs(); await app?.close(); if (db.isInitialized) await db.destroy(); });

  it('keeps the dedicated intake account out of personal bindings and verification mail', async () => {
    const intake = 'ORDERS@Example.com';
    const { secret } = await tokens.create(user);
    const result = await request(secret, '/verification', { action: 'bind', address: intake });
    expect(result.statusCode).toBe(400);
    expect(await mail.nextVerification()).toBeUndefined();
    await expect(tokens.create({ ...user, email: intake })).rejects.toThrow('专用邮箱');
  });

  it('registers a personal email in the same transaction as token allocation and editing', async () => {
    const first = await tokens.create({ ...user, email: ' First+Orders@Example.com ' });
    expect(first.token.email).toBe('First+Orders@example.com');
    await expect(tokens.create({ ...user, email: 'First+Orders@EXAMPLE.com' })).rejects.toThrow();
    const list = await tokens.list();
    expect(list.filter(token => token.role === 'user')).toHaveLength(1);
    expect(list.find(token => token.id === first.token.id)).toMatchObject({ email: 'First+Orders@example.com' });
    const second = await tokens.create({ ...user, email: 'other@example.com' });
    await expect(tokens.update(first.token.id, { ...user, email: 'other@EXAMPLE.com', name: '失效的修改' })).rejects.toThrow();
    expect((await tokens.list()).find(token => token.id === first.token.id)).toMatchObject({ email: 'First+Orders@example.com', name: user.name });
    expect(await tokens.update(second.token.id, { ...user, purpose: '修改用途' })).toMatchObject({ email: 'other@example.com' });
    expect(await tokens.update(second.token.id, { ...user, email: null })).toMatchObject({ email: null });
    await expect(tokens.create({ ...user, role: 'admin', email: 'admin@example.com' })).rejects.toThrow();
  });

  it('accepts a verification request only from the signed-in personal token', async () => {
    const account = await tokens.create(user);
    const admin = await tokens.create({ ...user, role: 'admin' });
    expect((await request('invalid')).statusCode).toBe(401);
    expect((await request(admin.secret)).statusCode).toBe(403);
    expect((await request(account.secret)).json()).toEqual({serviceAddress: 'orders@example.com'});
    const result = await request(account.secret, '/verification', { action: 'bind', address: 'ui@example.com' });
    expect(result.statusCode, result.body).toBe(201);
    expect(result.json().pending).toMatchObject({ action: 'bind', address: 'ui@example.com' });
    expect(result.json().pending).not.toHaveProperty('code');
    expect((await request(account.secret)).json()).toEqual(result.json());
  });

  it('reserves a verification for one sender, retries the same code and consumes it only for its owner', async () => {
    const a = await tokens.create(user), b = await tokens.create(user);
    const issued = (await request(a.secret, '/verification', { action: 'bind', address: 'User+Plant@EXAMPLE.COM', tokenId: b.token.id })).json().pending;
    const claimed = (await Promise.all([mail.nextVerification(), mail.nextVerification()])).filter(row => !!row);
    expect(claimed).toHaveLength(1);
    const letter = claimed[0]!;
    expect(letter).toMatchObject({ id: issued.id, to: 'User+Plant@example.com', code: expect.stringMatching(/^\d{6}$/) });
    expect(await mail.verificationCurrent(issued.id)).toEqual(letter);
    await db.query("UPDATE email_verifications SET retry_after=clock_timestamp()-interval '1 second' WHERE id=$1", [issued.id]);
    expect(await mail.nextVerification()).toEqual(letter);
    const answer = { id: issued.id, code: letter.code, address: 'thief@example.com', tokenId: b.token.id };
    expect((await request(a.secret, '/confirm', answer)).statusCode).toBe(409);
    await mail.verificationSent(issued.id);
    expect(await mail.verificationCurrent(issued.id)).toBeUndefined();
    expect((await db.query('SELECT delivery_code FROM email_verifications WHERE id=$1', [issued.id]))[0].delivery_code).toBeNull();
    expect((await request(b.secret, '/confirm', answer)).statusCode).toBe(409);
    expect((await request(a.secret, '/confirm', answer)).json().binding).toMatchObject({ address: 'User+Plant@example.com' });
    expect(await resolveEmailBinding(db, 'User+Plant@Example.com')).toMatchObject({ tokenId: a.token.id });
    expect(await resolveEmailBinding(db, 'user+plant@example.com')).toBeUndefined();
    expect(await resolveEmailBinding(db, 'User+Plant@example.com', new Date('2000-01-01T00:00:00Z'))).toBeUndefined();
    expect((await request(a.secret, '/confirm', answer)).statusCode).toBe(409);
    expect((await request(b.secret, '/verification', { action: 'bind', address: letter.to })).statusCode).toBe(409);
    expect(JSON.stringify(await db.query('SELECT * FROM email_verifications'))).not.toContain(a.secret);
  });

  it('changes a binding only after verifying the new address and sends unbinding codes only to the current address', async () => {
    const a = await tokens.create({ ...user, email: 'old@example.com' });
    const original = await resolveEmailBinding(db, 'old@example.com');
    await request(a.secret, '/verification', { action: 'bind', address: 'new@example.com' });
    expect(await resolveEmailBinding(db, 'old@example.com')).toEqual(original);
    expect(await resolveEmailBinding(db, 'new@example.com')).toBeUndefined();
    const change = (await mail.nextVerification())!;
    expect(change.to).toBe('new@example.com');
    await mail.verificationSent(change.id);
    const bound = (await request(a.secret, '/confirm', { id: change.id, code: change.code })).json().binding;
    expect(bound.address).toBe('new@example.com');
    expect(bound.id).not.toBe(original!.id);
    expect(await resolveEmailBinding(db, 'old@example.com')).toBeUndefined();
    await db.query("UPDATE email_verifications SET created_at=created_at-interval '2 minutes' WHERE id=$1", [change.id]);
    expect((await request(a.secret, '/verification', { action: 'unbind', address: 'wrong@example.com' })).statusCode).toBe(400);
    const unlink = await request(a.secret, '/verification', { action: 'unbind' });
    expect(unlink.json().binding).toEqual(bound);
    const remove = (await mail.nextVerification())!;
    expect(remove.to).toBe('new@example.com');
    await mail.verificationSent(remove.id);
    expect((await request(a.secret, '/confirm', { id: remove.id, code: remove.code })).json().binding).toBeUndefined();
    expect(await resolveEmailBinding(db, 'new@example.com')).toBeUndefined();
    await tokens.update(a.token.id, { ...user, email: 'old@example.com' });
    expect((await resolveEmailBinding(db, 'old@example.com'))!.id).not.toBe(original!.id);
  });

  it('limits requests per recipient and token and closes a code after five invalid guesses', async () => {
    const a = await tokens.create(user), b = await tokens.create(user);
    const issue = (secret: string, address: string) => request(secret, '/verification', { action: 'bind', address });
    const issued = (await issue(a.secret, 'rate@example.com')).json().pending;
    expect((await issue(b.secret, 'rate@example.com')).statusCode).toBe(429);
    expect((await issue(a.secret, 'different@example.com')).statusCode).toBe(429);
    const code = (await mail.nextVerification())!.code;
    await mail.verificationSent(issued.id);
    for (let i = 0; i < 5; i++) {
      expect((await request(a.secret, '/confirm', { id: issued.id, code: code === '000000' ? '000001' : '000000' })).statusCode).toBe(400);
    }
    expect((await request(a.secret, '/confirm', { id: issued.id, code })).statusCode).toBe(409);
    for (let i = 1; i <= 6; i++) {
      await db.query("UPDATE email_verifications SET created_at=clock_timestamp()-interval '2 minutes' WHERE token_id=$1", [a.token.id]);
      expect((await issue(a.secret, 'rate@example.com')).statusCode).toBe(i < 6 ? 201 : 429);
    }
    expect((await issue(b.secret, 'rate@example.com')).statusCode).toBe(429);
  });

  it('rejects superseded and expired codes before delivery or confirmation', async () => {
    const a = await tokens.create(user);
    const issue = async (address: string) => (await request(a.secret, '/verification', { action: 'bind', address })).json().pending;
    const first = await issue('first@example.com');
    const stale = (await mail.nextVerification())!;
    await db.query("UPDATE email_verifications SET created_at=clock_timestamp()-interval '2 minutes' WHERE id=$1", [first.id]);
    const second = await issue('next@example.com');
    expect(await mail.verificationCurrent(first.id)).toBeUndefined();
    await mail.verificationSent(first.id);
    expect((await request(a.secret, '/confirm', { id: first.id, code: stale.code })).statusCode).toBe(409);
    const recent = (await mail.nextVerification())!;
    await db.query("UPDATE email_verifications SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [second.id]);
    expect(await mail.verificationCurrent(second.id)).toBeUndefined();
    await mail.verificationSent(second.id);
    expect((await request(a.secret, '/confirm', { id: second.id, code: recent.code })).statusCode).toBe(409);
    expect((await request(a.secret)).json().pending).toBeUndefined();
    expect(await mail.nextVerification()).toBeUndefined();
  });

  it('invalidates old origins and pending codes when a token is disabled, expires or rotates', async () => {
    for (const change of ['disable', 'expire', 'rotate']) {
      const address = change + '@example.com';
      const a = await tokens.create({ ...user, email: address });
      const issued = (await request(a.secret, '/verification', { action: 'unbind' })).json().pending;
      expect(await mail.verificationCurrent(issued.id)).toMatchObject({ to: address });
      if (change === 'disable') {
        const disabled = await tokens.update(a.token.id, { ...user, email: address, enabled: false });
        expect(disabled).toMatchObject({ status: 'disabled', email: null });
      }
      else if (change === 'expire') {
        await tokens.update(a.token.id, { ...user, expiresAt: new Date(Date.now() + 240).toISOString() });
        await db.query('SELECT pg_sleep(0.30)');
      } else await db.query('UPDATE console_tokens SET secret_hash=$2 WHERE id=$1', [a.token.id, '1'.repeat(64)]);
      expect(await resolveEmailBinding(db, address)).toBeUndefined();
      expect(await mail.verificationCurrent(issued.id)).toBeUndefined();
      expect(await mail.nextVerification()).toBeUndefined();
      await tokens.update(a.token.id, user);
      expect(await resolveEmailBinding(db, address)).toBeUndefined();
      expect(await mail.verificationCurrent(issued.id)).toBeUndefined();
    }
  });

  it('never replaces a different token’s binding when two verified requests race for one address', async () => {
    const a = await tokens.create(user), b = await tokens.create({ ...user, email: 'keep@example.com' });
    const address = 'race@example.com';
    const verify = async (secret: string) => {
      const { pending } = (await request(secret, '/verification', { action: 'bind', address })).json();
      const delivery = (await mail.nextVerification())!;
      await mail.verificationSent(delivery.id);
      return { id: pending.id, code: delivery.code };
    };
    const first = await verify(a.secret);
    await db.query("UPDATE email_verifications SET created_at=clock_timestamp()-interval '2 minutes' WHERE id=$1", [first.id]);
    const second = await verify(b.secret);
    const replies = await Promise.all([request(a.secret, '/confirm', first), request(b.secret, '/confirm', second)]);
    expect(replies.map(r => r.statusCode).sort()).toEqual([201, 409]);
    expect(await resolveEmailBinding(db, address)).toMatchObject({ tokenId: replies[0].statusCode === 201 ? a.token.id : b.token.id });
    if (replies[0].statusCode === 201) expect(await resolveEmailBinding(db, 'keep@example.com')).toMatchObject({ tokenId: b.token.id });
  });

  it('permanently cancels pending claims when an administrator assigns their target address', async () => {
    const claimant = await tokens.create(user), assigned = await tokens.create(user);
    const address = 'assigned@example.com';
    const issued = (await request(claimant.secret, '/verification', { action: 'bind', address })).json().pending;
    const stale = (await mail.nextVerification())!;
    await mail.verificationSent(issued.id);
    await tokens.update(assigned.token.id, { ...user, email: address });
    await tokens.update(assigned.token.id, { ...user, email: null });
    expect((await request(claimant.secret, '/confirm', { id: issued.id, code: stale.code })).statusCode).toBe(409);
    expect(await resolveEmailBinding(db, address)).toBeUndefined();
  });

  it('canonicalizes IDN domains without collapsing distinct sender mailboxes', () => {
    expect(emailAddress(' 帐号+Orders@例子.公司 ')).toBe('帐号+Orders@xn--fsqu00a.xn--55qx5d');
    expect(emailAddress('"Case @ Mail"@EXAMPLE.COM')).toBe('"Case @ Mail"@example.com');
    for (const invalid of ['Name <a@example.com>', 'a@example.com, b@example.com', 'a@example.com\r\n', 'a..b@example.com', ['a@example.com']]) {
      expect(() => emailAddress(invalid)).toThrow();
    }
  });
});
