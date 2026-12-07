// Thin fetch wrapper: adds the CSRF header, turns server error codes into plain words.
export class ApiError extends Error {
  constructor(status, code, message, retryAfter = 0) {
    super(message || code);
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter; // seconds, for slow_down
  }
}

const PLAIN = {
  bad_password: 'That password is not right.',
  slow_down: 'Too many tries. Please wait a few minutes, then try again.',
  bad_login: 'The name or password is not right.',
  own_invite: 'This is your own invitation link. Send it to the person you want to chat with.',
  bad_device_link: 'This code does not work any more: it works once, for 10 minutes. Make a new one on your other device.',
  bad_invite: 'This invite has expired or was already used. Ask your friend for a new one.',
  name_taken: 'That name is already taken. Please pick another one.',
  invite_limit: 'You already have 3 open invite links, the most allowed. Send one of those, or cancel one first.',
  no_such_user: 'Nobody uses that exact name. Check the spelling, or send them an invite link instead.',
  already_connected: 'You are already connected with this person.',
  already_requested: 'A request is already waiting for this person.',
  self: 'That is your own name.',
  bad_link: 'This link does not work any more. Ask for a new one.',
  not_found: 'That could not be found any more.',
  too_large: 'That message is too long.',
  bad_request: 'Something was missing. Please check and try again.',
  gifs_down: 'GIFs cannot be loaded right now. Please try again in a moment.',
  gifs_busy: 'GIFs are resting. Try again in a few minutes.',
  network: 'Cannot reach the server. Check your connection and try again.',
  server: 'The server had a problem. Please try again in a moment.',
  unauthorized: 'Your session ended. Please sign in again.'
};

function waitWords(secs) {
  if (secs < 90) return 'a minute';
  const mins = Math.ceil(secs / 60);
  if (mins < 90) return mins + ' minutes';
  const hrs = Math.round(mins / 60);
  return hrs + (hrs === 1 ? ' hour' : ' hours');
}

export function plainError(err) {
  if (err instanceof ApiError && err.code === 'slow_down' && err.retryAfter > 0) {
    return 'Too many wrong tries. For safety, please wait ' + waitWords(err.retryAfter) + ', then try again.';
  }
  if (err instanceof ApiError) return PLAIN[err.code] || (err.status >= 500 ? PLAIN.server : err.message || PLAIN.server);
  if (err && (err.name === 'OperationError' || err.message === 'bad_wrap')) return 'That did not unlock your key. Check the password.';
  return 'Something went wrong. Please try again.';
}

let unauthorizedHook = null;
export function onUnauthorized(fn) { unauthorizedHook = fn; }

// Routes where a 401 is an answer, not a lost session.
const OPEN_ROUTES = /^\/api\/(login|register|kdf|state|join|devices\/claim)/;

export async function api(method, path, body) {
  const headers = { 'X-Commu': '1' };
  const init = { method, headers, credentials: 'same-origin' };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(path, init);
  } catch (e) {
    throw new ApiError(0, 'network', PLAIN.network);
  }
  let data = null;
  const text = await res.text(); // always consume the body, even for 204
  if (res.status === 204) return null;
  if (text) { try { data = JSON.parse(text); } catch (e) { data = null; } }
  if (!res.ok) {
    const code = (data && data.error) || (res.status === 401 ? 'unauthorized' : res.status === 404 ? 'not_found' : res.status === 429 ? 'slow_down' : 'server');
    if (res.status === 401 && !OPEN_ROUTES.test(path) && unauthorizedHook) unauthorizedHook();
    throw new ApiError(res.status, code, data && data.message, (data && data.retry_after) || 0);
  }
  return data;
}

export const get = (p) => api('GET', p);
export const post = (p, b) => api('POST', p, b === undefined ? {} : b);
export const del = (p) => api('DELETE', p);
export const put = (p, b) => api('PUT', p, b === undefined ? {} : b);
