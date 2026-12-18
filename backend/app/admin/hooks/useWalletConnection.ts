'use client';

import { useState, useEffect, useCallback } from 'react';
import {
  ensureWalletApi,
  getWalletApi,
  isUserWalletRejection,
} from '@aqueduct/wallet-connect';
import { getApiUrl } from '../utils/get-api-url';

/** Existing shooter admin session key. Distinct from the player key `shootergame-wallet`. */
const ADMIN_STORAGE_KEY = 'game-admin-wallet';

const walletOptions = {
  connectConfigUrl: () => getApiUrl('api/config'),
  storageKey: ADMIN_STORAGE_KEY,
  fallbackNetwork: 'testnet' as const,
  fallbackWalletModuleUrl: 'http://localhost:3000/wallet-api.umd.cjs',
  fallbackStorageKey: ADMIN_STORAGE_KEY,
};

export function useWalletConnection() {
  const [adminAddress, setAdminAddress] = useState<string | null>(null);
  const [connectedAddress, setConnectedAddress] = useState<string | null>(null);
  const [walletError, setWalletError] = useState<string | null>(null);
  const [availableWallets, setAvailableWallets] = useState<
    Array<{ name: string; icon?: string; installed?: boolean }>
  >([]);

  useEffect(() => {
    fetch(getApiUrl('api/admin/verify-wallet'))
      .then((res) => res.json())
      .then((data) => {
        if (data.success && data.adminAddress) {
          setAdminAddress(data.adminAddress.toLowerCase());
        }
      })
      .catch((error) => {
        console.error('Error fetching admin address:', error);
      });
  }, []);

  const refreshWallets = useCallback(() => {
    const api = getWalletApi();
    if (api?.getWallets) {
      setAvailableWallets(api.getWallets());
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    ensureWalletApi(walletOptions)
      .then((api) => {
        if (cancelled) return;
        const address = api.getAddress();
        if (address && api.isConnected()) {
          setConnectedAddress(address.toLowerCase());
        }
        if (api.getWallets) {
          setAvailableWallets(api.getWallets());
        }
        api.on((event) => {
          if (event.type === 'connected' && event.address) {
            setConnectedAddress(event.address.toLowerCase());
            setWalletError(null);
          } else if (event.type === 'disconnected') {
            setConnectedAddress(null);
          }
          refreshWallets();
        });
      })
      .catch((error) => {
        if (!cancelled && !isUserWalletRejection(error)) {
          console.error('Error initializing wallet API:', error);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [refreshWallets]);

  const connectWallet = async (walletName?: string) => {
    try {
      setWalletError(null);
      await ensureWalletApi(walletOptions);
      const api = getWalletApi();
      if (!api) {
        setWalletError('Wallet API not available');
        return;
      }
      refreshWallets();
      const result = await api.connect(walletName);
      if (result?.success && result.address) {
        setConnectedAddress(result.address.toLowerCase());
        return;
      }
      if (result?.error && !isUserWalletRejection(result.error)) {
        setWalletError(result.error);
      }
    } catch (error) {
      if (isUserWalletRejection(error)) return;
      const message = error instanceof Error ? error.message : 'Failed to connect wallet';
      setWalletError(message);
    }
  };

  const disconnectWallet = async () => {
    try {
      const api = getWalletApi();
      if (api) {
        await api.disconnect();
      }
      setConnectedAddress(null);
      setWalletError(null);
    } catch (error) {
      if (!isUserWalletRejection(error)) {
        console.error('Error disconnecting wallet:', error);
      }
    }
  };

  const isAdminWalletConnected = connectedAddress !== null && connectedAddress === adminAddress;

  return {
    adminAddress,
    connectedAddress,
    walletError,
    isAdminWalletConnected,
    availableWallets,
    connectWallet,
    disconnectWallet,
  };
}
