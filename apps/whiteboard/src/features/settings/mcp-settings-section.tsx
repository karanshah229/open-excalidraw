import { Loader2, Play, RefreshCw, ShieldAlert, Square } from 'lucide-react'
import type { ReactNode } from 'react'
import { redactBridgeUrl } from '../mcp-bridge/bridge-protocol'
import type { McpServerStatus, McpStatusInfo } from './use-mcp-status'

const statusLabels: Record<McpServerStatus, string> = {
  running: 'Running',
  checking: 'Checking…',
  blocked: 'Permission Blocked',
  offline: 'Not running',
}

/** Status dot shown next to "MCP Server" in the settings navigation. */
export function mcpNavDotClass(status: McpServerStatus) {
  return status === 'running' ? 'settings-nav-dot--online' : `settings-nav-dot--${status}`
}

function BusyLabel({ busy, busyText, icon, text }: { busy: boolean; busyText: string; icon: ReactNode; text: string }) {
  return busy ? (
    <>
      <Loader2 size={13} className="sync-status-icon--saving" />
      <span>{busyText}</span>
    </>
  ) : (
    <>
      {icon}
      <span>{text}</span>
    </>
  )
}

function McpActionButton({ mcp }: { mcp: McpStatusInfo }) {
  if (mcp.status === 'blocked')
    return (
      <button
        type="button"
        className="ui-button ui-button--default mcp-action-btn"
        onClick={mcp.retriggerPermission}
        disabled={mcp.isChecking || mcp.isRetriggering}
        title="Re-check device access permission"
      >
        <BusyLabel
          busy={mcp.isRetriggering || mcp.isChecking}
          busyText="Checking…"
          icon={<RefreshCw size={13} />}
          text="Re-check Permission"
        />
      </button>
    )
  if (mcp.status === 'running')
    return (
      <button
        type="button"
        className="ui-button ui-button--outline mcp-action-btn mcp-action-btn--stop"
        onClick={mcp.stopServer}
        disabled={mcp.isStopping}
        title="Stop MCP server"
      >
        <BusyLabel
          busy={mcp.isStopping}
          busyText="Stopping…"
          icon={<Square size={11} fill="currentColor" />}
          text="Stop server"
        />
      </button>
    )
  return (
    <button
      type="button"
      className="ui-button ui-button--default mcp-action-btn"
      onClick={mcp.startServer}
      disabled={mcp.isStarting || mcp.isChecking}
      title="Start local MCP server"
    >
      <BusyLabel
        busy={mcp.isStarting}
        busyText="Starting…"
        icon={<Play size={13} fill="currentColor" />}
        text="Start server"
      />
    </button>
  )
}

function McpBlockedNotice() {
  return (
    <div className="mcp-notice mcp-notice--blocked">
      <div className="mcp-blocked-header">
        <ShieldAlert size={20} className="mcp-blocked-icon" />
        <div>
          <h3 className="mcp-blocked-title">Browser access blocked</h3>
          <p className="mcp-blocked-subtitle">
            Chrome can&apos;t reach your local MCP bridge, so its status and controls are unavailable.
          </p>
        </div>
      </div>

      <div className="mcp-blocked-steps">
        <strong>To reconnect:</strong> Open Site settings → Apps on device → Allow, then re-check above.
      </div>
    </div>
  )
}

export function McpSettingsSection({ mcp }: { mcp: McpStatusInfo }) {
  return (
    <section className="settings-section animate-fade-in">
      <div className="settings-section-header">
        <h2>Model Context Protocol (MCP)</h2>
        <p>OpenExcalidraw connects your editor canvas to AI agents via the Model Context Protocol WebSocket bridge.</p>
      </div>

      <div className="settings-card">
        <div className="mcp-status-row">
          <div>
            <span className="mcp-label">Server Status</span>
            <div className="mcp-badge-wrap">
              <div className={`mcp-badge mcp-badge--${mcp.status}`}>
                <span className="mcp-badge-dot" />
                <span>{statusLabels[mcp.status]}</span>
              </div>

              <McpActionButton mcp={mcp} />

              {!mcp.isPermissionBlocked && (
                <button
                  type="button"
                  className="ui-button ui-button--outline mcp-refresh-btn"
                  onClick={mcp.checkStatus}
                  disabled={mcp.isChecking || mcp.isStarting}
                  title="Re-check MCP bridge connection"
                >
                  <RefreshCw size={13} className={mcp.isChecking ? 'sync-status-icon--saving' : ''} />
                  <span>Check status</span>
                </button>
              )}
            </div>
          </div>
        </div>

        <div className="mcp-details-grid">
          <div className="mcp-detail-item">
            <span className="mcp-detail-label">Bridge WebSocket URL</span>
            <code className="mcp-detail-code">{redactBridgeUrl(mcp.bridgeUrl)}</code>
          </div>

          <div className="mcp-detail-item">
            <span className="mcp-detail-label">Last Checked</span>
            <span className="mcp-detail-value">{mcp.lastChecked ? mcp.lastChecked.toLocaleTimeString() : 'Never'}</span>
          </div>
        </div>

        {mcp.isPermissionBlocked && <McpBlockedNotice />}

        {mcp.status === 'offline' && (
          <div className="mcp-offline-help">
            <p className="mcp-offline-text">The MCP server bridge is offline.</p>
          </div>
        )}

        {mcp.status === 'running' && (
          <div className="mcp-notice mcp-notice--running">
            <p>The MCP server is connected and ready to sync operations between your agent and the canvas.</p>
          </div>
        )}
      </div>
    </section>
  )
}
