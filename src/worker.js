import * as E from "./engine.js";
const send = (m, t) => self.postMessage(m, t || []);
self.onmessage = ({ data: { id, op, args } }) => {
  try {
    const r = op === "build" ? E.build(args, (note) => send({ id, note })) : E[op](args);
    const t = r && (r.data?.buffer || r.bytes?.buffer);
    send({ id, ok: r }, t ? [t] : []);
  } catch (e) {
    send({ id, error: e.message || String(e), password: e instanceof E.NeedPassword });
  }
};
send({ ready: true });
