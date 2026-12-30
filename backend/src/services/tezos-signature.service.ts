import { Injectable } from '@nestjs/common';
import { EnvironmentConfig } from '@/config/environment.config';
import { DecodedData } from '@/models/app.interface';
import { privacyChoice, privacyProof } from '@/portal/privacy.service';
import { normalizeTezosAddress, normalizeTezosPublicKey, tezosMessage, verifyTezosMessage } from '@/utils/tezos.util';
import { NonceService } from './nonce.service';
import { DbService } from './db.service';

/** Rule types that need a Tezos wallet. They ship with Tezos holdings checks. */
export const TEZOS_ASSET_TYPES = ['tezos_nft', 'tezos_token'];

@Injectable()
export class TezosSignatureService {
  constructor(
    private readonly nonces: NonceService,
    private readonly db: DbService,
  ) {}

  async createChallenge(userId: string, guildId: string, nonce: string, address: string, publicKey: string, choice?: unknown) {
    if (!EnvironmentConfig.TEZOS_ENABLED) throw new Error('Tezos verification is not enabled.');
    const context = await this.nonces.getActiveNonce(userId, guildId, nonce);
    const rules = context.channelId
      ? await this.db.getRulesByChannel(guildId, context.channelId)
      : await this.db.getRoleMappings(guildId);
    if (!rules.some(rule => TEZOS_ASSET_TYPES.includes(rule.asset_type ?? '')))
      throw new Error('This channel has no Tezos rules.');
    const privacy = choice === undefined ? undefined : privacyChoice(choice);
    const normalized = normalizeTezosAddress(address);
    const key = normalizeTezosPublicKey(normalized, publicKey);
    if (context.expiry === undefined) throw new Error('Invalid Tezos verification challenge.');
    const message = tezosMessage({
      origin: EnvironmentConfig.requireBaseUrl(),
      purpose: 'verification',
      address: normalized,
      nonce: context.nonce,
      expiry: context.expiry,
      ...(privacy !== undefined ? { privacy: privacyProof(privacy) } : {}),
    });
    await this.nonces.saveTezosChallenge(userId, guildId, nonce, {
      address: normalized,
      publicKey: key,
      message,
      ...(privacy !== undefined ? { privacy } : {}),
    });
    return { address: normalized, message, expiry: context.expiry };
  }

  async verify(data: DecodedData, signature: string) {
    if (!EnvironmentConfig.TEZOS_ENABLED) throw new Error('Tezos verification is not enabled.');
    const context = await this.nonces.getActiveNonce(data.userId, data.discordId, data.nonce);
    const address = normalizeTezosAddress(data.address),
      challenge = context.tezosChallenge;
    if (
      !challenge ||
      challenge.address !== address ||
      context.expiry !== data.expiry ||
      data.chainId !== undefined ||
      JSON.stringify(challenge.privacy) !==
        JSON.stringify(data.privacy === undefined ? undefined : privacyChoice(data.privacy))
    )
      throw new Error('Invalid Tezos verification challenge.');
    verifyTezosMessage(address, challenge.publicKey, challenge.message, signature);
    const consumed = await this.nonces.consumeNonce(data.userId, data.discordId, data.nonce);
    if (consumed.tezosChallenge?.message !== challenge.message || consumed.tezosChallenge.address !== address)
      throw new Error('Invalid Tezos verification challenge.');
    return { address, context: consumed };
  }
}
