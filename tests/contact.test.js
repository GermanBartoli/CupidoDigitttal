import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { onRequestPost } from "../_worker.js";

function request(fields) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  return new Request("https://cupido.example/api/contact", {
    method: "POST",
    body: form,
  });
}

const valid = {
  nombre: "Ana",
  email: "ana@example.com",
  servicio: "Diseño e identidad",
  mensaje: "Quiero renovar la identidad de mi marca.",
};

function environment() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../migrations/0001_cupo_contacto.sql", import.meta.url), "utf8"));
  return {
    CONTACT_RECIPIENT: "destino@example.com",
    CUPO_CONTACTO: {
      prepare(sql) {
        return { bind: (clave) => ({ first: async () => db.prepare(sql).get(clave) }) };
      },
    },
  };
}

test("rechaza envíos sin configurar destinatario", async () => {
  const response = await onRequestPost({ request: request(valid), env: {} });
  assert.equal(response.status, 503);
});

test("valida datos antes de enviar", async () => {
  const response = await onRequestPost({
    request: request({ ...valid, email: "incorrecto" }),
    env: environment(),
  });
  assert.equal(response.status, 400);
});

test("envía al destinatario configurado en el servidor", async (context) => {
  const originalFetch = globalThis.fetch;
  context.after(() => {
    globalThis.fetch = originalFetch;
  });
  let url;
  let body;
  let headers;
  globalThis.fetch = async (destination, options) => {
    url = destination;
    body = new URLSearchParams(options.body);
    headers = options.headers;
    return new Response(JSON.stringify({ success: "true" }), { status: 200 });
  };

  const response = await onRequestPost({
    request: request(valid),
    env: environment(),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(url, "https://formsubmit.co/ajax/destino%40example.com");
  assert.equal(body.get("email"), valid.email);
  assert.equal(body.get("message"), valid.mensaje);
  assert.equal(headers.Origin, "https://cupido.example");
  assert.equal(headers.Referer, "https://cupido.example/");
});

test("avisa cuando el buzón todavía requiere activación", async (context) => {
  const originalFetch = globalThis.fetch;
  context.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        success: "false",
        message: "This form needs Activation.",
      }),
      { status: 200 },
    );

  const response = await onRequestPost({
    request: request(valid),
    env: environment(),
  });
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /no está activado/);
});

test("no confirma el envío si el proveedor lo rechaza", async (context) => {
  const originalFetch = globalThis.fetch;
  context.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = async () => new Response(JSON.stringify({ success: false }), { status: 200 });

  const response = await onRequestPost({
    request: request(valid),
    env: environment(),
  });
  assert.equal(response.status, 502);
  assert.equal((await response.json()).ok, false);
});

test("limita a dos envíos por IP durante un minuto", async (context) => {
  const originalFetch = globalThis.fetch;
  context.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = async () => new Response(JSON.stringify({ success: "true" }), { status: 200 });

  const env = environment();
  assert.equal((await onRequestPost({ request: request(valid), env })).status, 200);
  assert.equal((await onRequestPost({ request: request(valid), env })).status, 200);
  const limited = await onRequestPost({ request: request(valid), env });
  assert.equal(limited.status, 429);
  assert.match((await limited.json()).error, /Esperá un minuto/);
});

test("dos reservas simultáneas ocupan los dos lugares disponibles", async (t) => {
  let enviados = 0;
  t.mock.method(globalThis, "fetch", async () => {
    enviados++;
    return Response.json({ success: "true" });
  });
  const env = environment();
  const solicitudes = Array.from({ length: 4 }, () =>
    onRequestPost({ request: request(valid), env }),
  );
  const respuestas = await Promise.all(solicitudes);
  assert.deepEqual(respuestas.map((r) => r.status).sort(), [200, 200, 429, 429]);
  assert.equal(enviados, 2);
});

test("Rechaza datos demasiado grandes o ilegibles antes de reservar cupo", async (t) => {
  const env = environment();
  const red = t.mock.method(globalThis, "fetch", async () => assert.fail("No debe enviar"));
  const enviar = (body, headers = {}) =>
    onRequestPost({
      env,
      request: new Request("https://cupido.example/api/contact", { method: "POST", body, headers }),
    });
  assert.equal((await enviar("corto", { "Content-Length": "12001" })).status, 413);
  const flujo = new ReadableStream({
    start(c) {
      c.enqueue(new Uint8Array(12001));
      c.close();
    },
  });
  const r = await onRequestPost({
    env,
    request: new Request("https://cupido.example/api/contact", {
      method: "POST",
      body: flujo,
      duplex: "half",
    }),
  });
  assert.equal(r.status, 413);
  assert.equal((await enviar("datos sin formulario")).status, 400);
  assert.equal(
    (await onRequestPost({ env, request: request({ ...valid, servicio: "otro" }) })).status,
    400,
  );
  assert.equal(red.mock.callCount(), 0);
});
test("Solo entrega el mensaje si el servicio de cupo está disponible", async (t) => {
  const red = t.mock.method(globalThis, "fetch", async () => assert.fail("No debe enviar"));
  for (const CUPO_CONTACTO of [
    undefined,
    {
      prepare() {
        throw Error("Fallo interno");
      },
    },
  ]) {
    const r = await onRequestPost({
      request: request(valid),
      env: { ...environment(), CUPO_CONTACTO },
    });
    assert.equal(r.status, 503);
    assert.doesNotMatch(await r.text(), /Fallo interno/);
  }
  assert.equal(red.mock.callCount(), 0);
});
test("El Worker conserva los recursos y no admite leer el formulario por GET", async () => {
  const { default: worker } = await import("../_worker.js");
  const env = { ASSETS: { fetch: (req) => new Response(new URL(req.url).pathname) } };
  const pedir = (ruta) => worker.fetch(new Request("https://cupido.example" + ruta), env);
  assert.equal((await pedir("/api/contact")).status, 405);
  assert.equal(await (await pedir("/styles.css")).text(), "/styles.css");
});
