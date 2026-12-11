// Serves /__local/* on the worker's own origin (Miniflare routes that path
// here; everything else, /cdn-cgi/handler/scheduled included, goes to the real
// worker). It hands the request to the launcher in Node over a service
// binding, so /__local/vars and /__local/health live next to the API the
// harnesses call, as bin/_smoke_lib.py's fetch_local_vars expects.
export default {
  async fetch(request, env) {
    return env.LAUNCHER.fetch(request);
  },
};
