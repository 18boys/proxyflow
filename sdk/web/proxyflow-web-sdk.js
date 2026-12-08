/**
 * proxyflow Web SDK
 *
 * 将浏览器的 fetch 请求转发到 proxyflow 服务，实现请求拦截、录制和 Mock 功能。
 *
 * 基本用法（script 标签）:
 *   <script src="proxyflow-web-sdk.js"></script>
 *   <script>
 *     proxyflow.init({ serverUrl: 'http://localhost:9000', sessionId: 'xxx' });
 *     proxyflow.patch(); // 自动拦截全局 fetch
 *   </script>
 *
 * 基本用法（ESM / npm）:
 *   import proxyflow from 'proxyflow-web';
 *   proxyflow.init({ serverUrl: 'http://localhost:9000', sessionId: 'xxx', autoPatch: true });
 */

(function (global, factory) {
  // CommonJS / bundler
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = factory();
    module.exports.default = module.exports;
  } else {
    // 浏览器 script 标签
    global.proxyflow = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // ─── 内部状态 ─────────────────────────────────────────────────────────────────

  var _config = {
    serverUrl: '',
    sessionId: '',
    enabled: true,
    timeout: 30000,
    debug: false,
    /** 'fetch'：浏览器直接把请求转给 proxyflow；'cookie'：只把 Session 写进 Cookie，由服务端转发（见 relay） */
    mode: 'fetch',
    /** Cookie 模式下个人 Session 的 Cookie 名，与 relay 的 DEFAULT_COOKIE_NAME 一致 */
    cookieName: 'proxyflow_session',
    /** Cookie 模式下个人 Session 的有效天数 */
    maxAgeDays: 365,
  };

  /** Session ID 只认字母、数字和 _ - . :（最长 128 位），与 relay 的校验一致 */
  var SESSION_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

  /** 保存原始 fetch，patch 后用于还原 */
  var _originalFetch = null;
  var _patched = false;

  // ─── 工具函数 ─────────────────────────────────────────────────────────────────

  function log() {
    if (_config.debug) {
      var args = ['[proxyflow]'].concat(Array.prototype.slice.call(arguments));
      console.log.apply(console, args);
    }
  }

  function warn() {
    var args = ['[proxyflow]'].concat(Array.prototype.slice.call(arguments));
    console.warn.apply(console, args);
  }

  /**
   * 将各种格式的 headers（Headers 实例 / 二维数组 / 普通对象）统一转为小写 key 的普通对象
   */
  function normalizeHeaders(headers) {
    if (!headers) return {};
    var result = {};

    // Headers 实例
    if (typeof Headers !== 'undefined' && headers instanceof Headers) {
      headers.forEach(function (value, key) {
        result[key.toLowerCase()] = value;
      });
      return result;
    }

    // 二维数组 [['key', 'value'], ...]
    if (Array.isArray(headers)) {
      headers.forEach(function (pair) {
        if (pair && pair.length >= 2) {
          result[pair[0].toLowerCase()] = pair[1];
        }
      });
      return result;
    }

    // 普通对象
    if (typeof headers === 'object') {
      Object.keys(headers).forEach(function (key) {
        result[key.toLowerCase()] = headers[key];
      });
    }

    return result;
  }

  /**
   * 从 RequestInfo | URL | string 中提取 URL 字符串
   */
  function extractUrl(input) {
    if (typeof input === 'string') return input;
    if (typeof URL !== 'undefined' && input instanceof URL) return input.toString();
    // Request 对象
    if (input && typeof input.url === 'string') return input.url;
    return String(input);
  }

  /**
   * 从 RequestInfo | URL | string 中提取初始化参数（method / headers / body）
   * 合并 init（init 优先）
   */
  function mergeRequestInit(input, init) {
    var merged = {};

    // 如果 input 是 Request 对象，先从中读取
    if (input && typeof input === 'object' && typeof input.url === 'string') {
      merged.method = input.method;
      merged.headers = input.headers;
      merged.body = input.body;
    }

    if (init) {
      if (init.method) merged.method = init.method;
      if (init.headers) merged.headers = init.headers;
      if (typeof init.body !== 'undefined') merged.body = init.body;
    }

    return merged;
  }

  // ─── 核心：relay fetch ────────────────────────────────────────────────────────

  /**
   * 拦截 fetch 调用，通过 proxyflow relay 端点中转请求。
   * 返回标准 Response 对象，对调用方完全透明。
   */
  function relayFetch(input, init) {
    if (!_config.serverUrl) {
      warn('proxyflow not initialized. Call proxyflow.init() first.');
      var errMsg = 'proxyflow not initialized';
      return Promise.reject(new Error(errMsg));
    }

    if (!_originalFetch) {
      warn('No original fetch found. Call proxyflow.init() before making requests.');
      return Promise.reject(new Error('proxyflow not initialized properly'));
    }

    var merged = mergeRequestInit(input, init);
    var method = (merged.method || 'GET').toUpperCase();
    var url = extractUrl(input);
    var reqHeaders = normalizeHeaders(merged.headers);

    // FormData / Blob / ReadableStream 无法序列化为 JSON，直接走原始 fetch
    if (
      merged.body instanceof FormData ||
      merged.body instanceof Blob ||
      (typeof ReadableStream !== 'undefined' && merged.body instanceof ReadableStream)
    ) {
      log('Non-serializable body detected, falling back to direct request for', url);
      return _originalFetch.call(globalThis, input, init);
    }

    var body = null;
    if (method !== 'GET' && method !== 'HEAD' && merged.body != null) {
      if (typeof merged.body === 'string') {
        body = merged.body;
      } else {
        try {
          body = JSON.stringify(merged.body);
        } catch (e) {
          body = String(merged.body);
        }
      }
    }

    // 注入 content-type（若有 body 且未指定）
    if (body && !reqHeaders['content-type']) {
      reqHeaders['content-type'] = 'application/json';
    }

    var relayUrl = _config.serverUrl.replace(/\/$/, '') + '/api/relay?url=' + encodeURIComponent(url);
    log('Relaying', method, url, '→', relayUrl);

    // 超时控制
    var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timeoutId = controller
      ? setTimeout(function () { controller.abort(); }, _config.timeout)
      : null;

    var fetchOptions = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        method: method,
        url: url,
        headers: reqHeaders,
        body: body,
        sessionId: _config.sessionId,
      }),
    };

    if (controller) {
      fetchOptions.signal = controller.signal;
    }

    return _originalFetch.call(globalThis, relayUrl, fetchOptions).then(function (relayResponse) {
      if (timeoutId) clearTimeout(timeoutId);
      log(method, url, '→', relayResponse.status);
      return relayResponse;
    }).catch(function (err) {
      if (timeoutId) clearTimeout(timeoutId);
      warn('Relay request failed:', err);
      throw err;
    });
  }

  // ─── Patch / Unpatch ──────────────────────────────────────────────────────────

  /**
   * 拦截全局 fetch，所有请求自动通过 proxyflow relay 转发。
   * 调用 unpatch() 可恢复原始 fetch。
   */
  function patch() {
    if (_patched) {
      warn('Already patched');
      return;
    }
    if (typeof globalThis.fetch !== 'function') {
      warn('Cannot patch: global fetch is not available');
      return;
    }

    // 若 init() 未捕获（直接调用 patch），在此兜底保存
    if (!_originalFetch) {
      _originalFetch = globalThis.fetch;
    }

    globalThis.fetch = function (input, init) {
      if (!_config.enabled) {
        return _originalFetch.call(globalThis, input, init);
      }
      return relayFetch(input, init);
    };

    _patched = true;
    log('Patched global.fetch');
  }

  /**
   * 还原原始 fetch。
   */
  function unpatch() {
    if (!_patched || !_originalFetch) return;
    globalThis.fetch = _originalFetch;
    _originalFetch = null;
    _patched = false;
    log('Unpatched global.fetch');
  }

  // ─── Cookie 模式 ──────────────────────────────────────────────────────────────

  function isCookieMode() {
    return _config.mode === 'cookie';
  }

  /** 读 Cookie 里的个人 Session，没设置或格式不对时返回 undefined */
  function readCookieSession() {
    if (typeof document === 'undefined') return undefined;
    var prefix = _config.cookieName + '=';
    var items = document.cookie ? document.cookie.split(';') : [];
    for (var i = 0; i < items.length; i++) {
      var item = items[i].trim();
      if (item.indexOf(prefix) !== 0) continue;
      var value;
      try {
        value = decodeURIComponent(item.slice(prefix.length));
      } catch (e) {
        return undefined;
      }
      return SESSION_ID_PATTERN.test(value) ? value : undefined;
    }
    return undefined;
  }

  function writeCookie(value, maxAgeSeconds) {
    var secure = typeof location !== 'undefined' && location.protocol === 'https:' ? '; secure' : '';
    document.cookie = _config.cookieName + '=' + encodeURIComponent(value) +
      '; path=/; max-age=' + maxAgeSeconds + '; samesite=lax' + secure;
  }

  /** Cookie 模式：写入个人 Session。浏览器请求立即生效，服务端渲染的请求刷新页面后生效 */
  function enableCookieSession(sessionId) {
    if (typeof document === 'undefined') throw new Error('proxyflow: Cookie 模式只能在浏览器中使用');
    var id = String(sessionId == null ? '' : sessionId).trim();
    if (!SESSION_ID_PATTERN.test(id)) {
      throw new Error('proxyflow: Session ID 只能包含字母、数字和 _ - . :（最长 128 位）');
    }
    writeCookie(id, Math.round(_config.maxAgeDays * 24 * 60 * 60));
    var message = '已开启 proxyflow（Session ' + id + '，' + _config.maxAgeDays +
      ' 天内有效）。浏览器请求立即生效，服务端渲染的请求刷新页面后生效。';
    log(message);
    return message;
  }

  /** Cookie 模式：清除个人 Session */
  function disableCookieSession() {
    if (typeof document !== 'undefined') writeCookie('', 0);
    var message = '已关闭 proxyflow，刷新页面后服务端渲染的请求恢复直连。';
    log(message);
    return message;
  }

  // ─── 公共 API ─────────────────────────────────────────────────────────────────

  /**
   * proxyflow 本身可以直接调用（Cookie 模式下的控制台用法）：
   *   proxyflow('<Session ID>')  开启，等同 proxyflow.enable(id)
   *   proxyflow()                查看当前 Session，等同 proxyflow.status()
   */
  var proxyflow = function (sessionId) {
    if (!isCookieMode()) {
      warn('proxyflow(sessionId) 只在 Cookie 模式下可用，请先调用 proxyflow.init({ mode: "cookie" })');
      return undefined;
    }
    return sessionId === undefined ? readCookieSession() : enableCookieSession(sessionId);
  };

  Object.assign(proxyflow, {

    /**
     * 初始化 SDK
     *
     * @param {object} config
     *   mode       {string}  'fetch'（默认）：浏览器直接转发；'cookie'：只管理 Cookie 里的个人 Session，由服务端转发
     *
     *   fetch 模式：
     *   serverUrl  {string}  proxyflow 后端地址，如 "http://localhost:9000"（必填）
     *   sessionId  {string}  设备 session ID，从 proxyflow 控制台扫码配对获取（必填）
     *   enabled    {boolean} 是否启用，默认 true
     *   timeout    {number}  请求超时毫秒，默认 30000
     *   autoPatch  {boolean} 自动拦截全局 fetch，默认 false
     *
     *   cookie 模式：
     *   cookieName {string}  个人 Session 的 Cookie 名，默认 'proxyflow_session'
     *   maxAgeDays {number}  个人 Session 有效天数，默认 365
     *   globalName {string|false} 挂到 window 上的名字，默认 'proxyflow'；false 不挂载
     *
     *   debug      {boolean} 打印调试日志，默认 false
     */
    init: function (config) {
      config = config || {};
      if (typeof config.debug !== 'undefined') _config.debug = !!config.debug;

      if (config.mode === 'cookie') {
        _config.mode = 'cookie';
        if (config.cookieName) _config.cookieName = config.cookieName;
        if (typeof config.maxAgeDays === 'number' && config.maxAgeDays > 0) _config.maxAgeDays = config.maxAgeDays;
        var globalName = config.globalName === undefined ? 'proxyflow' : config.globalName;
        if (globalName && typeof window !== 'undefined') window[globalName] = proxyflow;
        if (config.autoPatch) warn('Cookie 模式由服务端转发，忽略 autoPatch');
        log('Initialized in cookie mode. cookieName=' + _config.cookieName + ', session=' + (readCookieSession() || '(none)'));
        return;
      }

      _config.mode = 'fetch';
      if (!config.serverUrl) throw new Error('proxyflow.init: serverUrl is required');
      if (!config.sessionId) throw new Error('proxyflow.init: sessionId is required');

      _config.serverUrl = config.serverUrl.replace(/\/$/, '');
      _config.sessionId = config.sessionId;
      if (typeof config.enabled !== 'undefined') _config.enabled = !!config.enabled;
      if (typeof config.timeout === 'number') _config.timeout = config.timeout;

      // Capture the original fetch NOW, before autoPatch can overwrite it.
      // This prevents infinite loops when relayFetch falls back to globalThis.fetch
      // which might already be patched.
      if (!_originalFetch && typeof globalThis.fetch === 'function') {
        _originalFetch = globalThis.fetch;
      }

      log('Initialized. serverUrl=' + _config.serverUrl + ', sessionId=' + _config.sessionId);

      if (config.autoPatch) {
        patch();
      }
    },

    /**
     * 直接发送一个经过 proxyflow relay 的 fetch 请求。
     * 不需要先调用 patch()，可直接替代 fetch 使用。
     */
    fetch: relayFetch,

    /**
     * 拦截全局 fetch，所有请求自动通过 proxyflow 转发。
     */
    patch: patch,

    /**
     * 恢复原始 fetch。
     */
    unpatch: unpatch,

    /**
     * fetch 模式：启用转发（不影响 patch 状态）。
     * Cookie 模式：enable('<Session ID>') 写入个人 Session，返回提示文案。
     */
    enable: function (sessionId) {
      if (isCookieMode()) return enableCookieSession(sessionId);
      _config.enabled = true;
      log('Enabled');
    },

    /**
     * fetch 模式：禁用转发（不影响 patch 状态）。
     * Cookie 模式：清除个人 Session，返回提示文案。
     */
    disable: function () {
      if (isCookieMode()) return disableCookieSession();
      _config.enabled = false;
      log('Disabled');
    },

    /**
     * 当前生效的 Session：Cookie 模式下是 Cookie 里的个人 Session，fetch 模式下是启用时的 sessionId；没有则 undefined。
     */
    status: function () {
      if (isCookieMode()) return readCookieSession();
      return _config.enabled && _config.sessionId ? _config.sessionId : undefined;
    },

    /**
     * 返回当前配置的副本（用于调试）。
     */
    getConfig: function () {
      return Object.assign({}, _config);
    },

    version: '1.1.0',
  });

  return proxyflow;
});
