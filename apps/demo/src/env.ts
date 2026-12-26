/**
 * SvelteKit 3 only exposes the variables declared here through `$app/env/private`; anything not
 * listed is `undefined` there, with no error.
 */
import { defineEnvVars } from '@sveltejs/kit/env';

/** Without a schema a variable is required; this one makes it optional. */
const optional = (value: string | undefined) => value;

export const variables = defineEnvVars({
	ORIGIN: { schema: optional, description: 'The public origin of the site, e.g. https://example.com' },
	CHAT_AIDE_PROVIDER: { schema: optional },
	CHAT_AIDE_MODEL: { schema: optional },
	CHAT_AIDE_API_KEY: { schema: optional },
	CHAT_AIDE_BASE_URL: { schema: optional },
	CHAT_AIDE_OPTIONS: { schema: optional },
	AIDE_MOCK: { schema: optional, description: 'Set to 1 for the mock model the Playwright run uses' }
});
