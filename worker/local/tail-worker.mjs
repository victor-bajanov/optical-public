// Local tail consumer for the local e2e stack. workerd hands it one TraceItem
// per finished invocation of the real worker (fetch, scheduled, DO alarm,
// RPC, ...) with that invocation's console lines, exceptions and outcome: the
// shape `wrangler tail --format json` streams. It forwards them to the
// launcher's JSONL sink over a service binding (a Node function, not a
// network fetch). Like every worker in the config, it has the outbound router.
export default {
  async tail(events, env) {
    await env.SINK.fetch("http://sink/", { method: "POST", body: JSON.stringify(events) });
  },
};
