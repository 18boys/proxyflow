/**
 * proxyflow Web SDK — TypeScript 类型定义
 */

interface proxyflowBaseConfig {
  /** 打印调试日志，默认 false */
  debug?: boolean;
}

/** fetch 模式（默认）：浏览器直接把请求转给 proxyflow */
export interface proxyflowFetchModeConfig extends proxyflowBaseConfig {
  mode?: 'fetch';
  /** proxyflow 后端地址，如 "http://localhost:9000" */
  serverUrl: string;
  /** 设备 session ID，从 proxyflow 控制台扫码配对获取 */
  sessionId: string;
  /** 是否启用 SDK，默认 true */
  enabled?: boolean;
  /** 请求超时毫秒，默认 30000 */
  timeout?: number;
  /** 初始化时自动 patch 全局 fetch，默认 false */
  autoPatch?: boolean;
}

/**
 * Cookie 模式：浏览器只把个人 Session 写进 Cookie，请求由服务端（@proxyflow/web-sdk/relay 的
 * createRelayHandler / createRelayFetch）按 Cookie 转发。HttpOnly 登录 Cookie 和服务端渲染的请求都能覆盖。
 */
export interface proxyflowCookieModeConfig extends proxyflowBaseConfig {
  mode: 'cookie';
  /** 个人 Session 的 Cookie 名，默认 'proxyflow_session'，需与服务端一致 */
  cookieName?: string;
  /** 个人 Session 有效天数，默认 365 */
  maxAgeDays?: number;
  /** 挂到 window 上的名字，默认 'proxyflow'；false 不挂载 */
  globalName?: string | false;
}

export type proxyflowConfig = proxyflowFetchModeConfig | proxyflowCookieModeConfig;

export interface proxyflowResolvedConfig {
  serverUrl: string;
  sessionId: string;
  enabled: boolean;
  timeout: number;
  debug: boolean;
  mode: 'fetch' | 'cookie';
  cookieName: string;
  maxAgeDays: number;
}

export interface proxyflowWebSDK {
  /**
   * Cookie 模式下的控制台用法：
   * proxyflow('<Session ID>') 开启并返回提示文案；proxyflow() 返回当前 Session，没开启是 undefined。
   * fetch 模式下调用只会打印警告并返回 undefined。
   */
  (sessionId?: string): string | undefined;

  readonly version: string;

  /**
   * 初始化 SDK，必须在任何请求调用前执行。
   * 推荐在应用入口（如 main.ts / index.js）的顶层调用。
   */
  init(config: proxyflowConfig): void;

  /**
   * 发送经过 proxyflow relay 的 fetch 请求（fetch 模式）。
   * 与原生 fetch 签名完全兼容。
   * 响应头中会包含：
   *   x-proxyflow-is-mocked: 'true' | 'false'
   *   x-proxyflow-duration-ms: 请求耗时（毫秒）
   */
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;

  /**
   * 拦截全局 fetch（fetch 模式）。
   * 调用后，所有 fetch 调用都会自动经过 proxyflow。
   */
  patch(): void;

  /**
   * 恢复原始 fetch。
   */
  unpatch(): void;

  /**
   * fetch 模式：启用转发（默认已启用），返回 undefined。
   * Cookie 模式：写入个人 Session，返回提示文案；Session ID 格式不对时抛错。
   */
  enable(sessionId?: string): string | undefined;

  /**
   * fetch 模式：禁用转发，返回 undefined。
   * Cookie 模式：清除个人 Session，返回提示文案。
   */
  disable(): string | undefined;

  /** 当前生效的 Session：Cookie 模式下读 Cookie，fetch 模式下是启用时的 sessionId；没有则 undefined */
  status(): string | undefined;

  /** 返回当前配置副本。*/
  getConfig(): proxyflowResolvedConfig;
}

declare const proxyflow: proxyflowWebSDK;
export default proxyflow;

declare global {
  interface Window {
    proxyflow: proxyflowWebSDK;
  }
}
