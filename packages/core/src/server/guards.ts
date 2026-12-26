import type { ResolvedConfig, Store } from '../shared/types.js';
import { wholeUp, withoutNoise } from './estimate.js';

/**
 * Same-origin check (spec §3.6). `Sec-Fetch-Site: same-origin` passes; otherwise the `Origin`
 * header must equal the configured origin or be listed in `allowedOrigins`. `same-site` alone
 * is not enough. Never compares against the request URL or `Host`.
 */
export function checkOrigin(
	request: Request,
	opts: { origin?: string; allowedOrigins: string[] }
): boolean {
	if (request.headers.get('sec-fetch-site') === 'same-origin') return true;
	const o = request.headers.get('origin');
	if (!o || o === 'null') return false;
	if (opts.origin !== undefined && o === opts.origin) return true;
	return opts.allowedOrigins.includes(o);
}

const encoder = new TextEncoder();
const keys = new Map<string, Promise<CryptoKey>>();

function hmacKey(salt: string): Promise<CryptoKey> {
	let k = keys.get(salt);
	if (!k) {
		k = crypto.subtle.importKey('raw', encoder.encode(salt), { name: 'HMAC', hash: 'SHA-256' }, false, [
			'sign'
		]);
		keys.set(salt, k);
	}
	return k;
}

/**
 * The part of an address that identifies one client: an IPv6 address by its /64, since one
 * connection usually gets a whole /64 to pick addresses from; an IPv4-mapped IPv6 address as its
 * IPv4 address; anything else (IPv4, or what is not an address) as given.
 */
export function addressKey(address: string): string {
	let a = address.trim().toLowerCase();
	if (a.startsWith('[') && a.endsWith(']')) a = a.slice(1, -1);
	a = a.split('%')[0]!; // zone index
	if (!a.includes(':')) return address;
	const v4 = /^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(a);
	if (v4) {
		const [b0, b1, b2, b3] = v4.slice(2).map(Number) as [number, number, number, number];
		a = `${v4[1]}${((b0 << 8) | b1).toString(16)}:${((b2 << 8) | b3).toString(16)}`;
	}
	const halves = a.split('::');
	if (halves.length > 2) return address;
	const head = halves[0] ? halves[0].split(':') : [];
	const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
	const fill = 8 - head.length - tail.length;
	if (halves.length === 2 ? fill < 1 : fill !== 0) return address;
	const groups = [...head, ...Array<string>(halves.length === 2 ? fill : 0).fill('0'), ...tail];
	if (!groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return address;
	const n = groups.map((g) => parseInt(g, 16));
	// IPv4-mapped (`::ffff:a.b.c.d`), however it was spelled.
	if (n.slice(0, 5).every((g) => g === 0) && n[5] === 0xffff) {
		return `${n[6]! >> 8}.${n[6]! & 255}.${n[7]! >> 8}.${n[7]! & 255}`;
	}
	return `${groups
		.slice(0, 4)
		.map((g) => parseInt(g, 16).toString(16))
		.join(':')}::/64`;
}

/**
 * The visitor's rate-limit identity: hex HMAC-SHA256 of the client address (by `addressKey`) or
 * of `clientKey(event)` when given, under `salt`. The address itself is never stored.
 */
export async function clientId<E extends { getClientAddress(): string }>(
	event: E,
	opts: { salt: string; clientKey?: (e: E) => string }
): Promise<string> {
	const raw = opts.clientKey ? opts.clientKey(event) : addressKey(event.getClientAddress());
	const sig = await crypto.subtle.sign('HMAC', await hmacKey(opts.salt), encoder.encode(raw));
	return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, '0')).join('');
}

export interface Guards {
	/** Counts one request in the visitor's bucket; `true` = allowed. */
	rate(kind: 'chat' | 'warmup', id: string): Promise<boolean>;
	/** Reads the day's and the month's counters without writing. */
	budgetOk(id: string): Promise<'ok' | 'visitor' | 'site'>;
	/** Adds a finished turn's tokens and cost (micro-dollars) to the counters that are on. */
	charge(id: string, tokens: number, cost?: number): Promise<void>;
	/**
	 * Holds a turn's estimated tokens and cost (micro-dollars) before it starts, so turns started
	 * together cannot all pass one check. No reservation crosses a budget: one that would is cut to
	 * what is left, and refused when nothing is left. Whatever is not held is taken back.
	 */
	reserve(id: string, tokens: number, cost?: number): Promise<Reservation | 'visitor' | 'site'>;
}

export interface Reservation {
	/**
	 * The tokens held for the turn, which it may use before it is stopped: the estimate, or less
	 * when a budget had less left. `Infinity` when no token budget is on.
	 */
	tokens: number;
	/** The same for the turn's cost, in micro-dollars. `Infinity` when no cost budget is on. */
	cost: number;
	/** Replaces the held tokens and cost with the real ones, on the day and month they were reserved. */
	settle(tokens: number, cost?: number): Promise<void>;
}

/** One budget that is on, as the store counts it for one visitor at one moment. */
interface Counter {
	key: string;
	unit: 'tokens' | 'cost';
	cap: number;
	ttl: number;
	/** What a refusal by this budget is called. */
	scope: 'visitor' | 'site';
}

/** Day counters outlive their UTC day by a minute, so a late charge still lands. */
const DAY_TTL = 86_400 + 60;
/**
 * The same for the longest month. A counter is created inside its month and `incr` never extends
 * its life, so this lasts to the month's end however early the first charge came.
 */
const MONTH_TTL = 31 * 86_400 + 60;

/** Rate limit, token budgets and the cost budget over a `Store` (spec §3.5, §3.6). */
export function createGuards(
	cfg: Pick<ResolvedConfig, 'rateLimit' | 'budget'>,
	store: Store,
	now: () => number = Date.now
): Guards {
	const { rateLimit, budget } = cfg;

	/** The budgets that are on, in the order a turn reserves them. */
	function counters(id: string): Counter[] {
		if (budget === false) return [];
		const date = new Date(now()).toISOString();
		const day = date.slice(0, 10);
		const month = date.slice(0, 7);
		const { tokensPerDay, siteTokensPerDay, siteTokensPerMonth, siteCostPerMonth } = budget;
		const on: Counter[] = [];
		const add = (key: string, unit: Counter['unit'], cap: number | false, ttl: number, scope: Counter['scope']) => {
			if (cap !== false) on.push({ key, unit, cap, ttl, scope });
		};
		// The visitor's budget first: what it refuses never reaches the site counters, so a burst
		// from one visitor cannot hold the site's budget until it is taken back.
		add(`aide:tok:${id}:${day}`, 'tokens', tokensPerDay, DAY_TTL, 'visitor');
		add(`aide:tok:site:${day}`, 'tokens', siteTokensPerDay, DAY_TTL, 'site');
		add(`aide:tok:site:${month}`, 'tokens', siteTokensPerMonth, MONTH_TTL, 'site');
		add(
			`aide:cost:site:${month}`,
			'cost',
			siteCostPerMonth === false ? false : Math.floor(withoutNoise(siteCostPerMonth * 1_000_000)),
			MONTH_TTL,
			'site'
		);
		return on;
	}

	async function used(key: string): Promise<number> {
		return Number(await store.get(key)) || 0;
	}

	return {
		async rate(kind, id) {
			if (rateLimit === false) return true;
			const { windowSeconds } = rateLimit;
			const limit = kind === 'chat' ? rateLimit.requests : rateLimit.warmups;
			const win = Math.floor(now() / 1000 / windowSeconds);
			const n = await store.incr(`aide:rl:${kind}:${id}:${win}`, 1, windowSeconds);
			return n <= limit;
		},

		async budgetOk(id) {
			for (const c of counters(id)) {
				if ((await used(c.key)) >= c.cap) return c.scope;
			}
			return 'ok';
		},

		async charge(id, tokens, cost = 0) {
			const spent = { tokens: amount(tokens), cost: amount(cost) };
			await add(counters(id), spent);
		},

		async reserve(id, tokens, cost = 0) {
			// The keys are fixed now, so the turn settles on the day and month it reserved in.
			const on = counters(id);
			// At least one of each, so a turn is refused only when nothing is left.
			const held = { tokens: Math.max(1, amount(tokens)), cost: Math.max(1, amount(cost)) };

			for (const [i, c] of on.entries()) {
				const asked = held[c.unit];
				const granted = await hold(c, asked);
				if (granted === asked) continue;
				// Every counter of one unit holds the same amount, so those before this one give back
				// the difference; a refusal gives back everything, whatever its unit.
				await Promise.all(
					on.slice(0, i).map((before) => {
						if (granted === 0) return store.incr(before.key, -held[before.unit], before.ttl);
						if (before.unit === c.unit) return store.incr(before.key, granted - asked, before.ttl);
					})
				);
				if (granted === 0) return c.scope;
				held[c.unit] = granted;
			}

			const reserved = { ...held };
			const limited = (unit: Counter['unit']) => (on.some((c) => c.unit === unit) ? reserved[unit] : Infinity);
			return {
				tokens: limited('tokens'),
				cost: limited('cost'),
				async settle(spentTokens, spentCost = 0) {
					await add(on, {
						tokens: amount(spentTokens) - reserved.tokens,
						cost: amount(spentCost) - reserved.cost
					});
				}
			};
		}
	};

	/**
	 * Adds `amount` to a counter and takes back what went past its cap; resolves to what stays
	 * held, zero when nothing was left. Only `incr` is used, and its answer decides, so this holds
	 * for a shared store too: turns that race see each other's amounts and can only be granted less.
	 */
	async function hold(c: Counter, amount: number): Promise<number> {
		const over = Math.min(amount, (await store.incr(c.key, amount, c.ttl)) - c.cap);
		if (over <= 0) return amount;
		await store.incr(c.key, -over, c.ttl);
		return amount - over;
	}

	/** Adds to each counter the change for its unit. */
	async function add(on: Counter[], by: Record<Counter['unit'], number>): Promise<void> {
		await Promise.all(on.map((c) => (by[c.unit] === 0 ? undefined : store.incr(c.key, by[c.unit], c.ttl))));
	}
}

/** A count as a `Store` takes it: a whole number, rounded up, never below zero. */
function amount(n: number): number {
	return n > 0 ? wholeUp(n) : 0;
}
