// @effect-diagnostics globalDate:off -- QuickJS interrupt deadlines run synchronously outside Effect.
import variant from "@jitl/quickjs-singlefile-cjs-release-sync";
import { getChallenge } from "bgutils-js/botguard";
import { buildURL, getHeaders, USER_AGENT } from "bgutils-js/utils";
import { WebPoMinter } from "bgutils-js/webpo";
import { newQuickJSWASMModuleFromVariant, type QuickJSWASMModule } from "quickjs-emscripten-core";
import type { TokenSession } from "./PoTokenMinter.ts";

// Public YouTube Web client identifier used for both WAA requests.
const requestKey = "O43z0dpjhgX20SCx4KAo";
let engine: Promise<QuickJSWASMModule> | undefined;

// No host objects, filesystem, environment or network in the downloaded interpreter.
async function sandbox() {
  const module = await (engine ??= newQuickJSWASMModuleFromVariant(Promise.resolve(variant)));
  const vm = module.newContext();
  vm.runtime.setMemoryLimit(32 * 1024 * 1024);
  vm.runtime.setMaxStackSize(512 * 1024);
  // Pass binary strings as URI components so embedded zero bytes survive the WASM ABI.
  for (const [name, convert] of Object.entries({ decodeBase64: atob, encodeBase64: btoa })) {
    const fn = vm.newFunction(name, (value) =>
      vm.newString(encodeURIComponent(convert(decodeURIComponent(vm.getString(value))))),
    );
    vm.setProp(vm.global, name, fn);
    fn.dispose();
  }
  function run(source: string) {
    const deadline = Date.now() + 1500;
    vm.runtime.setInterruptHandler(() => Date.now() > deadline);
    const value = vm.unwrapResult(vm.evalCode(source));
    try {
      vm.unwrapResult(vm.runtime.executePendingJobs(1000));
      return vm.dump(value);
    } finally {
      if (value.alive) value.dispose();
    }
  }
  run(`
    globalThis.atob = text => decodeURIComponent(decodeBase64(encodeURIComponent(text)));
    globalThis.btoa = bytes => decodeURIComponent(encodeBase64(encodeURIComponent(bytes)));
  `);
  return { run, dispose: () => vm.dispose() };
}

export async function evaluatePlayer(source: string) {
  const vm = await sandbox();
  try {
    return vm.run(`(function(){\n${source}\n})()`);
  } finally {
    vm.dispose();
  }
}

const browserShim = `
globalThis.window = globalThis.self = globalThis;
globalThis.location = {href:"https://www.youtube.com/", origin:"https://www.youtube.com", hostname:"www.youtube.com", protocol:"https:"};
globalThis.navigator = {userAgent:${JSON.stringify(USER_AGENT)}, language:"en-US", languages:["en-US"]};
globalThis.performance = {now: () => Date.now()};
globalThis.addEventListener = globalThis.removeEventListener = () => {};
globalThis.setTimeout = fn => Promise.resolve().then(fn);
globalThis.clearTimeout = () => {};
globalThis.document = {
  location, defaultView:window, body:{}, documentElement:{}, cookie:"",
  addEventListener, removeEventListener, getElementsByTagName:()=>[], querySelector:()=>null,
  createElement: tagName => ({tagName, style:{}, setAttribute(){}, getContext:()=>null})
};
`;

export async function initializeBotGuard(fetchFunction: typeof fetch): Promise<TokenSession> {
  const challenge = await getChallenge({ requestKey, fetchFunction });
  let script = challenge.interpreterJavascript?.privateDoNotAccessOrElseSafeScriptWrappedValue;
  if (!script) {
    const raw = challenge.interpreterUrl?.privateDoNotAccessOrElseTrustedResourceUrlWrappedValue;
    if (!raw) throw new Error("Missing interpreter");
    const url = new URL(raw, "https://www.youtube.com");
    if (
      !["https://www.google.com", "https://www.youtube.com", "https://www.gstatic.com"].includes(
        url.origin,
      )
    )
      throw new Error("Invalid interpreter origin");
    const response = await fetchFunction(url, { redirect: "error" });
    if (!response.ok) throw new Error("Interpreter unavailable");
    script = await response.text();
  }
  const vm = await sandbox();
  try {
    vm.run(browserShim);
    vm.run(script);
    // Keep the VM callbacks inside QuickJS. Only strings and byte arrays cross the boundary.
    vm.run(`
      globalThis.signals = [];
      globalThis[${JSON.stringify(challenge.globalName)}].a(
        ${JSON.stringify(challenge.program)}, snapshot => {
          snapshot(value => { globalThis.answer = value }, [undefined, undefined, signals]);
        }, true, undefined, () => {}, [[],[]], undefined, false, Array(5).fill(() => {})
      );
    `);
    const answer = vm.run("answer");
    if (typeof answer !== "string" || !answer) throw new Error("No BotGuard snapshot");
    const response = await fetchFunction(buildURL("GenerateIT"), {
      method: "POST",
      headers: getHeaders(),
      body: JSON.stringify([requestKey, answer]),
      redirect: "error",
    });
    if (!response.ok) throw new Error("Integrity service unavailable");
    const payload: unknown = await response.json();
    if (!Array.isArray(payload)) throw new Error("Invalid integrity response");
    const rawToken: unknown = payload[0];
    const rawTtl: unknown = payload[1];
    let integrityToken: string | null;
    if (rawToken === null || typeof rawToken === "string") {
      integrityToken = rawToken;
    } else {
      throw new Error("Invalid integrity response");
    }
    let ttlSeconds: number;
    if (typeof rawTtl === "number" && Number.isFinite(rawTtl)) {
      ttlSeconds = rawTtl;
    } else {
      throw new Error("Invalid integrity response");
    }
    if (!integrityToken) throw new Error("No integrity token provided");
    const minter = await WebPoMinter.create({ integrityToken }, [
      async (bytes) => {
        vm.run(
          `Promise.resolve(signals[0](new Uint8Array([${bytes}]))).then(fn => {globalThis.mint = fn})`,
        );
        if (!vm.run('typeof mint === "function"')) throw new Error("No minter");
        return async (binding) => {
          vm.run(
            `globalThis.result = null; Promise.resolve(mint(new Uint8Array([${binding}]))).then(bytes => { globalThis.result = Array.from(bytes) })`,
          );
          const result: unknown = vm.run("result");
          if (!Array.isArray(result) || !result.length) throw new Error("Mint failed");
          return new Uint8Array(result);
        };
      },
    ]);
    return {
      ttlSeconds,
      mintCallback: (id) => minter.mintAsWebsafeString(id),
      dispose: vm.dispose,
    };
  } catch (error) {
    vm.dispose();
    throw error;
  }
}
