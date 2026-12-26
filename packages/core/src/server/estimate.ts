import type { Limits } from '../shared/limits.js';
import type { TokenPrice, Usage } from '../shared/types.js';

/**
 * The tokens of `text`, counted without a tokenizer and on the high side: four ASCII characters
 * to a token, and two UTF-8 bytes to a token for everything else. Text outside ASCII does not
 * pack four characters into a token: this counts a CJK character as 1.5 tokens, a Cyrillic,
 * Greek, Arabic or accented Latin letter as 1, and an emoji as 2.
 */
export function estimateTokens(text: string): number {
	let ascii = 0;
	let bytes = 0;
	for (let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		if (c < 0x80) ascii++;
		else if (c < 0x800) bytes += 2;
		// Half of a surrogate pair: the pair is one character of four bytes.
		else if (c >= 0xd800 && c <= 0xdfff) bytes += 2;
		else bytes += 3;
	}
	return Math.ceil(ascii / 4 + bytes / 2);
}

/**
 * The tokens a turn may use, counted before it starts (spec §3.5): every step may resend the
 * prompt plus a page read, and write up to `maxOutputTokens`. The page to be read is not known
 * yet, so its `pageChars` count at the prompt's own tokens per character: the prompt holds the
 * site's outline and current page, and the site's other pages are written in the same script.
 */
export function estimateTurn(
	prompt: unknown,
	limits: Pick<Limits, 'maxSteps' | 'pageChars' | 'maxOutputTokens'>
): number {
	const text = JSON.stringify(prompt) ?? '';
	const tokens = estimateTokens(text);
	const perChar = text.length > 0 ? tokens / text.length : 0.25;
	return limits.maxSteps * (Math.ceil(tokens + limits.pageChars * perChar) + limits.maxOutputTokens);
}

/** `n` without what floating-point arithmetic added past the sixth decimal (15.000000000000002 is 15). */
export function withoutNoise(n: number): number {
	return Number(n.toFixed(6));
}

/** `n` rounded up to a whole number, which a `Store` counter needs. */
export function wholeUp(n: number): number {
	return Math.ceil(withoutNoise(n));
}

/**
 * The cost of the turn `estimateTurn` counted as `tokens`, in micro-dollars (tokens times USD per
 * 1M tokens): every step writes `maxOutputTokens`, and the rest of its tokens are input.
 */
export function estimateCost(
	tokens: number,
	limits: Pick<Limits, 'maxSteps' | 'maxOutputTokens'>,
	price: TokenPrice
): number {
	const output = limits.maxSteps * limits.maxOutputTokens;
	return (tokens - output) * price.input + output * price.output;
}

/**
 * The cost of one step's reported usage, in micro-dollars. `inputTokens` is the total and includes
 * what was read from and written to the provider's cache, which have prices of their own.
 */
export function usageCost(usage: Usage, price: Required<TokenPrice>): number {
	const read = usage.inputTokenDetails?.cacheReadTokens ?? 0;
	const write = usage.inputTokenDetails?.cacheWriteTokens ?? 0;
	const rest = Math.max(0, (usage.inputTokens ?? 0) - read - write);
	return (
		rest * price.input +
		read * price.cacheRead +
		write * price.cacheWrite +
		(usage.outputTokens ?? 0) * price.output
	);
}
