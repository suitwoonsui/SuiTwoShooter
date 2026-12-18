// ==========================================
// Configuration Management (TypeScript)
// ==========================================

import { envNetworked, getContractConfig, pick, pickNetworked } from './contract-config';

type SuiNetwork = 'testnet' | 'mainnet' | 'devnet';
type NodeEnv = 'development' | 'production' | 'test';

interface ServerConfig {
  port: number;
  nodeEnv: NodeEnv;
  corsOrigin: string;
  apiBaseUrl: string;  // Base URL for API endpoints (e.g., "https://suitwo.game" or "http://localhost:3000")
  appId: string;  // App identifier for platform (APP_ID / GAME_APP_ID env; must match AppCapability app_id)
}

interface SuiConfig {
  network: SuiNetwork;
  rpcUrl: string;
  gasBudget: number;
}

interface TokenConfig {
  mewsTokenTypeId: string;
  /** Coin type used only to look up a USD price for MEWS (testnet MEWS has no market; point at mainnet MEWS). Falls back to mewsTokenTypeId. */
  mewsPricingTokenTypeId: string;
  usdcTokenTypeId: string;
  minTokenBalance: number;
}

interface ContractsConfig {
  // Platform contract IDs are not in game config (strict split). Use platform API.
  platformPackageId?: string;
  /** @deprecated Use platform for score submission (Hydroscope). Game contract SessionRegistry not used when platform is configured. */
  sessionRegistry: string;  // Session registry object ID (from init function) — deprecated for score path
  /** Legacy: game package no longer has badge_system; badges are platform (Shipyard). Leave unset for new setups. */
  badgeRegistry: string;
  badgePublisher: string;
  /** Legacy: badge display was for game badge_system. Leave unset when using platform badges. */
  badgeDisplay: string;
  /** Admin capability (score_submission::create_admin_capability). Required for score submission. */
  adminCapability: string;
  tokenBurn: string;
  subscription: string;
  // Platform contracts: only premium store admin cap in game (game signs store admin tx). Rest via platform API.
  premiumStore?: string;      // Unset in game; platform owns. Use platform API.
  premiumStoreObject?: string;
  /** Premium store admin capability — game needs this to sign admin_add_items and related store admin tx. */
  premiumStoreAdminCapability?: string;
  /** Platform package premium_store AdminCapability (alternative). */
  platformPremiumStoreAdminCapability?: string;
  oldPremiumStorePackageId: string; // Old premium store package ID (for migration from old contract)
  oldPremiumStoreObjectId: string; // Old premium store object ID (for migration from old contract)
  /** Legacy: catalog is on platform (Terminal/Provisions). Game uses Corridor for catalog build; do not set PROVISIONS_* in game .env when using platform. */
  provisionsRegistry: string;
  provisionsAdminCap: string;
  /** Corridor capability (CorridorCap) object ID. From config file only (contracts.<network>.json). */
  corridorCapabilityObjectId?: string;
  /** CorridorAdminCap object ID. From config file only (contracts.<network>.json). Used for admin ops (catalog, create tournament, etc.). */
  appAdminCapId?: string;
  /** Legacy vault release cap when admin selects "old" contract. From config file only. */
  oldCorridorAdminCapObjectId?: string;
  /** Package containing provisions Move module (defaults to game package). Set when using platform package. */
  provisionsPackageId?: string;
  /** Legacy: game config is on platform app-config (Helm). Leave unset when using platform. */
  gameConfigRegistry: string;
  gameConfigAdminCap: string;
  /** Human-readable collection name for this app's platform badges (Shipyard). */
  badgeCollectionName?: string;
  gamePass?: string;          // Unset in game; platform owns. Use platform API.
  gamePassSystem?: string;   // Unset in game; platform owns. Use platform API.
  mewsTreasuryCap: string;   // MEWS TreasuryCap object ID (for minting tokens)
  mewsPackageId: string;     // MEWS package ID (for minting tokens)
  oldStatisticsRegistryId?: string; // Old statistics registry object ID (for migration from old contract)
}

interface SecurityConfig {
  apiKey: string;
  jwtSecret: string;
}

export interface Config {
  server: ServerConfig;
  sui: SuiConfig;
  token: TokenConfig;
  contracts: ContractsConfig;
  security: SecurityConfig;
}

/**
 * Validate required environment variables
 */
function validateConfig(): void {
  const isDevelopment = process.env.NODE_ENV !== 'production' && process.env.VERCEL !== '1';
  
  // In development, these are optional (warn only)
  // In production, they are required. MEWS and min balance can come from config file or are on-chain.
  const requiredInProduction: string[] = [];

  const recommended = [
    'GAME_WALLET_PRIVATE_KEY'
  ];
  
  // Determine network for validation (same logic as getConfig; default testnet when none set)
  let network: SuiNetwork = 'testnet';
  if (process.env.SUI_TESTNET_NETWORK) {
    network = 'testnet';
  } else if (process.env.SUI_MAINNET_NETWORK) {
    network = 'mainnet';
  } else if (process.env.SUI_NETWORK) {
    network = process.env.SUI_NETWORK as SuiNetwork;
  }
  
  // Game package ID is optional when using platform API for scores/tournaments; do not recommend so we don't warn when unset.

  const missingRequired = requiredInProduction.filter(key => !process.env[key]);
  const missingRecommended = recommended.filter(key => !process.env[key]);
  
  // In development, only warn about missing variables
  // In production, throw errors for required variables
  if (missingRequired.length > 0) {
    if (isDevelopment) {
      console.warn(`⚠️  Missing environment variables (optional in dev): ${missingRequired.join(', ')}`);
      console.warn('⚠️  Some features may not work correctly. Set these for full functionality.');
    } else {
      console.error(`❌ Missing required environment variables: ${missingRequired.join(', ')}`);
      throw new Error(`Missing required environment variables: ${missingRequired.join(', ')}`);
    }
  }
  
  if (missingRecommended.length > 0) {
    console.warn(`⚠️  Missing recommended environment variables: ${missingRecommended.join(', ')}`);
    console.warn('Some features may not work correctly.');
  }
}

/**
 * Get configuration object.
 * Memoized for process lifetime: env and contract JSON do not change without a restart,
 * and rebuilding + logging on every call was a hot-path cost (not a product behavior).
 */
let cachedConfig: Config | null = null;

export function getConfig(): Config {
  if (cachedConfig) return cachedConfig;
  cachedConfig = loadConfig();
  return cachedConfig;
}

function loadConfig(): Config {
  // Determine network: Support SUI_TESTNET_NETWORK, SUI_MAINNET_NETWORK, or SUI_NETWORK.
  // When none set, default to testnet so config/contracts.testnet.json is used (contract IDs live in config files).
  let network: SuiNetwork = 'testnet';
  if (process.env.SUI_TESTNET_NETWORK) {
    network = 'testnet';
  } else if (process.env.SUI_MAINNET_NETWORK) {
    network = 'mainnet';
  } else if (process.env.SUI_NETWORK) {
    network = process.env.SUI_NETWORK as SuiNetwork;
  }

  const cfg = getContractConfig(network);
  const mainnetRpcUrl = pick(cfg, 'SUI_MAINNET_RPC_URL') || process.env.SUI_MAINNET_RPC_URL || 'https://fullnode.mainnet.sui.io:443';
  const testnetRpcUrl = pick(cfg, 'SUI_TESTNET_RPC_URL') || process.env.SUI_TESTNET_RPC_URL || process.env.SUI_TESTET_RPC_URL || 'https://fullnode.testnet.sui.io:443';

  // Safety: ensure we are effectively on testnet when the available contract config only provides
  // testnet corridor IDs. The platform requires corridor identity; running with "mainnet" selected
  // while using testnet corridor IDs leads to confusing partial failures.
  const hasTestnetCorridorCap = Boolean(pick(cfg, 'CORRIDOR_CAPABILITY_OBJECT_ID_TESTNET'));
  const hasMainnetCorridorCap = Boolean(pick(cfg, 'CORRIDOR_CAPABILITY_OBJECT_ID_MAINNET'));
  const effectiveNetwork: SuiNetwork =
    network === 'mainnet' && hasTestnetCorridorCap && !hasMainnetCorridorCap ? 'testnet' : network;

  const rpcUrl = effectiveNetwork === 'mainnet' ? mainnetRpcUrl : effectiveNetwork === 'testnet' ? testnetRpcUrl : testnetRpcUrl;
  // Contract/token IDs: network-suffixed keys only (*_TESTNET / *_MAINNET). No bare-key fallback.
  const nCfg = (base: string, ...aliases: string[]) => pickNetworked(cfg, effectiveNetwork, base, ...aliases);
  const nEnv = (...bases: string[]) => envNetworked(effectiveNetwork, ...bases);

  return {
    server: {
      port: parseInt(process.env.PORT || '3000', 10),
      nodeEnv: (process.env.NODE_ENV || 'development') as NodeEnv,
      corsOrigin: process.env.CORS_ORIGIN || '*', // Default to * for development (allows localhost:8001)
      // App identifier for platform (inventory, game config, tournaments). Must match AppCapability app_id. Set APP_ID or GAME_APP_ID.
      appId: process.env.APP_ID || process.env.GAME_APP_ID || '',
      // Determine API base URL:
      // Priority: explicit env var > production domain (always use fixed production URL, not deployment-specific VERCEL_URL)
      apiBaseUrl: (() => {
        // Fixed production domain URL (doesn't change with deployments)
        const PRODUCTION_URL = 'https://sui-two-shooter-backend-sui-integra.vercel.app';
        
        // Check explicit environment variables first
        const explicitUrl = process.env.API_BASE_URL || process.env.NEXT_PUBLIC_API_BASE_URL;
        
        // If explicitly set to a non-localhost URL, use it
        if (explicitUrl && !explicitUrl.includes('localhost')) {
          console.log(`[CONFIG] Using explicit non-localhost URL: ${explicitUrl}`);
          return explicitUrl;
        }
        
        // If explicitly set to localhost, use it (for local development)
        if (explicitUrl && explicitUrl.includes('localhost')) {
          console.log(`[CONFIG] Using explicit localhost URL: ${explicitUrl}`);
          return explicitUrl;
        }
        
        // If on Vercel (VERCEL env var is set) or in production, use fixed production URL
        // NOTE: We use VERCEL env var to detect Vercel, but use the fixed production URL, not VERCEL_URL
        // This ensures we always use the production domain, not the deployment-specific URL
        if (process.env.VERCEL === '1' || process.env.NODE_ENV === 'production') {
          console.log(`[CONFIG] Vercel/Production detected, using fixed production URL: ${PRODUCTION_URL}`);
          return PRODUCTION_URL;
        }
        
        // Default to localhost for local development
        console.log(`[CONFIG] Defaulting to localhost: http://localhost:3000`);
        return 'http://localhost:3000';
      })()
    },
    sui: {
      network: effectiveNetwork,
      rpcUrl,
      gasBudget: parseInt(process.env.SUI_GAS_BUDGET || '10000000', 10)
    },
    token: {
      // MEWS/USDC: suffixed keys only (*_TESTNET / *_MAINNET).
      mewsTokenTypeId: nCfg('MEWS_TOKEN_TYPE_ID') || nEnv('MEWS_TOKEN_TYPE_ID'),
      mewsPricingTokenTypeId: nCfg('MEWS_PRICING_TOKEN_TYPE_ID') || nEnv('MEWS_PRICING_TOKEN_TYPE_ID'),
      usdcTokenTypeId: nCfg('USDC_TOKEN_TYPE_ID') || nEnv('USDC_TOKEN_TYPE_ID'),
      minTokenBalance: 0
    },
    contracts: {
      sessionRegistry: nEnv('SESSION_REGISTRY_OBJECT_ID'),
      // Platform-only (Shipyard). Game package has no badge_system; leave unset for new setups.
      badgeRegistry: nEnv('BADGE_REGISTRY_OBJECT_ID'),
      // NOTE: Badge Publisher is created automatically by init() via package::claim_and_keep
      badgePublisher: nEnv('BADGE_PUBLISHER_OBJECT_ID'),
      badgeDisplay: nEnv('BADGE_DISPLAY_OBJECT_ID'),
      adminCapability: nEnv('ADMIN_CAPABILITY_OBJECT_ID'),
      tokenBurn: process.env.TOKEN_BURN_CONTRACT || '',
      subscription: process.env.SUBSCRIPTION_CONTRACT || '',
      platformPackageId: nCfg('PLATFORM_PACKAGE_ID'),
      premiumStore: '',
      premiumStoreObject: '',
      // Terminal admin cap (Aqueduct: TERMINAL_STORE_ADMIN_CAPABILITY_*); contract JSON only.
      premiumStoreAdminCapability: nCfg(
        'TERMINAL_STORE_ADMIN_CAPABILITY_OBJECT_ID',
        'PREMIUM_STORE_ADMIN_CAPABILITY_OBJECT_ID'
      ),
      platformPremiumStoreAdminCapability: nCfg(
        'TERMINAL_STORE_ADMIN_CAPABILITY_OBJECT_ID',
        'PLATFORM_PREMIUM_STORE_ADMIN_CAPABILITY_OBJECT_ID'
      ),
      oldPremiumStorePackageId: nEnv(
        'OLD_PREMIUM_STORE_CONTRACT',
        'OLD_PREMIUM_STORE_PACKAGE_ID'
      ),
      oldPremiumStoreObjectId: nEnv('OLD_PREMIUM_STORE_OBJECT_ID'),
      // Game pass: not loaded in game (strict split). Use platform API.
      gamePass: '',
      gamePassSystem: '',
      corridorCapabilityObjectId: nCfg('CORRIDOR_CAPABILITY_OBJECT_ID'),
      mewsTreasuryCap: nCfg('MEWS_TREASURY_CAP_OBJECT_ID'),
      mewsPackageId: nCfg('MEWS_PACKAGE_ID'),
      oldStatisticsRegistryId: nEnv('OLD_STATISTICS_REGISTRY_OBJECT_ID'),
      provisionsRegistry: nCfg('PROVISIONS_REGISTRY_ID'),
      provisionsAdminCap: nCfg('PROVISIONS_ADMIN_CAP_ID'),
      appAdminCapId: nCfg('CORRIDOR_ADMIN_CAP_OBJECT_ID'),
      oldCorridorAdminCapObjectId: nCfg('OLD_CORRIDOR_ADMIN_CAP_OBJECT_ID'),
      provisionsPackageId: nCfg('PROVISIONS_PACKAGE_ID'),
      gameConfigRegistry: nEnv('GAME_CONFIG_REGISTRY_ID'),
      gameConfigAdminCap: nEnv('GAME_CONFIG_ADMIN_CAP_ID'),
      badgeCollectionName: pick(cfg, 'BADGE_COLLECTION_NAME') || 'SuiTwo Shooter Game Player Badges',
    },
    security: {
      // Backward compatible: some env files use ADMIN_API_KEY for admin endpoints
      apiKey: process.env.AQUEDUCT_API_KEY || process.env.API_KEY || process.env.ADMIN_API_KEY || '',
      jwtSecret: process.env.JWT_SECRET || ''
    }
  };
}

// Validate on import
validateConfig();

export default getConfig;

