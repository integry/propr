import GitHubBudgetStatus from './GitHubBudgetStatus';
import React from 'react';
import { getSystemStatus } from '../api/proprApi';
import type { SystemAgentStatus, SystemStatus as SystemStatusResponse } from '../api/proprTypes';
import { useLiveResource } from '../hooks/useLiveResource';
import { formatAgentLabel } from '../utils/agentStatus';
import { ProviderLogo } from './ui/ProviderLogo';
import { Layers3 } from 'lucide-react';

interface Worker {
  id: number;
  status: string;
}

interface SystemStatusData extends Pick<SystemStatusResponse, 'githubRateBudgets' | 'connectAccount'> {
  daemon: string;
  workers: Worker[];
  redis: string;
  githubAuth: string;
  claudeAuth: string;
  indexing: string;
  agents: SystemAgentStatus[];
  warnings?: { type: string; message: string }[];
}

const SystemStatus: React.FC = () => {
  /*
    Instance health moves with the health snapshot itself (a worker, the daemon,
    Redis, authentication or an agent going away), with indexing and with
    capacity, not with individual runs, so those are the pushed domains this
    reacts to. Reconnect reconciliation - which this component already relied on
    - now comes from the shared hook, along with hidden-tab pausing and the
    disconnected fallback poll.
  */
  const { data: status, error, isLoading } = useLiveResource<SystemStatusData>({
    read: () => getSystemStatus(),
    scopeKey: 'system-status',
    interest: {
      domains: ['health', 'system', 'indexing', 'usage'],
      // Per-file indexing progress does not move the health rows.
      changes: ['created', 'started', 'completed', 'failed', 'cancelled', 'updated'],
      usage: true,
    },
  });

  if (isLoading && !status) {
    return <div className="text-gray-500">Loading System Status...</div>;
  }

  // A failed refresh keeps the last good snapshot on screen; only a first read
  // that never succeeded leaves nothing to show.
  if (error && !status) {
    return <div className="text-red-600">Error: Failed to fetch system status</div>;
  }

  const getStatusColor = (status?: string): string => {
    switch (status?.toLowerCase()) {
      case 'running':
      case 'connected':
      case 'authenticated':
      case 'ready':
      case 'active':
      case 'idle':
        return '#10B981'; // emerald-500 for success states
      case 'queued':
      case 'degraded':
        return '#F59E0B'; // amber-500 for pending work
      case 'stopped':
      case 'disconnected':
      case 'failed':
      case 'error':
      case 'unavailable':
        return '#ef4444'; // red-500 for failure states
      default:
        return '#64748B'; // slate-500
    }
  };

  const getStatusTextColorClass = (status?: string): string => {
    switch (status?.toLowerCase()) {
      case 'running':
      case 'connected':
      case 'authenticated':
      case 'ready':
      case 'active':
      case 'idle':
        return 'text-emerald-500';
      case 'queued':
      case 'degraded':
        return 'text-amber-500';
      case 'stopped':
      case 'disconnected':
      case 'failed':
      case 'error':
      case 'unavailable':
        return 'text-red-500';
      default:
        return 'text-slate-500';
    }
  };

  const getWorkerStatus = () => {
    if (!status?.workers || status.workers.length === 0) return 'No workers';
    const activeCount = status.workers.filter((w: Worker) => w.status === 'active').length;
    const totalCount = status.workers.length;
    return `${activeCount}/${totalCount} active`;
  };

  const renderStatusRow = (label: string, value?: string, isLast = false) => (
    <div className={`flex justify-between items-center py-2 ${isLast ? '' : 'border-b border-slate-200'}`}>
      <span className="font-medium text-slate-600">{label}:</span>
      <span className="font-semibold" style={{ color: getStatusColor(value) }}>
        {value || 'Unknown'}
      </span>
    </div>
  );

  const renderAgentStatusRow = (agent: SystemAgentStatus, isLast = false) => (
    <div className={`flex justify-between items-center py-2 ${isLast ? '' : 'border-b border-slate-200'}`}>
      <span className="font-medium text-slate-600 flex items-center gap-2">
        {agent.type === 'synthetic'
          ? <Layers3 className={`w-4 h-4 flex-shrink-0 ${getStatusTextColorClass(agent.status)}`} />
          : <ProviderLogo provider={agent.type || agent.alias} className={`w-4 h-4 flex-shrink-0 ${getStatusTextColorClass(agent.status)}`} />}
        {formatAgentLabel(agent, status?.agents || [])}:
      </span>
      <span className="font-semibold" style={{ color: getStatusColor(agent.status) }}>
        {agent.status || 'Unknown'}
      </span>
    </div>
  );

  const hasAgents = (status?.agents.length || 0) > 0;
  const warnings = status?.warnings ?? [];

  return (
    <div className="min-w-[300px]">
      <h3 className="section-header mb-6">System Status</h3>
      <div className="flex flex-col gap-3 dashboard-card">
        <div className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">
          Services
        </div>
        {renderStatusRow('Daemon', status?.daemon)}
        <div className="flex justify-between items-center py-2 border-b border-slate-200">
          <span className="font-medium text-slate-600">Workers:</span>
          <span className="font-semibold text-slate-700">
            {getWorkerStatus()}
          </span>
        </div>
        {renderStatusRow('Redis', status?.redis)}
        {renderStatusRow('GitHub Auth', status?.githubAuth)}
        <GitHubBudgetStatus budgets={status?.githubRateBudgets} sharedInstances={status?.connectAccount?.activeInstances} />
        {renderStatusRow('Indexing', status?.indexing, !hasAgents)}
        {warnings.length > 0 && (
          <div className="flex flex-col gap-1 rounded border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
            {warnings.map(warning => (
              <div key={`${warning.type}:${warning.message}`}>{warning.message}</div>
            ))}
          </div>
        )}
        {hasAgents && (
          <div className="pt-3 mt-1 border-t border-slate-100">
            <div className="text-[10px] font-bold text-slate-400 uppercase tracking-widest mb-1">
              Coding agents
            </div>
            {status?.agents.map((agent, index) => renderAgentStatusRow(
              agent,
              index === status.agents.length - 1
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

export default SystemStatus;
