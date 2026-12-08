/**
 * proxyflow-relay.mjs
 * ESM 入口：import { ... } from '@proxyflow/web-sdk/relay'。
 * 逻辑只在 proxyflow-relay.cjs 维护一份，这里原样转出，避免两份实现不同步。
 */
import relay from './proxyflow-relay.cjs';

export const {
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
} = relay;

export default relay.relayToProxyflow;
