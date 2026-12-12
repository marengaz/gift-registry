import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseConnection } from './db/client';
import {
	AccessError,
	normaliseEmail,
	requireAdministrator,
	requireAuthenticated,
	type Actor,
	type ListRole,
	type SiteRole
} from './access';
export type ListGrant = { listId: string; role: ListRole };
const INVITATION_TTL_MS = 7 * 24 * 3600000;
const digest = (token: string) => createHash('sha256').update(token).digest('hex');

export function normaliseListRole(role: string): ListRole {
	if (role === 'collaborator' || role === 'contributor') return 'contributor';
	if (role === 'buyer') return 'buyer';
	if (role === 'viewer') return 'viewer';
	throw new AccessError(400, 'Choose a valid list permission.');
}
export function validateSiteRole(role: unknown): SiteRole {
	if (role === 'administrator' || role === 'collaborator' || role === 'buyer' || role === 'guest')
		return role;
	throw new AccessError(400, 'Choose a valid site permission.');
}
function parseEmail(raw: string): string {
	const email = normaliseEmail(raw);
	if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
		throw new AccessError(400, 'Enter an email address.');
	return email;
}
function assertEmailAvailable(
	connection: DatabaseConnection,
	email: string,
	excludeMemberId?: string
) {
	const superAdmin = connection.sqlite
		.prepare(
			'SELECT u.email FROM application_settings s JOIN user u ON u.id=s.administrator_id WHERE s.id=1'
		)
		.get() as { email: string } | undefined;
	if (superAdmin && normaliseEmail(superAdmin.email) === email)
		throw new AccessError(400, 'The super administrator already has access.');
	const existing = connection.sqlite
		.prepare('SELECT id FROM household_members WHERE email=?')
		.get(email) as { id: string } | undefined;
	if (existing && existing.id !== excludeMemberId)
		throw new AccessError(409, 'A person with this email already exists.');
}
function validateGrants(
	connection: DatabaseConnection,
	grants: { listId: string; role: string }[]
): ListGrant[] {
	if (!Array.isArray(grants)) throw new AccessError(400, 'Choose list permissions.');
	const seen = new Set<string>();
	const normalised: ListGrant[] = [];
	for (const grant of grants) {
		let role: ListRole | null = null;
		try {
			role = grant ? normaliseListRole(grant.role) : null;
		} catch {
			role = null;
		}
		if (
			!grant ||
			!role ||
			seen.has(grant.listId) ||
			!connection.sqlite
				.prepare('SELECT 1 FROM lists WHERE id=? AND archived_at IS NULL AND deleted_at IS NULL')
				.get(grant.listId)
		)
			throw new AccessError(400, 'Choose each active list once with a valid role.');
		seen.add(grant.listId);
		normalised.push({ listId: grant.listId, role });
	}
	return normalised;
}
function superAdministratorId(connection: DatabaseConnection): string | null {
	const row = connection.sqlite
		.prepare('SELECT administrator_id AS id FROM application_settings WHERE id=1')
		.get() as { id: string } | undefined;
	return row?.id ?? null;
}
function ensureHouseholdMember(connection: DatabaseConnection, userId: string) {
	if (connection.sqlite.prepare('SELECT 1 FROM household_members WHERE id=?').get(userId)) return;
	const identity = connection.sqlite
		.prepare(
			`SELECT u.name,u.email,a.account_id AS googleSubject FROM user u JOIN account a ON a.user_id=u.id AND a.provider_id='google' WHERE u.id=? AND u.email_verified=1`
		)
		.get(userId) as { name: string; email: string; googleSubject: string } | undefined;
	if (!identity) throw new AccessError(400, 'Choose an existing family member.');
	const email = normaliseEmail(identity.email);
	const existingByEmail = connection.sqlite
		.prepare('SELECT id FROM household_members WHERE email=?')
		.get(email) as { id: string } | undefined;
	if (existingByEmail) throw new AccessError(409, 'A person with this email already exists.');
	const now = Date.now();
	connection.sqlite
		.prepare(
			"INSERT INTO household_members (id,user_id,google_subject,email,name,accepted_at,created_at,role) VALUES (?,?,?,?,?,?,?,'guest') ON CONFLICT(id) DO NOTHING"
		)
		.run(userId, userId, identity.googleSubject, email, identity.name.trim() || email, now, now);
}
function verifiedGoogleUserExists(connection: DatabaseConnection, userId: string): boolean {
	return !!connection.sqlite
		.prepare(
			`SELECT 1 FROM user u JOIN account a ON a.user_id=u.id AND a.provider_id='google' WHERE u.id=? AND u.email_verified=1`
		)
		.get(userId);
}
function cleanupRedundantGrants(connection: DatabaseConnection, memberId: string, role: SiteRole) {
	if (role === 'administrator' || role === 'collaborator')
		connection.sqlite.prepare('DELETE FROM grants WHERE user_id=?').run(memberId);
	else if (role === 'buyer')
		connection.sqlite
			.prepare("DELETE FROM grants WHERE user_id=? AND role IN ('buyer','viewer')")
			.run(memberId);
}

export function createPerson(
	connection: DatabaseConnection,
	actor: Actor,
	input: {
		name?: string;
		email?: string | null;
		role?: SiteRole;
		grants: { listId: string; role: string }[];
	}
) {
	requireAdministrator(connection, actor);
	const role = validateSiteRole(input.role ?? 'guest');
	const validatedGrants = validateGrants(connection, input.grants);
	const grants =
		role === 'administrator' || role === 'collaborator'
			? []
			: role === 'buyer'
				? validatedGrants.filter((item) => item.role === 'contributor')
				: validatedGrants;
	const email =
		input.email !== undefined && input.email !== null && input.email.trim() !== ''
			? parseEmail(input.email)
			: null;
	const name = input.name?.trim() || email || '';
	if (!name) throw new AccessError(400, 'Enter a name or Google email.');
	return connection.sqlite
		.transaction(() => {
			if (email) assertEmailAvailable(connection, email);
			const memberId = randomUUID();
			const now = Date.now();
			connection.sqlite
				.prepare(
					'INSERT INTO household_members (id,user_id,google_subject,email,name,accepted_at,created_at,role) VALUES (?,NULL,NULL,?,?,NULL,?,?)'
				)
				.run(memberId, email, name, now, role);
			const insertGrant = connection.sqlite.prepare(
				'INSERT INTO grants (user_id,list_id,role) VALUES (?,?,?) ON CONFLICT(user_id,list_id) DO UPDATE SET role=excluded.role'
			);
			for (const grant of grants) insertGrant.run(memberId, grant.listId, grant.role);
			if (!email) return { memberId, id: null, token: null, expiresAt: null };
			const token = randomBytes(32).toString('base64url');
			const id = randomUUID();
			const expiresAt = now + INVITATION_TTL_MS;
			connection.sqlite
				.prepare(
					'INSERT INTO invitations (id,member_id,token_hash,email,expires_at,created_at) VALUES (?,?,?,?,?,?)'
				)
				.run(id, memberId, digest(token), email, expiresAt, now);
			return { memberId, id, token, expiresAt };
		})
		.immediate();
}

export function createInvitation(
	connection: DatabaseConnection,
	actor: Actor,
	input: {
		email: string;
		name?: string;
		role?: SiteRole;
		grants: { listId: string; role: string }[];
	}
) {
	const email = parseEmail(input.email);
	const result = createPerson(connection, actor, {
		name: input.name,
		email,
		role: input.role,
		grants: input.grants
	});
	return {
		memberId: result.memberId,
		id: result.id!,
		token: result.token!,
		expiresAt: result.expiresAt!
	};
}

export function updatePendingMember(
	connection: DatabaseConnection,
	actor: Actor,
	memberId: string,
	input: { name?: string; email?: string | null }
) {
	requireAdministrator(connection, actor);
	return connection.sqlite
		.transaction(() => {
			const member = connection.sqlite
				.prepare('SELECT id,email,name,accepted_at AS acceptedAt FROM household_members WHERE id=?')
				.get(memberId) as
				{ id: string; email: string | null; name: string; acceptedAt: number | null } | undefined;
			if (!member) throw new AccessError(404, 'Person not found.');
			if (member.acceptedAt !== null)
				throw new AccessError(400, 'Signed-in members use their Google account name and email.');
			const nextName =
				input.name !== undefined
					? (() => {
							const trimmed = input.name.trim();
							if (!trimmed) throw new AccessError(400, 'Enter a name.');
							return trimmed;
						})()
					: member.name;
			const nextEmail =
				input.email === undefined
					? member.email
					: input.email === null || input.email.trim() === ''
						? null
						: parseEmail(input.email);
			if (nextEmail) assertEmailAvailable(connection, nextEmail, memberId);
			connection.sqlite
				.prepare('UPDATE household_members SET name=?,email=? WHERE id=?')
				.run(nextName, nextEmail, memberId);
			if (nextEmail !== member.email)
				connection.sqlite
					.prepare('DELETE FROM invitations WHERE member_id=? AND accepted_at IS NULL')
					.run(memberId);
		})
		.immediate();
}

export function recreateInvitation(
	connection: DatabaseConnection,
	actor: Actor,
	memberId: string,
	input?: { email?: string }
) {
	requireAdministrator(connection, actor);
	return connection.sqlite
		.transaction(() => {
			const member = connection.sqlite
				.prepare('SELECT id,email,accepted_at AS acceptedAt FROM household_members WHERE id=?')
				.get(memberId) as
				{ id: string; email: string | null; acceptedAt: number | null } | undefined;
			if (!member) throw new AccessError(404, 'Person not found.');
			if (member.acceptedAt !== null)
				throw new AccessError(400, 'This person has already signed in.');
			let email = member.email;
			if (input?.email !== undefined) {
				email = parseEmail(input.email);
				assertEmailAvailable(connection, email, memberId);
				connection.sqlite
					.prepare('UPDATE household_members SET email=? WHERE id=?')
					.run(email, memberId);
			}
			if (!email)
				throw new AccessError(400, 'Add a Google email address before creating an invitation.');
			connection.sqlite
				.prepare('DELETE FROM invitations WHERE member_id=? AND accepted_at IS NULL')
				.run(memberId);
			const now = Date.now();
			const token = randomBytes(32).toString('base64url');
			const id = randomUUID();
			const expiresAt = now + INVITATION_TTL_MS;
			connection.sqlite
				.prepare(
					'INSERT INTO invitations (id,member_id,token_hash,email,expires_at,created_at) VALUES (?,?,?,?,?,?)'
				)
				.run(id, memberId, digest(token), email, expiresAt, now);
			return { memberId, id, token, expiresAt };
		})
		.immediate();
}

export function acceptInvitation(connection: DatabaseConnection, actor: Actor, token: string) {
	return connection.sqlite
		.transaction(() => {
			const fresh = requireAuthenticated(connection, actor);
			const now = Date.now();
			const invitation = connection.sqlite
				.prepare(
					'SELECT id,member_id AS memberId,email FROM invitations WHERE token_hash=? AND accepted_at IS NULL AND expires_at>?'
				)
				.get(digest(token), now) as { id: string; memberId: string; email: string } | undefined;
			if (!invitation || normaliseEmail(fresh.email) !== invitation.email)
				throw new AccessError(
					403,
					'This invitation is unavailable or belongs to a different Google email.'
				);
			if (fresh.superAdministrator)
				throw new AccessError(400, 'The super administrator already has access.');
			const member = connection.sqlite
				.prepare('SELECT id,email,role,accepted_at AS acceptedAt FROM household_members WHERE id=?')
				.get(invitation.memberId) as
				{ id: string; email: string | null; role: SiteRole; acceptedAt: number | null } | undefined;
			if (!member || member.acceptedAt !== null || member.email !== invitation.email)
				throw new AccessError(
					403,
					'This invitation is unavailable or belongs to a different Google email.'
				);
			if (
				connection.sqlite
					.prepare('SELECT 1 FROM household_members WHERE user_id=? OR google_subject=?')
					.get(fresh.userId, fresh.googleSubject)
			)
				throw new AccessError(409, 'This Google account is already a household member.');
			const previousId = member.id;
			const acceptedEmail = normaliseEmail(fresh.email);
			const acceptedName = fresh.name.trim() || acceptedEmail;
			const siteRole = validateSiteRole(member.role ?? 'guest');
			connection.sqlite
				.prepare(
					'UPDATE household_members SET id=?,user_id=?,google_subject=?,email=?,name=?,accepted_at=? WHERE id=? AND accepted_at IS NULL'
				)
				.run(
					fresh.userId,
					fresh.userId,
					fresh.googleSubject,
					acceptedEmail,
					acceptedName,
					now,
					previousId
				);
			if (previousId !== fresh.userId) {
				connection.sqlite
					.prepare('UPDATE entries SET buyer_id=? WHERE buyer_id=?')
					.run(fresh.userId, previousId);
				connection.sqlite
					.prepare('UPDATE allocation_history SET from_buyer_id=? WHERE from_buyer_id=?')
					.run(fresh.userId, previousId);
				connection.sqlite
					.prepare('UPDATE allocation_history SET to_buyer_id=? WHERE to_buyer_id=?')
					.run(fresh.userId, previousId);
			}
			cleanupRedundantGrants(connection, fresh.userId, siteRole);
			connection.sqlite
				.prepare('UPDATE invitations SET accepted_at=? WHERE id=? AND accepted_at IS NULL')
				.run(now, invitation.id);
			connection.sqlite
				.prepare('DELETE FROM invitations WHERE member_id=? AND accepted_at IS NULL')
				.run(fresh.userId);
			return { accepted: true };
		})
		.immediate();
}

export function setSiteRole(
	connection: DatabaseConnection,
	actor: Actor,
	memberId: string,
	role: SiteRole
) {
	const nextRole = validateSiteRole(role);
	connection.sqlite
		.transaction(() => {
			const admin = requireAdministrator(connection, actor);
			if (memberId === superAdministratorId(connection))
				throw new AccessError(400, 'The super administrator permission cannot be changed.');
			if (memberId === admin.userId && nextRole !== 'administrator')
				throw new AccessError(400, 'You cannot remove your own administrator access.');
			ensureHouseholdMember(connection, memberId);
			connection.sqlite
				.prepare('UPDATE household_members SET role=? WHERE id=?')
				.run(nextRole, memberId);
			cleanupRedundantGrants(connection, memberId, nextRole);
		})
		.immediate();
}

export function setGrant(
	connection: DatabaseConnection,
	actor: Actor,
	memberId: string,
	grant: { listId: string; role: string | null }
) {
	connection.sqlite
		.transaction(() => {
			requireAdministrator(connection, actor);
			if (memberId === superAdministratorId(connection))
				throw new AccessError(400, 'The super administrator already has access to all lists.');
			if (grant.role === null) {
				const existsInMembers = !!connection.sqlite
					.prepare('SELECT 1 FROM household_members WHERE id=?')
					.get(memberId);
				if (!existsInMembers && !verifiedGoogleUserExists(connection, memberId))
					throw new AccessError(400, 'Choose an existing family member.');
				connection.sqlite
					.prepare('DELETE FROM grants WHERE user_id=? AND list_id=?')
					.run(memberId, grant.listId);
				return;
			}
			const [validated] = validateGrants(connection, [{ listId: grant.listId, role: grant.role }]);
			ensureHouseholdMember(connection, memberId);
			const membership = connection.sqlite
				.prepare('SELECT role FROM household_members WHERE id=?')
				.get(memberId) as { role: SiteRole } | undefined;
			if (membership?.role === 'administrator' || membership?.role === 'collaborator')
				throw new AccessError(
					400,
					'Site-wide collaborators and administrators already have full access to all lists.'
				);
			if (membership?.role === 'buyer' && validated.role !== 'contributor')
				throw new AccessError(
					400,
					'Site-wide gift buyers already have buying access to all lists; only list collaborator can be added.'
				);
			connection.sqlite
				.prepare(
					'INSERT INTO grants (user_id,list_id,role) VALUES (?,?,?) ON CONFLICT(user_id,list_id) DO UPDATE SET role=excluded.role'
				)
				.run(memberId, validated.listId, validated.role);
		})
		.immediate();
}

export function revokeMember(connection: DatabaseConnection, actor: Actor, memberId: string) {
	connection.sqlite
		.transaction(() => {
			const admin = requireAdministrator(connection, actor);
			if (memberId === superAdministratorId(connection))
				throw new AccessError(400, 'The super administrator cannot be revoked.');
			if (memberId === admin.userId)
				throw new AccessError(400, 'You cannot revoke your own membership.');
			const member = connection.sqlite
				.prepare('SELECT user_id AS userId FROM household_members WHERE id=?')
				.get(memberId) as { userId: string | null } | undefined;
			connection.sqlite.prepare('DELETE FROM household_members WHERE id=?').run(memberId);
			if (member?.userId)
				connection.sqlite.prepare('DELETE FROM session WHERE user_id=?').run(member.userId);
		})
		.immediate();
}

export function revokeInvitation(connection: DatabaseConnection, actor: Actor, id: string) {
	requireAdministrator(connection, actor);
	connection.sqlite.prepare('DELETE FROM invitations WHERE id=? AND accepted_at IS NULL').run(id);
}

export function peopleSettings(connection: DatabaseConnection, actor: Actor) {
	requireAdministrator(connection, actor);
	const superAdminId = superAdministratorId(connection);
	const superAdministrator =
		(connection.sqlite
			.prepare(
				'SELECT u.id,u.name,u.email FROM application_settings s JOIN user u ON u.id=s.administrator_id WHERE s.id=1'
			)
			.get() as { id: string; name: string; email: string } | undefined) ?? null;
	const invitations = connection.sqlite
		.prepare(
			`SELECT i.id,i.member_id AS memberId,i.email,m.role,i.expires_at AS expiresAt
 FROM invitations i JOIN household_members m ON m.id=i.member_id
 WHERE i.accepted_at IS NULL AND i.expires_at>?
 ORDER BY i.created_at DESC`
		)
		.all(Date.now()) as {
		id: string;
		memberId: string;
		email: string;
		role: SiteRole;
		expiresAt: number;
	}[];
	const activeByMember = new Map<string, { id: string; expiresAt: number }>();
	for (const invitation of invitations) {
		if (!activeByMember.has(invitation.memberId))
			activeByMember.set(invitation.memberId, {
				id: invitation.id,
				expiresAt: invitation.expiresAt
			});
	}
	const persisted = (
		connection.sqlite
			.prepare(
				`SELECT m.id,COALESCE(u.name,m.name) AS name,COALESCE(u.email,m.email) AS email,m.role,m.accepted_at AS acceptedAt
 FROM household_members m
 LEFT JOIN user u ON u.id=m.user_id
 WHERE ? IS NULL OR m.id!=?`
			)
			.all(superAdminId, superAdminId) as {
			id: string;
			name: string;
			email: string | null;
			role: SiteRole;
			acceptedAt: number | null;
		}[]
	).map((person) => ({
		id: person.id,
		name: person.name,
		email: person.email,
		role: person.role,
		member: person.acceptedAt !== null,
		pending: person.acceptedAt === null,
		activeInvitation: person.acceptedAt === null ? (activeByMember.get(person.id) ?? null) : null
	}));
	const uninvitedSignedIn = (
		connection.sqlite
			.prepare(
				`SELECT u.id,u.name,u.email
 FROM user u
 JOIN account a ON a.user_id=u.id AND a.provider_id='google'
 WHERE u.email_verified=1
 AND (? IS NULL OR u.id!=?)
 AND NOT EXISTS (
  SELECT 1 FROM household_members hm
  WHERE hm.user_id=u.id OR (hm.email IS NOT NULL AND hm.email=lower(trim(u.email)))
 )`
			)
			.all(superAdminId, superAdminId) as { id: string; name: string; email: string }[]
	).map((person) => ({
		id: person.id,
		name: person.name,
		email: person.email,
		role: 'guest' as SiteRole,
		member: false,
		pending: false,
		activeInvitation: null as { id: string; expiresAt: number } | null
	}));
	const people = [...persisted, ...uninvitedSignedIn].sort((a, b) => a.name.localeCompare(b.name));
	return {
		superAdministrator,
		people,
		grants: connection.sqlite
			.prepare(
				'SELECT g.user_id AS userId,g.list_id AS listId,g.role FROM grants g JOIN lists l ON l.id=g.list_id WHERE l.deleted_at IS NULL'
			)
			.all() as { userId: string; listId: string; role: ListRole }[],
		invitations
	};
}
