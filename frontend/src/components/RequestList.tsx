import { useStore } from '../store/useStore';
import { getStatusColor, getStatusColorClass, getMethodColor, resolveRequestDeviceInfo } from '../types';
import type { DeviceSession, RequestLog } from '../types';
import { Trash2, Filter, X, CheckSquare, Square, Search, RefreshCw, Smartphone, Terminal, EyeOff, Plus } from 'lucide-react';
import { useState, useEffect, useMemo, useRef } from 'react';
import { requestsApi } from '../api/client';
import CustomSelect from './CustomSelect';

function extractRequestPathname(req: Pick<RequestLog, 'url' | 'path'>): string {
  try {
    return new URL(req.url).pathname;
  } catch {
    const raw = req.path || req.url;
    const qIdx = raw.indexOf('?');
    return qIdx >= 0 ? raw.slice(0, qIdx) : raw;
  }
}

function matchesExcludedPath(req: Pick<RequestLog, 'url' | 'path'>, pattern: string): boolean {
  const q = pattern.trim().toLowerCase();
  if (!q) return false;
  const pathname = extractRequestPathname(req).toLowerCase();
  return pathname.includes(q) || req.url.toLowerCase().includes(q);
}

interface RequestListProps {
  onSelectRequest: (id: number) => void;
}

const METHOD_CHIPS = ['ALL', 'GET', 'POST', 'PUT', 'DELETE'];
const STATUS_CHIPS = [
  { label: 'ALL', value: '' },
  { label: '2xx', value: '2xx', color: 'text-emerald-400' },
  { label: '4xx', value: '4xx', color: 'text-amber-400' },
  { label: '5xx', value: '5xx', color: 'text-red-400' },
  { label: 'MOCKED', value: 'mock', color: 'text-cyan-400' },
];

export default function RequestList({ onSelectRequest }: RequestListProps) {
  const {
    requests, selectedRequestId, filters, setFilter, clearFilters,
    excludedPaths, addExcludedPath, removeExcludedPath, clearExcludedPaths,
    selectedForDiagnosis, toggleDiagnosisSelection, devices
  } = useStore();
  const [clearLoading, setClearLoading] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [showExcludeBar, setShowExcludeBar] = useState(false);
  const [excludeInput, setExcludeInput] = useState('');
  const excludeInputRef = useRef<HTMLInputElement>(null);
  const [disablingId, setDisablingId] = useState<number | null>(null);
  const [toastMsg, setToastMsg] = useState<{ text: string; type: 'success' | 'error'; undoPath?: string } | null>(null);
  const setRequests = useStore((s) => s.setRequests);
  const setDevices = useStore((s) => s.setDevices);

  useEffect(() => {
    import('../api/client').then(({ devicesApi }) => {
      devicesApi.list().then(setDevices).catch(() => {});
    });
  }, [setDevices]);

  const handleDisableMock = async (req: RequestLog) => {
    setDisablingId(req.id);
    try {
      const res = await requestsApi.disableMock(req.id);
      if (res.success) {
        setToastMsg({ text: `Mock 规则 "${res.rule.name}" 已关闭`, type: 'success' });
        setTimeout(() => setToastMsg((curr) => curr?.text.includes(res.rule.name) ? null : curr), 3500);

        setRequests(
          requests.map((r) => {
            if (r.id === req.id || (res.rule.id && r.mock_id === res.rule.id)) {
              return { ...r, is_mocked: 0 };
            }
            return r;
          })
        );
      }
    } catch (err) {
      setToastMsg({ text: err instanceof Error ? err.message : '关闭 Mock 失败', type: 'error' });
      setTimeout(() => setToastMsg(null), 3500);
    } finally {
      setDisablingId(null);
    }
  };

  const handleExcludePath = (rawPath: string) => {
    const normalized = rawPath.trim();
    if (!normalized) return;
    const alreadyExists = excludedPaths.some(
      (p) => p.toLowerCase() === normalized.toLowerCase()
    );
    if (alreadyExists) {
      setExcludeInput('');
      return;
    }
    addExcludedPath(normalized);
    setExcludeInput('');
    setToastMsg({
      text: `已临时屏蔽路径: ${normalized}`,
      type: 'success',
      undoPath: normalized,
    });
    setTimeout(
      () => setToastMsg((curr) => (curr?.undoPath === normalized ? null : curr)),
      4000
    );
  };

  const handleToggleExcludeBar = () => {
    setShowExcludeBar((prev) => {
      const next = !prev;
      if (next) {
        setTimeout(() => excludeInputRef.current?.focus(), 0);
      }
      return next;
    });
  };

  const baseFilteredRequests = requests.filter((req) => {
    if (filters.url) {
      const q = filters.url.toLowerCase();
      const urlMatches = req.url.toLowerCase().includes(q);
      const bodyMatches = req.request_body && req.request_body.toLowerCase().includes(q);
      if (!urlMatches && !bodyMatches) return false;
    }
    if (filters.method && req.method.toUpperCase() !== filters.method.toUpperCase()) return false;
    if (filters.status) {
      if (filters.status === 'mock' || filters.status === 'mocked') {
        if (req.is_mocked !== 1) return false;
      } else {
        const status = req.response_status;
        if (filters.status === '2xx' && !(status && status >= 200 && status < 300)) return false;
        if (filters.status === '4xx' && !(status && status >= 400 && status < 500)) return false;
        if (filters.status === '5xx' && !(status && status >= 500)) return false;
        if (!isNaN(Number(filters.status)) && status !== Number(filters.status)) return false;
      }
    }
    if (filters.sessionId) {
      if (filters.sessionId === '__none__') {
        if (req.session_id) return false;
      } else if (req.session_id !== filters.sessionId) {
        return false;
      }
    }
    return true;
  });

  const filteredRequests = excludedPaths.length > 0
    ? baseFilteredRequests.filter(
        (req) => !excludedPaths.some((pattern) => matchesExcludedPath(req, pattern))
      )
    : baseFilteredRequests;
  const hiddenByExcludedCount = baseFilteredRequests.length - filteredRequests.length;

  const deviceFilterOptions = useMemo(() => {
    const knownIds = new Set(devices.map((d) => d.session_id));
    const orphanIds: string[] = [];
    let hasConsoleRequests = false;

    for (const r of requests) {
      if (!r.session_id) {
        hasConsoleRequests = true;
      } else if (!knownIds.has(r.session_id) && !orphanIds.includes(r.session_id)) {
        orphanIds.push(r.session_id);
      }
    }

    return [
      { value: '', label: 'All Devices & Browsers' },
      ...devices.map((d) => ({
        value: d.session_id,
        label: d.name || d.session_id.slice(0, 8),
        badge: d.is_online ? 'Online' : undefined,
        badgeColor: d.is_online ? 'bg-emerald-500/15 text-emerald-400' : undefined,
      })),
      ...orphanIds.map((sid) => ({
        value: sid,
        label: sid.startsWith('sess_') ? sid.slice(5) : sid.slice(0, 8),
        badge: '历史会话',
        badgeColor: 'bg-slate-700 text-slate-400',
      })),
      ...(hasConsoleRequests
        ? [{
            value: '__none__',
            label: '控制台发送 / 无设备',
          }]
        : []),
    ];
  }, [devices, requests]);

  const hasActiveFilters = Object.values(filters).some(Boolean) || excludedPaths.length > 0;

  const handleClear = async () => {
    setClearLoading(true);
    try {
      await requestsApi.clear();
      setRequests([]);
      setToastMsg({ text: '已清空所有抓包日志', type: 'success' });
      setTimeout(() => setToastMsg((curr) => curr?.text === '已清空所有抓包日志' ? null : curr), 2500);
    } catch (err) {
      setToastMsg({ text: err instanceof Error ? err.message : '清空日志失败', type: 'error' });
      setTimeout(() => setToastMsg(null), 3500);
    } finally {
      setClearLoading(false);
    }
  };

  return (
    <div className="flex flex-col h-full bg-slate-900">
      {/* Top Search & Filter Bar */}
      <div className="p-3 border-b border-slate-800 space-y-2.5 bg-slate-900">
        {/* Search input & actions */}
        <div className="flex items-center gap-2">
          <div className="relative flex-1">
            <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-500" />
            <input
              type="text"
              placeholder="Search URL, path or body..."
              value={filters.url}
              onChange={(e) => setFilter('url', e.target.value)}
              className="input-field w-full text-xs pl-8 pr-7 py-1.5"
            />
            {filters.url && (
              <button
                onClick={() => setFilter('url', '')}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-300"
              >
                <X size={12} />
              </button>
            )}
          </div>

          <button
            onClick={handleToggleExcludeBar}
            className={`flex items-center gap-1 p-1.5 rounded-lg border transition-colors text-[11px] font-mono ${
              showExcludeBar || excludedPaths.length > 0
                ? 'bg-amber-500/15 border-amber-500/40 text-amber-400'
                : 'bg-slate-800 border-slate-700 text-slate-400 hover:text-slate-200 hover:bg-slate-700'
            }`}
            title="屏蔽指定路径 (Exclude paths)"
          >
            <EyeOff size={13} />
            {excludedPaths.length > 0 && <span className="leading-none">{excludedPaths.length}</span>}
          </button>

          <button
            onClick={() => setShowAdvanced((v) => !v)}
            className={`p-1.5 rounded-lg border transition-colors ${
              showAdvanced || filters.sessionId
                ? 'bg-cyan-500/20 border-cyan-500/40 text-cyan-400'
                : 'bg-slate-800 border-slate-700 text-slate-400 hover:text-slate-200 hover:bg-slate-700'
            }`}
            title="More filters"
          >
            <Filter size={13} />
          </button>

          {hasActiveFilters && (
            <button
              onClick={clearFilters}
              className="px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-400 hover:text-slate-200 text-xs transition-colors"
              title="Reset all filters"
            >
              Reset
            </button>
          )}

          <button
            onClick={handleClear}
            disabled={clearLoading}
            className="p-1.5 rounded-lg bg-slate-800 hover:bg-red-500/20 text-slate-400 hover:text-red-400 border border-slate-700 transition-colors cursor-pointer disabled:opacity-50"
            title="清空所有日志 (Clear all logs)"
          >
            {clearLoading ? <RefreshCw size={13} className="animate-spin text-red-400" /> : <Trash2 size={13} />}
          </button>
        </div>

        {/* Quick Filter Chips: Method & Status */}
        <div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
          {/* Method Chips */}
          <div className="flex items-center gap-1">
            {METHOD_CHIPS.map((m) => {
              const val = m === 'ALL' ? '' : m;
              const isSelected = (filters.method || '') === val;
              return (
                <button
                  key={m}
                  onClick={() => setFilter('method', isSelected && val ? '' : val)}
                  className={`px-2 py-0.5 rounded-md text-[11px] font-mono font-medium transition-all border ${
                    isSelected
                      ? 'bg-cyan-600 text-white border-cyan-600 shadow-sm'
                      : 'bg-slate-800 text-slate-400 border-slate-700 hover:text-slate-200 hover:bg-slate-700'
                  }`}
                >
                  {m}
                </button>
              );
            })}
          </div>

          {/* Status / Mock Chips */}
          <div className="flex items-center gap-1">
            {STATUS_CHIPS.map((s) => {
              const isSelected = (filters.status || '') === s.value;
              return (
                <button
                  key={s.label}
                  onClick={() => setFilter('status', isSelected && s.value ? '' : s.value)}
                  className={`px-2 py-0.5 rounded-md text-[11px] font-mono font-medium transition-all border ${
                    isSelected
                      ? 'bg-cyan-600 text-white border-cyan-600 shadow-sm'
                      : `bg-slate-800 border-slate-700 ${s.color || 'text-slate-400'} hover:bg-slate-700`
                  }`}
                >
                  {s.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Exclude Path Input Bar */}
        {showExcludeBar && (
          <div className="pt-2 border-t border-slate-800/80 flex items-center gap-2">
            <span className="text-[11px] text-slate-500 shrink-0 flex items-center gap-1">
              <EyeOff size={11} className="text-amber-400" />
              屏蔽路径:
            </span>
            <form
              className="flex-1 flex items-center gap-1.5 min-w-0"
              onSubmit={(e) => {
                e.preventDefault();
                handleExcludePath(excludeInput);
              }}
            >
              <input
                ref={excludeInputRef}
                type="text"
                value={excludeInput}
                onChange={(e) => setExcludeInput(e.target.value)}
                placeholder="输入要排除的路径或关键词，按 Enter 添加 (如 /api/heartbeat)"
                className="input-field flex-1 text-xs py-1 px-2.5 min-w-0"
              />
              <button
                type="submit"
                disabled={!excludeInput.trim()}
                className="px-2.5 py-1 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/30 text-amber-400 text-xs font-medium transition-colors shrink-0 disabled:opacity-40 disabled:cursor-not-allowed"
              >
                添加
              </button>
            </form>
          </div>
        )}

        {/* Active Excluded Paths Chips */}
        {excludedPaths.length > 0 && (
          <div className="pt-2 border-t border-slate-800/80 flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] text-amber-400 flex items-center gap-1 shrink-0">
              <EyeOff size={11} />
              已屏蔽:
            </span>
            {excludedPaths.map((pattern) => (
              <span
                key={pattern}
                title={`已屏蔽包含 "${pattern}" 的请求，点击 × 恢复展示`}
                className="inline-flex items-center gap-1 max-w-[260px] pl-2 pr-1 py-0.5 rounded-md bg-amber-500/10 border border-amber-500/30 text-amber-400 text-[11px] font-mono"
              >
                <span className="truncate">{pattern}</span>
                <button
                  type="button"
                  onClick={() => removeExcludedPath(pattern)}
                  className="p-0.5 rounded hover:bg-amber-500/20 transition-colors shrink-0"
                  title={`恢复展示 ${pattern}`}
                >
                  <X size={10} />
                </button>
              </span>
            ))}
            {!showExcludeBar && (
              <button
                type="button"
                onClick={handleToggleExcludeBar}
                className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-md bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-400 hover:text-slate-200 text-[11px] transition-colors"
                title="添加更多屏蔽路径"
              >
                <Plus size={10} />
                添加
              </button>
            )}
            <button
              type="button"
              onClick={clearExcludedPaths}
              className="ml-auto text-[11px] text-slate-400 hover:text-amber-400 transition-colors shrink-0"
              title="清空所有已屏蔽路径"
            >
              恢复全部
            </button>
          </div>
        )}

        {/* Advanced Filter: Devices */}
        {showAdvanced && (
          <div className="pt-2 border-t border-slate-800/80 flex items-center gap-2">
            <span className="text-[11px] text-slate-500 shrink-0">Device:</span>
            <CustomSelect
              size="xs"
              className="flex-1"
              value={filters.sessionId}
              onChange={(val) => setFilter('sessionId', val)}
              options={deviceFilterOptions}
            />
          </div>
        )}
      </div>

      {/* Toast Notification */}
      {toastMsg && (
        <div className={`px-3 py-1.5 text-xs flex items-center justify-between gap-2 border-b transition-all ${
          toastMsg.type === 'success'
            ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-300'
            : 'bg-red-500/15 border-red-500/30 text-red-300'
        }`}>
          <span className="truncate">{toastMsg.text}</span>
          <div className="flex items-center gap-2 shrink-0">
            {toastMsg.undoPath && (
              <button
                type="button"
                onClick={() => {
                  removeExcludedPath(toastMsg.undoPath!);
                  setToastMsg(null);
                }}
                className="px-1.5 py-0.5 rounded bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 font-medium transition-colors"
              >
                撤销
              </button>
            )}
            <button onClick={() => setToastMsg(null)} className="hover:opacity-75 p-0.5">
              <X size={12} />
            </button>
          </div>
        </div>
      )}

      {/* Request items count & list */}
      <div className="flex items-center justify-between px-3 py-1.5 bg-slate-950/60 text-[11px] text-slate-500 border-b border-slate-800">
        <div className="flex items-center gap-2 min-w-0">
          <span>Showing {filteredRequests.length} of {requests.length} requests</span>
          {hiddenByExcludedCount > 0 && (
            <span className="text-amber-400">· 已屏蔽隐藏 {hiddenByExcludedCount} 条</span>
          )}
        </div>
        {hasActiveFilters && <span className="text-cyan-400 font-medium shrink-0">Filtered</span>}
      </div>

      <div className="flex-1 overflow-y-auto overflow-x-hidden min-w-0">
        {filteredRequests.length === 0 ? (
          <div className="flex flex-col items-center justify-center h-48 text-slate-600 text-sm">
            <div className="text-3xl mb-2">📡</div>
            <p className="font-medium text-slate-400">{requests.length === 0 ? 'No requests yet' : 'No matching requests'}</p>
            <p className="text-xs mt-1 text-slate-500">
              {requests.length === 0 ? 'Proxy traffic will appear here in real-time' : 'Try clearing search or filters'}
            </p>
          </div>
        ) : (
          filteredRequests.map((req) => (
            <RequestItem
              key={req.id}
              req={req}
              devices={devices}
              isSelected={selectedRequestId === req.id}
              isSelectedForDiagnosis={selectedForDiagnosis.includes(req.id)}
              isDisabling={disablingId === req.id}
              onClick={() => onSelectRequest(req.id)}
              onDiagnosisToggle={() => toggleDiagnosisSelection(req.id)}
              onDisableMock={() => handleDisableMock(req)}
              onExcludePath={() => handleExcludePath(extractRequestPathname(req))}
            />
          ))
        )}
      </div>
    </div>
  );
}

interface RequestItemProps {
  req: RequestLog;
  devices: DeviceSession[];
  isSelected: boolean;
  isSelectedForDiagnosis: boolean;
  isDisabling?: boolean;
  onClick: () => void;
  onDiagnosisToggle: () => void;
  onDisableMock: () => void;
  onExcludePath: () => void;
}

function RequestItem({
  req,
  devices,
  isSelected,
  isSelectedForDiagnosis,
  isDisabling,
  onClick,
  onDiagnosisToggle,
  onDisableMock,
  onExcludePath,
}: RequestItemProps) {
  const statusColor = getStatusColor(req.response_status);
  void statusColor;
  const methodColor = getMethodColor(req.method);
  const deviceInfo = resolveRequestDeviceInfo(req, devices);

  // Extract path from URL
  let displayPath = req.url;
  try {
    const u = new URL(req.url);
    displayPath = u.pathname + u.search;
  } catch {
    displayPath = req.url;
  }
  const pathname = extractRequestPathname(req);

  let isRed = false;
  let businessCode: string | number | undefined = undefined;

  // 1. HTTP 状态码非 200 判定为错误飘红
  if (req.response_status && req.response_status !== 200) {
    isRed = true;
  }

  // 2. 后端返回数据中的 code 字段非 200（且非 0）判定为错误飘红
  if (req.response_body) {
    try {
      const parsed = JSON.parse(req.response_body);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if ('code' in parsed) {
          businessCode = parsed.code;
        }

        if (businessCode !== undefined && businessCode !== null) {
          const codeStr = String(businessCode);
          if (codeStr !== '0' && codeStr !== '200') {
            isRed = true;
          }
        }
      }
    } catch {
      // ignore
    }
  }

  return (
    <div
      onClick={onClick}
      className={`group flex items-center gap-3 px-3 py-2 cursor-pointer border-b border-slate-800/50 hover:bg-slate-800/50 transition-colors text-xs border-l-2
        ${isRed
          ? isSelected ? 'bg-red-500/20 border-l-red-500' : 'border-l-red-500/50 bg-red-500/10'
          : isSelected
            ? 'bg-cyan-500/10 border-l-cyan-500'
            : req.is_mocked === 1
              ? 'border-l-emerald-500/70 bg-emerald-500/5'
              : 'border-l-transparent'
        }`}
    >
      {/* Diagnosis checkbox */}
      <button
        onClick={(e) => { e.stopPropagation(); onDiagnosisToggle(); }}
        className="text-slate-600 hover:text-cyan-400 transition-colors shrink-0 opacity-0 group-hover:opacity-100 flex items-center justify-center w-4 h-4"
      >
        {isSelectedForDiagnosis ? (
          <CheckSquare size={14} className="text-cyan-400 opacity-100" />
        ) : (
          <Square size={14} />
        )}
      </button>

      {/* Method & Mocked Badge */}
      <div className="flex items-center gap-2 shrink-0 min-w-[70px]">
        <span className={`w-11 text-center px-1 py-0.5 rounded text-[10px] font-bold font-mono ${methodColor}`}>
          {req.method}
        </span>
        {req.is_mocked === 1 && (
          <button
            type="button"
            disabled={isDisabling}
            onClick={(e) => {
              e.stopPropagation();
              onDisableMock();
            }}
            title="点击关闭此 Mock 规则"
            className="group/mock px-1.5 py-0.5 rounded text-[10px] font-bold bg-emerald-500/20 text-emerald-400 hover:bg-red-500/25 hover:text-red-300 hover:border-red-500/40 border border-emerald-500/30 transition-colors shrink-0 flex items-center justify-center gap-1 cursor-pointer disabled:opacity-50"
          >
            {isDisabling ? (
              <RefreshCw size={10} className="animate-spin text-emerald-400" />
            ) : (
              <>
                <span className="inline-grid grid-cols-1 grid-rows-1 place-items-center">
                  <span className="invisible col-start-1 row-start-1 select-none pointer-events-none">MOCK</span>
                  <span className="invisible col-start-1 row-start-1 select-none pointer-events-none">关闭</span>
                  <span className="col-start-1 row-start-1 group-hover/mock:hidden">MOCK</span>
                  <span className="col-start-1 row-start-1 hidden group-hover/mock:inline">关闭</span>
                </span>
                <X size={10} className="opacity-70 group-hover/mock:opacity-100 group-hover/mock:scale-110 transition-transform shrink-0" />
              </>
            )}
          </button>
        )}
      </div>

      {/* Path & Quick Exclude */}
      <div className="flex items-center gap-2 flex-1 min-w-0">
        <div
          className={`${isRed ? 'text-red-400 font-semibold' : 'text-slate-300'} truncate font-mono text-[12px] min-w-0`}
          title={displayPath}
        >
          {displayPath}
        </div>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onExcludePath();
          }}
          title={`临时屏蔽此路径: ${pathname}`}
          className="opacity-0 group-hover:opacity-100 focus:opacity-100 shrink-0 inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] text-slate-400 hover:text-amber-400 bg-slate-800/90 hover:bg-amber-500/15 border border-slate-700/80 hover:border-amber-500/40 transition-all cursor-pointer"
        >
          <EyeOff size={10} />
          <span>屏蔽</span>
        </button>
      </div>

      {/* Trailing details */}
      <div className={`flex items-center gap-3 shrink-0 text-[11px] ${isRed ? 'text-red-400' : ''}`}>
        <span
          title={deviceInfo.title}
          className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border max-w-[116px] font-normal ${
            deviceInfo.isConsole
              ? 'bg-slate-800/70 border-slate-700/80 text-slate-400'
              : 'bg-slate-800/90 border-slate-700/80 text-slate-300'
          }`}
        >
          {deviceInfo.isConsole ? (
            <Terminal size={10} className="shrink-0 text-slate-500" />
          ) : (
            <Smartphone size={10} className={`shrink-0 ${deviceInfo.isOnline ? 'text-emerald-400' : 'text-cyan-400/80'}`} />
          )}
          <span className="truncate text-[10px]">{deviceInfo.label}</span>
        </span>

        {req.response_status ? (
          <span
            className={`w-8 text-center font-mono ${getStatusColorClass(req.response_status, isRed)}`}
            title={
              businessCode !== undefined && String(businessCode) !== '0' && String(businessCode) !== '200'
                ? `HTTP ${req.response_status} (业务 code: ${businessCode})`
                : `HTTP ${req.response_status}`
            }
          >
            {req.response_status}
          </span>
        ) : (
          <span className="w-8"></span>
        )}
        
        <span className="w-12 text-slate-500 font-mono text-right">
          {req.duration_ms !== null ? `${req.duration_ms}ms` : '-'}
        </span>
        
        <span className="w-16 text-slate-600 font-mono text-right">
          {new Date(req.created_at).toLocaleTimeString('zh-CN', { hour12: false })}
        </span>
      </div>
    </div>
  );
}
