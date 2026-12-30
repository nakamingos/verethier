import dotenv from 'dotenv';
import { AppLogger } from '@/utils/app-logger.util';

// Load environment variables once at startup
dotenv.config();

/**
 * BASE_URL as a bare origin (no trailing slash or path), so CORS matching and
 * the links built from it are exact. Invalid values are kept as given so
 * validate() can report them.
 */
export function normalizeBaseUrl(value: string | undefined): string | undefined {
  const raw = value?.trim();
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return raw;
    return url.origin;
  } catch {
    return raw;
  }
}

/**
 * Centralized environment configuration
 * Validates and caches environment variables to prevent repeated access
 */
export class EnvironmentConfig {
  public static readonly STAMPCHAIN_API_URL = process.env.STAMPCHAIN_API_URL || 'https://stampchain.io/api/v2';
  public static readonly COUNTERPARTY_API_URL = process.env.COUNTERPARTY_API_URL || 'https://api.counterparty.io:4000/v2';
  // Discord Configuration
  public static readonly DISCORD_BOT_TOKEN = process.env.DISCORD_BOT_TOKEN;
  public static readonly DISCORD_CLIENT_ID = process.env.DISCORD_CLIENT_ID;
  public static readonly DISCORD_ENABLED = Number(process.env.DISCORD) || 0;
  
  // Database Configuration
  public static readonly DATA_SUPABASE_URL = process.env.DATA_SUPABASE_URL;
  public static readonly DATA_SUPABASE_ANON_KEY = process.env.DATA_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_KEY;
  public static readonly DB_SUPABASE_URL = process.env.DB_SUPABASE_URL;
  public static readonly DB_SUPABASE_KEY = process.env.DB_SUPABASE_KEY || process.env.SUPABASE_KEY;
  public static readonly RPC_URL = process.env.RPC_URL;
  public static readonly SOLANA_ENABLED = process.env.SOLANA_ENABLED === '1';
  /** Tezos wallet proofs. Off until Tezos rules and holdings checks ship. */
  public static readonly TEZOS_ENABLED = process.env.TEZOS_ENABLED === '1';
  /** TzKT, the public Tezos indexer used for holdings. */
  public static readonly TZKT_API_URL = (process.env.TZKT_API_URL || 'https://api.tzkt.io/v1').replace(/\/+$/, '');
  public static readonly SOLANA_RPC_URL = process.env.SOLANA_RPC_URL;
  public static readonly SOLANA_DAS_URL = process.env.SOLANA_DAS_URL;
  public static readonly BASE_RPC_URL = process.env.BASE_RPC_URL;
  public static readonly ROBINHOOD_RPC_URL = process.env.ROBINHOOD_RPC_URL;
  public static readonly FLOORED_API_KEY = process.env.FLOORED_API_KEY?.trim();
  public static readonly OPENSEA_API_KEY = process.env.OPENSEA_API_KEY;
  public static readonly ALCHEMY_API_KEY = process.env.ALCHEMY_API_KEY;
  public static readonly XVERSE_API_KEY = process.env.XVERSE_API_KEY;
  public static readonly ORDISCAN_API_KEY = process.env.ORDISCAN_API_KEY;
  public static readonly ORDINALS_OWNERSHIP_PROVIDERS = process.env.ORDINALS_OWNERSHIP_PROVIDERS || 'ordiscan,subfrost,xverse';
  public static readonly ORDINALS_PROVIDER = process.env.ORDINALS_PROVIDER?.trim().toLowerCase() || 'xverse';
  public static readonly ORDNET_SESSION_TOKEN = process.env.ORDNET_SESSION_TOKEN;
  public static readonly ORDNET_ORDINALS_ADDRESS = process.env.ORDNET_ORDINALS_ADDRESS;
  public static readonly ORDNET_PAYMENT_ADDRESS = process.env.ORDNET_PAYMENT_ADDRESS;
  public static readonly ORDNET_ORDINALS_WIF = process.env.ORDNET_ORDINALS_WIF;
  public static readonly ORDNET_PAYMENT_WIF = process.env.ORDNET_PAYMENT_WIF;
  
  // Application Configuration
  public static readonly BASE_URL = normalizeBaseUrl(process.env.BASE_URL);
  public static readonly NODE_ENV = process.env.NODE_ENV;
  public static readonly NONCE_EXPIRY = Number(process.env.NONCE_EXPIRY) || 300000; // 5 minutes default
  // Header the hosting edge overwrites with the caller's IP, used for rate limits (Railway: x-real-ip).
  public static readonly CLIENT_IP_HEADER = process.env.CLIENT_IP_HEADER;
  
  // Dynamic Role Management Configuration
  public static readonly DYNAMIC_ROLE_CRON = (() => {
    const cronValue = process.env.DYNAMIC_ROLE_CRON || 'EVERY_6_HOURS';
    
    // Map common values to CRON expressions for backward compatibility
    const cronMap: Record<string, string> = {
      'EVERY_1_MINUTE': '* * * * *',
      'EVERY_6_HOURS': '0 */6 * * *',
      'EVERY_12_HOURS': '0 */12 * * *',
      'EVERY_DAY_AT_MIDNIGHT': '0 0 * * *',
      'EVERY_4_HOURS': '0 */4 * * *',
      'EVERY_HOUR': '0 * * * *',
      'EVERY_1_HOUR': '0 * * * *', // Same as EVERY_HOUR for consistency
    };
    
    return cronMap[cronValue] || cronValue; // Use mapping if exists, otherwise use as-is
  })();
  
  // Runtime flags
  public static readonly IS_TEST = process.env.NODE_ENV === 'test' || process.env.JEST_WORKER_ID !== undefined;
  
  /** The frontend origin that wallet proofs are bound to. */
  public static requireBaseUrl(): string {
    if (!this.BASE_URL) throw new Error('BASE_URL is not configured, so wallet proofs cannot be checked.');
    return this.BASE_URL;
  }

  /**
   * Validate required environment variables
   * Call this during application startup
   */
  public static validate(): void {
    const requiredVars = [
      { name: 'DATA_SUPABASE_URL', value: this.DATA_SUPABASE_URL },
      { name: 'DATA_SUPABASE_ANON_KEY', value: this.DATA_SUPABASE_ANON_KEY },
      { name: 'DB_SUPABASE_URL', value: this.DB_SUPABASE_URL },
      { name: 'DB_SUPABASE_KEY', value: this.DB_SUPABASE_KEY },
    ];

    const missing = requiredVars.filter(v => !v.value);
    if (missing.length > 0) {
      throw new Error(`Missing required environment variables: ${missing.map(v => v.name).join(', ')}`);
    }

    // Verification links, wallet-proof origins and CORS all derive from BASE_URL.
    if (this.NODE_ENV === 'production' && !/^https:\/\/[^/]+$/.test(this.BASE_URL || '')) {
      throw new Error('BASE_URL must be the frontend\'s https:// origin, for example https://bouncer.example.com');
    }

    // Warn about optional Discord variables if Discord is enabled (only in development)
    if (this.DISCORD_ENABLED && (!this.DISCORD_BOT_TOKEN || !this.DISCORD_CLIENT_ID)) {
      if (this.NODE_ENV === 'development') {
        AppLogger.warn('Discord is enabled but DISCORD_BOT_TOKEN or DISCORD_CLIENT_ID is missing', 'EnvironmentConfig');
      }
    }
  }
}
