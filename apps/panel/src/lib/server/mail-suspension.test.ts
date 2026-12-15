import { describe, expect, it, vi } from 'vitest';
import { mailToReopen, mailToShut, reopenMail, shutMail } from './mail-suspension.ts';

const config = { url: 'http://127.0.0.1:18080', key: 'private-api-key' };
const mailboxes = [
	{ username: 'info@jana.cz', domain: 'jana.cz', active: 1 },
	{ username: 'eshop@jana.cz', domain: 'jana.cz', active: '1' },
	{ username: 'jana@jana.cz', domain: 'jana.cz', active: 1 },
	{ username: 'old@jana.cz', domain: 'jana.cz', active: 0 },
	{ username: 'held@jana.cz', domain: 'jana.cz', active: 2 },
	// Mailcow answers an unknown domain with every mailbox; another customer's must never be touched.
	{ username: 'petr@petr.cz', domain: 'petr.cz', active: 1 }
];
/** A Mailcow that lists the mailboxes above and accepts every change, recording what it was asked. */
const mailcow = (list: unknown = mailboxes) => {
	const writes: unknown[] = [];
	const paths: string[] = [];
	const fetch = vi.fn(async (url: URL, init?: RequestInit) => {
		paths.push(url.pathname);
		if (init?.method === 'POST') {
			writes.push(JSON.parse(String(init.body)));
			return Response.json([{ type: 'success', msg: ['mailbox_modified'] }]);
		}
		return Response.json(list);
	}) as unknown as typeof globalThis.fetch;
	return { fetch, writes, paths };
};

describe('mail of a suspended website', () => {
	it('picks the domain\'s open mailboxes, keeps the customer\'s own contact open, and reads only that domain', async () => {
		const { fetch, paths } = mailcow();

		expect(await mailToShut('Jana.cz', ['Jana@jana.cz'], { config, fetch })).toEqual(['info@jana.cz', 'eshop@jana.cz']);
		expect(paths).toEqual(['/api/v1/get/mailbox/all/jana.cz']);
	});

	it('reopens only the recorded mailboxes that are still shut', async () => {
		const { fetch } = mailcow([
			{ username: 'info@jana.cz', domain: 'jana.cz', active: 2 },
			{ username: 'eshop@jana.cz', domain: 'jana.cz', active: 0 },
			{ username: 'held@jana.cz', domain: 'jana.cz', active: 2 }
		]);

		expect(await mailToReopen('jana.cz', ['info@jana.cz', 'eshop@jana.cz', 'gone@jana.cz', 'petr@petr.cz'], { config, fetch })).toEqual(['info@jana.cz']);
	});

	it('changes the mailboxes in one call each way, nothing for none, and refuses a name that is not a domain', async () => {
		const { fetch, writes } = mailcow();

		await shutMail(['info@jana.cz', 'eshop@jana.cz'], { config, fetch });
		await reopenMail(['info@jana.cz'], { config, fetch });
		await shutMail([], { config, fetch });
		expect(writes).toEqual([{ items: ['info@jana.cz', 'eshop@jana.cz'], attr: { active: '2' } }, { items: ['info@jana.cz'], attr: { active: '1' } }]);
		await expect(mailToShut('jana.cz/../x', [], { config, fetch })).rejects.toThrow();
		await expect(mailToShut('jana.cz', [], { config, fetch: mailcow({ unexpected: true }).fetch })).rejects.toThrow();
	});
});
