// Outbound requests never follow redirects and give up after 30 s.
export const safeFetch = (url: string | URL, init: RequestInit = {}) =>
  fetch(url, {
    ...init,
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });
