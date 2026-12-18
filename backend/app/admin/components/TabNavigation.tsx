// ==========================================
// Admin Page - Tab Navigation Component
// ==========================================

'use client';

import { Tab, AdminStyles } from '../types';

interface TabNavigationProps {
  activeTab: Tab;
  styles: AdminStyles;
  onTabChange: (tab: Tab) => void;
}

export function TabNavigation({ activeTab, styles, onTabChange }: TabNavigationProps) {
  const tabs: Array<{ id: Tab; label: string; emoji: string; disabled?: boolean }> = [
    { id: 'items', label: 'Inventory Management', emoji: '🎁' },
    { id: 'stats', label: 'Stats Management', emoji: '📊' },
    { id: 'game-pass', label: 'Game Pass Management', emoji: '🎫' },
    { id: 'game-config', label: 'Game Config', emoji: '⚙️' },
    { id: 'badges', label: 'Badge Management', emoji: '🎖️' },
    { id: 'tournaments', label: 'Tournaments', emoji: '🏆' },
    { id: 'vaults', label: 'Vaults', emoji: '🔐' },
    { id: 'milestones', label: 'Milestones', emoji: '⭐' },
    { id: 'migration', label: 'Migration', emoji: '🔄', disabled: true },
    { id: 'sound-test', label: 'Sound Test', emoji: '🔊' },
  ];

  return (
    <div style={{ marginBottom: '2rem', borderBottom: `2px solid ${styles.border}` }}>
      <div style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap' }}>
        {tabs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            disabled={tab.disabled}
            title={tab.disabled ? 'Migration is disabled. The screens are still in the project.' : undefined}
            onClick={() => {
              if (!tab.disabled) onTabChange(tab.id);
            }}
            style={{
              padding: '0.75rem 1.5rem',
              backgroundColor: activeTab === tab.id ? styles.buttonPrimary : 'transparent',
              color: tab.disabled ? styles.textSecondary : activeTab === tab.id ? 'white' : styles.text,
              border: 'none',
              borderBottom: activeTab === tab.id ? `3px solid ${styles.buttonPrimary}` : '3px solid transparent',
              cursor: tab.disabled ? 'not-allowed' : 'pointer',
              fontWeight: 'bold',
              fontSize: '1rem',
              opacity: tab.disabled ? 0.55 : 1,
            }}
          >
            {tab.emoji} {tab.label}
          </button>
        ))}
      </div>
    </div>
  );
}

