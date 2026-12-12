import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { fixture } from './identity-fixture';
import { createDatabase } from '../../src/lib/server/db/client';
import {
	acceptInvitation,
	createInvitation,
	createPerson,
	peopleSettings,
	recreateInvitation,
	revokeInvitation,
	setGrant,
	setSiteRole,
	revokeMember,
	updatePendingMember
} from '../../src/lib/server/invitations';
import {
	eligibleListMembers,
	requireMember,
	requireAdministrator,
	requireCollaborator,
	resolveActor
} from '../../src/lib/server/access';

let context: ReturnType<typeof fixture>;
afterEach(() => context?.connection.close());
describe('Google invitation boundary', () => {
	it('does not bootstrap a first visitor or promote a second configured identity', () => {
		context = fixture();
		const { connection } = context;
		connection.sqlite.prepare('DELETE FROM application_settings').run();
		expect(
			resolveActor(connection, 'session-other', { administratorEmail: 'admin@example.test' })
		).toMatchObject({ administrator: false, member: false });
		expect(connection.sqlite.prepare('SELECT * FROM application_settings').all()).toHaveLength(0);
		expect(
			resolveActor(connection, 'session-admin', { administratorGoogleSubject: 'google-admin' })
		).toMatchObject({ administrator: true });
		expect(
			resolveActor(connection, 'session-other', { administratorEmail: 'other@example.test' })
		).toMatchObject({ administrator: false });
	});
	it('admits only the intended verified email once and stores only a token digest', () => {
		context = fixture();
		const { connection, admin, actor } = context;
		expect(() => requireMember(connection, actor('guest'))).toThrow();
		const invite = createInvitation(connection, admin, {
			email: ' Guest@Example.Test ',
			grants: [{ listId: 'visible', role: 'contributor' }]
		});
		expect(
			JSON.stringify(connection.sqlite.prepare('SELECT * FROM invitations').get())
		).not.toContain(invite.token);
		expect(() => acceptInvitation(connection, actor('other'), invite.token)).toThrow();
		acceptInvitation(connection, actor('guest'), invite.token);
		expect(requireMember(connection, actor('guest')).userId).toBe('guest');
		expect(() => acceptInvitation(connection, actor('guest'), invite.token)).toThrow();
		expect(() => requireAdministrator(connection, actor('guest'))).toThrow();
	});
	it('rejects expired invitations and unverified identities without creating accepted membership', () => {
		context = fixture();
		const { connection, admin, actor } = context;
		const invite = createInvitation(connection, admin, { email: 'guest@example.test', grants: [] });
		connection.sqlite.prepare('UPDATE invitations SET expires_at = 0').run();
		expect(() => acceptInvitation(connection, actor('guest'), invite.token)).toThrow();
		expect(actor('guest').member).toBe(false);
		connection.sqlite.prepare('UPDATE user SET email_verified = 0 WHERE id = ?').run('guest');
		expect(actor('guest')).toBeNull();
		expect(
			connection.sqlite
				.prepare('SELECT * FROM household_members WHERE accepted_at IS NOT NULL')
				.all()
		).toHaveLength(0);
		expect(connection.sqlite.prepare('SELECT * FROM household_members').all()).toHaveLength(1);
	});
	it('binds exactly one configured Google subject and rechecks revoked sessions and grants', () => {
		context = fixture();
		const { connection, admin, actor } = context;
		const invite = createInvitation(connection, admin, {
			email: 'guest@example.test',
			grants: [{ listId: 'visible', role: 'buyer' }]
		});
		acceptInvitation(connection, actor('guest'), invite.token);
		expect(() => requireAdministrator(connection, actor('other'))).toThrow();
		connection.sqlite
			.prepare('UPDATE user SET email = ? WHERE id = ?')
			.run('changed@example.test', 'admin');
		expect(actor('admin')?.administrator).toBe(true);
		setGrant(connection, admin, 'guest', { listId: 'visible', role: 'viewer' });
		const stale = actor('guest');
		revokeMember(connection, admin, 'guest');
		expect(() => requireMember(connection, stale)).toThrow();
		expect(actor('guest')).toBeNull();
	});
	it('manages site-wide RBAC invitations, direct role updates on signed-in guests, redundant grant cleanup, and super-admin guards', () => {
		context = fixture();
		const { connection, admin, actor } = context;
		// Signed-in verified Google users appear in peopleSettings even before accepting an invitation
		const initialPeople = peopleSettings(connection, admin);
		expect(initialPeople.superAdministrator?.id).toBe('admin');
		expect(initialPeople.people).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: 'guest', role: 'guest', member: false }),
				expect.objectContaining({ id: 'other', role: 'guest', member: false })
			])
		);

		// Invite as site-wide buyer with extra list collaborator grant
		const buyerInvite = createInvitation(connection, admin, {
			email: 'guest@example.test',
			role: 'buyer',
			grants: [
				{ listId: 'visible', role: 'collaborator' },
				{ listId: 'secret', role: 'buyer' }
			]
		});
		acceptInvitation(connection, actor('guest'), buyerInvite.token);
		expect(actor('guest')).toMatchObject({
			siteRole: 'buyer',
			buyer: true,
			collaborator: false,
			administrator: false
		});
		// Redundant buyer grant on 'secret' is cleaned up while collaborator grant on 'visible' is preserved
		expect(peopleSettings(connection, admin).grants).toEqual([
			{ userId: 'guest', listId: 'visible', role: 'contributor' }
		]);

		// Admin can directly set a signed-in user's site role without requiring an invitation link first
		setSiteRole(connection, admin, 'other', 'collaborator');
		expect(requireCollaborator(connection, actor('other')).siteRole).toBe('collaborator');
		setSiteRole(connection, admin, 'other', 'administrator');
		expect(requireAdministrator(connection, actor('other')).superAdministrator).toBe(false);

		// Secondary admin cannot modify or revoke super admin or demote/revoke themselves
		const secondary = actor('other')!;
		expect(() => setSiteRole(connection, secondary, 'admin', 'guest')).toThrow();
		expect(() => revokeMember(connection, secondary, 'admin')).toThrow();
		expect(() => setSiteRole(connection, secondary, 'other', 'guest')).toThrow();
		expect(() => revokeMember(connection, secondary, 'other')).toThrow();

		// Super admin can demote secondary admin and promote guest to collaborator (cleaning up list grants)
		setSiteRole(connection, admin, 'other', 'guest');
		expect(() => requireAdministrator(connection, actor('other'))).toThrow();
		setSiteRole(connection, admin, 'guest', 'collaborator');
		expect(peopleSettings(connection, admin).grants).toEqual([]);
	});
	it('prevents dormant list grants on site-wide roles and does not promote non-members when clearing a grant', () => {
		context = fixture();
		const { connection, admin, actor } = context;
		// Clearing a null grant for a non-member does not promote them to member: true
		setGrant(connection, admin, 'guest', { listId: 'visible', role: null });
		expect(actor('guest')).toMatchObject({ member: false, siteRole: 'guest' });
		expect(() => requireMember(connection, actor('guest'))).toThrow();

		// Site-wide collaborator/admin reject list grants cleanly
		setSiteRole(connection, admin, 'guest', 'collaborator');
		expect(() =>
			setGrant(connection, admin, 'guest', { listId: 'visible', role: 'viewer' })
		).toThrow();
		setSiteRole(connection, admin, 'guest', 'administrator');
		expect(() =>
			setGrant(connection, admin, 'guest', { listId: 'visible', role: 'contributor' })
		).toThrow();

		// Site-wide buyer rejects redundant buyer/viewer grants while allowing list collaborator
		setSiteRole(connection, admin, 'guest', 'buyer');
		expect(() =>
			setGrant(connection, admin, 'guest', { listId: 'visible', role: 'buyer' })
		).toThrow();
		expect(() =>
			setGrant(connection, admin, 'guest', { listId: 'visible', role: 'viewer' })
		).toThrow();
		setGrant(connection, admin, 'guest', { listId: 'visible', role: 'collaborator' });
		setSiteRole(connection, admin, 'guest', 'guest');
		expect(peopleSettings(connection, admin).grants).toEqual([
			{ userId: 'guest', listId: 'visible', role: 'contributor' }
		]);
	});
	it('persists name-only and pending RBAC people, overrides temp name on first login, and recreates 7-day invitations', () => {
		context = fixture();
		const { connection, admin, actor } = context;
		connection.sqlite
			.prepare('UPDATE user SET name = ? WHERE id = ?')
			.run('Margaret Smith', 'guest');

		const granddad = createPerson(connection, admin, {
			name: 'Granddad',
			grants: [{ listId: 'visible', role: 'viewer' }]
		});
		expect(granddad.token).toBeNull();
		expect(eligibleListMembers(connection, admin, 'visible')).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: granddad.memberId,
					name: 'Granddad',
					email: null,
					role: 'viewer',
					accepted: false
				})
			])
		);
		updatePendingMember(connection, admin, granddad.memberId, {
			name: 'Grandpa Bob',
			email: 'other@example.test'
		});
		const bobInvite = recreateInvitation(connection, admin, granddad.memberId);
		expect(bobInvite.expiresAt - Date.now()).toBeGreaterThan(6 * 24 * 3600000);
		expect(bobInvite.expiresAt - Date.now()).toBeLessThanOrEqual(7 * 24 * 3600000);

		const guestInvite = createPerson(connection, admin, {
			name: 'Temp Aunt',
			email: 'guest@example.test',
			role: 'buyer',
			grants: [{ listId: 'visible', role: 'collaborator' }]
		});
		expect(() =>
			createPerson(connection, admin, { email: 'GUEST@example.test', grants: [] })
		).toThrow(/already exists/i);
		expect(() =>
			createPerson(connection, admin, { email: 'admin@example.test', grants: [] })
		).toThrow(/super administrator/i);

		setSiteRole(connection, admin, guestInvite.memberId, 'guest');
		setGrant(connection, admin, guestInvite.memberId, { listId: 'secret', role: 'buyer' });
		expect(peopleSettings(connection, admin).people).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: guestInvite.memberId,
					name: 'Temp Aunt',
					role: 'guest',
					member: false,
					pending: true,
					activeInvitation: { id: guestInvite.id, expiresAt: guestInvite.expiresAt }
				})
			])
		);

		revokeInvitation(connection, admin, guestInvite.id!);
		expect(() => acceptInvitation(connection, actor('guest'), guestInvite.token!)).toThrow();
		expect(peopleSettings(connection, admin).people).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: guestInvite.memberId,
					name: 'Temp Aunt',
					pending: true,
					activeInvitation: null
				})
			])
		);

		const recreated = recreateInvitation(connection, admin, guestInvite.memberId);
		const superseded = recreateInvitation(connection, admin, guestInvite.memberId);
		expect(() => acceptInvitation(connection, actor('guest'), recreated.token)).toThrow();

		acceptInvitation(connection, actor('guest'), superseded.token);
		const acceptedGuest = requireMember(connection, actor('guest'));
		expect(acceptedGuest.userId).toBe('guest');
		expect(acceptedGuest.name).toBe('Margaret Smith');
		expect(acceptedGuest.siteRole).toBe('guest');
		expect(peopleSettings(connection, admin).people).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: 'guest',
					name: 'Margaret Smith',
					email: 'guest@example.test',
					member: true,
					pending: false,
					activeInvitation: null
				})
			])
		);
		expect(
			connection.sqlite
				.prepare('SELECT list_id AS listId, role FROM grants WHERE user_id = ? ORDER BY list_id')
				.all('guest')
		).toEqual([
			{ listId: 'secret', role: 'buyer' },
			{ listId: 'visible', role: 'contributor' }
		]);
		expect(() => recreateInvitation(connection, admin, 'guest')).toThrow(/already signed in/i);
	});
	it('migrates pre-0009 RBAC accepted members and pending invitations without breaking foreign keys', () => {
		const migrated = createDatabase({ filename: ':memory:' });
		try {
			for (const file of [
				'0000_catalogue.sql',
				'0001_identity-and-invitations.sql',
				'0002_product-identification.sql',
				'0003_gemini-capture.sql',
				'0004_catalogue-actions.sql',
				'0005_list-lifecycle.sql',
				'0006_photo-shopping-links.sql',
				'0007_rbac-permissions.sql',
				'0008_coupon-code.sql'
			]) {
				const sql = readFileSync(resolve('drizzle', file), 'utf8');
				for (const stmt of sql.split('--> statement-breakpoint')) {
					if (stmt.trim()) migrated.sqlite.exec(stmt);
				}
			}
			const now = Date.now();
			migrated.sqlite
				.prepare(
					'INSERT INTO user (id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,1,?,?)'
				)
				.run('admin', 'Super Admin', 'Admin@Example.test', now, now);
			migrated.sqlite
				.prepare(
					'INSERT INTO application_settings (id,administrator_id,administrator_google_subject) VALUES (1,?,?)'
				)
				.run('admin', 'google-admin');
			migrated.sqlite
				.prepare(
					'INSERT INTO user (id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,1,?,?)'
				)
				.run('u1', '   ', 'Alice@Example.test', now, now);
			migrated.sqlite
				.prepare(
					'INSERT INTO household_members (user_id,google_subject,accepted_at,role) VALUES (?,?,?,?)'
				)
				.run('u1', 'google-u1', 100, 'collaborator');
			migrated.sqlite.exec(
				"INSERT INTO recipients (id,name) VALUES ('child','Child'); INSERT INTO lists (id,recipient_id,name,occasion) VALUES ('list1','child','List 1','Birthday'),('list2','child','List 2','Christmas');"
			);
			const insertInvite = migrated.sqlite.prepare(
				'INSERT INTO invitations (id,token_hash,email,role,grants_json,expires_at,accepted_at,created_at) VALUES (?,?,?,?,?,?,?,?)'
			);
			insertInvite.run(
				'inv-admin',
				'hash-admin',
				'admin@example.test',
				'guest',
				'[]',
				now + 10000,
				null,
				150
			);
			insertInvite.run(
				'inv-u1-extra',
				'hash-u1-extra',
				'alice@example.test',
				'guest',
				JSON.stringify([{ listId: 'list1', role: 'viewer' }]),
				now + 10000,
				null,
				160
			);
			insertInvite.run(
				'inv-a-older',
				'hash-older',
				' Pending@Example.test ',
				'guest',
				JSON.stringify([{ listId: 'list2', role: 'viewer' }]),
				now + 10000,
				null,
				180
			);
			insertInvite.run(
				'inv-b-newer',
				'hash-newer',
				'pending@example.test',
				'buyer',
				JSON.stringify([
					{ listId: 'list1', role: 'contributor' },
					{ listId: 'list2', role: 'viewer' }
				]),
				now + 10000,
				null,
				220
			);
			insertInvite.run(
				'inv-expired',
				'hash-expired',
				'expired@example.test',
				'guest',
				JSON.stringify([{ listId: 'list2', role: 'viewer' }]),
				0,
				null,
				190
			);
			const migration0009 = readFileSync(resolve('drizzle', '0009_persistent-members.sql'), 'utf8');
			migrated.sqlite
				.transaction(() => {
					for (const stmt of migration0009.split('--> statement-breakpoint')) {
						if (stmt.trim()) migrated.sqlite.exec(stmt);
					}
				})
				.immediate();
			expect(migrated.sqlite.pragma('quick_check', { simple: true })).toBe('ok');
			expect(migrated.sqlite.pragma('foreign_key_check')).toEqual([]);
			expect(
				migrated.sqlite
					.prepare(
						'SELECT id,user_id,email,name,role,accepted_at FROM household_members ORDER BY email'
					)
					.all()
			).toEqual([
				{
					id: 'u1',
					user_id: 'u1',
					email: 'alice@example.test',
					name: 'alice@example.test',
					role: 'collaborator',
					accepted_at: 100
				},
				{
					id: 'pending-inv-expired',
					user_id: null,
					email: 'expired@example.test',
					name: 'expired@example.test',
					role: 'guest',
					accepted_at: null
				},
				{
					id: 'pending-inv-a-older',
					user_id: null,
					email: 'pending@example.test',
					name: 'pending@example.test',
					role: 'buyer',
					accepted_at: null
				}
			]);
			expect(
				migrated.sqlite
					.prepare('SELECT user_id,list_id,role FROM grants ORDER BY user_id,list_id')
					.all()
			).toEqual([
				{ user_id: 'pending-inv-a-older', list_id: 'list1', role: 'contributor' },
				{ user_id: 'pending-inv-expired', list_id: 'list2', role: 'viewer' }
			]);
			expect(
				migrated.sqlite.prepare('SELECT id,member_id,email FROM invitations ORDER BY id').all()
			).toEqual([
				{ id: 'inv-a-older', member_id: 'pending-inv-a-older', email: 'pending@example.test' },
				{ id: 'inv-b-newer', member_id: 'pending-inv-a-older', email: 'pending@example.test' },
				{ id: 'inv-expired', member_id: 'pending-inv-expired', email: 'expired@example.test' }
			]);
		} finally {
			migrated.close();
		}
	});
});
