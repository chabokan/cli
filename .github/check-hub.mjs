/* eslint n/no-unsupported-features/node-builtins: ["error", {"version": "24.0.0"}] */
// Check the public V1 challenge without sending credentials or following redirects.
const response = await fetch('https://apihub.chabokan.net/api/v1/accounts/info/', {
  redirect: 'error',
  signal: AbortSignal.timeout(15_000),
})
const challenge = response.headers.get('www-authenticate') ?? ''
if (response.status !== 401 || !/^Bearer(?:\s|$)/i.test(challenge)) {
  throw new Error('Production Hub V1 must advertise Bearer authentication. Retry after the Hub rollout.')
}
