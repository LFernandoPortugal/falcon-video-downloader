// fetch with retries for passing failures: a CDN answering 502 for one segment, or a
// dropped connection, must not throw away a download with hundreds of good segments.

const PASSING = new Set([408, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524]);
const DELAYS = [1, 2, 4, 8, 15, 15]; // seconds before each retry
const MAX_WAIT = 20; // stay under the 30 s after which Chrome stops an idle service worker

export function wait(seconds, signal) {
  return new Promise((resolve, reject) => {
    const stop = () => (clearTimeout(t), reject(signal.reason));
    const t = setTimeout(() => (signal?.removeEventListener("abort", stop), resolve()), seconds * 1000);
    if (signal?.aborted) stop();
    else signal?.addEventListener("abort", stop, { once: true });
  });
}

const STALL = 25; // seconds without any data before a request is given up as dead

// fetch that never hangs: fails with a TypeError, like a lost connection, when the server goes quiet.
async function fetchAlive(url, init) {
  const quiet = new AbortController();
  const signal = init.signal ? AbortSignal.any([init.signal, quiet.signal]) : quiet.signal;
  const guard = async (work) => {
    const t = setTimeout(() => quiet.abort(new TypeError("El servidor dejó de responder.")), STALL * 1000);
    try {
      return await work;
    } finally {
      clearTimeout(t);
    }
  };
  const res = await guard(fetch(url, { ...init, signal }));
  if (!res.body) return res;
  // The original body is taken only when somebody starts reading, so clone() and text() still work.
  // Only the time spent waiting for data counts, not pauses of the reader.
  let reader;
  const body = new ReadableStream(
    {
      async pull(c) {
        reader ??= original().getReader();
        const { value, done } = await guard(reader.read());
        if (done) c.close();
        else c.enqueue(value);
      },
      cancel: (why) => (reader ? reader.cancel(why) : original().cancel(why)),
    },
    { highWaterMark: 0 }
  );
  const native = Object.getOwnPropertyDescriptor(Response.prototype, "body").get;
  const original = () => native.call(res);
  return Object.defineProperty(res, "body", { value: body });
}

const fileName = (url) => new URL(url instanceof Request ? url.url : url).pathname.split("/").pop();

async function withRetries(url, init, { retries = DELAYS.length, onRetry } = {}, read) {
  const signal = init.signal;
  for (let attempt = 0; ; attempt++) {
    let failure, info, retryAfter = 0;
    try {
      const res = await fetchAlive(url, init);
      if (!PASSING.has(res.status)) return await read(res);
      failure = `El servidor respondió ${res.status}`;
      retryAfter = Number(res.headers.get("retry-after")) || 0;
      info = { status: res.status, headers: Object.fromEntries(res.headers), body: (await res.text().catch(() => "")).slice(0, 300) };
    } catch (e) {
      // fetch and body reads report a lost connection as TypeError; anything else is final.
      if (signal?.aborted || !(e instanceof TypeError)) throw e;
      failure = /dejó de responder/.test(e.message) ? "El servidor dejó de responder" : "Se perdió la conexión";
    }
    if (attempt >= retries) {
      const tries = attempt ? ` después de ${attempt + 1} intentos` : "";
      throw Object.assign(new Error(`${failure} en ${fileName(url)}${tries}. Prueba de nuevo en unos minutos.`), { final: true, info });
    }
    onRetry?.();
    await wait(Math.min(Math.max(DELAYS[Math.min(attempt, DELAYS.length - 1)], retryAfter), MAX_WAIT), signal);
  }
}

// Returns the response; statuses that retrying can't fix (403, 404…) are returned as they are.
export const fetchRetry = (url, init = {}, options) => withRetries(url, init, options, (res) => res);

// Returns the whole body, also retrying when the connection drops halfway.
export const fetchBytes = (url, init = {}, options) =>
  withRetries(url, init, options, async (res) => {
    if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status} en ${fileName(url)}`), { status: res.status, info: { status: res.status, headers: Object.fromEntries(res.headers) } });
    return new Uint8Array(await new Response(res.body).arrayBuffer());
  });

// Options for Mediabunny's UrlSource. By itself it retries neither error statuses nor,
// for other origins, lost connections. `final` errors already used up their retries.
export const retryingSource = (options) => ({
  fetchFn: (url, init) => fetchRetry(url, init, options),
  getRetryDelay: (failures, error) => (error?.final || failures > DELAYS.length ? null : (options?.onRetry?.(), DELAYS[failures - 1])),
});
