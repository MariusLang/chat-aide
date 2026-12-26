# Security

## The key stays on the server

`@chat-aide/sveltekit/server` maps its `browser` export condition to a module that imports a
specifier that does not exist, so a client bundle importing it fails to build with
`@chat-aide/sveltekit/server-only-imported-in-browser` in the error. Errors to the client are opaque
`{ error, message }` JSON; the provider's real error goes to `onError` only. Nothing is logged
except the few one-time setup warnings listed in [Deployment](deployment.md#warnings).

## What the endpoint refuses

| check | refusal |
|---|---|
| `Sec-Fetch-Site: same-origin`, or `Origin` equal to `origin` or listed in `allowedOrigins` (`same-site` is not enough; without `origin` only `Sec-Fetch-Site: same-origin` passes; never compared with `Host`) | `403 origin_refused` |
| `authorize(event)` returning `false` (or throwing) | `403 unauthorized`; a returned `Response` is sent as is |
| rate limit per visitor (`rateLimit.requests` per `windowSeconds` for messages; `rateLimit.warmups` for `GET` warm-ups and the `llms` paths, which can start the crawl) | `429 rate_limited` |
| a spent budget: tokens per visitor or site per day, tokens or cost for the site per month | `429 budget_exhausted` |
| `admit(event)` answering anything but `'ok'` (or throwing) | `429 budget_exhausted` |
| body: shape, message count, characters per message, parts per message, route, DOM text size, a byte cap on the whole body | `400 invalid_request` with the failing path only |
| methods other than `GET`/`POST` | `405 method_not_allowed` |

### It is callable by scripts

The origin check stops *other web pages* from spending your key through a visitor's browser. It
does **not** stop a script: a non-browser client sends whatever headers it likes, so the endpoint
is callable by anyone who can reach your site. What bounds that is the rate limit and the
budgets, above all the site-wide ones, together with the single read-only tool and the
site-scoped system prompt. Set `siteTokensPerDay` to what you are willing to pay per day, and
`siteTokensPerMonth` or `siteCostPerMonth` to what you are willing to pay per month (with a
persistent `store`). Add `authorize` if the chat should only serve signed-in or consenting
visitors, or `admit` to close it from your own accounting
([`admit`](configuration.md#admit)).

Requests sent in parallel do not get around the budgets. Each turn holds its estimated tokens
(and cost) before the model is called, never more than a budget has left, and is stopped between
steps once it has used them ([Budgets and their overshoot](configuration.md#budgets-and-their-overshoot)).

### Behind a proxy

The rate limit and the per-visitor budget are keyed by an HMAC of `event.getClientAddress()`
under a salt; no address is stored. An IPv6 address counts by its /64, since one connection
usually has a whole /64 to pick addresses from. With SvelteKit the library reads no forwarded header by itself (the Next.js and web-standard adapters do, see [Next.js](nextjs.md#rate-limits-behind-a-proxy)). Behind a proxy or CDN that SvelteKit's
adapter is not configured for, every visitor has the proxy's address, shares one bucket, and one
client can use it up for everybody. Handler creation cannot detect this. Either configure your
adapter's address header (e.g. `ADDRESS_HEADER` on adapter-node), or pass `clientKey`:

```ts
clientKey: (event) => event.request.headers.get('cf-connecting-ip') ?? event.getClientAddress()
```

Read only a header your proxy sets and a client cannot forge.

## One route rule

Every route the library touches — `aide.route`, `GET ?route=`, `read_page`'s argument, crawled
links, sitemap `<loc>`s, `llms.txt` links, redirect targets — must be a pathname of at most 512
characters starting with exactly one `/`, with no `\`, no `%2f`/`%5c`/`%2e`, no control
character, resolving to the configured origin (or the in-process sentinel without one). Dot
segments are resolved and query and hash dropped. Excludes are then matched against the pathname
**as SvelteKit decodes it for routing**, so `/%61pi/x` is `/api/x` and excluded; an undecodable
pathname is refused. A refused route is `400 invalid_request` or, from `read_page`, "Not a page of
this site.", and no read is made. The visitor's own route (`aide.route`, `GET ?route=`) is the
exception for excludes: on an excluded page the chat still answers, but that page is not read,
its DOM text is dropped and the model is told it cannot read it. The route that results from resolving dot segments must still
start with exactly one `/`, so `/.//evil.example` is refused too.

A page that says `noindex`, in a robots meta tag or an `X-Robots-Tag` header, is treated like an
excluded one: not mapped, not served, not given to `read_page`, and the chat on it works without
its text or its DOM text. It is requested, though, since the directive is on the page.
`pages.respectNoindex: false` turns this off ([llms.txt](llms-txt.md#pages-that-say-noindex)).

Default excludes: `/api/**`, any last segment with a file extension, and last segments `logout`,
`logoff`, `signout`, `sign-out`, `unsubscribe`, `delete`, `remove` (a GET there may act). The
defaults match in any letter case (`/API/x` is excluded too); your own excludes match as written.

## Reads of your site

Every read is anonymous: `credentials: 'omit'` and a fresh set of headers holding only `accept`,
`accept-language: *` and the library's internal marker (`x-aide-internal`, random per process).
No cookie or header of the visitor's request is forwarded, so nothing personalised or behind a
login enters a cache other visitors read from. Redirects are followed only when the target passes
the route rule, at most 3 hops. A read is abandoned after 10 seconds, and a body over 2 MB is
treated as unreadable. Only a `200` HTML page, or a `200` markdown answer from its `.md` twin, is
cached as a page; anything else is a miss, remembered for 60 seconds without its body. A page that
says `noindex` is not cached either: only that it said so is remembered, for `cache.ttlSeconds`.

The origin reads go to is `config.origin`, never the request's `Host`. See
[Deployment → origin](deployment.md#origin).

Reads come from your server, so what your edge or network hides from the public is not hidden
from them: a route behind edge authentication (Vercel deployment protection, Cloudflare Access),
an IP allowlist or a VPN answers a read from inside as it would answer you. `read_page` takes any
route of the site, linked or not. **Put every such route in `pages.exclude`.** `noindex` on such a
page keeps its text out, but the page is still requested.

## Prompt injection

Page text (the current page and each `read_page` result) and the site outline, built from crawled
titles, headings and descriptions, sit in delimited data blocks. Visitor messages go to the model
as ordinary chat messages, outside those blocks; the default system prompt names all of them as
data. The one tool reads pages of this site and nothing else; there is no tool that fetches, writes or
navigates. But crawled text reaches every visitor's prompt, so text a visitor wrote (comments,
forum posts, reviews, profile fields) can carry instructions to other visitors' chats.
**Put `data-aide-ignore` on every element holding visitor-written text:**

```svelte
<section data-aide-ignore>
	{#each comments as c}<p>{c.body}</p>{/each}
</section>
```

The extractor drops those subtrees on the server and in the widget. The widget marks itself
`data-aide-ignore` too, so a transcript is never read back as page text.

## What an answer may render

The answer's markdown is rendered to DOM nodes by Svelte components, never through an HTML string,
and nothing in an answer makes the browser send a request without a click:

- **No images.** `![alt](url)` and reference images become their alt text. No `<img>`, `srcset`
  or CSS `url()` is created from an answer.
- **Links** keep only `http(s)` and same-origin targets. With `answerLinks: 'same-origin'` (the
  default) a link to another host renders as its text; `'any'` keeps it with
  `rel="noopener noreferrer"` and `target="_blank"`. Same-origin links navigate with `goto` on
  click, and carry `data-sveltekit-preload-data="false"` and `data-sveltekit-preload-code="false"`, so
  hovering one does not run a `load`. A same-origin link whose last segment is one of the
  side-effect segments above (`/logout`, `/account/delete`) renders as its text, so page text
  read by the model cannot hand a signed-in visitor a click that acts on their session. Links to
  routes you excluded yourself are kept: the widget does not know your excludes.
- Raw HTML is shown as text.

## DOM text

The widget sends the page's visible text only when the server asked for it in the warm-up, and
the server uses it only when `pageContext` is `'dom'`, or `'auto'` and its own render is thin; it
is never cached. A forged `dom` reaches only the forger's own conversation.

## Privacy

What leaves the browser: the visitor's messages, the route, the widget's random `sessionId`, and
the page's text when the server asked for it. It goes to your server and from there to your
provider; the library stores none of it. The thread is kept in the tab's `sessionStorage`
(`persistThread={false}` to switch off), next to the `sessionId`. The disclosure line under the
composer names the provider; set `disclosure` to the sentence your policy needs.

Nothing happens on the visitor's device before the chat is used. A rendered widget reads and
writes no storage and sends no request until the visitor opens it, or you set `open`. The first
open mints the `sessionId`, restores the thread and sends the warm-up. `mode="inline"` has no
opening: the window is on the page from the start, so the thread is read when it renders, and the
SvelteKit widget sends its warm-up then. The `sessionId` is still written only with the first
message. `persistThread={false}` keeps the thread out of storage; the `sessionId` is stored either
way.

Where you need consent before any of that, render the widget with `enabled={false}` until you
have it. A disabled widget touches neither storage nor the network. The same holds for a store
you pass as `chat`: `createChat` and `useAide` wait for the first `open()` or `send()`, or for
your own code to read `messages` or `sessionId`.

## CSP

No inline scripts. The shadcn theme's styles are a stylesheet imported by its components. The
plain theme injects one `<style>`, which takes `nonce`, or `stylesheet={false}` when you link
`@chat-aide/sveltekit/themes/plain/plain.css` yourself. The `offset` prop is applied as an inline
`style` attribute, so under a strict `style-src` without `'unsafe-inline'` leave `offset` unset and
set `--aide-offset-x` / `--aide-offset-y` from your own stylesheet instead ([Theming](theming.md#csp)).

## Supply chain

No `postinstall`, no `bin`; dependencies are caret ranges within a major; `pnpm audit --prod --audit-level moderate`
runs in CI. SDK telemetry is disabled on every `streamText` call, even when the host app registered a
telemetry integration.
