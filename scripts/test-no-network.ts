/** Tests never reach the internet: only servers they start on this computer. */
const real = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const { hostname } = new URL(input instanceof Request ? input.url : input);
  return /^(127\.0\.0\.1|localhost|\[::1\])$/.test(hostname)
    ? real(input, init)
    : Promise.reject(new Error(`A test tried to reach ${hostname}`));
};
