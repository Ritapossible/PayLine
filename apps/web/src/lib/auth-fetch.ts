/**
 * A fetch that asks for a bearer token on every call. Privy access tokens are
 * short-lived and refreshed by Privy, so the dashboard fetches one per request
 * instead of storing it.
 */
export function bearerFetch(getToken: () => Promise<string>, base: typeof fetch = (input, init) => fetch(input, init)) {
  return async (request: Request): Promise<Response> => {
    const token = await getToken();
    const headers = new Headers(request.headers);
    headers.set("authorization", `Bearer ${token}`);
    return base(new Request(request, { headers }));
  };
}
