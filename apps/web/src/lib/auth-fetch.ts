/**
 * A fetch that asks for a bearer token on every call. Privy access tokens are
 * short-lived and refreshed by Privy, so the dashboard fetches one per request
 * instead of storing it. With no token (the Privy sign-in has ended), it
 * answers 401 itself without calling the API, so the dashboard treats it like
 * any other expired session.
 */
export function bearerFetch(getToken: () => Promise<string>, base: typeof fetch = (input, init) => fetch(input, init)) {
  return async (request: Request): Promise<Response> => {
    let token: string;
    try {
      token = await getToken();
    } catch (error) {
      const message = error instanceof Error ? error.message : "Your sign-in has ended. Sign in again.";
      return Response.json({ code: "unauthorized", message }, { status: 401 });
    }
    const headers = new Headers(request.headers);
    headers.set("authorization", `Bearer ${token}`);
    return base(new Request(request, { headers }));
  };
}
