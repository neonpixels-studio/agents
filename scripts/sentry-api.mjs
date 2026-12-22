// The one place scripts reach Sentry: `sentry.get(path)` returns {status,
// body} for a path under the API root. Scripts take a `sentry` argument so
// tests can pass a stand-in.
const API_ROOT = 'https://sentry.io/api/0';

export function sentryApi(token) {
  return {
    async get(path) {
      const response = await fetch(`${API_ROOT}${path}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const body = response.ok ? await response.json() : null;

      return { status: response.status, body };
    },
  };
}
