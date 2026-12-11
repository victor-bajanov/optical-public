// GET /__local/vars: the local worker's resolved vars in the Workers settings
// API's own body, so bin/_smoke_lib.py reads them with the same parser as a
// deployed script's (contract: fetch_local_vars's docstring there).

/** @param {{ vars: Record<string, unknown>, secretNames: readonly string[] }} input */
export function settingsApiBody({ vars, secretNames }) {
  const bindings = Object.keys(vars)
    .sort()
    .map((name) => {
      const value = vars[name];
      return typeof value === "string" ? { type: "plain_text", name, text: value } : { type: "json", name, json: value };
    });
  for (const name of [...secretNames].sort()) bindings.push({ type: "secret_text", name });
  return { success: true, errors: [], messages: [], result: { bindings } };
}
