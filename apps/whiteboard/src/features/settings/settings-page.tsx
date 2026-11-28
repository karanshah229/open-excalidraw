import { useState } from 'react'
import { DownloadBoardsModal } from '../workspace/download-boards-modal'
import { useNavigate, useSearch } from '@tanstack/react-router'
import { Cpu, Laptop, Moon, SlidersHorizontal, Sun, User as UserIcon } from 'lucide-react'
import { useTheme } from '../../lib/theme-context'
import { useUser } from '../../lib/user-context'
import { useMcpStatus } from './use-mcp-status'
import { McpSettingsSection, mcpNavDotClass } from './mcp-settings-section'

type SettingsTab = 'preferences' | 'mcp' | 'account'

function isSettingsTab(tab: string | undefined): tab is SettingsTab {
  return tab === 'preferences' || tab === 'mcp' || tab === 'account'
}

function PreferencesSection() {
  const { mode, setMode } = useTheme()
  return (
    <section className="settings-section animate-fade-in">
      <div className="settings-section-header">
        <h2>Appearance & Theme</h2>
        <p>
          Customize your visual preferences. The theme applies to both our custom interface and the Excalidraw canvas.
        </p>
      </div>

      <div className="settings-card">
        <div className="settings-field">
          <div className="settings-field-label">
            <strong>Theme</strong>
            <span>Select how OpenExcalidraw appears to you</span>
          </div>

          {/* Theme Button Group */}
          <div className="theme-button-group" role="group" aria-label="Theme mode selection">
            <button
              type="button"
              className={`theme-btn ${mode === 'light' ? 'active' : ''}`}
              onClick={() => setMode('light')}
              aria-pressed={mode === 'light'}
            >
              <Sun size={15} />
              <span>Light</span>
            </button>

            <button
              type="button"
              className={`theme-btn ${mode === 'dark' ? 'active' : ''}`}
              onClick={() => setMode('dark')}
              aria-pressed={mode === 'dark'}
            >
              <Moon size={15} />
              <span>Dark</span>
            </button>

            <button
              type="button"
              className={`theme-btn ${mode === 'auto' ? 'active' : ''}`}
              onClick={() => setMode('auto')}
              aria-pressed={mode === 'auto'}
            >
              <Laptop size={15} />
              <span>Auto</span>
            </button>
          </div>
        </div>
      </div>
    </section>
  )
}

function AccountSection({ onDownload }: { onDownload: () => void }) {
  const { user, initials, fullName } = useUser()
  return (
    <section className="settings-section animate-fade-in">
      <div className="settings-section-header">
        <h2>User Profile</h2>
        <p>Your user profile details are synced from your Google account and are read-only.</p>
      </div>

      <div className="settings-card">
        <div className="account-preview-row">
          <div className="user-avatar-preview">{initials}</div>
          <div>
            <strong className="account-preview-name">{fullName}</strong>
            <span className="account-preview-email">{user.email}</span>
          </div>
        </div>

        <div className="account-form">
          <div className="account-form-grid">
            <div className="modal-field">
              <label htmlFor="settings-first-name">
                <strong>First Name</strong>
              </label>
              <input id="settings-first-name" type="text" className="ui-input" value={user.firstName} readOnly />
            </div>

            <div className="modal-field">
              <label htmlFor="settings-last-name">
                <strong>Last Name</strong>
              </label>
              <input id="settings-last-name" type="text" className="ui-input" value={user.lastName} readOnly />
            </div>
          </div>

          <div className="modal-field">
            <label htmlFor="settings-email">
              <strong>Email Address</strong>
            </label>
            <input id="settings-email" type="email" className="ui-input" value={user.email} readOnly />
          </div>
        </div>
      </div>
      <div className="settings-section-header" style={{ marginTop: 24 }}>
        <h2>Your data</h2>
        <p>Keep a copy of the boards you own.</p>
      </div>
      <div className="settings-card">
        <div className="settings-field">
          <div className="settings-field-label">
            <strong>Download your boards</strong>
            <span>Download all owned boards, including archived projects, local edits, and images.</span>
          </div>
          <button className="ui-button ui-button--default" onClick={onDownload}>
            Download
          </button>
        </div>
      </div>
    </section>
  )
}

export function SettingsPage() {
  const navigate = useNavigate()
  const [downloadOpen, setDownloadOpen] = useState(false)
  const search = useSearch({ strict: false }) as { tab?: string }
  const activeTab = isSettingsTab(search.tab) ? search.tab : 'preferences'
  const mcp = useMcpStatus()

  const selectTab = (tab: SettingsTab) => {
    navigate({ to: '/settings', search: { tab } })
  }

  return (
    <div className="settings-shell">
      {downloadOpen && <DownloadBoardsModal name="your boards" onClose={() => setDownloadOpen(false)} />}
      <div className="settings-container">
        <header className="settings-header">
          <h1>Settings</h1>
          <p>Manage your appearance, integrations, and workspace preferences.</p>
        </header>

        <div className="settings-layout">
          {/* Left Sidebar */}
          <nav className="settings-sidebar" aria-label="Settings navigation">
            <button
              type="button"
              className={`settings-nav-btn ${activeTab === 'preferences' ? 'active' : ''}`}
              onClick={() => selectTab('preferences')}
            >
              <SlidersHorizontal size={16} />
              <span>Preferences</span>
            </button>

            <button
              type="button"
              className={`settings-nav-btn ${activeTab === 'mcp' ? 'active' : ''}`}
              onClick={() => selectTab('mcp')}
            >
              <Cpu size={16} />
              <span>MCP Server</span>
              <span className={`settings-nav-dot ${mcpNavDotClass(mcp.status)}`} title={`Status: ${mcp.status}`} />
            </button>

            <button
              type="button"
              className={`settings-nav-btn ${activeTab === 'account' ? 'active' : ''}`}
              onClick={() => selectTab('account')}
            >
              <UserIcon size={16} />
              <span>Account</span>
            </button>
          </nav>

          {/* Right Content */}
          <main className="settings-content">
            {activeTab === 'preferences' && <PreferencesSection />}
            {activeTab === 'mcp' && <McpSettingsSection mcp={mcp} />}
            {activeTab === 'account' && <AccountSection onDownload={() => setDownloadOpen(true)} />}
          </main>
        </div>
      </div>
    </div>
  )
}
