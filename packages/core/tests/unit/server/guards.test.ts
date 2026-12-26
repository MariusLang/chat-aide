import { describe, it, expect } from 'vitest';
import { memoryStore } from '../../../src/server/store';
import { addressKey, checkOrigin, clientId, createGuards } from '../../../src/server/guards';
import type { ResolvedConfig } from '../../../src/shared/types';

type Cfg = Pick<ResolvedConfig, 'rateLimit' | 'budget'>;
const MONTHLY_OFF = { siteTokensPerMonth: false, siteCostPerMonth: false } as const;
const defaults: Cfg = {
	rateLimit: { requests: 20, windowSeconds: 600, warmups: 60 },
	budget: { ...MONTHLY_OFF, tokensPerDay: 200_000, siteTokensPerDay: 5_000_000 }
};

function clock(start = Date.UTC(2026, 8, 26, 12, 0, 0)) {
	let t = start;
	return { now: () => t, advance: (ms: number) => (t += ms) };
}

function setup(cfg: Cfg = defaults) {
	const c = clock();
	const store = memoryStore({ now: c.now });
	return { c, store, g: createGuards(cfg, store, c.now) };
}

describe('rate limit', () => {
	it('allows 20 chats, refuses the 21st, allows again after the window', async () => {
		const { c, g } = setup();
		for (let i = 0; i < 20; i++) expect(await g.rate('chat', 'a')).toBe(true);
		expect(await g.rate('chat', 'a')).toBe(false);
		expect(await g.rate('chat', 'b')).toBe(true);
		c.advance(600_000);
		expect(await g.rate('chat', 'a')).toBe(true);
	});

	it('warm-up has its own bucket of 60', async () => {
		const { g } = setup();
		for (let i = 0; i < 20; i++) await g.rate('chat', 'a');
		expect(await g.rate('chat', 'a')).toBe(false);
		for (let i = 0; i < 60; i++) expect(await g.rate('warmup', 'a')).toBe(true);
		expect(await g.rate('warmup', 'a')).toBe(false);
	});

	it('uses the key format aide:rl:<kind>:<id>:<window>', async () => {
		const { c, store, g } = setup();
		await g.rate('chat', 'abc');
		const w = Math.floor(c.now() / 1000 / 600);
		expect(await store.get(`aide:rl:chat:abc:${w}`)).toBe('1');
	});

	it('honours custom values', async () => {
		const { c, g } = setup({ ...defaults, rateLimit: { requests: 2, windowSeconds: 10, warmups: 1 } });
		expect(await g.rate('chat', 'a')).toBe(true);
		expect(await g.rate('chat', 'a')).toBe(true);
		expect(await g.rate('chat', 'a')).toBe(false);
		expect(await g.rate('warmup', 'a')).toBe(true);
		expect(await g.rate('warmup', 'a')).toBe(false);
		c.advance(10_000);
		expect(await g.rate('chat', 'a')).toBe(true);
	});

	it('rateLimit: false always allows', async () => {
		const { g } = setup({ ...defaults, rateLimit: false });
		for (let i = 0; i < 500; i++) expect(await g.rate('chat', 'a')).toBe(true);
	});
});

describe('budgets', () => {
	it('visitor over tokensPerDay gets "visitor"', async () => {
		const { g } = setup();
		expect(await g.budgetOk('a')).toBe('ok');
		await g.charge('a', 199_999);
		expect(await g.budgetOk('a')).toBe('ok');
		await g.charge('a', 1);
		expect(await g.budgetOk('a')).toBe('visitor');
		expect(await g.budgetOk('b')).toBe('ok');
	});

	it('site-wide budget refuses a new address once spent (acceptance #23)', async () => {
		const { g } = setup();
		for (let i = 0; i < 50; i++) {
			expect(await g.budgetOk(`id${i}`)).toBe('ok');
			await g.charge(`id${i}`, 100_000);
		}
		expect(await g.budgetOk('id50')).toBe('site');
	});

	it('budgetOk only reads', async () => {
		const { store, g } = setup();
		for (let i = 0; i < 5; i++) await g.budgetOk('a');
		expect(await store.get('aide:tok:a:2026-09-26')).toBeNull();
		expect(await store.get('aide:tok:site:2026-09-26')).toBeNull();
	});

	it('uses UTC day keys and resets on the next day', async () => {
		const { c, store, g } = setup();
		await g.charge('a', 300_000);
		expect(await store.get('aide:tok:a:2026-09-26')).toBe('300000');
		expect(await store.get('aide:tok:site:2026-09-26')).toBe('300000');
		expect(await g.budgetOk('a')).toBe('visitor');
		c.advance(12 * 3600_000); // 2026-09-27T00:00Z
		expect(await g.budgetOk('a')).toBe('ok');
	});

	it('honours custom values', async () => {
		const { g } = setup({ ...defaults, budget: { ...MONTHLY_OFF, tokensPerDay: 10, siteTokensPerDay: 25 } });
		await g.charge('a', 10);
		expect(await g.budgetOk('a')).toBe('visitor');
		await g.charge('b', 15);
		expect(await g.budgetOk('c')).toBe('site');
	});

	it('budget: false always ok and charges nothing', async () => {
		const { store, g } = setup({ ...defaults, budget: false });
		await g.charge('a', 1e12);
		expect(await g.budgetOk('a')).toBe('ok');
		expect(await store.get('aide:tok:site:2026-09-26')).toBeNull();
	});

	it('each budget can be disabled alone', async () => {
		const v = setup({ ...defaults, budget: { ...MONTHLY_OFF, tokensPerDay: false, siteTokensPerDay: 100 } });
		await v.g.charge('a', 99);
		expect(await v.g.budgetOk('a')).toBe('ok');
		await v.g.charge('a', 1);
		expect(await v.g.budgetOk('a')).toBe('site');

		const s = setup({ ...defaults, budget: { ...MONTHLY_OFF, tokensPerDay: 100, siteTokensPerDay: false } });
		for (let i = 0; i < 100; i++) await s.g.charge(`id${i}`, 99);
		expect(await s.g.budgetOk('new')).toBe('ok');
		await s.g.charge('a', 100);
		expect(await s.g.budgetOk('a')).toBe('visitor');
	});
});

describe('checkOrigin', () => {
	const req = (headers: Record<string, string>, url = 'https://example.com/api/aide') =>
		new Request(url, { method: 'POST', headers });
	const origin = 'https://example.com';

	it('accepts sec-fetch-site: same-origin', () => {
		expect(checkOrigin(req({ 'sec-fetch-site': 'same-origin' }), { origin, allowedOrigins: [] })).toBe(true);
	});

	it('refuses same-site alone', () => {
		expect(
			checkOrigin(req({ 'sec-fetch-site': 'same-site', origin: 'https://blog.example.com' }), {
				origin,
				allowedOrigins: []
			})
		).toBe(false);
	});

	it('accepts a cross-site request whose Origin matches the configured origin', () => {
		expect(
			checkOrigin(req({ 'sec-fetch-site': 'cross-site', origin }), { origin, allowedOrigins: [] })
		).toBe(true);
	});

	it('refuses a foreign Origin even with a forged Host / request URL', () => {
		expect(
			checkOrigin(req({ origin: 'https://evil.test', host: 'evil.test' }, 'https://evil.test/api/aide'), {
				origin,
				allowedOrigins: []
			})
		).toBe(false);
	});

	it('accepts an Origin in allowedOrigins', () => {
		expect(
			checkOrigin(req({ 'sec-fetch-site': 'cross-site', origin: 'https://app.example.org' }), {
				origin,
				allowedOrigins: ['https://app.example.org']
			})
		).toBe(true);
	});

	it('with nothing configured, an Origin header alone is refused', () => {
		expect(
			checkOrigin(req({ origin: 'https://example.com' }), { allowedOrigins: [] })
		).toBe(false);
		expect(checkOrigin(req({ 'sec-fetch-site': 'same-origin' }), { allowedOrigins: [] })).toBe(true);
	});

	it('refuses a request with no headers at all', () => {
		expect(checkOrigin(req({}), { origin, allowedOrigins: [] })).toBe(false);
	});

	it('refuses Origin: null', () => {
		expect(checkOrigin(req({ origin: 'null' }), { origin, allowedOrigins: ['null'] })).toBe(false);
	});
});

describe('budget reservations', () => {
	const VISITOR = 'aide:tok:a:2026-09-26';
	const SITE = 'aide:tok:site:2026-09-26';

	/** The reservation, or a failed test when it was refused. */
	function held(r: Awaited<ReturnType<ReturnType<typeof setup>['g']['reserve']>>) {
		if (typeof r === 'string') throw new Error(`refused: ${r}`);
		return r;
	}

	it('turns started together never hold more than the budget', async () => {
		const { g, store } = setup();
		const results = await Promise.all(Array.from({ length: 20 }, () => g.reserve('a', 30_000)));
		// 200k visitor budget: six reservations of 30k, a seventh cut to the 20k left, the rest refused.
		const tokens = results.filter((r) => typeof r !== 'string').map((r) => r.tokens);
		expect(tokens).toEqual([30_000, 30_000, 30_000, 30_000, 30_000, 30_000, 20_000]);
		expect(results.filter((r) => r === 'visitor')).toHaveLength(13);
		expect(await store.get(VISITOR)).toBe('200000');
		expect(await store.get(SITE)).toBe('200000');
	});

	it('cuts a reservation that would cross the budget to what is left', async () => {
		const { g, store } = setup();
		expect(held(await g.reserve('a', 150_000)).tokens).toBe(150_000);
		expect(held(await g.reserve('a', 150_000)).tokens).toBe(50_000);
		expect(await store.get(VISITOR)).toBe('200000');
		expect(await store.get(SITE)).toBe('200000');
	});

	it('refuses a reservation when nothing is left, and takes it back', async () => {
		const { g, store } = setup();
		await g.charge('a', 200_000);
		expect(await g.reserve('a', 30_000)).toBe('visitor');
		expect(await store.get(VISITOR)).toBe('200000');
		expect(await store.get(SITE)).toBe('200000');
	});

	it('holds the whole budget for a turn estimated above it', async () => {
		const { g, store } = setup({ ...defaults, budget: { ...MONTHLY_OFF, tokensPerDay: 10_000, siteTokensPerDay: 5_000_000 } });
		expect(held(await g.reserve('a', 250_000)).tokens).toBe(10_000);
		expect(await g.reserve('a', 250_000)).toBe('visitor');
		expect(await store.get(VISITOR)).toBe('10000');
		expect(await store.get(SITE)).toBe('10000');
	});

	it('settle replaces the held tokens with the real tokens', async () => {
		const { g, store } = setup();
		await held(await g.reserve('a', 30_000)).settle(1_234);
		expect(await store.get(VISITOR)).toBe('1234');
		expect(await store.get(SITE)).toBe('1234');
	});

	it('settle of a cut reservation replaces only what was held', async () => {
		const { g, store } = setup();
		await g.charge('a', 190_000);
		const r = held(await g.reserve('a', 30_000));
		expect(r.tokens).toBe(10_000);
		await r.settle(12_000);
		expect(await store.get(VISITOR)).toBe('202000');
		expect(await store.get(SITE)).toBe('202000');
	});

	it('settles on the day it reserved, across midnight', async () => {
		const { g, c, store } = setup();
		const r = held(await g.reserve('a', 30_000));
		c.advance(12 * 3_600_000);
		await r.settle(500);
		expect(await store.get(VISITOR)).toBe('500');
		expect(await store.get('aide:tok:a:2026-09-27')).toBeNull();
	});

	it('the site budget cuts and refuses as "site", and gives the visitor budget back', async () => {
		const { g, store } = setup({ ...defaults, budget: { ...MONTHLY_OFF, tokensPerDay: 80, siteTokensPerDay: 100 } });
		expect(held(await g.reserve('a', 60)).tokens).toBe(60);
		expect(held(await g.reserve('b', 60)).tokens).toBe(40);
		expect(await g.reserve('c', 60)).toBe('site');
		expect(await store.get(VISITOR)).toBe('60');
		expect(await store.get('aide:tok:b:2026-09-26')).toBe('40');
		expect(await store.get('aide:tok:c:2026-09-26')).toBe('0');
		expect(await store.get(SITE)).toBe('100');
	});

	it('a visitor out of budget does not touch the site counter', async () => {
		const { g, store } = setup({ ...defaults, budget: { ...MONTHLY_OFF, tokensPerDay: 10, siteTokensPerDay: 100 } });
		await g.charge('a', 10);
		const seen: number[] = [];
		const incr = store.incr;
		store.incr = async (key, by, ttl) => {
			if (key === SITE) seen.push(by);
			return incr(key, by, ttl);
		};
		expect(await g.reserve('a', 60)).toBe('visitor');
		expect(seen).toEqual([]);
	});

	it('each budget holds alone', async () => {
		const site = setup({ ...defaults, budget: { ...MONTHLY_OFF, tokensPerDay: false, siteTokensPerDay: 100 } });
		expect(held(await site.g.reserve('a', 60)).tokens).toBe(60);
		expect(held(await site.g.reserve('b', 60)).tokens).toBe(40);
		expect(await site.g.reserve('c', 60)).toBe('site');
		expect(await site.store.get(VISITOR)).toBeNull();

		const visitor = setup({ ...defaults, budget: { ...MONTHLY_OFF, tokensPerDay: 100, siteTokensPerDay: false } });
		expect(held(await visitor.g.reserve('a', 60)).tokens).toBe(60);
		expect(held(await visitor.g.reserve('b', 60)).tokens).toBe(60);
		expect(held(await visitor.g.reserve('a', 60)).tokens).toBe(40);
		expect(await visitor.g.reserve('a', 60)).toBe('visitor');
		expect(await visitor.store.get(SITE)).toBeNull();
	});

	it('holds over a store that answers late, as a shared store does', async () => {
		const { c } = setup();
		const inner = memoryStore({ now: c.now });
		// The counter changes at once, as on the server of a shared store; the answer arrives later.
		const store: typeof inner = {
			...inner,
			async incr(key, by, ttl) {
				const n = await inner.incr(key, by, ttl);
				await new Promise((r) => setTimeout(r, Math.random() * 5));
				return n;
			}
		};
		const g = createGuards({ ...defaults, budget: { ...MONTHLY_OFF, tokensPerDay: 100_000, siteTokensPerDay: 250_000 } }, store, c.now);
		const results = await Promise.all(
			Array.from({ length: 60 }, (_, i) => g.reserve(`visitor${i % 6}`, 30_000))
		);
		const reservations = results.filter((r) => typeof r !== 'string');
		const total = reservations.reduce((sum, r) => sum + r.tokens, 0);
		expect(total).toBeGreaterThan(0);
		expect(total).toBeLessThanOrEqual(250_000);
		// Nothing is left behind by the cut and refused reservations.
		expect(Number(await inner.get(SITE))).toBe(total);
		let visitors = 0;
		for (let v = 0; v < 6; v++) {
			const n = Number(await inner.get(`aide:tok:visitor${v}:2026-09-26`));
			expect(n).toBeLessThanOrEqual(100_000);
			visitors += n;
		}
		expect(visitors).toBe(total);
		// Every turn spends less than it held: the counters end at what was spent.
		await Promise.all(reservations.map((r) => r.settle(1_000)));
		expect(Number(await inner.get(SITE))).toBe(reservations.length * 1_000);
	});

	it('budget: false reserves nothing and holds no turn back', async () => {
		const { g, store } = setup({ ...defaults, budget: false });
		const r = held(await g.reserve('a', 1e9));
		expect(r.tokens).toBe(Infinity);
		await r.settle(1e9);
		expect(await store.get(SITE)).toBeNull();

		const off = setup({ ...defaults, budget: { ...MONTHLY_OFF, tokensPerDay: false, siteTokensPerDay: false } });
		expect(held(await off.g.reserve('a', 1e9)).tokens).toBe(Infinity);
		expect(await off.store.get(SITE)).toBeNull();
	});
});

describe('monthly budgets', () => {
	const MONTH_TOKENS = 'aide:tok:site:2026-09';
	const MONTH_COST = 'aide:cost:site:2026-09';
	const SITE_DAY = 'aide:tok:site:2026-09-26';
	const VISITOR = 'aide:tok:a:2026-09-26';
	const DAILY_OFF = { tokensPerDay: false, siteTokensPerDay: false } as const;

	type Budget = Exclude<Cfg['budget'], false>;
	function monthly(over: Partial<Budget>, start?: number) {
		const c = clock(start);
		const store = memoryStore({ now: c.now });
		const budget: Budget = { tokensPerDay: 1_000, siteTokensPerDay: 10_000, ...MONTHLY_OFF, ...over };
		return { c, store, g: createGuards({ ...defaults, budget }, store, c.now) };
	}

	function held(r: Awaited<ReturnType<ReturnType<typeof setup>['g']['reserve']>>) {
		if (typeof r === 'string') throw new Error(`refused: ${r}`);
		return r;
	}

	it('uses UTC month keys, and counts cost in micro-dollars', async () => {
		const { g, store } = monthly({ siteTokensPerMonth: 500, siteCostPerMonth: 0.5 });
		await g.charge('a', 100, 250);
		expect(await store.get(MONTH_TOKENS)).toBe('100');
		expect(await store.get(MONTH_COST)).toBe('250');
		await g.charge('a', 0, 499_750);
		expect(await g.budgetOk('a')).toBe('site');
	});

	it('budgetOk answers "site" for a spent month and only reads', async () => {
		const { g, store } = monthly({ siteTokensPerMonth: 100, siteCostPerMonth: 1 });
		expect(await g.budgetOk('a')).toBe('ok');
		expect(await store.get(MONTH_TOKENS)).toBeNull();
		expect(await store.get(MONTH_COST)).toBeNull();
		await g.charge('a', 100);
		expect(await g.budgetOk('a')).toBe('site');
	});

	it('keeps the month counters over a day change and resets them in the next month', async () => {
		const { c, g } = monthly({ ...DAILY_OFF, siteTokensPerMonth: 100 });
		await g.charge('a', 100);
		c.advance(2 * 86_400_000); // 2026-09-28
		expect(await g.budgetOk('a')).toBe('site');
		c.advance(3 * 86_400_000); // 2026-10-01
		expect(await g.budgetOk('a')).toBe('ok');
	});

	it('still counts on the 31st what was first charged on the 1st', async () => {
		const { c, g } = monthly(
			{ ...DAILY_OFF, siteTokensPerMonth: 100, siteCostPerMonth: 1 },
			Date.UTC(2026, 9, 1)
		);
		await g.charge('a', 100);
		c.advance(31 * 86_400_000 - 1); // the last millisecond of October
		expect(await g.budgetOk('a')).toBe('site');
		c.advance(1);
		expect(await g.budgetOk('a')).toBe('ok');
	});

	it('cuts on the month budget and gives the difference back to the day counters', async () => {
		const { g, store } = monthly({ siteTokensPerMonth: 40 });
		expect(held(await g.reserve('a', 60)).tokens).toBe(40);
		expect(await store.get(VISITOR)).toBe('40');
		expect(await store.get(SITE_DAY)).toBe('40');
		expect(await store.get(MONTH_TOKENS)).toBe('40');
		expect(await g.reserve('a', 60)).toBe('site');
		expect(await store.get(VISITOR)).toBe('40');
		expect(await store.get(SITE_DAY)).toBe('40');
		expect(await store.get(MONTH_TOKENS)).toBe('40');
	});

	it('cuts the held cost alone on the cost budget, and gives everything back when it refuses', async () => {
		const { g, store } = monthly({ siteTokensPerMonth: 5_000, siteCostPerMonth: 0.0001 });
		const first = held(await g.reserve('a', 60, 70));
		expect([first.tokens, first.cost]).toEqual([60, 70]);
		const second = held(await g.reserve('a', 60, 70));
		expect([second.tokens, second.cost]).toEqual([60, 30]);
		expect(await g.reserve('a', 60, 70)).toBe('site');
		for (const key of [VISITOR, SITE_DAY, MONTH_TOKENS]) expect(await store.get(key)).toBe('120');
		expect(await store.get(MONTH_COST)).toBe('100');
	});

	it('reserves with only a monthly budget on', async () => {
		const tokens = monthly({ ...DAILY_OFF, siteTokensPerMonth: 100 });
		const t = held(await tokens.g.reserve('a', 60, 10));
		expect([t.tokens, t.cost]).toEqual([60, Infinity]);
		await t.settle(5, 10);
		expect(await tokens.store.get(MONTH_TOKENS)).toBe('5');
		expect(await tokens.store.get(MONTH_COST)).toBeNull();

		const cost = monthly({ ...DAILY_OFF, siteCostPerMonth: 1 });
		const r = held(await cost.g.reserve('a', 60, 10));
		expect([r.tokens, r.cost]).toEqual([Infinity, 10]);
		await r.settle(60, 4);
		expect(await cost.store.get(MONTH_COST)).toBe('4');
		expect(await cost.store.get(MONTH_TOKENS)).toBeNull();
	});

	it('settles in the month it reserved, across the end of the month', async () => {
		const { c, g, store } = monthly(
			{ siteTokensPerMonth: 1_000, siteCostPerMonth: 1 },
			Date.UTC(2026, 8, 30, 23, 59, 59)
		);
		const r = held(await g.reserve('a', 300, 400));
		c.advance(2_000);
		await r.settle(20, 30);
		expect(await store.get(MONTH_TOKENS)).toBe('20');
		expect(await store.get(MONTH_COST)).toBe('30');
		expect(await store.get('aide:tok:site:2026-10')).toBeNull();
		expect(await store.get('aide:cost:site:2026-10')).toBeNull();
	});

	it('never holds more than the month or cost budget when turns start together', async () => {
		const c = clock();
		const inner = memoryStore({ now: c.now });
		const store: typeof inner = {
			...inner,
			async incr(key, by, ttl) {
				const n = await inner.incr(key, by, ttl);
				await new Promise((r) => setTimeout(r, Math.random() * 5));
				return n;
			}
		};
		const budget = {
			tokensPerDay: false,
			siteTokensPerDay: 1_000_000,
			siteTokensPerMonth: 250_000,
			siteCostPerMonth: 0.4
		} as const;
		const g = createGuards({ ...defaults, budget }, store, c.now);
		const results = await Promise.all(Array.from({ length: 40 }, () => g.reserve('a', 30_000, 60_000)));
		const reservations = results.filter((r) => typeof r !== 'string');
		const tokens = reservations.reduce((sum, r) => sum + r.tokens, 0);
		const cost = reservations.reduce((sum, r) => sum + r.cost, 0);
		expect(tokens).toBeGreaterThan(0);
		expect(tokens).toBeLessThanOrEqual(250_000);
		expect(cost).toBeLessThanOrEqual(400_000);
		expect(Number(await inner.get(MONTH_TOKENS))).toBe(tokens);
		expect(Number(await inner.get(SITE_DAY))).toBe(tokens);
		expect(Number(await inner.get(MONTH_COST))).toBe(cost);
	});

	it('only ever passes whole numbers to incr', async () => {
		const { g, store } = monthly({ siteTokensPerMonth: 1_000, siteCostPerMonth: 0.0000153 });
		const amounts: number[] = [];
		const incr = store.incr;
		store.incr = async (key, by, ttl) => {
			amounts.push(by);
			return incr(key, by, ttl);
		};
		await g.charge('a', 1.5, 0.1 + 0.2);
		const r = held(await g.reserve('a', 10.2, 100.7));
		await r.settle(3.3, 2.0000000001);
		await g.reserve('a', 5_000, 5_000);
		expect(amounts.length).toBeGreaterThan(0);
		for (const n of amounts) expect(Number.isInteger(n)).toBe(true);
	});

	it('does not let floating-point noise add a micro-dollar', async () => {
		const { g, store } = monthly({ siteCostPerMonth: 1 });
		await g.charge('a', 1, 15.000000000000002);
		expect(await store.get(MONTH_COST)).toBe('15');
		await g.charge('a', 1, 15.2);
		expect(await store.get(MONTH_COST)).toBe('31');
	});
});

describe('addressKey', () => {
	it.each([
		['2001:db8:1:2:3:4:5:6', '2001:db8:1:2::/64'],
		['2001:0db8:0001:0002:ffff:ffff:ffff:ffff', '2001:db8:1:2::/64'],
		['2001:db8::1', '2001:db8:0:0::/64'],
		['2001:DB8:1:2::abcd', '2001:db8:1:2::/64'],
		['[2001:db8:1:2::1]', '2001:db8:1:2::/64'],
		['fe80::1%eth0', 'fe80:0:0:0::/64'],
		['::1', '0:0:0:0::/64'],
		['2001:db8:1:2:3:4:192.0.2.1', '2001:db8:1:2::/64'],
		['::ffff:203.0.113.7', '203.0.113.7'],
		['::ffff:cb00:7107', '203.0.113.7'],
		['0:0:0:0:0:ffff:203.0.113.7', '203.0.113.7'],
		['0:0:0:0:0:FFFF:cb00:7107', '203.0.113.7'],
		['203.0.113.7', '203.0.113.7'],
		['not an address', 'not an address'],
		['1:2:3', '1:2:3'],
		['1::2::3', '1::2::3'],
		['1:2:3:4:5:6:7:8:9', '1:2:3:4:5:6:7:8:9'],
		['2001:db8:zz::1', '2001:db8:zz::1']
	])('%s → %s', (input, out) => {
		expect(addressKey(input)).toBe(out);
	});
});

describe('clientId', () => {
	const ev = (addr: string) => ({ getClientAddress: () => addr });

	it('is a stable hex HMAC for the same address and salt', async () => {
		const a = await clientId(ev('203.0.113.7'), { salt: 's1' });
		expect(a).toMatch(/^[0-9a-f]{64}$/);
		expect(await clientId(ev('203.0.113.7'), { salt: 's1' })).toBe(a);
		expect(await clientId(ev('203.0.113.8'), { salt: 's1' })).not.toBe(a);
	});

	it('differs with a different salt', async () => {
		expect(await clientId(ev('203.0.113.7'), { salt: 's1' })).not.toBe(
			await clientId(ev('203.0.113.7'), { salt: 's2' })
		);
	});

	it('never contains the address', async () => {
		const id = await clientId(ev('203.0.113.7'), { salt: 's1' });
		expect(id).not.toContain('203.0.113.7');
		expect(id).not.toContain('203');
	});

	it('keys an IPv6 address by its /64', async () => {
		const a = await clientId(ev('2001:db8:1:2::1'), { salt: 's' });
		expect(await clientId(ev('2001:db8:1:2:ffff::9'), { salt: 's' })).toBe(a);
		expect(await clientId(ev('2001:db8:1:3::1'), { salt: 's' })).not.toBe(a);
	});

	it('uses clientKey when given, not the address', async () => {
		let called = false;
		const e = {
			getClientAddress: () => {
				called = true;
				return 'proxy';
			},
			request: new Request('https://x.test', { headers: { 'x-real-ip': '198.51.100.1' } })
		};
		const key = (x: typeof e) => x.request.headers.get('x-real-ip') ?? '';
		const viaKey = await clientId(e, { salt: 's', clientKey: key });
		expect(called).toBe(false);
		expect(viaKey).toBe(await clientId(ev('198.51.100.1'), { salt: 's' }));
	});
});
