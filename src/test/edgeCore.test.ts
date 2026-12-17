import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildTranslateUrl,
  formatTranslatorLink,
  normalizeLanguage,
  parseTranslateResponse,
  translateText,
  translateWithPolicy,
  type FetchLike,
} from "../edgeCore";

function requestUrl(input: Parameters<FetchLike>[0]): string {
  if (typeof input === "string") {
    return input;
  }
  return input instanceof URL ? input.href : input.url;
}

test("normalizeLanguage maps Chinese variants and aliases", () => {
  assert.equal(normalizeLanguage("zh-CN"), "zh-Hans");
  assert.equal(normalizeLanguage("zh"), "zh-Hans");
  assert.equal(normalizeLanguage("zh-TW"), "zh-Hant");
  assert.equal(normalizeLanguage("zh-HK"), "zh-Hant");
  assert.equal(normalizeLanguage("zh_Hans"), "zh-Hans");
  assert.equal(normalizeLanguage("zh-Hant-TW"), "zh-Hant");
  assert.equal(normalizeLanguage("en-US"), "en");
  assert.equal(normalizeLanguage("pt-BR"), "pt");
  assert.equal(normalizeLanguage("no"), "nb");
  assert.equal(normalizeLanguage("fil"), "tl");
  assert.equal(normalizeLanguage("iw"), "he");
  assert.equal(normalizeLanguage(undefined), "en");
});

test("buildTranslateUrl fills query parameters", () => {
  const url = new URL(buildTranslateUrl("auto", "zh-Hans"));
  assert.equal(url.origin, "https://edge.microsoft.com");
  assert.equal(url.pathname, "/translate/translatetext");
  assert.equal(url.searchParams.get("from"), "");
  assert.equal(url.searchParams.get("to"), "zh-Hans");
  assert.equal(url.searchParams.get("isEnterpriseClient"), "false");
});

test("parseTranslateResponse extracts the translated text", () => {
  const text = parseTranslateResponse([
    { translations: [{ text: "你好，世界", to: "zh-Hans" }] },
  ]);
  assert.equal(text, "你好，世界");
});

test("parseTranslateResponse rejects malformed payloads", () => {
  assert.throws(() => parseTranslateResponse({ statusCode: 400 }), /unexpected response/);
  assert.throws(() => parseTranslateResponse([]), /unexpected response/);
  assert.throws(() => parseTranslateResponse([{}]), /no translation/);
});

test("translateText posts a JSON array and returns the translation", async () => {
  let calledUrl = "";
  let calledInit: RequestInit | undefined;
  const fakeFetch: FetchLike = (input, init) => {
    calledUrl = requestUrl(input);
    calledInit = init;
    return Promise.resolve(
      new Response(JSON.stringify([{ translations: [{ text: "早上好", to: "zh-Hans" }] }]), {
        status: 200,
      }),
    );
  };

  const result = await translateText("Good morning", "en", "zh-Hans", {}, fakeFetch);
  assert.equal(result, "早上好");
  assert.match(calledUrl, /from=en/);
  assert.match(calledUrl, /to=zh-Hans/);
  assert.equal(calledInit?.method, "POST");
  assert.equal(calledInit?.body, JSON.stringify(["Good morning"]));
  assert.deepEqual(calledInit?.headers, { "content-type": "application/json" });
});

test("translateText reports HTTP errors clearly", async () => {
  const rateLimited: FetchLike = () => Promise.resolve(new Response("", { status: 429 }));
  await assert.rejects(
    () => translateText("hi", "en", "zh-Hans", { maxRetries: 0 }, rateLimited),
    /rate limit/,
  );

  const notFound: FetchLike = () => Promise.resolve(new Response("", { status: 404 }));
  await assert.rejects(
    () => translateText("hi", "en", "zh-Hans", { maxRetries: 0 }, notFound),
    /404/,
  );

  const badRequest: FetchLike = () =>
    Promise.resolve(
      new Response(JSON.stringify({ error: { message: "bad language" } }), { status: 400 }),
    );
  await assert.rejects(
    () => translateText("hi", "en", "zh-Hans", { maxRetries: 0 }, badRequest),
    /HTTP 400: bad language/,
  );
});

test("translateText retries 429 and 5xx responses then succeeds", async () => {
  let calls = 0;
  const fetchImpl: FetchLike = () => {
    calls += 1;
    if (calls === 1) {
      return Promise.resolve(
        new Response("", { status: 429, headers: { "retry-after": "0" } }),
      );
    }
    if (calls === 2) {
      return Promise.resolve(new Response("", { status: 503 }));
    }
    return Promise.resolve(
      new Response(JSON.stringify([{ translations: [{ text: "ok" }] }]), { status: 200 }),
    );
  };

  const logs: string[] = [];
  const result = await translateText(
    "hi",
    "en",
    "zh-Hans",
    { retryBaseDelayMs: 0, log: (message) => logs.push(message) },
    fetchImpl,
  );
  assert.equal(result, "ok");
  assert.equal(calls, 3);
  assert.equal(logs.length, 2);
});

test("translateText does not retry 4xx errors and stops after maxRetries", async () => {
  let badRequestCalls = 0;
  const badRequest: FetchLike = () => {
    badRequestCalls += 1;
    return Promise.resolve(new Response("", { status: 400 }));
  };
  await assert.rejects(
    () => translateText("hi", "en", "zh-Hans", { retryBaseDelayMs: 0 }, badRequest),
    /HTTP 400/,
  );
  assert.equal(badRequestCalls, 1);

  let serverErrorCalls = 0;
  const serverError: FetchLike = () => {
    serverErrorCalls += 1;
    return Promise.resolve(new Response("", { status: 500 }));
  };
  await assert.rejects(
    () =>
      translateText(
        "hi",
        "en",
        "zh-Hans",
        { maxRetries: 2, retryBaseDelayMs: 0 },
        serverError,
      ),
    /HTTP 500/,
  );
  assert.equal(serverErrorCalls, 3);
});

test("translateText times out via AbortSignal.timeout and does not retry", async () => {
  let calls = 0;
  const hangingFetch: FetchLike = (_input, init) => {
    calls += 1;
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        const reason: unknown = init.signal?.reason;
        reject(reason instanceof Error ? reason : new Error("aborted"));
      });
    });
  };

  await assert.rejects(
    () =>
      translateText(
        "hi",
        "en",
        "zh-Hans",
        { timeoutSeconds: 0.02, retryBaseDelayMs: 0 },
        hangingFetch,
      ),
    /timed out after 0\.02s/,
  );
  assert.equal(calls, 1);
});

test("translateText limits concurrent in-flight requests", async () => {
  let active = 0;
  let peak = 0;
  const fetchImpl: FetchLike = async () => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 10));
    active -= 1;
    return new Response(JSON.stringify([{ translations: [{ text: "ok" }] }]), { status: 200 });
  };

  const results = await Promise.all(
    Array.from({ length: 6 }, (_, index) =>
      translateText(`text ${index}`, "en", "zh-Hans", { retryBaseDelayMs: 0 }, fetchImpl),
    ),
  );
  assert.deepEqual(results, ["ok", "ok", "ok", "ok", "ok", "ok"]);
  assert.equal(active, 0);
  assert.ok(peak <= 2, `expected at most 2 concurrent requests, saw ${peak}`);
});

test("translateText rejects non-JSON responses without retrying", async () => {
  let calls = 0;
  const htmlResponse: FetchLike = () => {
    calls += 1;
    return Promise.resolve(new Response("<html>error</html>", { status: 200 }));
  };

  await assert.rejects(
    () => translateText("hi", "en", "zh-Hans", { retryBaseDelayMs: 0 }, htmlResponse),
    /non-JSON response/,
  );
  assert.equal(calls, 1);
});

test("translateWithPolicy short-circuits blank text and identical source/target languages", async () => {
  let calls = 0;
  const fetchImpl: FetchLike = () => {
    calls += 1;
    return Promise.resolve(
      new Response(JSON.stringify([{ translations: [{ text: "unexpected" }] }]), { status: 200 }),
    );
  };
  const runtime = {
    uiLanguage: "zh-CN",
    isTrusted: true,
    config: { timeoutSeconds: 15, allowInUntrustedWorkspaces: false },
    fetchImpl,
  };

  assert.equal(await translateWithPolicy("   \n\t ", {}, runtime), "   \n\t ");
  assert.equal(
    await translateWithPolicy("你好", { from: "zh-CN", to: "zh-Hans" }, runtime),
    "你好",
  );
  assert.equal(
    await translateWithPolicy("你好", { from: "zh", to: "auto" }, runtime),
    "你好",
  );
  assert.equal(calls, 0);
});

test("translateWithPolicy enforces Workspace Trust and omits source text from logs", async () => {
  let calls = 0;
  const fetchImpl: FetchLike = () => {
    calls += 1;
    return Promise.resolve(
      new Response(JSON.stringify([{ translations: [{ text: "秘密翻译" }] }]), { status: 200 }),
    );
  };

  const blockedLogs: string[] = [];
  await assert.rejects(
    () =>
      translateWithPolicy(
        "top-secret-token",
        { from: "en", to: "auto" },
        {
          uiLanguage: "zh-CN",
          isTrusted: false,
          config: { timeoutSeconds: 15, allowInUntrustedWorkspaces: false },
          log: (message) => blockedLogs.push(message),
          fetchImpl,
        },
      ),
    /disabled in untrusted workspaces/,
  );
  assert.equal(calls, 0);
  assert.equal(blockedLogs.length, 1);
  assert.ok(!blockedLogs.join("\n").includes("top-secret-token"));

  const allowedLogs: string[] = [];
  const translated = await translateWithPolicy(
    "top-secret-token",
    { from: "en", to: "auto" },
    {
      uiLanguage: "zh-CN",
      isTrusted: false,
      config: { timeoutSeconds: 15, allowInUntrustedWorkspaces: true },
      log: (message) => allowedLogs.push(message),
      fetchImpl,
    },
  );
  assert.equal(translated, "秘密翻译");
  assert.equal(calls, 1);
  assert.equal(allowedLogs.length, 2);
  assert.ok(!allowedLogs.join("\n").includes("top-secret-token"));
});

test("formatTranslatorLink builds encoded Bing Translator markdown links", () => {
  assert.equal(
    formatTranslatorLink("Hello & foo(bar)", "auto", "zh-TW"),
    "[Edge Translate](https://www.bing.com/translator?ref=TThis&from=auto&to=zh-Hant&text=Hello%20%26%20foo%28bar%29)",
  );
  assert.equal(
    formatTranslatorLink("Bonjour", "en-US", "zh-CN"),
    "[Edge Translate](https://www.bing.com/translator?ref=TThis&from=auto&to=en&text=Bonjour)",
  );
});
