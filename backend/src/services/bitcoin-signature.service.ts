import { consentCommitment, walletProofOrigin } from '@/utils/wallet-proof.util';
import { PrivacyService, privacyChoice, privacyProof } from '@/portal/privacy.service';
import { Injectable } from '@nestjs/common';
import { Verifier } from 'bip322-js';
import { bitcoinMessage } from '@/utils/bitcoin-message.util';
import { EnvironmentConfig } from '@/config/environment.config';
import { DecodedData } from '@/models/app.interface';
import { normalizeBitcoinAddress, normalizeBitcoinProofAddress, WalletType } from '@/utils/wallet-address.util';
import { TEZOS_ASSET_TYPES } from './tezos-signature.service';
import { DbService } from './db.service';
import { NonceData, NonceService } from './nonce.service';

@Injectable()
export class BitcoinSignatureService {
  constructor(private readonly nonceSvc: NonceService, private readonly dbSvc: DbService, private readonly privacy?: PrivacyService) {}

  async getContext(userId: string | undefined, guildId: string | undefined, nonce: string): Promise<{ walletTypes: WalletType[]; expiry: number; bitcoinStamps?: boolean; data?: DecodedData; privacy?: any }> {
    const context = userId !== undefined || guildId !== undefined
      ? await this.nonceSvc.getActiveNonce(userId ?? '', guildId ?? '', nonce)
      : await this.nonceSvc.getActiveNonceByToken(nonce);
    const rules = context.channelId
      ? await this.dbSvc.getRulesByChannel(context.guildId, context.channelId)
      : await this.dbSvc.getRoleMappings(context.guildId);
    if (!rules.length) throw new Error('No verification rules found for this channel.');
    if (context.expiry === undefined) throw new Error('This verification link has expired. Please request a new one in Discord.');
    const walletTypes: WalletType[] = [];
    if (rules.some(rule => !['ordinal','stamp','counterparty','solana_nft','solana_token',...TEZOS_ASSET_TYPES].includes(rule.asset_type))) walletTypes.push('evm');
    if (rules.some(rule => ['ordinal','stamp','counterparty'].includes(rule.asset_type))) walletTypes.push('bitcoin');
    if (EnvironmentConfig.SOLANA_ENABLED && rules.some(rule => ['solana_nft','solana_token'].includes(rule.asset_type))) walletTypes.push('solana');
    if (EnvironmentConfig.TEZOS_ENABLED && rules.some(rule => TEZOS_ASSET_TYPES.includes(rule.asset_type))) walletTypes.push('tezos');
    return {
      walletTypes,
      // Stamps and Counterparty accept every single-key Bitcoin address type and manual signing.
      bitcoinStamps: rules.some(rule => rule.asset_type === 'stamp' || rule.asset_type === 'counterparty'),
      ...(this.privacy ? {privacy: await this.privacy.policy(context.guildId,context.userId)} : {}),
      expiry: context.expiry,
      ...(context.verificationData ? { data: {
        ...context.verificationData,
        signingOrigin: walletProofOrigin(EnvironmentConfig.requireBaseUrl()),
        address: '',
        userId: context.userId,
        discordId: context.guildId,
        nonce: context.nonce,
        expiry: context.expiry,
      } } : {}),
    };
  }

  async createChallenge(userId: string, guildId: string, nonce: string, address: string, choice?: unknown) {
    const { walletTypes, expiry, bitcoinStamps } = await this.getContext(userId, guildId, nonce);
    if (!walletTypes.includes('bitcoin')) throw new Error('This verification channel does not support Bitcoin verification.');
    const context = await this.nonceSvc.getActiveNonce(userId, guildId, nonce);
    const normalizedAddress = bitcoinStamps ? normalizeBitcoinProofAddress(address) : normalizeBitcoinAddress(address);
    let domain: string;
    try {
      const url = new URL(EnvironmentConfig.BASE_URL ?? '');
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error();
      domain = url.origin;
    } catch { throw new Error('Bitcoin verification is not configured. Set BASE_URL on the backend.'); }
    const message = bitcoinMessage({ purpose: 'verify', origin: domain, address: normalizedAddress, nonce: context.nonce, expiry,
      ...(choice !== undefined ? { consent: consentCommitment(context.nonce, privacyProof(choice)) } : {}) });
    await this.nonceSvc.saveBitcoinChallenge(userId, guildId, nonce, { address: normalizedAddress, message, ...(choice !== undefined ? {privacy:privacyChoice(choice)} : {}) });
    return { address: normalizedAddress, message, expiry };
  }

  async verify(data: DecodedData, signature: string): Promise<{ address: string; context: NonceData }> {
    const context = await this.nonceSvc.getActiveNonce(data.userId, data.discordId, data.nonce);
    const address = normalizeBitcoinProofAddress(data.address);
    const challenge = context.bitcoinChallenge;
    if (!challenge || challenge.address !== address || context.expiry !== data.expiry) throw new Error('Invalid Bitcoin verification challenge.');
    if (JSON.stringify(challenge.privacy) !== JSON.stringify(data.privacy === undefined ? undefined : privacyChoice(data.privacy))) throw new Error('Invalid Bitcoin verification challenge.');
    this.verifyMessage(address, challenge.message, signature);
    // Consume before linking the address, including concurrent submissions of the same proof.
    const consumed = await this.nonceSvc.consumeNonce(data.userId, data.discordId, data.nonce);
    if (consumed.bitcoinChallenge?.message !== challenge.message || consumed.bitcoinChallenge?.address !== address) {
      throw new Error('Invalid Bitcoin verification challenge.');
    }
    return { address, context: consumed };
  }

  verifyMessage(address: string, message: string, signature: string): void {
    try {
      address = normalizeBitcoinProofAddress(address);
      const simple = signature.startsWith('smp') ? signature.slice(3) : signature;
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(simple) || simple.length > 200) throw new Error();
      const bytes = Buffer.from(simple, 'base64');
      if (bytes.toString('base64') !== simple) throw new Error();
      let strict = true;
      if (address.startsWith('bc1p')) {
        // Ordinals remain key-path-only, without script-path or arbitrary witnesses.
        if (bytes[0] !== 1 || ![64,65].includes(bytes[1]) || bytes.length !== bytes[1]+2
          || (bytes[1] === 65 && bytes[66] !== 1)) throw new Error();
      } else if (address.startsWith('1')) {
        // Legacy Stamps wallets use compact Bitcoin signed-message proofs.
        if (bytes.length !== 65 || bytes[0] < 27 || bytes[0] > 34) throw new Error();
      } else if (bytes.length === 65 && bytes[0] >= 27 && bytes[0] <= 42) {
        // Compact signed-message proof. Freewallet and similar wallets use the
        // compressed P2PKH header (31–34) for SegWit addresses, so check that the
        // recovered key owns the address; SegWit headers (35–42) stay strict.
        if (bytes[0] < 31) throw new Error();
        strict = bytes[0] >= 35;
      } else {
        // Restrict BIP-322 witnesses to single-key native/nested P2WPKH.
        const n = bytes[1];
        if (bytes[0] !== 2 || n < 8 || n > 73 || bytes[n+2] !== 33
          || ![2,3].includes(bytes[n+3]) || bytes.length !== n+36) throw new Error();
      }
      // Freewallet's sign dialog turns each line break into CRLF before signing.
      const messages = message.includes('\n') ? [message, message.replace(/\r?\n/g, '\r\n')] : [message];
      if (!messages.some(text => Verifier.verifySignature(address, text, simple, strict))) throw new Error();
    } catch { throw new Error('Invalid Bitcoin signature. Please sign again with the selected Bitcoin address.'); }
  }
}
