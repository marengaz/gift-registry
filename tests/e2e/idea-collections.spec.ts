import { test, expect, type BrowserContext } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeSignature } from 'better-auth/crypto';
import { fixture } from '../integration/identity-fixture';
import { acceptInvitation, createInvitation } from '../../src/lib/server/invitations';
import sharp from 'sharp';
import { prepareMedia } from '../../src/lib/server/media';

const origin = 'http://localhost:4198';
const secret = 'test-only-collection-secret-8d10a957acf165810';
let directory: string;
let server: ChildProcess;
let picture: Buffer;
test.beforeAll(async () => {
	directory = mkdtempSync(join(tmpdir(), 'gift-collections-'));
	const model = fixture();
	acceptInvitation(
		model.connection,
		model.actor('guest'),
		createInvitation(model.connection, model.admin, {
			email: 'guest@example.test',
			grants: [
				{ listId: 'visible', role: 'buyer' },
				{ listId: 'secret', role: 'buyer' }
			]
		}).token
	);
	model.connection.sqlite.exec(`
		INSERT INTO products(id,title,contributor_id) VALUES
		('pencils','Pencil set','admin'),('train','Toy train','admin'),
		('puzzle','Wooden puzzle','admin'),('hidden','Secret telescope','admin'),
		('inbox','Shop photo idea','guest'),('rocket','Rocket idea','admin');
		INSERT INTO labels(id,name) VALUES ('art','Art');
		INSERT INTO product_labels(product_id,label_id) VALUES ('pencils','art');
		INSERT INTO entries(id,product_id,list_id,estimate_pence,state,buyer_id,allocation_source,allocated_by_id,allocated_at,purchased_at) VALUES
		('pencils-entry','pencils','visible',800,'available',NULL,NULL,NULL,NULL,NULL),
		('train-entry','train','visible',2000,'allocated','guest','self','guest',1,NULL),
		('train-other','train','secret',2500,'purchased','guest','administrator','admin',1,2),
		('puzzle-entry','puzzle','visible',1500,'purchased','guest','self','guest',1,2),
		('hidden-entry','hidden','visible',5000,'allocated','other','administrator','admin',1,NULL);
	`);
	picture = await sharp({ create: { width: 80, height: 60, channels: 3, background: '#79a' } })
		.png()
		.toBuffer();
	const prepared = await prepareMedia(
		[new File([new Uint8Array(picture)], 'train.png', { type: 'image/png' })],
		{
			mediaRoot: join(directory, 'media')
		}
	);
	const photo = prepared.media[0];
	model.connection.sqlite
		.prepare(
			'INSERT INTO media(id,product_id,storage_path,mime_type,byte_size,original_name) VALUES(?,?,?,?,?,?)'
		)
		.run(photo.id, 'train', photo.storagePath, photo.mimeType, photo.byteSize, photo.originalName);
	await model.connection.sqlite.backup(join(directory, 'test.sqlite'));
	model.connection.close();
	server = spawn(process.execPath, ['build/index.js'], {
		env: {
			...process.env,
			HOST: '127.0.0.1',
			PORT: '4198',
			ORIGIN: origin,
			PROTOCOL_HEADER: 'x-forwarded-proto',
			DATABASE_PATH: join(directory, 'test.sqlite'),
			MEDIA_PATH: join(directory, 'media'),
			BETTER_AUTH_SECRET: secret,
			GOOGLE_CLIENT_ID: 'test-client',
			GOOGLE_CLIENT_SECRET: 'test-secret',
			ADMINISTRATOR_EMAIL: 'admin@example.test'
		},
		stdio: ['ignore', 'pipe', 'pipe']
	});
	let output = '';
	server.stdout?.on('data', (chunk) => (output += chunk));
	server.stderr?.on('data', (chunk) => (output += chunk));
	for (let i = 0; i < 100; i++) {
		try {
			if ((await fetch(origin + '/login')).ok) return;
		} catch {}
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	throw new Error(output || 'Collection test server did not start.');
});
test.afterAll(async () => {
	if (server && server.exitCode === null) {
		server.kill('SIGTERM');
		await new Promise<void>((resolve) => server.once('exit', () => resolve()));
	}
	rmSync(directory, { recursive: true, force: true });
});
async function signIn(context: BrowserContext, id: string) {
	const token = 'token-' + id;
	await context.addCookies([
		{
			name: 'better-auth.session_token',
			value: encodeURIComponent(token + '.' + (await makeSignature(token, secret))),
			url: origin,
			httpOnly: true,
			sameSite: 'Lax'
		}
	]);
}

test('switches every idea collection between cards and compact rows, remembering the preference', async ({
	browser
}) => {
	const context = await browser.newContext({ extraHTTPHeaders: { 'x-forwarded-proto': 'http' } });
	await signIn(context, 'admin');
	const page = await context.newPage();
	try {
		await page.goto(origin + '/catalogue');
		await expect(page.getByRole('button', { name: 'Cards', exact: true })).toHaveAttribute(
			'aria-pressed',
			'true'
		);
		await page.getByRole('button', { name: 'Compact list', exact: true }).click();
		for (const path of ['/catalogue', '/inbox', '/lists/visible', '/my-gifts']) {
			await page.goto(origin + path);
			await expect(page.getByRole('button', { name: 'Compact list', exact: true })).toHaveAttribute(
				'aria-pressed',
				'true'
			);
		}
		await page.goto(origin + '/lists/visible');
		await page.setViewportSize({ width: 390, height: 844 });
		await expect
			.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
			.toBe(true);
		const row = page
			.getByRole('article')
			.filter({ has: page.getByRole('heading', { name: 'Pencil set', exact: true }) });
		await expect(row).toContainText('£8.00');
		await expect(row).toContainText('Available');
		await expect(row.getByRole('button', { name: 'Assign gift', exact: true })).toBeHidden();
		await row.getByText('Gift actions', { exact: true }).click();
		await expect(row.getByLabel('Assign to')).toBeVisible();
		await page.getByRole('button', { name: 'Cards', exact: true }).click();
		await page.reload();
		await expect(page.getByRole('button', { name: 'Cards', exact: true })).toHaveAttribute(
			'aria-pressed',
			'true'
		);
	} finally {
		await context.close();
	}
});

test('filters my gifts by each list allocation and removes a newly purchased gift from still-to-buy', async ({
	browser
}) => {
	const context = await browser.newContext({ extraHTTPHeaders: { 'x-forwarded-proto': 'http' } });
	await signIn(context, 'guest');
	const page = await context.newPage();
	try {
		await page.goto(origin + '/my-gifts');
		await page.getByLabel('Buying status', { exact: true }).selectOption('allocated');
		await page.getByRole('button', { name: 'Find ideas', exact: true }).click();
		await expect(page.getByRole('article')).toHaveCount(1);
		await expect(page.getByRole('article')).toContainText('Toy train');
		await expect(page.getByRole('article')).toContainText('£20.00');
		await page.reload();
		await expect(page.getByRole('article')).toHaveCount(1);
		await page.getByRole('button', { name: 'Compact list', exact: true }).click();
		await page.getByText('Gift actions', { exact: true }).click();
		await page.getByRole('button', { name: 'Mark purchased', exact: true }).click();
		await expect(
			page.getByRole('heading', { name: 'No matching ideas', exact: true })
		).toBeVisible();
		await page.getByRole('link', { name: 'Clear filters', exact: true }).click();
		await expect(page.getByRole('article')).toHaveCount(3);
		await expect(page.getByRole('heading', { name: 'Secret telescope', exact: true })).toHaveCount(
			0
		);
		await page.getByText('More filters', { exact: true }).click();
		await page.getByLabel('Gift list', { exact: true }).selectOption('secret');
		await page.getByRole('button', { name: 'Find ideas', exact: true }).click();
		await expect(page.getByRole('article')).toHaveCount(1);
		await expect(page.getByRole('article')).toContainText('£25.00');
	} finally {
		await context.close();
	}
});

test('combines catalogue filters and clears them, and searches the unlisted inbox', async ({
	browser
}) => {
	const context = await browser.newContext({ extraHTTPHeaders: { 'x-forwarded-proto': 'http' } });
	await signIn(context, 'admin');
	const page = await context.newPage();
	try {
		await page.goto(origin + '/catalogue');
		await page.getByText('More filters', { exact: true }).click();
		await page.getByLabel('Gift list', { exact: true }).selectOption('visible');
		await page.getByLabel('Label', { exact: true }).selectOption('art');
		await page.getByLabel('Maximum price (£)', { exact: true }).fill('10');
		await page.getByRole('button', { name: 'Find ideas', exact: true }).click();
		await expect(page.getByRole('article')).toHaveCount(1);
		await expect(page.getByRole('heading', { name: 'Pencil set', exact: true })).toBeVisible();
		await page.getByRole('link', { name: 'Clear filters', exact: true }).click();
		await expect(page.getByRole('article')).toHaveCount(6);
		await page.goto(origin + '/inbox');
		await page.getByLabel('Search', { exact: true }).fill('Rocket');
		await page.getByRole('button', { name: 'Find ideas', exact: true }).click();
		await expect(page.getByRole('article')).toHaveCount(1);
		await expect(page.getByRole('heading', { name: 'Rocket idea', exact: true })).toBeVisible();
	} finally {
		await context.close();
	}
});

test('loads real thumbnails in cards and compact rows on lists, my gifts and the catalogue', async ({
	browser
}) => {
	for (const path of ['/lists/visible', '/my-gifts', '/catalogue']) {
		const context = await browser.newContext({
			viewport: { width: 390, height: 844 },
			extraHTTPHeaders: { 'x-forwarded-proto': 'http' }
		});
		await signIn(context, path === '/catalogue' ? 'admin' : 'guest');
		const page = await context.newPage();
		try {
			await page.goto(origin + path);
			for (const mode of ['Cards', 'Compact list']) {
				await page.getByRole('button', { name: mode, exact: true }).click();
				const photos = page.locator('.card-photo img[alt="Toy train"]');
				expect(await photos.count()).toBeGreaterThan(0);
				for (const photo of await photos.all()) {
					await photo.scrollIntoViewIfNeeded();
					await expect
						.poll(() =>
							photo.evaluate(
								(image: HTMLImageElement) => image.complete && image.naturalWidth === 80
							)
						)
						.toBe(true);
					const bounds = await photo.boundingBox();
					expect(bounds?.width).toBeGreaterThan(0);
					expect(bounds?.height).toBeGreaterThan(0);
				}
			}
		} finally {
			await context.close();
		}
	}
});

test('keeps the device-draft thumbnail visible after saving and reloading', async ({ browser }) => {
	const context = await browser.newContext({ extraHTTPHeaders: { 'x-forwarded-proto': 'http' } });
	await signIn(context, 'admin');
	const page = await context.newPage();
	try {
		await page.goto(origin + '/capture');
		await expect(page.getByText('Adding as admin', { exact: true })).toBeVisible();
		await page.getByLabel('Title', { exact: true }).fill('Device thumbnail train');
		await page
			.getByLabel('Photos', { exact: false })
			.setInputFiles({ name: 'device-train.png', mimeType: 'image/png', buffer: picture });
		await page.getByRole('button', { name: 'Keep for later', exact: true }).click();
		const row = page.locator('.draft-list li').filter({ hasText: 'Device thumbnail train' });
		await expect(row.locator('img')).toBeVisible();
		await expect
			.poll(() =>
				row
					.locator('img')
					.evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth === 80)
			)
			.toBe(true);
		await row.getByRole('button', { name: 'Device thumbnail train', exact: true }).click();
		await page.getByRole('button', { name: 'Save idea', exact: true }).click();
		await expect(page.getByRole('heading', { name: 'Idea saved', exact: true })).toBeVisible();
		await expect(row).toContainText('Saved to family catalogue');
		await expect(row.locator('img')).toBeVisible();
		await expect
			.poll(() =>
				row
					.locator('img')
					.evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth === 80)
			)
			.toBe(true);
		await page.reload();
		await expect(row.locator('img')).toBeVisible();
		await expect
			.poll(() =>
				row
					.locator('img')
					.evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth === 80)
			)
			.toBe(true);
		await page.goto(origin + '/capture');
		await expect
			.poll(() =>
				row
					.locator('img')
					.evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth === 80)
			)
			.toBe(true);
		let repeatedLookups = 0;
		page.on('request', (request) => {
			if (
				request.method() === 'GET' &&
				new URL(request.url()).pathname.startsWith('/api/products/')
			)
				repeatedLookups++;
		});
		await page.getByLabel('Title', { exact: true }).fill('Another unfinished idea');
		await expect(
			page
				.locator('.draft-list')
				.getByRole('button', { name: 'Another unfinished idea', exact: true })
		).toBeVisible();
		await expect(row.locator('img')).toBeVisible();
		expect(repeatedLookups).toBe(0);
		await page.getByLabel('Title', { exact: true }).fill('Another unfinished idea edited');
		await expect(
			page
				.locator('.draft-list')
				.getByRole('button', { name: 'Another unfinished idea edited', exact: true })
		).toBeVisible();
		await expect(row.locator('img')).toBeVisible();
		expect(repeatedLookups).toBe(0);
	} finally {
		await context.close();
	}
});

test('filters catalogue and list detail by assignee or no assignee for administrators only', async ({
	browser
}) => {
	const admin = await browser.newContext({ extraHTTPHeaders: { 'x-forwarded-proto': 'http' } });
	const guest = await browser.newContext({ extraHTTPHeaders: { 'x-forwarded-proto': 'http' } });
	try {
		await signIn(admin, 'admin');
		await signIn(guest, 'guest');
		const manage = await admin.newPage();
		const guestPage = await guest.newPage();

		await guestPage.goto(origin + '/lists/visible');
		await expect(guestPage.getByLabel('Buying status')).toBeVisible();
		await expect(guestPage.getByLabel('Assignee')).toHaveCount(0);

		await manage.goto(origin + '/settings/people');
		const addForm = manage
			.locator('form')
			.filter({ has: manage.getByRole('heading', { name: 'Add a person', exact: true }) });
		await addForm.getByLabel('Name', { exact: true }).fill('Granddad');
		await addForm.getByLabel('Child · Birthday').selectOption('viewer');
		await addForm.getByRole('button', { name: 'Add person', exact: true }).click();
		await expect(manage.getByRole('heading', { name: 'Granddad', exact: true })).toBeVisible();

		await manage.goto(origin + '/lists/visible');
		const pencils = manage
			.getByRole('article')
			.filter({ has: manage.getByRole('heading', { name: 'Pencil set', exact: true }) });
		await expect(pencils.getByLabel('Assign to')).toBeEnabled();
		await pencils
			.getByLabel('Assign to')
			.selectOption({ label: 'Granddad (viewer, not signed in)' });
		await pencils.getByRole('button', { name: 'Assign gift', exact: true }).click();
		await expect(pencils.getByText('Assigned · Granddad', { exact: true })).toBeVisible();

		const listAssignee = manage.getByLabel('Assignee');
		await expect(listAssignee).toBeVisible();
		await expect(listAssignee.locator('option')).toContainText([
			'All assignees',
			'No assignee',
			'Granddad',
			'guest'
		]);

		await listAssignee.selectOption({ label: 'Granddad' });
		await manage.getByRole('button', { name: 'Find ideas', exact: true }).click();
		await expect(manage.getByRole('heading', { name: 'Pencil set', exact: true })).toBeVisible();
		await expect(manage.getByRole('heading', { name: 'Toy train', exact: true })).toHaveCount(0);

		await manage.getByRole('link', { name: 'Clear filters', exact: true }).click();
		await expect(manage.getByRole('heading', { name: 'Toy train', exact: true })).toBeVisible();

		await manage.goto(origin + '/catalogue');
		const catalogueAssignee = manage.getByLabel('Assignee');
		await expect(catalogueAssignee).toBeVisible();
		await catalogueAssignee.selectOption('unassigned');
		await manage.getByRole('button', { name: 'Find ideas', exact: true }).click();
		await expect(manage.getByRole('heading', { name: 'Rocket idea', exact: true })).toBeVisible();
		await expect(
			manage.getByRole('heading', { name: 'Shop photo idea', exact: true })
		).toBeVisible();
		await expect(manage.getByRole('heading', { name: 'Pencil set', exact: true })).toHaveCount(0);
		await expect(manage.getByRole('heading', { name: 'Toy train', exact: true })).toHaveCount(0);

		await catalogueAssignee.selectOption({ label: 'Granddad' });
		await manage.getByRole('button', { name: 'Find ideas', exact: true }).click();
		await expect(manage.getByRole('heading', { name: 'Pencil set', exact: true })).toBeVisible();
		await expect(manage.getByRole('heading', { name: 'Rocket idea', exact: true })).toHaveCount(0);
	} finally {
		await admin.close();
		await guest.close();
	}
});
