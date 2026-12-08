/**
 * proxyflow-relay.cjs
 * 服务端（Dev Server / BFF / SSR）转发工具：将请求打包转发到 Proxyflow /api/relay。
 * 支持 require('@proxyflow/web-sdk/relay')；proxyflow-relay.mjs 直接复用本文件，逻辑只维护这一份。
 *
 * 注意：/api/relay 本身永远是 POST（请求体是 JSON 信封），原请求的 method 放在信封里。
 *
 * 提供三类能力：
 * - relayToProxyflow / proxyflowPlugin：Node req/res 中间件（Vite / Webpack / Pages Router 等），Session 来自参数或环境变量；
 * - createRelayFetch / relayFetch：与 fetch 签名兼容的转发函数，给 SSR 的请求库用（ofetch、axios fetch 适配器等）；
 * - createRelayHandler：Web 标准 Request → Response 的转发路由（Nuxt/Nitro、Next App Router 等），
 *   按 Cookie 里的个人 Session（浏览器 SDK 的 Cookie 模式写入）转发，没有 Session 时直连真实后端或返回 404。
 */

/** 不透传的请求头：由 proxyflow / 目标环境重新决定，透传会出错 */
const DROP_REQUEST_HEADERS = new Set([
  'host', // proxyflow 会改写成目标环境的 host
  'connection',
  'keep-alive',
  'proxy-connection',
  'upgrade',
  'transfer-encoding',
  'content-length', // body 会被重新编码，长度可能变化
  'accept-encoding', // 避免上游返回 gzip/br：旧版 proxyflow 不回传 content-encoding，压缩数据会变成乱码
]);

/** 不回写给浏览器的响应头：fetch 已解压 body，长度由运行时重新计算 */
const DROP_RESPONSE_HEADERS = new Set([
  'transfer-encoding',
  'content-encoding',
  'content-length',
  'connection',
  'keep-alive',
  'set-cookie', // 单独处理，避免多个 Set-Cookie 被合并成一行
]);

const BODYLESS_METHODS = new Set(['GET', 'HEAD']);

/** 不能带响应体的状态码：new Response(body, { status }) 遇到它们会直接抛错 */
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

const DEFAULT_PROXYFLOW_URL = 'http://172.31.0.8:9000';

/** 个人 Session 的默认 Cookie 名，与浏览器 SDK Cookie 模式的默认值一致 */
const DEFAULT_COOKIE_NAME = 'proxyflow_session';

/** Session ID 只认字母、数字和 _ - . :（最长 128 位）：它会原样写进转发信封 */
const SESSION_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

const DEFAULT_TIMEOUT = 30000;

// ─── 工具函数 ───────────────────────────────────────────────────────────────────

function isValidSessionId(value) {
  return typeof value === 'string' && SESSION_ID_PATTERN.test(value);
}

/**
 * 从 Cookie 请求头里取个人 Session ID，格式不合法时返回 undefined
 * @param {string | null | undefined} cookieHeader
 * @param {string} [cookieName]
 */
function getSessionFromCookie(cookieHeader, cookieName = DEFAULT_COOKIE_NAME) {
  if (!cookieHeader) return undefined;
  const prefix = `${cookieName}=`;
  for (const part of String(cookieHeader).split(';')) {
    const item = part.trim();
    if (!item.startsWith(prefix)) continue;
    let value;
    try {
      value = decodeURIComponent(item.slice(prefix.length));
    } catch {
      return undefined;
    }
    return isValidSessionId(value) ? value : undefined;
  }
  return undefined;
}

/** 从 Cookie 请求头里去掉指定 Cookie（个人 Session 只给转发层用，不发给业务后端） */
function removeCookie(cookieHeader, cookieName) {
  const prefix = `${cookieName}=`;
  return String(cookieHeader)
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part && !part.startsWith(prefix))
    .join('; ');
}

/** Headers 实例 / 二维数组 / 普通对象 / Node IncomingHttpHeaders → 小写 key 的 { key: string } */
function toHeaderRecord(headers) {
  const result = {};
  if (!headers) return result;
  const add = (key, value) => {
    if (value === undefined || value === null) return;
    const lk = String(key).toLowerCase();
    result[lk] = Array.isArray(value) ? value.join(lk === 'cookie' ? '; ' : ', ') : String(value);
  };
  if (typeof headers.forEach === 'function' && !Array.isArray(headers)) {
    headers.forEach((value, key) => add(key, value));
  } else if (Array.isArray(headers)) {
    for (const pair of headers) if (pair && pair.length >= 2) add(pair[0], pair[1]);
  } else if (typeof headers === 'object') {
    for (const key of Object.keys(headers)) add(key, headers[key]);
  }
  return result;
}

/**
 * 清洗转发请求头：去掉逐跳头，origin / referer 改写成目标环境，
 * 避免后端按 localhost 来源做 CSRF / 跨域校验失败；stripCookieName 指定的 Cookie 从 cookie 头里去掉。
 */
function buildForwardHeaders(rawHeaders, targetOrigin, stripCookieName) {
  const headers = {};
  const record = toHeaderRecord(rawHeaders);
  for (const key of Object.keys(record)) {
    if (!DROP_REQUEST_HEADERS.has(key)) headers[key] = record[key];
  }
  if (stripCookieName && headers.cookie) {
    const cookie = removeCookie(headers.cookie, stripCookieName);
    if (cookie) headers.cookie = cookie;
    else delete headers.cookie;
  }
  if (headers.origin) headers.origin = targetOrigin;
  if (headers.referer) {
    try {
      const ref = new URL(headers.referer);
      headers.referer = new URL(ref.pathname + ref.search, targetOrigin).toString();
    } catch {
      delete headers.referer;
    }
  }
  return headers;
}

/** host 是否落在 Cookie 的 Domain 内（Domain=.a.com / a.com 都匹配 a.com 和 x.a.com） */
function domainMatches(host, domain) {
  const d = domain.replace(/^\./, '').toLowerCase();
  const h = host.toLowerCase();
  return h === d || h.endsWith(`.${d}`);
}

/**
 * 改写上游下发的 Set-Cookie，让浏览器能在当前站点收下：
 * - Domain 和当前访问的 host 对不上时去掉（如真实环境下发 Domain=qa.example.com，而页面在 localhost），对得上则保留；
 *   不知道 host 时一律去掉；
 * - 当前站点不是 https 时去掉 Secure，SameSite=None 降级为 Lax，否则浏览器同样会拒收。
 */
function rewriteSetCookie(cookie, { secureContext, host } = {}) {
  let parts = cookie
    .split(';')
    .map((p) => p.trim())
    .filter((p) => {
      if (!/^domain=/i.test(p)) return Boolean(p);
      return Boolean(host) && domainMatches(host, p.slice(p.indexOf('=') + 1).trim());
    });
  if (!secureContext) {
    parts = parts
      .filter((p) => !/^secure$/i.test(p))
      .map((p) => (/^samesite=none$/i.test(p) ? 'SameSite=Lax' : p));
  }
  return parts.join('; ');
}

/** 去掉端口的 hostname：'localhost:3030' → 'localhost'，'[::1]:3030' → '[::1]' */
function hostnameOf(hostHeader) {
  if (!hostHeader) return undefined;
  const value = String(hostHeader).split(',')[0].trim();
  if (value.startsWith('[')) return value.slice(0, value.indexOf(']') + 1);
  return value.split(':')[0];
}

function getSetCookies(headers) {
  return typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
}

function isBinaryContentType(contentType) {
  const value = String(contentType || '').toLowerCase();
  return value.startsWith('multipart/') || value.startsWith('application/octet-stream');
}

/**
 * fetch 的 body → 信封里的字符串 body。
 * 返回 undefined 表示无法用字符串转发（FormData / Blob / 二进制 / 流），调用方应直连。
 */
function bodyToText(body) {
  if (body === undefined || body === null) return null;
  if (typeof body === 'string') return body;
  if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) return body.toString();
  if (typeof FormData !== 'undefined' && body instanceof FormData) return undefined;
  if (typeof Blob !== 'undefined' && body instanceof Blob) return undefined;
  if (typeof ReadableStream !== 'undefined' && body instanceof ReadableStream) return undefined;
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return undefined;
  try {
    return JSON.stringify(body);
  } catch {
    return String(body);
  }
}

function relayEndpoint(proxyflowUrl, targetUrl) {
  return `${String(proxyflowUrl).replace(/\/$/, '')}/api/relay?url=${encodeURIComponent(targetUrl)}`;
}

function resolveEnvSessionId(options) {
  return Object.prototype.hasOwnProperty.call(options, 'sessionId') ? options.sessionId : process.env.PROXYFLOW_SESSION_ID;
}

function resolveProxyflowUrl(options) {
  return options.proxyflowUrl || process.env.PROXYFLOW_URL || DEFAULT_PROXYFLOW_URL;
}

// ─── fetch 兼容的转发函数（SSR 用） ──────────────────────────────────────────────

/**
 * 与 fetch 签名兼容：把请求经 Proxyflow /api/relay 发出，返回 relay 的 Response。
 * 没有 sessionId，或请求体无法用字符串转发（FormData / Blob / 二进制）时，直接用 fetch 请求原地址。
 *
 * @param {RequestInfo | URL} input
 * @param {RequestInit} [init]
 * @param {{ sessionId?: string, proxyflowUrl?: string, timeout?: number, fetch?: typeof fetch }} [options]
 *   sessionId 不传时读 process.env.PROXYFLOW_SESSION_ID；显式传 undefined 表示不转发
 */
async function relayFetch(input, init, options = {}) {
  const baseFetch = options.fetch || globalThis.fetch;
  const sessionId = resolveEnvSessionId(options);
  if (!sessionId) return baseFetch(input, init);

  const isRequest = typeof Request !== 'undefined' && input instanceof Request;
  const url = isRequest ? input.url : String(input);
  const method = String((init && init.method) || (isRequest ? input.method : 'GET')).toUpperCase();
  const rawHeaders = (init && init.headers) || (isRequest ? input.headers : undefined);

  let body = null;
  if (!BODYLESS_METHODS.has(method)) {
    if (init && init.body !== undefined) body = bodyToText(init.body);
    else if (isRequest && input.body) body = isBinaryContentType(input.headers.get('content-type')) ? undefined : await input.clone().text();
  }
  // 二进制按 utf8 编码进信封会损坏，交给原始 fetch
  if (body === undefined) return baseFetch(input, init);

  const targetUrl = new URL(url);
  const headers = buildForwardHeaders(rawHeaders, targetUrl.origin);
  if (body && !headers['content-type']) headers['content-type'] = 'application/json';

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timeout = typeof options.timeout === 'number' ? options.timeout : DEFAULT_TIMEOUT;
  const timer = controller ? setTimeout(() => controller.abort(), timeout) : null;
  const callerSignal = init && init.signal;
  const onAbort = () => controller && controller.abort();
  if (callerSignal) {
    if (callerSignal.aborted) onAbort();
    else callerSignal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    return await baseFetch(relayEndpoint(resolveProxyflowUrl(options), targetUrl.toString()), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ method, url: targetUrl.toString(), headers, body, sessionId }),
      signal: controller ? controller.signal : undefined,
    });
  } finally {
    if (timer) clearTimeout(timer);
    if (callerSignal) callerSignal.removeEventListener('abort', onAbort);
  }
}

/**
 * 创建绑定了配置的 fetch 兼容函数，可直接传给支持自定义 fetch 的请求库（如 ofetch 的 createFetch）。
 * @param {{ sessionId?: string, proxyflowUrl?: string, timeout?: number, fetch?: typeof fetch }} [options]
 */
function createRelayFetch(options = {}) {
  return (input, init) => relayFetch(input, init, options);
}

// ─── Web 标准转发路由（Request → Response） ─────────────────────────────────────

/**
 * 创建 Request → Response 的转发处理函数，用于 Nuxt/Nitro、Next App Router 等框架的服务端路由。
 *
 * 浏览器请求先到本站（同源，自动带上 HttpOnly Cookie），再由这里按 Session 转给 Proxyflow：
 * 1. Cookie 里的个人 Session（浏览器 SDK Cookie 模式写入，只影响这个浏览器）优先；
 * 2. 其次是 options.sessionId（不传时读 process.env.PROXYFLOW_SESSION_ID，显式传 undefined 表示不用）；
 * 3. 都没有时按 fallback 处理：'direct' 直接请求 targetEnv，'reject' 返回 404。
 * 带文件的 multipart / 二进制请求不经 Proxyflow（信封只支持字符串 body），直接请求 targetEnv。
 *
 * @param {object} options
 * @param {string} options.targetEnv 真实后端，如 'https://qa.example.com'
 * @param {string} [options.prefix] 路由前缀，从请求路径中去掉，如 '/aigc-proxyflow'
 * @param {string} [options.rewritePrefix] 拼到 targetEnv 后的前缀，如 '/aigc'
 * @param {string} [options.cookieName] 个人 Session 的 Cookie 名，默认 'proxyflow_session'；传 false 不读 Cookie
 * @param {string} [options.sessionId] 兜底 Session
 * @param {string} [options.proxyflowUrl] Proxyflow 服务地址
 * @param {'direct' | 'reject'} [options.fallback] 没有 Session 时的处理，默认 'direct'
 * @param {number} [options.timeout] 转发超时毫秒，默认 30000
 * @returns {(request: Request) => Promise<Response>}
 */
function createRelayHandler(options = {}) {
  const { targetEnv, prefix = '', rewritePrefix = '', fallback = 'direct' } = options;
  const cookieName = options.cookieName === undefined ? DEFAULT_COOKIE_NAME : options.cookieName;
  if (!targetEnv) throw new Error('[Proxyflow Relay] createRelayHandler: targetEnv is required');
  const base = String(targetEnv).replace(/\/$/, '');
  const routePrefix = String(prefix).replace(/\/$/, '');

  return async function proxyflowRelayHandler(request) {
    try {
      const url = new URL(request.url);
      let path = url.pathname;
      if (routePrefix && (path === routePrefix || path.startsWith(`${routePrefix}/`))) path = path.slice(routePrefix.length);
      const targetUrl = `${base}${rewritePrefix}${path}${url.search}`;

      const personal = cookieName ? getSessionFromCookie(request.headers.get('cookie'), cookieName) : undefined;
      const sessionId = personal || resolveEnvSessionId(options);
      if (!sessionId && fallback === 'reject') return new Response(null, { status: 404 });

      const method = request.method.toUpperCase();
      const headers = buildForwardHeaders(request.headers, new URL(base).origin, cookieName || undefined);
      const binary = isBinaryContentType(request.headers.get('content-type'));
      const hasBody = !BODYLESS_METHODS.has(method);

      let upstream;
      if (sessionId && !binary) {
        const body = hasBody ? await request.text() : null;
        upstream = await relayFetch(targetUrl, { method, headers, body }, {
          sessionId,
          proxyflowUrl: resolveProxyflowUrl(options),
          timeout: options.timeout,
        });
      } else {
        const body = hasBody ? await request.arrayBuffer() : undefined;
        upstream = await fetch(targetUrl, { method, headers, body, redirect: 'manual' });
      }

      const forwardedProto = String(request.headers.get('x-forwarded-proto') || '').split(',')[0].trim();
      const secureContext = url.protocol === 'https:' || forwardedProto === 'https';
      const host = hostnameOf(request.headers.get('x-forwarded-host') || request.headers.get('host')) || url.hostname;

      const responseHeaders = new Headers();
      upstream.headers.forEach((value, key) => {
        if (!DROP_RESPONSE_HEADERS.has(key)) responseHeaders.set(key, value);
      });
      for (const cookie of getSetCookies(upstream.headers)) {
        responseHeaders.append('set-cookie', rewriteSetCookie(cookie, { secureContext, host }));
      }
      const noBody = method === 'HEAD' || NULL_BODY_STATUSES.has(upstream.status);
      return new Response(noBody ? null : await upstream.arrayBuffer(), { status: upstream.status, headers: responseHeaders });
    } catch (err) {
      return new Response(JSON.stringify({ error: `Proxyflow relay failed: ${err && err.message ? err.message : String(err)}` }), {
        status: 502,
        headers: { 'content-type': 'application/json' },
      });
    }
  };
}

// ─── Node req/res 中间件 ───────────────────────────────────────────────────────

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  return chunks.length > 0 ? Buffer.concat(chunks) : null;
}

function sendJsonError(res, statusCode, message) {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ error: message }));
}

/**
 * @param {import('http').IncomingMessage} req
 * @param {import('http').ServerResponse} res
 * @param {Object} options
 * @param {string} options.targetEnv - 真实目标环境，如 'https://qa.example.com'
 * @param {string} [options.sessionId] - 设备 Session ID，默认读 process.env.PROXYFLOW_SESSION_ID
 * @param {string} [options.proxyflowUrl] - Proxyflow 服务地址，默认 process.env.PROXYFLOW_URL || 'http://172.31.0.8:9000'
 */
async function relayToProxyflow(
  req,
  res,
  {
    targetEnv,
    sessionId = process.env.PROXYFLOW_SESSION_ID,
    proxyflowUrl = process.env.PROXYFLOW_URL || DEFAULT_PROXYFLOW_URL,
  } = {}
) {
  if (!targetEnv) {
    sendJsonError(res, 500, '[Proxyflow Relay] targetEnv is required');
    return;
  }
  if (!sessionId) {
    console.warn('[Proxyflow Relay] 警告: 未提供 sessionId，且 process.env.PROXYFLOW_SESSION_ID 为空。请在 .env.local 中配置 PROXYFLOW_SESSION_ID 或显式传入。');
  }

  try {
    const method = (req.method || 'GET').toUpperCase();
    const targetUrl = new URL(req.url, targetEnv);
    const rawBody = await readBody(req);
    // proxyflow 的信封只支持字符串 body：二进制（文件上传等）按 utf8 解码会损坏，见 README
    const body = BODYLESS_METHODS.has(method) || !rawBody ? null : rawBody.toString('utf8');

    const relayRes = await fetch(`${proxyflowUrl.replace(/\/$/, '')}/api/relay`, {
      // 必须是 POST：原请求是 GET/HEAD 时，fetch 不允许带 body，
      // 会直接抛 “Request with GET/HEAD method cannot have body”（1.0.2 及以前的 bug）
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        method,
        url: targetUrl.toString(),
        headers: buildForwardHeaders(req.headers, targetUrl.origin),
        body,
        sessionId,
      }),
    });

    res.statusCode = relayRes.status;
    relayRes.headers.forEach((val, key) => {
      if (!DROP_RESPONSE_HEADERS.has(key)) res.setHeader(key, val);
    });
    const secureContext = Boolean(req.socket && req.socket.encrypted);
    const host = hostnameOf(req.headers.host);
    const cookies = getSetCookies(relayRes.headers).map((c) => rewriteSetCookie(c, { secureContext, host }));
    if (cookies.length > 0) res.setHeader('set-cookie', cookies);

    const data = Buffer.from(await relayRes.arrayBuffer());
    res.end(method === 'HEAD' ? undefined : data);
  } catch (err) {
    sendJsonError(res, 502, `Proxyflow relay failed: ${err && err.message ? err.message : String(err)}`);
  }
}

/** 默认不转发 multipart / 二进制上传（proxyflow 信封只支持字符串 body），交给下一个中间件（如 server.proxy） */
function defaultSkip(req) {
  return isBinaryContentType(req.headers['content-type']);
}

/**
 * Vite 插件辅助函数：放在 Vite 配置顶层的 plugins 数组里（不是 server.plugins）
 * @param {Object} options
 * @param {string} options.targetEnv - 真实目标环境
 * @param {string} [options.sessionId] - 设备 Session ID
 * @param {string} [options.proxyflowUrl] - Proxyflow 服务地址
 * @param {string | string[]} [options.prefix] - 拦截的路径前缀，默认 '/api'
 * @param {(req: import('http').IncomingMessage) => boolean} [options.skip] - 返回 true 时不转发，默认跳过 multipart/二进制上传
 */
function proxyflowPlugin({
  targetEnv,
  sessionId = process.env.PROXYFLOW_SESSION_ID,
  proxyflowUrl = process.env.PROXYFLOW_URL || DEFAULT_PROXYFLOW_URL,
  prefix = '/api',
  skip = defaultSkip,
} = {}) {
  const prefixes = Array.isArray(prefix) ? prefix : [prefix];
  // '/api' 只匹配 /api、/api/xx、/api?x，不误伤 /apixx
  const matches = (url) =>
    prefixes.some((p) => {
      const base = p.replace(/\/$/, '');
      return url === base || url.startsWith(`${base}/`) || url.startsWith(`${base}?`);
    });

  return {
    name: 'vite-plugin-proxyflow',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!req.url || !matches(req.url) || (skip && skip(req))) {
          next();
          return;
        }
        relayToProxyflow(req, res, { targetEnv, sessionId, proxyflowUrl }).catch(next);
      });
    },
  };
}

module.exports = {
  relayToProxyflow,
  proxyflowPlugin,
  relayFetch,
  createRelayFetch,
  createRelayHandler,
  getSessionFromCookie,
  isValidSessionId,
  rewriteSetCookie,
  DEFAULT_PROXYFLOW_URL,
  DEFAULT_COOKIE_NAME,
  default: relayToProxyflow,
};
