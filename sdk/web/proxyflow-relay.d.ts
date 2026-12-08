import type { IncomingMessage, ServerResponse } from 'http';

export interface RelayOptions {
  /** 真实目标环境，如 'https://qa.example.com' */
  targetEnv: string;
  /** 设备 Session ID（默认读取 process.env.PROXYFLOW_SESSION_ID，可从控制台 Devices 页面获取） */
  sessionId?: string;
  /** Proxyflow 后端地址，默认 process.env.PROXYFLOW_URL || 'http://172.31.0.8:9000' */
  proxyflowUrl?: string;
}

export interface VitePluginOptions extends RelayOptions {
  /** 拦截的路径前缀，默认 '/api'；可传数组，如 ['/api', '/op']。'/api' 不会误匹配 '/apixx' */
  prefix?: string | string[];
  /**
   * 返回 true 时不转发，交给下一个中间件（如 Vite 的 server.proxy）。
   * 默认跳过 multipart/form-data 与 application/octet-stream：proxyflow 只支持字符串 body，二进制上传会损坏
   */
  skip?: (req: IncomingMessage) => boolean;
}

export interface RelayFetchOptions {
  /**
   * 设备 Session ID。不传时读 process.env.PROXYFLOW_SESSION_ID；显式传 undefined / 空字符串表示不转发，直接请求原地址
   */
  sessionId?: string;
  /** Proxyflow 后端地址，默认 process.env.PROXYFLOW_URL || 'http://172.31.0.8:9000' */
  proxyflowUrl?: string;
  /** 转发超时毫秒，默认 30000 */
  timeout?: number;
  /** 底层 fetch，默认 globalThis.fetch */
  fetch?: typeof fetch;
}

export interface RelayHandlerOptions {
  /** 真实后端，如 'https://qa.example.com'；没有 Session 或二进制请求时直接请求它 */
  targetEnv: string;
  /** 路由前缀，从请求路径中去掉，如 '/aigc-proxyflow' */
  prefix?: string;
  /** 拼在 targetEnv 后的前缀，如 '/aigc'：/aigc-proxyflow/x → {targetEnv}/aigc/x */
  rewritePrefix?: string;
  /** 个人 Session 的 Cookie 名，默认 'proxyflow_session'（与浏览器 SDK Cookie 模式一致）；false 不读 Cookie */
  cookieName?: string | false;
  /**
   * 兜底 Session（Cookie 里没有个人 Session 时用）。不传时读 process.env.PROXYFLOW_SESSION_ID；显式传 undefined 表示不用
   */
  sessionId?: string;
  /** Proxyflow 后端地址，默认 process.env.PROXYFLOW_URL || 'http://172.31.0.8:9000' */
  proxyflowUrl?: string;
  /** 没有任何 Session 时：'direct'（默认）直接请求 targetEnv；'reject' 返回 404 */
  fallback?: 'direct' | 'reject';
  /** 转发超时毫秒，默认 30000 */
  timeout?: number;
}

export interface RewriteSetCookieOptions {
  /** 当前站点是否 https；否则去掉 Secure，SameSite=None 降级为 Lax */
  secureContext?: boolean;
  /** 当前访问的 hostname；Domain 与它对不上时去掉，不传则一律去掉 Domain */
  host?: string;
}

/** 个人 Session 的默认 Cookie 名：'proxyflow_session' */
export const DEFAULT_COOKIE_NAME: string;
/** 默认 Proxyflow 后端地址：'http://172.31.0.8:9000' */
export const DEFAULT_PROXYFLOW_URL: string;

/**
 * 通用 Dev Server / BFF 转发函数：将请求打包 POST 到 Proxyflow /api/relay
 */
export function relayToProxyflow(
  req: IncomingMessage,
  res: ServerResponse,
  options: RelayOptions
): Promise<void>;

/**
 * Vite 插件：放在 Vite 配置顶层的 plugins 数组里，仅在 dev server（apply: 'serve'）生效
 */
export function proxyflowPlugin(options: VitePluginOptions): {
  name: string;
  apply: 'serve';
  configureServer: (server: any) => void;
};

/**
 * 与 fetch 签名兼容的转发：经 Proxyflow /api/relay 发出，返回 relay 的 Response。
 * 没有 sessionId，或请求体是 FormData / Blob / 二进制时，直接用 fetch 请求原地址。
 */
export function relayFetch(input: RequestInfo | URL, init?: RequestInit, options?: RelayFetchOptions): Promise<Response>;

/**
 * 创建绑定配置的 fetch 兼容函数，给 SSR 的请求库用（如 ofetch 的 createFetch({ fetch })）
 */
export function createRelayFetch(options?: RelayFetchOptions): (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/**
 * 创建 Web 标准 Request → Response 的转发路由（Nuxt/Nitro、Next App Router 等）。
 * 个人 Session（Cookie）优先，其次 options.sessionId，都没有时按 fallback 处理。
 */
export function createRelayHandler(options: RelayHandlerOptions): (request: Request) => Promise<Response>;

/** 从 Cookie 请求头里取个人 Session ID，格式不合法时返回 undefined */
export function getSessionFromCookie(cookieHeader: string | null | undefined, cookieName?: string): string | undefined;

/** Session ID 是否合法：字母、数字和 _ - . :，最长 128 位 */
export function isValidSessionId(value: unknown): value is string;

/** 改写上游 Set-Cookie，让浏览器能在当前站点收下（处理 Domain / Secure / SameSite） */
export function rewriteSetCookie(cookie: string, options?: RewriteSetCookieOptions): string;

export default relayToProxyflow;
