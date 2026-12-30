import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';

export class MemberLinkDto {
  @IsIn(['evm', 'bitcoin', 'solana', 'tezos']) walletType: 'evm' | 'bitcoin' | 'solana' | 'tezos';
  @IsString() @MaxLength(100) address: string;
  // Tezos only: the account's public key from the wallet, which must hash to the address.
  @IsOptional() @IsString() @MaxLength(200) publicKey?: string;
  @IsOptional() @IsInt() @IsIn([1, 8453, 4663]) chainId?: number;
}
export class MemberProofDto {
  @IsUUID() flow: string;
  @IsString() @MaxLength(32770) signature: string;
  @IsOptional() @IsBoolean() transfer?: boolean;
}
export class MemberRemoveDto {
  @IsString() @MaxLength(100) address: string;
  @IsUUID() requestId: string;
}
export class MemberVerifyDto {
  @Matches(/^\d{17,22}$/) server: string;
  @Matches(/^\d{17,22}$/) channel: string;
}
export class MemberWalletCommunityDto {
  @Matches(/^\d{17,22}$/) server: string;
  @IsString() @MaxLength(100) address: string;
  @IsBoolean() enabled: boolean;
  @IsUUID() request_id: string;
}
