// provider-offscreen.js
// Media-provider profile shim for the offscreen document (opt-in; only provider-profile apps ship it).
// Contract: docs/reference/media-provider-profile-contract.md
//
// Loaded as a classic script before offscreen.js. The provider runtime turns EXT-X-BYTERANGE
// playlists into absolute URLs tagged "#serp-br=<first>-<last>"; this shim turns that fragment into a
// Range request (fetch() never sends URL fragments) and checks that the server honoured it.
// Every other request passes through unchanged.
(function () {
  const root = typeof globalThis !== "undefined" ? globalThis : self;
  if (root.__serpProviderOffscreenFetch || typeof root.fetch !== "function") return;
  const nativeFetch = root.fetch.bind(root);
  const FRAGMENT = /#serp-br=(\d+)-(\d+)$/;

  function withRange(init, first, last) {
    const headers = new Headers((init && init.headers) || {});
    headers.set("Range", `bytes=${first}-${last}`);
    return { ...(init || {}), headers };
  }

  async function sliceFullResponse(response, first, last) {
    const buffer = await response.arrayBuffer();
    const body = buffer.slice(first, last + 1);
    return new Response(body, {
      status: 206,
      statusText: "Partial Content",
      headers: { "Content-Type": response.headers.get("Content-Type") || "application/octet-stream", "Content-Length": String(body.byteLength) },
    });
  }

  root.fetch = async function serpProviderFetch(input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    const match = typeof url === "string" ? url.match(FRAGMENT) : null;
    if (!match) return nativeFetch(input, init);
    const first = Number(match[1]);
    const last = Number(match[2]);
    const cleanUrl = url.slice(0, match.index);
    const response = await nativeFetch(cleanUrl, withRange(init, first, last));
    if (response.status === 200) return sliceFullResponse(response, first, last);
    return response;
  };
  root.__serpProviderOffscreenFetch = true;
})();
