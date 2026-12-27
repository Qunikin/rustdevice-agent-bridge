// Race a promise against a timeout. Rejects with an `E_TIMEOUT` error (used to map proxy
// timeouts to HTTP 504 / WebSocket 504 responses in the direct listener and hub relay).
export function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error(message);
      error.code = 'E_TIMEOUT';
      reject(error);
    }, ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
