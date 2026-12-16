/** The browser never controls the proxy credential. */
export function backendHeaders(incoming, host, secret) {
  const headers = { ...incoming, host };
  // Node lowercases HTTP headers; strip any client-supplied value even when disabled.
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === "x-trading-proxy-secret") delete headers[key];
  }
  if (secret) headers["x-trading-proxy-secret"] = secret;
  return headers;
}
