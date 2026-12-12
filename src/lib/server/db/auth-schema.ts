import { integer, sqliteTable, text, primaryKey, check, index } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';
import { lists } from './schema';

export const user = sqliteTable('user', {
	id: text('id').primaryKey(),
	name: text('name').notNull(),
	email: text('email').notNull().unique(),
	emailVerified: integer('email_verified', { mode: 'boolean' }).notNull().default(false),
	image: text('image'),
	createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
	updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull()
});
export const session = sqliteTable('session', {
	id: text('id').primaryKey(),
	token: text('token').notNull().unique(),
	userId: text('user_id')
		.notNull()
		.references(() => user.id, { onDelete: 'cascade' }),
	expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
	createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
	updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
	ipAddress: text('ip_address'),
	userAgent: text('user_agent')
});
export const account = sqliteTable('account', {
	id: text('id').primaryKey(),
	accountId: text('account_id').notNull(),
	providerId: text('provider_id').notNull(),
	userId: text('user_id')
		.notNull()
		.references(() => user.id, { onDelete: 'cascade' }),
	accessToken: text('access_token'),
	refreshToken: text('refresh_token'),
	idToken: text('id_token'),
	accessTokenExpiresAt: integer('access_token_expires_at', { mode: 'timestamp_ms' }),
	refreshTokenExpiresAt: integer('refresh_token_expires_at', { mode: 'timestamp_ms' }),
	scope: text('scope'),
	password: text('password'),
	createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
	updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull()
});
export const verification = sqliteTable('verification', {
	id: text('id').primaryKey(),
	identifier: text('identifier').notNull(),
	value: text('value').notNull(),
	expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
	createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
	updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull()
});
export const applicationSettings = sqliteTable(
	'application_settings',
	{
		id: integer('id').primaryKey(),
		administratorId: text('administrator_id')
			.notNull()
			.unique()
			.references(() => user.id),
		administratorGoogleSubject: text('administrator_google_subject').notNull().unique()
	},
	(table) => [check('application_settings_singleton', sql`${table.id} = 1`)]
);
export const householdMembers = sqliteTable(
	'household_members',
	{
		id: text('id').primaryKey(),
		userId: text('user_id')
			.unique()
			.references(() => user.id, { onDelete: 'cascade' }),
		googleSubject: text('google_subject').unique(),
		email: text('email').unique(),
		name: text('name').notNull(),
		acceptedAt: integer('accepted_at'),
		createdAt: integer('created_at').notNull(),
		role: text('role', { enum: ['administrator', 'collaborator', 'buyer', 'guest'] })
			.notNull()
			.default('guest')
	},
	(table) => [
		check(
			'household_members_role',
			sql`${table.role} IN ('administrator','collaborator','buyer','guest')`
		),
		check('household_members_name_not_empty', sql`length(trim(${table.name})) > 0`),
		check(
			'household_members_email_not_empty',
			sql`${table.email} IS NULL OR length(trim(${table.email})) > 0`
		),
		check(
			'household_members_link_consistent',
			sql`(${table.userId} IS NULL AND ${table.googleSubject} IS NULL AND ${table.acceptedAt} IS NULL) OR (${table.userId} IS NOT NULL AND ${table.googleSubject} IS NOT NULL AND ${table.acceptedAt} IS NOT NULL AND ${table.id} = ${table.userId})`
		)
	]
);
export const grants = sqliteTable(
	'grants',
	{
		userId: text('user_id')
			.notNull()
			.references(() => householdMembers.id, { onUpdate: 'cascade', onDelete: 'cascade' }),
		listId: text('list_id')
			.notNull()
			.references(() => lists.id, { onDelete: 'cascade' }),
		role: text('role', { enum: ['contributor', 'buyer', 'viewer'] }).notNull()
	},
	(table) => [
		primaryKey({ columns: [table.userId, table.listId] }),
		check('grants_role', sql`${table.role} IN ('contributor','buyer','viewer')`)
	]
);
export const invitations = sqliteTable(
	'invitations',
	{
		id: text('id').primaryKey(),
		memberId: text('member_id')
			.notNull()
			.references(() => householdMembers.id, { onUpdate: 'cascade', onDelete: 'cascade' }),
		tokenHash: text('token_hash').notNull().unique(),
		email: text('email').notNull(),
		expiresAt: integer('expires_at').notNull(),
		acceptedAt: integer('accepted_at'),
		createdAt: integer('created_at').notNull()
	},
	(table) => [index('invitations_member_index').on(table.memberId)]
);
