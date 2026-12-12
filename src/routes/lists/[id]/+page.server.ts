import { getDatabase } from '#lib/server/db/client.ts';
import { assigneeFilterOptions } from '#lib/server/access.ts';
import { listsGet } from '#lib/server/catalogue.ts';
import { calculateListTotals } from '#lib/server/totals.ts';
import { pageResult } from '#lib/server/page.ts';
import type { PageServerLoad } from './$types';
export const load: PageServerLoad = async (event) => {
	const connection = getDatabase();
	const result = await pageResult(listsGet(connection, event, event.params.id));
	const assignees = result.administrator
		? assigneeFilterOptions(connection, event.locals.actor, {
				listId: event.params.id,
				buyerIds: (result.products as { entries: { buyerId: string | null }[] }[]).flatMap(
					(product) =>
						product.entries.map((entry) => entry.buyerId).filter((id): id is string => id !== null)
				)
			})
		: [];
	return {
		...result,
		administratorId: result.administrator ? event.locals.actor?.userId : undefined,
		totals: result.administrator
			? calculateListTotals(connection, event.locals.actor, event.params.id)
			: null,
		assignees
	};
};
