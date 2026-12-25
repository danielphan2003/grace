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
async function createSandbox() {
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
  function evaluate(source: string) {
    const deadline = Date.now() + 1500;
    vm.runtime.setInterruptHandler(() => Date.now() > deadline);
    const value = vm.unwrapResult(vm.evalCode(source));
    try {
      vm.unwrapResult(vm.runtime.executePendingJobs(1000));
      return value;
    } catch (error) {
      if (value.alive) value.dispose();
      throw error;
    }
  }
  function run(source: string) {
    const value = evaluate(source);
    try {
      return vm.dump(value);
    } finally {
      if (value.alive) value.dispose();
    }
  }
  function runVoid(source: string) {
    const value = evaluate(source);
    if (value.alive) value.dispose();
  }
  run(`
    globalThis.atob = text => decodeURIComponent(decodeBase64(encodeURIComponent(text)));
    globalThis.btoa = bytes => decodeURIComponent(encodeBase64(encodeURIComponent(bytes)));
  `);
  return { run, runVoid, dispose: () => vm.dispose() };
}

type Sandbox = Awaited<ReturnType<typeof createSandbox>>;

const PLAYER_VM_CACHE_LIMIT = 2;
const PLAYER_CALL_MARKER = '\nfunction process(n = "", sp = "", s = "") {';

interface PlayerVmEntry {
  readonly promise: Promise<Sandbox>;
  active: number;
  disposeRequested: boolean;
  disposed: boolean;
}

const playerVms = new Map<string, PlayerVmEntry>();

const hashPlayerSource = (source: string): string => {
  let h1 = 0xdeadbeef ^ source.length;
  let h2 = 0x41c6ce57 ^ source.length;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${source.length.toString(36)}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
};

const splitPlayerSource = (
  source: string,
): { readonly base: string; readonly call: string | undefined } => {
  const marker = source.lastIndexOf(PLAYER_CALL_MARKER);
  if (marker < 0) return { base: source, call: undefined };
  return { base: source.slice(0, marker), call: source.slice(marker + 1) };
};

const disposePlayerVm = (entry: PlayerVmEntry) => {
  if (entry.disposed || entry.active > 0) return;
  entry.disposed = true;
  void entry.promise.then(
    (vm) => vm.dispose(),
    () => {},
  );
};

const evictOverflowPlayerVms = () => {
  while (playerVms.size > PLAYER_VM_CACHE_LIMIT) {
    const oldestKey = playerVms.keys().next().value;
    if (oldestKey === undefined) break;
    const entry = playerVms.get(oldestKey);
    playerVms.delete(oldestKey);
    if (entry !== undefined) {
      entry.disposeRequested = true;
      disposePlayerVm(entry);
    }
  }
};

const createPlayerVm = async (baseSource: string): Promise<Sandbox> => {
  const vm = await createSandbox();
  try {
    vm.runVoid(`
      globalThis.__graceExportedVars = (function() {
        ${baseSource}
        return typeof exportedVars !== "undefined" ? exportedVars : undefined;
      })();
    `);
    return vm;
  } catch (error) {
    vm.dispose();
    throw error;
  }
};

const acquirePlayerVm = async (key: string, baseSource: string) => {
  let entry = playerVms.get(key);
  if (entry !== undefined) {
    playerVms.delete(key);
    playerVms.set(key, entry);
  } else {
    const promise = createPlayerVm(baseSource);
    const created: PlayerVmEntry = {
      promise,
      active: 0,
      disposeRequested: false,
      disposed: false,
    };
    entry = created;
    playerVms.set(key, created);
    void promise.catch(() => {
      if (playerVms.get(key) === created) playerVms.delete(key);
      created.disposeRequested = true;
      disposePlayerVm(created);
    });
    evictOverflowPlayerVms();
  }
  entry.active += 1;
  try {
    const vm = await entry.promise;
    return { entry, vm };
  } catch (error) {
    entry.active -= 1;
    if (playerVms.get(key) === entry) playerVms.delete(key);
    entry.disposeRequested = true;
    disposePlayerVm(entry);
    throw error;
  }
};

const releasePlayerVm = (key: string, entry: PlayerVmEntry, failed: boolean) => {
  if (failed) {
    if (playerVms.get(key) === entry) playerVms.delete(key);
    entry.disposeRequested = true;
  }
  entry.active -= 1;
  if (entry.disposeRequested) disposePlayerVm(entry);
};

export async function evaluatePlayer(source: string) {
  const { base, call } = splitPlayerSource(source);
  const key = hashPlayerSource(base);
  const { entry, vm } = await acquirePlayerVm(key, base);
  try {
    const result =
      call === undefined
        ? vm.run("globalThis.__graceExportedVars")
        : vm.run(`(function(exportedVars){\n${call}\n})(globalThis.__graceExportedVars)`);
    releasePlayerVm(key, entry, false);
    return result;
  } catch (error) {
    releasePlayerVm(key, entry, true);
    throw error;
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
  const vm = await createSandbox();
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
