# Configuration

`aide(config)` and `createChatHandler(config)` take the same `AideConfig` (exported as a type from
`@chat-aide/sveltekit/server`). It is validated with zod when the handler is created; an invalid
config throws `AideConfigError` with the path that failed, e.g.
`limits.pageChars: 1200000 is above the ceiling 50000; raise it deliberately with limitCeilings: { pageChars: 1200000 }`.
Unknown keys are refused.

## Options

| option | default | meaning |
|---|---|---|
| `provider` | required | `{ name, model, apiKey?, baseURL?, headers?, options?, … }`, see [Providers](providers.md) |
| `origin` | none | the site's public origin (`https://example.com`, no path). Never taken from the request. See [Deployment](deployment.md#origin) |
| `endpoint` | `'/api/chat'` | the chat path; pass the same to the widget |
| `pages.include` | `[]` | extra crawl seeds |
| `pages.exclude` | `[]` | globs never read, mapped or served: `*` one segment, `**` any depth (`/blog/drafts/**`). The chat still works on an excluded page, without that page's text |
| `pages.respectNoindex` | `true` | treat a page that says `noindex` (a `<meta name="robots">` tag or an `X-Robots-Tag` header) like an excluded page, and do not follow the links of a page that says `nofollow`. `false` ignores both. See [llms.txt](llms-txt.md#pages-that-say-noindex) |
| `pages.source` | none | `async () => Page[]` in place of the crawl, see below |
| `llms.read` | `true` | read the site's own `/llms.txt` and `/llms-full.txt` |
| `llms.preferMarkdown` | `true` | ask for `<route>.md` before the HTML of each page |
| `llms.serve` | `true` | the hook answers `/llms.txt`, `/llms-full.txt`, `<route>.md` (when the app does not) |
| `llms.serveSource` | `false` | also serve pages that came from `pages.source` |
| `cache.ttlSeconds` | `3600` | page and site-map lifetime; stale pages are served while a refresh runs |
| `waitUntil` | detected | `(promise) => void`, for a platform whose own is not detected ([Deployment](deployment.md#serverless)) |
| `systemPrompt` | `defaultSystemPrompt` | a string, or `(ctx: PromptContext) => string` |
| `persona` | none | `{ name?, tone?, language?, audience?, refusals? }`, rendered under the system prompt |
| `facts` | none | `string \| string[]`: facts the pages do not carry (pricing, support address) |
| `pageContext` | `'auto'` | where the current page's text comes from: `'server'`, `'dom'`, or `'auto'` (server render, the widget's DOM text when the render is thinner than `minPageChars`) |
| `suggestions` | none | `string[]` or `{ [route]: string[], '*': string[] }`, sent in the warm-up |
| `limits` | see below | any subset |
| `limitCeilings` | see below | raises a ceiling deliberately |
| `rateLimit` | `{ requests: 20, windowSeconds: 600, warmups: 60 }` | per visitor, fixed windows; `false` turns it off |
| `budget` | `{ tokensPerDay: 200_000, siteTokensPerDay: 5_000_000, siteTokensPerMonth: false, siteCostPerMonth: false }` | each limit may be `false`; `false` turns all off. `siteCostPerMonth` needs `price`, see [Budgets](#budgets-and-their-overshoot) |
| `store` | in-memory | shared state, see [Deployment](deployment.md#shared-store); requires `salt` |
| `salt` | random per process | HMAC salt for visitor keys; required with `store`, refused without it |
| `allowedOrigins` | `[]` | extra origins whose `Origin` header the endpoint accepts. The library sends no CORS headers and answers `OPTIONS` with `405`: a widget on another origin also needs your app to answer the preflight and add `access-control-allow-origin` |
| `authorize` | none | `(event) => boolean \| Response \| Promise<…>`; `false` → `403 unauthorized`, a `Response` is returned as is |
| `admit` | none | `({ sessionId, route }) => 'ok' \| 'budget_exhausted'`, or a promise of it: your own say on each message, see [`admit`](#admit) |
| `clientKey` | client address | `(event) => string`, the visitor's rate-limit identity (read [this](deployment.md#behind-a-proxy) first) |
| `caching` | `true` | provider prompt-cache markers |
| `onMessage`, `onResponse`, `onRefused`, `onError` | none | callbacks, see below |

## Limits

Every number is a default. Pass any subset in `limits`; a value above its ceiling is refused as a
likely typo, and accepted once you raise the ceiling with `limitCeilings`.

| limit | default | ceiling | meaning |
|---|---|---|---|
| `pageChars` | 12 000 | 50 000 | text of one page (current page, `read_page`, DOM text) |
| `minPageChars` | 200 | 5 000 | below this a page is "thin" (and `'auto'` asks for the DOM) |
| `outlineChars` | 6 000 | 40 000 | the site outline in the prompt |
| `historyTurns` | 12 | 50 | turns of history the server keeps |
| `historyChars` | 16 000 | 100 000 | characters of history the server keeps |
| `maxOutputTokens` | 1 024 | 8 192 | per model step |
| `maxSteps` | 3 | 8 | model steps per turn (tool calls included) |
| `messageChars` | 4 000 | 20 000 | one visitor message |
| `messages` | 60 | 200 | messages in one request body |
| `maxPages` | 200 | 5 000 | pages mapped, and pages (and misses) cached per instance |
| `crawlConcurrency` | 4 | 16 | reads in flight during the crawl |
| `crawlBudgetMs` | 1 500 | 10 000 | how long a turn or an `llms` request waits for the crawl |

```ts
aide({
	provider,
	limits: { pageChars: 30_000, maxPages: 8_000 },
	limitCeilings: { maxPages: 8_000 }, // above the 5 000 ceiling, deliberately
	rateLimit: { requests: 40 },
	budget: { siteTokensPerDay: false }
});
```

The server windows the history (oldest dropped first) whatever the client sends, and the widget
trims its request to `messages` and `messageChars` from the warm-up, so a long tab never gets
stuck on `400`.

## Budgets and their overshoot

| budget | counts | window | default |
|---|---|---|---|
| `tokensPerDay` | tokens, per visitor | UTC day | 200 000 |
| `siteTokensPerDay` | tokens, whole site | UTC day | 5 000 000 |
| `siteTokensPerMonth` | tokens, whole site | UTC calendar month | off |
| `siteCostPerMonth` | USD, whole site | UTC calendar month | off |

The limits apply together: a message is refused with `429 budget_exhausted` when any one of them
has nothing left. Passing one field keeps the defaults of the others.

```ts
aide({
	provider,
	store,
	salt: env.AIDE_SALT,
	budget: { siteTokensPerMonth: 20_000_000 }
});
```

**A monthly budget needs a persistent `store`.** The default `memoryStore()` starts at zero on
every restart or deploy. That hardly matters over a day, but over a month it does
([Deployment → shared store](deployment.md#shared-store)).

Token budgets count `inputTokens + outputTokens`. Before the model is called, a turn holds an
estimate of its tokens on each counter that is on: `maxSteps` × (the prompt, a page read
and `maxOutputTokens`). The estimate uses no tokenizer and errs high: four ASCII characters count
as one token, and so do two UTF-8 bytes of any other character, which makes a CJK character 1.5
tokens. The page read counts at the prompt's own tokens per character.

The held tokens never take a counter past its budget. A turn whose estimate does not fit holds
what is left, and a turn is refused only when nothing is left, so a visitor's first turn is
answered even when its estimate is above `tokensPerDay`. A turn is stopped before its next step
once its finished steps have used the tokens it holds. It then ends as it does at `maxSteps`: the
stream finishes normally, with the text sent so far. When the turn ends, however it ends (a later
step failing, the visitor disconnecting), the held tokens are replaced by the usage of every
finished step. So:

- turns started together hold no more than the budget between them, however many there are;
- a turn passes the tokens it holds by less than one step. A budget is therefore overshot by less
  than one step for each turn that uses up what it holds, as a rule the one turn that held the
  last of the budget. A step costs what the provider reports for it: the estimate does not
  bound the size of a single step;
- while turns run, the tokens they hold can refuse a turn the real usage would have let through,
  or stop one a step early.

The site budgets are what bound your bill: a per-visitor key is an address (an IPv6 /64), and
addresses are cheap to rotate.

A step for which the provider reports no usage at all is counted at the estimate for one step,
so an endpoint that streams no usage cannot run outside the budgets. OpenAI-compatible endpoints
are asked for usage (`includeUsage`); a warning is printed once when a step still comes without it.

### A cost budget

`siteCostPerMonth` is a limit in USD. It needs `price`, the price of your model in USD per
1M tokens:

```ts
aide({
	provider,
	store,
	salt: env.AIDE_SALT,
	budget: {
		siteCostPerMonth: 25,
		// Example numbers. Use your model's price list.
		price: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 }
	}
});
```

`input` and `output` are required. `cacheRead` defaults to `input`, so a cached token is never
assumed cheaper than you said, and `cacheWrite` defaults to 1.25 × `input`. The library has no
price list of its own: **keep `price` in line with the model you configure**, and change both
together. `siteCostPerMonth` without `price` is refused at startup, and so is `price` without
`siteCostPerMonth` (`siteCostPerMonth: false` keeps the price and switches the limit off).

Before the model is called, a turn holds an estimated cost beside its tokens: the estimated input
at `price.input` plus `maxOutputTokens` at `price.output`, for `maxSteps` steps. It is stopped
before its next step once its finished steps have used the tokens or the cost it holds. When it
ends, both are replaced by the real ones, in the day and month they were held in. A step's real
cost is its cache reads at `cacheRead`, its cache writes at `cacheWrite`, the rest of its input at
`input` and its output at `output`. A step with no usage reported costs the estimate for one step.
The held cost never takes the month's counter past `siteCostPerMonth`, and the overshoot is by
less than one step, as for tokens. The count is as good as the `price` you give and the usage your
provider reports; the provider's invoice is what you pay.

## `admit`

`admit` lets your application close the chat from its own accounting: a balance, a plan, a switch
an operator can flip.

```ts
aide({
	provider,
	// `billing.chatAllowed()` is yours, and caches its answer
	admit: async () => ((await billing.chatAllowed()) ? 'ok' : 'budget_exhausted')
});
```

It receives `{ sessionId, route }` and is called for each message, after the request is validated
and the budgets are found not to be spent, and before `onMessage` and the model call. Warm-ups and
invalid requests do not call it. The visitor waits for it, so keep it quick or cache its answer.
Anything but `'ok'` refuses the message with `429 budget_exhausted`, which reaches `onRefused`. If
it throws or rejects, the error goes to `onError` and the message is refused the same way.
`AdmitEvent` and `AdmitVerdict` are exported as types from `@chat-aide/sveltekit/server`.

## The refusal sentence

The default sentence for `budget_exhausted` names no window, since the same code answers a spent
day, a spent month and a refusal from `admit`: "The chat has reached its usage limit. Please try
again later." A site that can say more may override `strings.errors.budget_exhausted` in the
widget ([Theming](theming.md#strings)).

## The prompt, and when it caches

The prompt is assembled in a fixed order: system prompt, persona, facts, site outline (the
static prefix), then the current page, the windowed history and the visitor's message. With
`caching: true`, Anthropic gets `cacheControl` on the prefix and Bedrock a `cachePoint`; OpenAI,
Gemini, DeepSeek, Groq and the OpenAI-compatible endpoints cache on their side.

The prefix is byte-identical between requests only while its inputs are. Each of these starts a
new prefix, so the next request pays full price for it:

- a `systemPrompt` function whose result varies per request (it receives the route);
- a `facts` value that changes;
- the "outline is partial" note, present while the crawl is still running, and the outline
  itself changing as the map fills or refreshes.

Providers cache only a prefix above their minimum length (Anthropic's is model-specific and
larger for its small models), so a small site's prefix may not cache at all. The library does
not pad it.

## `pages.source`

For a site whose content lives in a CMS, is too large to crawl, or cannot be rendered by the app:

```ts
import type { Page } from '@chat-aide/sveltekit/server';

aide({
	provider,
	pages: {
		source: async (): Promise<Page[]> =>
			(await cms.published()).map((p) => ({
				route: `/docs/${p.slug}`,
				title: p.title,
				description: p.summary,
				headings: [],
				text: p.plainText
			}))
	}
});
```

When set, the crawl does not run and `read_page` reads from it; the current page still comes
from a render or the DOM. Routes go through the same route rule and excludes, at most `maxPages`
are kept, text is cut to `pageChars`.

**Return only text any visitor may read.** What the function returns reaches the model, and
through the model any visitor who asks. It is not served on the `llms` paths unless you set
`llms.serveSource: true`, but that does not keep it from the chat.

## Callbacks

None delays the response; each runs after its event under `waitUntil`, and a throw is handed to
`onError` (one from `onError` itself is dropped), never to the visitor.

```ts
onMessage({ sessionId, route, text, at })
onResponse({ sessionId, route, text, usage, model, provider, durationMs, finishReason, toolCalls, at })
onRefused({ sessionId, code, at })   // invalid_request, origin_refused, rate_limited, budget_exhausted, unauthorized, method_not_allowed, provider_error
onError({ sessionId, error, at })    // the provider's real error; the visitor sees a generic sentence
```

`usage` is AI SDK 7's `LanguageModelUsage` summed over the steps (`inputTokens`, `outputTokens`,
`totalTokens`, `inputTokenDetails.{noCacheTokens, cacheReadTokens, cacheWriteTokens}`,
`outputTokenDetails.{textTokens, reasoningTokens}`), each `undefined` where the provider does not
report it. `sessionId` is minted by the widget and is the only identifier the library has.
