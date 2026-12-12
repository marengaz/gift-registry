import type { DatabaseConnection } from './db/client';
import {
	AccessError,
	canCapture,
	requireAdministrator,
	requireAuthenticated,
	visibleLists,
	type Actor
} from './access';
import {
	createPerson,
	peopleSettings,
	recreateInvitation,
	revokeInvitation,
	revokeMember,
	setGrant,
	setSiteRole,
	updatePendingMember
} from './invitations';
import { apiResponse, assertSameOrigin } from './http';
import { z } from 'zod';
const siteRole = z.enum(['administrator', 'collaborator', 'buyer', 'guest']);
const listRole = z.enum(['collaborator', 'contributor', 'buyer', 'viewer']);
const grant = z.object({
	listId: z.string().min(1),
	role: listRole
});
const optionalEmail = z.union([z.email(), z.literal(''), z.null()]).optional();
const operation = z.discriminatedUnion('action', [
	z.object({
		action: z.literal('invite'),
		name: z.string().optional(),
		email: optionalEmail,
		role: siteRole.optional(),
		grants: z.array(grant)
	}),
	z.object({
		action: z.literal('recreateInvitation'),
		userId: z.string().min(1),
		email: z.email().optional()
	}),
	z.object({
		action: z.literal('updateMember'),
		userId: z.string().min(1),
		name: z.string().optional(),
		email: optionalEmail
	}),
	z.object({
		action: z.literal('siteRole'),
		userId: z.string().min(1),
		role: siteRole
	}),
	z.object({
		action: z.literal('grant'),
		userId: z.string().min(1),
		listId: grant.shape.listId,
		role: listRole.nullable()
	}),
	z.object({ action: z.literal('revokeMember'), userId: z.string().min(1) }),
	z.object({ action: z.literal('revokeInvitation'), id: z.string().min(1) })
]);
export type PeopleEvent = { locals: { actor: Actor | null }; request: Request; url: URL };
export function peopleGet(connection: DatabaseConnection, event: PeopleEvent) {
	return apiResponse(() => {
		const actor = requireAdministrator(connection, event.locals.actor);
		return { ...peopleSettings(connection, actor), lists: visibleLists(connection, actor) };
	});
}
export function peoplePost(connection: DatabaseConnection, event: PeopleEvent) {
	return apiResponse(async () => {
		assertSameOrigin(event.request, event.url);
		const actor = requireAdministrator(connection, event.locals.actor);
		const parsed = operation.safeParse(await event.request.json());
		if (!parsed.success)
			throw new AccessError(400, 'Check the name, email address, person and list permissions.');
		const input = parsed.data;
		if (input.action === 'invite') {
			const result = createPerson(connection, actor, {
				name: input.name,
				email: input.email,
				role: input.role,
				grants: input.grants
			});
			return {
				memberId: result.memberId,
				id: result.id,
				expiresAt: result.expiresAt,
				url: result.token ? new URL(`/invite/${result.token}`, event.url.origin).href : null
			};
		}
		if (input.action === 'recreateInvitation') {
			const result = recreateInvitation(
				connection,
				actor,
				input.userId,
				input.email !== undefined ? { email: input.email } : undefined
			);
			return {
				memberId: result.memberId,
				id: result.id,
				expiresAt: result.expiresAt,
				url: new URL(`/invite/${result.token}`, event.url.origin).href
			};
		}
		if (input.action === 'updateMember')
			updatePendingMember(connection, actor, input.userId, {
				name: input.name,
				email: input.email
			});
		if (input.action === 'siteRole') setSiteRole(connection, actor, input.userId, input.role);
		if (input.action === 'grant') setGrant(connection, actor, input.userId, input);
		if (input.action === 'revokeMember') revokeMember(connection, actor, input.userId);
		if (input.action === 'revokeInvitation') revokeInvitation(connection, actor, input.id);
		return { ok: true };
	});
}
export function ownIdentity(connection: DatabaseConnection, event: PeopleEvent) {
	return apiResponse(() => {
		const actor = requireAuthenticated(connection, event.locals.actor);
		return {
			id: actor.userId,
			name: actor.name,
			email: actor.email,
			member: actor.member,
			siteRole: actor.siteRole,
			superAdministrator: actor.superAdministrator,
			administrator: actor.administrator,
			collaborator: actor.collaborator,
			buyer: actor.buyer,
			canCapture: actor.member ? canCapture(connection, actor) : false,
			lists: actor.member ? visibleLists(connection, actor) : []
		};
	});
}
