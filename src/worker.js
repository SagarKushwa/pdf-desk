import * as E from "./engine.js";
const send = (m, t) => self.postMessage(m, t || []);
// Every error costs the engine some of its stack for good, so the stack is put back between jobs.
const sp = globalThis.$sp, rest = sp?.value;
self.onmessage = ({ data: { id, op, args } }) => {
  try {
    const r = op === "build" ? E.build(args, (note) => send({ id, note })) : E[op](args);
    const t = r && (r.data?.buffer || r.bytes?.buffer);
    send({ id, ok: r }, t ? [t] : []);
  } catch (e) {
    const m = e.message || String(e);
    send({ id, error: m, password: e instanceof E.NeedPassword, broken: (typeof WebAssembly !== "undefined" && e instanceof WebAssembly.RuntimeError) || /alloc|out of memory|memory access|Aborted|call stack/i.test(m) });
  }
  if (sp) sp.value = rest;
};
send({ ready: true });