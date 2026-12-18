// ==========================================
// Admin Page - Badges Tab Component
// ==========================================

'use client';

import { useState } from 'react';
import { AdminStyles } from '../types';
import { getApiUrl } from '../utils/get-api-url';
import { useWalletDiscovery } from '../hooks/useWalletDiscovery';
import { WalletDiscoveryUI } from '../components/WalletDiscoveryUI';
import { CopyableAddress } from '../components/CopyableAddress';

interface BadgesTabProps {
  isAdminWalletConnected: boolean;
  connectedAddress: string | null;
  adminAddress: string | null;
  styles: AdminStyles;
}

const tierNames = [
  'Starter (0)',
  'Common (1)',
  'Uncommon (2)',
  'Rare (3)',
  'Epic (4)',
  'Legendary (5)',
];

function formatMs(ms: number | null): string {
  if (ms == null || !Number.isFinite(ms) || ms <= 0) return '—';
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString();
}

export function BadgesTab({ isAdminWalletConnected, connectedAddress, adminAddress, styles }: BadgesTabProps) {
  const [badgeAction, setBadgeAction] = useState<'mint' | 'burn' | 'cleanup' | 'update-image'>('mint');
  const [badgePlayerAddress, setBadgePlayerAddress] = useState('');
  const [tier, setTier] = useState<number>(0);
  const [badgeId, setBadgeId] = useState('');
  const [badgesLoading, setBadgesLoading] = useState(false);
  const [badgesResult, setBadgesResult] = useState<{ success: boolean; message?: string; error?: string; digest?: string } | null>(null);
  const [lookupAddress, setLookupAddress] = useState('');
  const [lookupLoading, setLookupLoading] = useState(false);
  const [lookupResult, setLookupResult] = useState<{ badgeId?: string; error?: string } | null>(null);
  const [updateImageAddress, setUpdateImageAddress] = useState('');
  const [updateImageLoading, setUpdateImageLoading] = useState(false);
  const [updateImageResult, setUpdateImageResult] = useState<{
    success: boolean;
    message?: string;
    error?: string;
    requiresPlayerSignature?: boolean;
  } | null>(null);
  const [statusAddress, setStatusAddress] = useState('');
  const [statusLoading, setStatusLoading] = useState(false);
  const [playerRecord, setPlayerRecord] = useState<{
    address: string;
    badgeId: string | null;
    badgeName: string | null;
    badgeTier: number | null;
    mintedAtMs: number | null;
    gamesPlayed: number | null;
    storeDiscount: number | null;
    gameplayDiscount: number | null;
    insigniaTier: number | null;
    insigniaUpdatedAtMs: number | null;
    insigniaVersion: number | null;
    signalNftObjectId: string | null;
    badgeError?: string;
    insigniaError?: string;
  } | null>(null);

  const loadPlayerRecord = async (address: string) => {
    const addr = address.trim();
    if (!addr.startsWith('0x') || addr.length !== 66) {
      setPlayerRecord({
        address: addr,
        badgeId: null,
        badgeName: null,
        badgeTier: null,
        mintedAtMs: null,
        gamesPlayed: null,
        storeDiscount: null,
        gameplayDiscount: null,
        insigniaTier: null,
        insigniaUpdatedAtMs: null,
        insigniaVersion: null,
        signalNftObjectId: null,
        badgeError: 'Enter a Sui address (0x and 64 hex characters).',
      });
      return;
    }
    setStatusLoading(true);
    setStatusAddress(addr);
    try {
      const badgeResponse = await fetch(getApiUrl(`api/badges/${addr}`));
      const badgeData = await badgeResponse.json();
      const hasBadge = badgeResponse.ok && badgeData.success && badgeData.hasBadge && badgeData.badge;
      const insigniaHeaders: Record<string, string> = {};
      if (connectedAddress) insigniaHeaders['X-Admin-Wallet'] = connectedAddress;
      const insigniaResponse = await fetch(getApiUrl(`api/admin/insignia/${addr}`), { headers: insigniaHeaders });
      const insigniaData = await insigniaResponse.json();
      const insigniaOk = insigniaResponse.ok && insigniaData.success === true;
      const hasInsignia = insigniaOk && insigniaData.decoded?.hasStatus === true;
      const minted = hasBadge && Number.isFinite(badgeData.badge.mintDate) && badgeData.badge.mintDate > 0
        ? badgeData.badge.mintDate
        : null;
      const updated = hasInsignia && Number.isFinite(insigniaData.decoded?.updatedAtMs) && insigniaData.decoded.updatedAtMs > 0
        ? insigniaData.decoded.updatedAtMs
        : null;
      setPlayerRecord({
        address: addr,
        badgeId: hasBadge ? String(badgeData.badge.badgeId || '') : null,
        badgeName: hasBadge && typeof badgeData.badge.name === 'string' && badgeData.badge.name.trim()
          ? badgeData.badge.name
          : null,
        badgeTier: hasBadge && Number.isFinite(badgeData.badge.tier) ? badgeData.badge.tier : null,
        mintedAtMs: minted,
        gamesPlayed: hasBadge && Number.isFinite(badgeData.badge.gamesPlayed) ? badgeData.badge.gamesPlayed : null,
        storeDiscount: hasBadge && Number.isFinite(badgeData.badge.discounts?.store) ? badgeData.badge.discounts.store : null,
        gameplayDiscount: hasBadge && Number.isFinite(badgeData.badge.discounts?.gameplay) ? badgeData.badge.discounts.gameplay : null,
        insigniaTier: hasInsignia && typeof insigniaData.decoded?.tier === 'number' ? insigniaData.decoded.tier : null,
        insigniaUpdatedAtMs: updated,
        insigniaVersion: hasInsignia && typeof insigniaData.decoded?.version === 'number' ? insigniaData.decoded.version : null,
        signalNftObjectId: hasInsignia && typeof insigniaData.decoded?.signalNftObjectId === 'string'
          ? insigniaData.decoded.signalNftObjectId
          : null,
        badgeError: hasBadge ? undefined : (badgeData.error || 'No badge on this wallet.'),
        insigniaError: insigniaOk ? undefined : (insigniaData.error || 'Insignia status was not loaded.'),
      });
    } catch (error) {
      setPlayerRecord({
        address: addr,
        badgeId: null,
        badgeName: null,
        badgeTier: null,
        mintedAtMs: null,
        gamesPlayed: null,
        storeDiscount: null,
        gameplayDiscount: null,
        insigniaTier: null,
        insigniaUpdatedAtMs: null,
        insigniaVersion: null,
        signalNftObjectId: null,
        badgeError: error instanceof Error ? error.message : 'Network error',
      });
    } finally {
      setStatusLoading(false);
    }
  };
  
  // Check if wallet has badges
  const checkWalletExists = async (address: string): Promise<boolean> => {
    try {
      const response = await fetch(getApiUrl(`api/badges/${address}`));
      const data = await response.json();
      if (response.ok && data.success && data.hasBadge) return true;
      const headers: Record<string, string> = {};
      if (connectedAddress) headers['X-Admin-Wallet'] = connectedAddress;
      const insigniaResponse = await fetch(getApiUrl(`api/admin/insignia/${address}`), { headers });
      const insigniaData = await insigniaResponse.json();
      const tier = insigniaData?.decoded?.tier;
      const signal = insigniaData?.decoded?.signalNftObjectId;
      return insigniaResponse.ok && insigniaData.success === true && (typeof tier === 'number' || typeof signal === 'string');
    } catch {
      return false;
    }
  };

  // Wallet discovery hook
  const walletDiscovery = useWalletDiscovery({
    isAdminWalletConnected,
    connectedAddress,
    adminAddress,
    discoveryType: 'badges',
    discoveryLabel: 'badges or Insignia',
    checkWalletExists,
  });

  const handleBadgeLookup = async () => {
    setLookupLoading(true);
    setLookupResult(null);

    try {
      if (!lookupAddress || !lookupAddress.startsWith('0x') || lookupAddress.length !== 66) {
        setLookupResult({
          error: 'Invalid address format. Must be a valid Sui address (0x followed by 64 hex characters)',
        });
        setLookupLoading(false);
        return;
      }

      const response = await fetch(getApiUrl(`api/badges/${lookupAddress}`));
      const data = await response.json();

      if (response.ok && data.success && data.hasBadge && data.badge) {
        setLookupResult({
          badgeId: data.badge.badgeId,
        });
        
        // Auto-fill the badge ID if in burn mode
        if (badgeAction === 'burn') {
          setBadgeId(data.badge.badgeId);
        }
        void loadPlayerRecord(lookupAddress);
      } else {
        const errorMsg = data.error || (data.hasBadge === false ? 'Player does not have a badge' : 'Failed to lookup badge');
        setLookupResult({
          error: errorMsg,
        });
      }
    } catch (error) {
      setLookupResult({
        error: error instanceof Error ? error.message : 'Network error',
      });
    } finally {
      setLookupLoading(false);
    }
  };

  const handleUpdateImageUrl = async () => {
    if (!isAdminWalletConnected || connectedAddress !== adminAddress) {
      setUpdateImageResult({
        success: false,
        error: 'Admin wallet must be connected.',
      });
      return;
    }
    if (!updateImageAddress || !updateImageAddress.startsWith('0x') || updateImageAddress.length !== 66) {
      setUpdateImageResult({
        success: false,
        error: 'Invalid player address format',
      });
      return;
    }

    setUpdateImageLoading(true);
    setUpdateImageResult(null);

    try {
      const response = await fetch(getApiUrl('api/admin/badges/update-image-url'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          playerAddress: updateImageAddress,
          adminWalletAddress: connectedAddress,
        }),
      });

      const data = await response.json();

      if (response.ok && data.success) {
        setUpdateImageResult({
          success: true,
          message: data.message || 'Badge image URL updated successfully',
          requiresPlayerSignature: Boolean(data.requiresPlayerSignature),
        });
        if (!data.requiresPlayerSignature) {
          setUpdateImageAddress('');
        }
      } else {
        setUpdateImageResult({
          success: false,
          error: data.error || 'Failed to update badge image URL',
        });
      }
    } catch (error) {
      setUpdateImageResult({
        success: false,
        error: error instanceof Error ? error.message : 'Network error',
      });
    } finally {
      setUpdateImageLoading(false);
    }
  };

  const handleBadgesSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (badgeAction === 'update-image') {
      return;
    }
    setBadgesLoading(true);
    setBadgesResult(null);

    try {
      if (!isAdminWalletConnected || connectedAddress !== adminAddress) {
        setBadgesResult({
          success: false,
          error: 'Admin wallet not connected. Please connect the admin wallet.',
        });
        setBadgesLoading(false);
        return;
      }

      const response = await fetch(getApiUrl('api/admin/badges'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          action: badgeAction,
          ...(badgeAction === 'mint' || badgeAction === 'cleanup' ? { playerAddress: badgePlayerAddress } : {}),
          ...(badgeAction === 'mint' ? { tier } : {}),
          ...(badgeAction === 'burn' ? { badgeId } : {}),
          adminWalletAddress: connectedAddress,
        }),
      });

      const data = await response.json();

      if (response.ok && data.success) {
        setBadgesResult({
          success: true,
          message: data.message,
          digest: data.digest,
        });
        if (badgeAction === 'mint' || badgeAction === 'cleanup') {
          setBadgePlayerAddress('');
          if (badgeAction === 'mint') {
            setTier(0);
            if (badgePlayerAddress.trim()) void loadPlayerRecord(badgePlayerAddress);
          }
        } else {
          setBadgeId('');
        }
      } else {
        setBadgesResult({
          success: false,
          error: data.error || 'Operation failed',
        });
      }
    } catch (error) {
      setBadgesResult({
        success: false,
        error: error instanceof Error ? error.message : 'Network error',
      });
    } finally {
      setBadgesLoading(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '2rem' }}>
      {/* Wallet Discovery Section */}
      <WalletDiscoveryUI
        styles={styles}
        title="🔍 Discover Wallets with Badges or Insignia"
        discoverButtonText="🔍 Discover Badges and Insignia"
        searchAddress={walletDiscovery.searchAddress}
        setSearchAddress={walletDiscovery.setSearchAddress}
        onSearch={walletDiscovery.handleSearchWallet}
        onDiscover={walletDiscovery.handleDiscoverWallets}
        searchingWallet={walletDiscovery.searchingWallet}
        discoveringWallets={walletDiscovery.discoveringWallets}
        discoveredWalletsCount={walletDiscovery.discoveredWallets.length}
      />
      
      {/* Display discovered wallets with click-to-copy functionality */}
      {walletDiscovery.discoveredWallets.length > 0 && (
        <div style={{ marginTop: '1rem', padding: '1rem', backgroundColor: styles.bgSecondary, borderRadius: '4px', border: `1px solid ${styles.border}` }}>
          <p style={{ marginBottom: '0.5rem', color: styles.textSecondary }}>
            Found {walletDiscovery.discoveredWallets.length} wallet(s) with a badge or Insignia status:
          </p>
          <div
            style={{
              maxHeight: '300px',
              overflowY: 'auto',
              padding: '1rem',
              backgroundColor: styles.bgTertiary,
              borderRadius: '4px',
              border: `1px solid ${styles.border}`,
            }}
          >
            {walletDiscovery.filteredWallets.map((address, index) => (
              <div
                key={index}
                style={{
                  padding: '0.5rem',
                  marginBottom: '0.25rem',
                  backgroundColor: styles.bgSecondary,
                  borderRadius: '4px',
                  fontSize: '0.9rem',
                  color: styles.text,
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '0.5rem',
                }}
                onClick={() => {
                  navigator.clipboard.writeText(address);
                  setBadgePlayerAddress(address);
                  setStatusAddress(address);
                  void loadPlayerRecord(address);
                }}
                title="Click row to copy and fill player address; use Copy button to only copy"
              >
                <CopyableAddress value={address} styles={styles} compact />
              </div>
            ))}
          </div>
        </div>
      )}

      <div style={{ padding: '1rem', backgroundColor: styles.bgSecondary, borderRadius: '4px', border: `1px solid ${styles.border}` }}>
        <h3 style={{ marginTop: 0, marginBottom: '0.5rem', color: styles.text }}>Player badge and Insignia</h3>
        <p style={{ marginTop: 0, color: styles.textSecondary }}>
          The badge is the soulbound NFT this wallet owns. Insignia is a separate status. Linked badge is the NFT id stored on that status, when one was written.
        </p>
        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
          <input
            type="text"
            value={statusAddress}
            onChange={(e) => setStatusAddress(e.target.value)}
            placeholder="0x..."
            style={{
              flex: 1,
              minWidth: '280px',
              padding: '0.75rem',
              fontSize: '1rem',
              border: `1px solid ${styles.border}`,
              borderRadius: '4px',
              backgroundColor: styles.inputBg,
              color: styles.text,
              fontFamily: 'monospace',
            }}
          />
          <button
            type="button"
            onClick={() => void loadPlayerRecord(statusAddress)}
            disabled={statusLoading || !statusAddress.trim()}
            style={{
              padding: '0.75rem 1rem',
              backgroundColor: statusLoading || !statusAddress.trim() ? styles.buttonDisabled : styles.buttonPrimary,
              color: 'white',
              border: 'none',
              borderRadius: '4px',
              cursor: statusLoading || !statusAddress.trim() ? 'not-allowed' : 'pointer',
              fontWeight: 'bold',
            }}
          >
            {statusLoading ? 'Loading…' : 'Load'}
          </button>
        </div>
        {playerRecord && (
          <div style={{ marginTop: '1rem', display: 'grid', gap: '0.35rem', color: styles.text }}>
            <div><strong>Wallet:</strong> <CopyableAddress value={playerRecord.address} styles={styles} compact /></div>
            <div><strong>Badge:</strong> {playerRecord.badgeId ? <code style={{ wordBreak: 'break-all' }}>{playerRecord.badgeId}</code> : (playerRecord.badgeError || 'None')}</div>
            <div><strong>Badge name:</strong> {playerRecord.badgeName || '—'}</div>
            <div><strong>Badge tier:</strong> {playerRecord.badgeTier === null ? '—' : (tierNames[playerRecord.badgeTier] ?? String(playerRecord.badgeTier))}</div>
            <div><strong>Minted:</strong> {formatMs(playerRecord.mintedAtMs)}</div>
            <div><strong>Games played:</strong> {playerRecord.gamesPlayed === null ? '—' : playerRecord.gamesPlayed}</div>
            <div><strong>Store discount:</strong> {playerRecord.storeDiscount === null ? '—' : `${playerRecord.storeDiscount}%`}</div>
            <div><strong>Gameplay discount:</strong> {playerRecord.gameplayDiscount === null ? '—' : `${playerRecord.gameplayDiscount}%`}</div>
            <div><strong>Insignia tier:</strong> {playerRecord.insigniaTier === null ? 'No status' : (tierNames[playerRecord.insigniaTier] ?? String(playerRecord.insigniaTier))}</div>
            <div><strong>Insignia updated:</strong> {formatMs(playerRecord.insigniaUpdatedAtMs)}</div>
            <div><strong>Insignia version:</strong> {playerRecord.insigniaVersion === null ? '—' : playerRecord.insigniaVersion}</div>
            <div>
              <strong>Linked badge:</strong>{' '}
              {playerRecord.signalNftObjectId ? <code style={{ wordBreak: 'break-all' }}>{playerRecord.signalNftObjectId}</code> : '—'}
            </div>
            {playerRecord.insigniaError && (
              <div style={{ color: styles.textError }}>{playerRecord.insigniaError}</div>
            )}
            {playerRecord.badgeId && playerRecord.insigniaTier !== null && !playerRecord.signalNftObjectId && (
              <div style={{ color: styles.textSecondary }}>This wallet owns a badge. The Insignia status does not point at it.</div>
            )}
            {playerRecord.badgeId && playerRecord.signalNftObjectId && playerRecord.badgeId.toLowerCase() !== playerRecord.signalNftObjectId.toLowerCase() && (
              <div style={{ color: styles.textSecondary }}>The status points at a different badge than the one this wallet owns.</div>
            )}
          </div>
        )}
      </div>

      <form onSubmit={handleBadgesSubmit} style={{ display: isAdminWalletConnected ? 'flex' : 'none', flexDirection: 'column', gap: '1.5rem' }}>
        {/* Action Selector */}
      <div>
        <label style={{ display: 'block', marginBottom: '0.5rem', fontWeight: 'bold', color: styles.text }}>
          Action:
        </label>
        <div style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap' }}>
          <label style={{ display: 'flex', alignItems: 'center', cursor: 'pointer', color: styles.text }}>
            <input
              type="radio"
              value="mint"
              checked={badgeAction === 'mint'}
              onChange={(e) => setBadgeAction(e.target.value as 'mint' | 'burn' | 'cleanup' | 'update-image')}
              style={{ marginRight: '0.5rem' }}
            />
            Mint Badge
          </label>
          <label style={{ display: 'flex', alignItems: 'center', cursor: 'pointer', color: styles.text }}>
            <input
              type="radio"
              value="burn"
              checked={badgeAction === 'burn'}
              onChange={(e) => setBadgeAction(e.target.value as 'mint' | 'burn' | 'cleanup' | 'update-image')}
              style={{ marginRight: '0.5rem' }}
            />
            Burn Badge
          </label>
          <label style={{ display: 'flex', alignItems: 'center', cursor: 'pointer', color: styles.text }}>
            <input
              type="radio"
              value="cleanup"
              checked={badgeAction === 'cleanup'}
              onChange={(e) => setBadgeAction(e.target.value as 'mint' | 'burn' | 'cleanup' | 'update-image')}
              style={{ marginRight: '0.5rem' }}
            />
            Cleanup Orphaned Entry
          </label>
          <label style={{ display: 'flex', alignItems: 'center', cursor: 'pointer', color: styles.text }}>
            <input
              type="radio"
              value="update-image"
              checked={badgeAction === 'update-image'}
              onChange={(e) => setBadgeAction(e.target.value as 'mint' | 'burn' | 'cleanup' | 'update-image')}
              style={{ marginRight: '0.5rem' }}
            />
            Update Image URL
          </label>
        </div>
      </div>

      {badgeAction === 'update-image' ? (
        <div style={{ padding: '1.5rem', background: styles.bgInfo, borderRadius: '8px', border: `1px solid ${styles.border}` }}>
          <h3 style={{ marginTop: 0, marginBottom: '1rem', color: styles.text }}>🖼️ Update Badge Image URL</h3>
          <p style={{ marginBottom: '1rem', color: styles.textSecondary, fontSize: '0.9rem' }}>
            Update a badge's image URL to point to the correct static file. This is useful for fixing badges that were minted with localhost URLs.
          </p>
          
          <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            <div>
              <label style={{ display: 'block', marginBottom: '0.5rem', fontWeight: 'bold', color: styles.text }}>
                Player Address:
              </label>
              <input
                type="text"
                value={updateImageAddress}
                onChange={(e) => setUpdateImageAddress(e.target.value)}
                placeholder="0x..."
                style={{
                  width: '100%',
                  padding: '0.75rem',
                  fontSize: '1rem',
                  border: `1px solid ${styles.border}`,
                  borderRadius: '4px',
                  backgroundColor: styles.inputBg,
                  color: styles.text,
                }}
              />
            </div>
            
            <button
              type="button"
              onClick={handleUpdateImageUrl}
              disabled={updateImageLoading || !updateImageAddress}
              style={{
                padding: '0.75rem 1.5rem',
                fontSize: '1rem',
                backgroundColor: updateImageLoading || !updateImageAddress ? styles.buttonDisabled : '#4CAF50',
                color: 'white',
                border: 'none',
                borderRadius: '4px',
                cursor: updateImageLoading || !updateImageAddress ? 'not-allowed' : 'pointer',
                fontWeight: 'bold',
              }}
            >
              {updateImageLoading ? 'Updating...' : 'Update Image URL'}
            </button>
          </div>

          {updateImageResult && (
            <div
              style={{
                marginTop: '1rem',
                padding: '1rem',
                borderRadius: '4px',
                backgroundColor: updateImageResult.success ? styles.bgSuccess : styles.bgError,
                color: updateImageResult.success ? styles.text : styles.textError,
                border: `1px solid ${updateImageResult.success ? styles.borderSuccess : styles.borderError}`,
              }}
            >
              {updateImageResult.success ? (
                <div>
                  <strong>✅ Success!</strong>
                  <p>{updateImageResult.message}</p>
                  {updateImageResult.requiresPlayerSignature && (
                    <p style={{ marginTop: '0.75rem', fontSize: '0.9rem' }}>
                      The player must sign the returned transaction in the game client (wallet connected as that
                      address), or submit the serialized bytes via your usual Channel / execute path. The admin wallet
                      cannot complete this step because the NFT owner is the player.
                    </p>
                  )}
                </div>
              ) : (
                <div>
                  <strong>❌ Error:</strong>
                  <p>{updateImageResult.error}</p>
                </div>
              )}
            </div>
          )}
        </div>
      ) : badgeAction === 'cleanup' ? (
        <div>
          <label style={{ display: 'block', marginBottom: '0.5rem', fontWeight: 'bold', color: styles.text }}>
            Player Address:
          </label>
          <input
            type="text"
            value={badgePlayerAddress}
            onChange={(e) => setBadgePlayerAddress(e.target.value)}
            placeholder="0x..."
            required
            style={{
              width: '100%',
              padding: '0.75rem',
              fontSize: '1rem',
              border: `1px solid ${styles.border}`,
              borderRadius: '4px',
              backgroundColor: styles.inputBg,
              color: styles.text,
            }}
          />
          <p style={{ marginTop: '0.5rem', fontSize: '0.9rem', color: styles.textSecondary }}>
            Removes orphaned registry entry if badge object doesn't exist. Useful for cleaning up after badge deletion.
          </p>
        </div>
      ) : badgeAction === 'mint' ? (
        <>
          <div>
            <label style={{ display: 'block', marginBottom: '0.5rem', fontWeight: 'bold', color: styles.text }}>
              Player address (metadata only):
            </label>
            <p style={{ marginBottom: '0.5rem', fontSize: '0.85rem', color: styles.textSecondary }}>
              Soulbound badge is minted to your <strong>game admin wallet</strong>. This field is optional context for
              metadata (<code>grant_target_player</code>) when different from admin; it does not receive the NFT.
            </p>
            <input
              type="text"
              value={badgePlayerAddress}
              onChange={(e) => setBadgePlayerAddress(e.target.value)}
              placeholder="0x..."
              required
              style={{
                width: '100%',
                padding: '0.75rem',
                fontSize: '1rem',
                border: `1px solid ${styles.border}`,
                borderRadius: '4px',
                backgroundColor: styles.inputBg,
                color: styles.text,
              }}
            />
          </div>

          <div>
            <label style={{ display: 'block', marginBottom: '0.5rem', fontWeight: 'bold', color: styles.text }}>
              Badge Tier:
            </label>
            <select
              value={tier}
              onChange={(e) => setTier(parseInt(e.target.value))}
              style={{
                width: '100%',
                padding: '0.75rem',
                fontSize: '1rem',
                border: `1px solid ${styles.border}`,
                borderRadius: '4px',
                backgroundColor: styles.inputBg,
                color: styles.text,
              }}
            >
              {tierNames.map((name, index) => (
                <option key={index} value={index}>
                  {name}
                </option>
              ))}
            </select>
          </div>
        </>
      ) : (
        <div>
          <div style={{ marginBottom: '1rem', padding: '1rem', backgroundColor: styles.bgInfo, borderRadius: '4px', border: `1px solid ${styles.border}` }}>
            <strong style={{ color: styles.text }}>🔍 Lookup Badge ID by Player Address:</strong>
            <div style={{ display: 'flex', gap: '0.5rem', marginTop: '0.5rem' }}>
              <input
                type="text"
                value={lookupAddress}
                onChange={(e) => setLookupAddress(e.target.value)}
                placeholder="Enter player address (0x...)"
                style={{
                  flex: 1,
                  padding: '0.5rem',
                  fontSize: '0.9rem',
                  border: `1px solid ${styles.border}`,
                  borderRadius: '4px',
                  backgroundColor: styles.inputBg,
                  color: styles.text,
                }}
              />
              <button
                type="button"
                onClick={handleBadgeLookup}
                disabled={lookupLoading || !lookupAddress}
                style={{
                  padding: '0.5rem 1rem',
                  backgroundColor: lookupLoading || !lookupAddress ? styles.buttonDisabled : '#4CAF50',
                  color: 'white',
                  border: 'none',
                  borderRadius: '4px',
                  cursor: lookupLoading || !lookupAddress ? 'not-allowed' : 'pointer',
                  fontSize: '0.9rem',
                }}
              >
                {lookupLoading ? 'Looking up...' : 'Lookup'}
              </button>
            </div>
            {lookupResult && (
              <div style={{ marginTop: '0.5rem', padding: '0.5rem', backgroundColor: lookupResult.badgeId ? styles.bgSuccess : styles.bgError, borderRadius: '4px', fontSize: '0.9rem', border: `1px solid ${lookupResult.badgeId ? styles.borderSuccess : styles.borderError}` }}>
                {lookupResult.badgeId ? (
                  <div style={{ color: styles.text }}>
                    <strong>✅ Badge ID:</strong> <code style={{ backgroundColor: styles.bgTertiary, padding: '0.2rem 0.4rem', borderRadius: '3px' }}>{lookupResult.badgeId}</code>
                  </div>
                ) : (
                  <div style={{ color: styles.textError }}>
                    <strong>❌ Error:</strong> {lookupResult.error}
                  </div>
                )}
              </div>
            )}
          </div>

          <label style={{ display: 'block', marginBottom: '0.5rem', fontWeight: 'bold', color: styles.text }}>
            Badge ID:
          </label>
          <input
            type="text"
            value={badgeId}
            onChange={(e) => setBadgeId(e.target.value)}
            placeholder="0x... (or use lookup above)"
            required
            style={{
              width: '100%',
              padding: '0.75rem',
              fontSize: '1rem',
              border: `1px solid ${styles.border}`,
              borderRadius: '4px',
              backgroundColor: styles.inputBg,
              color: styles.text,
            }}
          />
          <p style={{ marginTop: '0.5rem', fontSize: '0.9rem', color: styles.textSecondary }}>
            ⚠️ Note: Badge must be in admin wallet to burn (badges are soulbound and cannot be transferred). Use the lookup above to find the badge ID for a player address.
          </p>
        </div>
      )}

      {badgesResult && (
        <div
          style={{
            padding: '1rem',
            borderRadius: '4px',
            backgroundColor: badgesResult.success ? styles.bgSuccess : styles.bgError,
            border: `1px solid ${badgesResult.success ? styles.borderSuccess : styles.borderError}`,
            color: badgesResult.success ? styles.text : styles.textError,
          }}
        >
          {badgesResult.success ? (
            <div>
              <strong>✅ Success!</strong>
              <p>{badgesResult.message}</p>
              {badgesResult.digest && (
                <p style={{ fontSize: '0.9rem', marginTop: '0.5rem' }}>
                  Transaction: <code style={{ backgroundColor: styles.bgTertiary, padding: '0.2rem 0.4rem', borderRadius: '3px' }}>{badgesResult.digest}</code>
                </p>
              )}
            </div>
          ) : (
            <div>
              <strong>❌ Error:</strong>
              <p>{badgesResult.error}</p>
            </div>
          )}
        </div>
      )}

      <button
        type="submit"
        disabled={badgesLoading || !isAdminWalletConnected || (badgeAction === 'mint' || badgeAction === 'cleanup' ? !badgePlayerAddress : badgeAction === 'burn' ? !badgeId : false)}
        style={{
          padding: '1rem',
          fontSize: '1.1rem',
          backgroundColor: badgesLoading || !isAdminWalletConnected ? styles.buttonDisabled : (badgeAction === 'mint' ? '#2196F3' : badgeAction === 'burn' ? '#f44336' : '#FF9800'),
          color: 'white',
          border: 'none',
          borderRadius: '4px',
          cursor: badgesLoading || !isAdminWalletConnected ? 'not-allowed' : 'pointer',
          fontWeight: 'bold',
          display: badgeAction === 'update-image' ? 'none' : 'block',
        }}
      >
        {badgesLoading 
          ? (badgeAction === 'mint' ? 'Minting Badge...' : badgeAction === 'burn' ? 'Burning Badge...' : 'Cleaning up...')
          : (badgeAction === 'mint' ? 'Mint Badge' : badgeAction === 'burn' ? 'Burn Badge' : 'Cleanup Orphaned Entry')}
      </button>
    </form>
    </div>
  );
}

