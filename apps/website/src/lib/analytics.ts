import { inject, pageview } from '@vercel/analytics';
import { afterNavigate } from '$app/navigation';

/**
 * Same as `injectAnalytics` from `@vercel/analytics/sveltekit`, which still
 * subscribes to `$app/stores` (removed in SvelteKit 3) and throws on load.
 * Must be called during component initialisation.
 */
export function injectAnalytics(props: { mode?: 'development' | 'production' } = {}) {
	if (typeof window === 'undefined') return;

	inject(
		{
			...props,
			basePath: import.meta.env.VITE_VERCEL_OBSERVABILITY_BASEPATH,
			disableAutoTrack: true,
			framework: 'sveltekit'
		},
		import.meta.env.VITE_VERCEL_OBSERVABILITY_CLIENT_CONFIG
	);

	afterNavigate(({ to }) => {
		if (to?.route.id) pageview({ route: to.route.id, path: to.url.pathname });
	});
}
