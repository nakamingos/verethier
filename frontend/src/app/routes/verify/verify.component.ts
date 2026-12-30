import { FormsModule } from '@angular/forms';
import { PixelSelectComponent } from '@/components/pixel-select/pixel-select.component';
import { SolanaWalletService } from '@/services/solana-wallet.service';
import { TezosWalletService } from '@/services/tezos-wallet.service';
import { PrivacyChoicesComponent } from '@/components/privacy-choices/privacy-choices.component';
import { privacyChoiceDraft } from '@/utils/privacy-choice.util';
import { AsyncPipe, NgTemplateOutlet } from '@angular/common';
import { Component, DestroyRef, NgZone, inject } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';

import { BehaviorSubject, Observable, catchError, defer, startWith, firstValueFrom, map, of, tap, switchMap, shareReplay } from 'rxjs';

import { WalletService } from '@/services/wallet.service';
import { BitcoinWalletProvider, BitcoinWalletService } from '@/services/bitcoin-wallet.service';
import { ManualBitcoinSignComponent } from '@/components/manual-bitcoin-sign/manual-bitcoin-sign.component';

import { DecodedData } from '@/models/app.interface';

import { env } from 'src/env/env';
import { sha256, toHex } from 'viem';
import type { GetAccountReturnType } from '@wagmi/core';

import { isBaseAccount, isPhone } from '@/utils/smart-wallet.util';

interface State {
  walletType: 'evm' | 'bitcoin' | 'solana' | 'tezos';
  bitcoinProvider: BitcoinWalletProvider;
  bitcoinStamps?: boolean;
  walletTypes: Array<'evm' | 'bitcoin' | 'solana' | 'tezos'>;
  walletConnecting: boolean;
  walletConnected: boolean;
  connectedAddress: string | null;
  chainId: number | null;
  baseAccount: boolean;
  networkSwitching: boolean;
  messageSigning: boolean;
  verificationSubmitting: boolean;
  messageSigned: boolean;
  messageVerified: boolean;
  successMessage: string | null;
  errorMessage: string | null;
};

@Component({
    selector: 'app-verify',
    imports: [
        AsyncPipe, FormsModule, PixelSelectComponent,
        RouterLink,
        NgTemplateOutlet,
        PrivacyChoicesComponent,
        ManualBitcoinSignComponent
    ],
    providers: [
        BitcoinWalletService
    ],
    templateUrl: './verify.component.html',
    styleUrl: './verify.component.scss'
})
export class VerifyComponent {
  private readonly zone = inject(NgZone);
  private readonly destroyRef = inject(DestroyRef);
  readonly fromMember = new URL(window.location.href).searchParams.get('from') === 'member';

  inactiveLink = false;
  privacyPolicy: any = null;
  privacyChoice: any = null;
  routeData$!: Observable<DecodedData | null>;
  private evmAccount?: GetAccountReturnType;
  private disconnecting = false;
  private errorSource: 'connection' | 'verification' | null = null;

  state$: BehaviorSubject<State> = new BehaviorSubject<State>({
    walletType: 'evm',
    bitcoinProvider: 'xverse',
    walletTypes: ['evm'],
    walletConnecting: false,
    walletConnected: false,
    connectedAddress: null,
    chainId: null,
    baseAccount: false,
    networkSwitching: false,
    messageSigning: false,
    verificationSubmitting: false,
    messageSigned: false,
    messageVerified: false,
    successMessage: null,
    errorMessage: null,
  });

  constructor(
    private route: ActivatedRoute,
    public walletSvc: WalletService,
    private http: HttpClient,
    public bitcoinWalletSvc: BitcoinWalletService,
    public solanaWalletSvc: SolanaWalletService,
    public tezosWalletSvc: TezosWalletService,
  ) {

    // Resolve short links through the backend, while accepting existing encoded links.
    this.routeData$ = this.route.params.pipe(
      switchMap((params: any) => defer(() => {
        this.inactiveLink = false;
        this.setState({errorMessage:null,successMessage:null,messageVerified:false,messageSigned:false});
        const data = this.decodeData(params.data);
        return this.http.post<{ walletTypes: Array<'evm' | 'bitcoin' | 'solana' | 'tezos'>; expiry: number; bitcoinStamps?: boolean; data?: DecodedData; privacy?: any }>(env.apiUrl + '/verification-context', {
        ...(data.userId !== undefined ? { userId: data.userId } : {}),
        ...(data.discordId !== undefined ? { discordId: data.discordId } : {}),
        nonce: data.nonce,
      }).pipe(map(context => {
        this.privacyPolicy = context.privacy || null;
        this.privacyChoice = context.privacy ? privacyChoiceDraft(context.privacy) : null;
        if (!context.walletTypes?.length) throw new Error('No supported wallets for this verification channel.');
        const resolvedData = { ...data, ...context.data, expiry: context.expiry };
        if (!resolvedData.userId || !resolvedData.discordId || !resolvedData.nonce
          || !resolvedData.userTag || !resolvedData.discordName) throw new Error('Missing verification context.');
        this.setState({ walletTypes: context.walletTypes, bitcoinStamps: context.bitcoinStamps === true });
        if (context.walletTypes.includes('bitcoin') && new URL(window.location.href).searchParams.get('wallet') === 'unisat') {
          this.setWalletType('bitcoin', 'unisat');
        } else if (context.walletTypes.includes('solana') && ['solana', 'phantom'].includes(new URL(window.location.href).searchParams.get('wallet') || '')) {
          this.setWalletType('solana');
        } else this.setWalletType(context.walletTypes[0]);
        return resolvedData as DecodedData;
      }));
      }).pipe(catchError((err) => {
        const transient = err instanceof HttpErrorResponse && (err.status === 0 || err.status === 429 || err.status >= 500);
        this.inactiveLink = !transient;
        this.setState({ errorMessage: this.rateLimitMessage(err) || (transient
          ? 'Could not load verification. Check your connection and reload this page to try again.'
          : 'This verification link is no longer active. Please return to Discord and request a new one.') });
        return of(null);
      }), startWith(null))),
      shareReplay({ bufferSize: 1, refCount: true }),
    );

    // Set connected state to local state
    this.walletSvc.connectedState$.pipe(
      tap((account) => {
        this.evmAccount = account;
        if (this.state$.value.walletType !== 'evm') return;
        this.setState({
          walletConnecting: this.disconnecting || account.isConnecting || account.isReconnecting,
          walletConnected: account.isConnected && !account.isReconnecting,
          connectedAddress: account.isConnected ? account.address || null : null,
          chainId: account.isConnected ? account.chainId ?? null : null,
          baseAccount: isBaseAccount(account),
        });
      }),
      takeUntilDestroyed(),
    ).subscribe();
    this.walletSvc.connectionErrors$.pipe(takeUntilDestroyed()).subscribe(errorMessage => {
      const state = this.state$.value;
      if (state.walletType !== 'evm') return;
      // AppKit can repeat CONNECT_SUCCESS while reusing an approved session.
      // Those notifications may clear a picker error, never a signing/API error.
      if (errorMessage === null) {
        if (this.errorSource === 'connection') this.setState({ errorMessage: null });
      } else if (!state.messageSigning && !state.verificationSubmitting && !state.messageVerified
        && this.errorSource !== 'verification') {
        this.setState({ errorMessage }, 'connection');
      }
    });
    this.solanaWalletSvc.address$.pipe(takeUntilDestroyed()).subscribe(address => {
      if (this.state$.value.walletType === 'solana') this.setState({walletConnected:!!address,connectedAddress:address});
    });
    this.tezosWalletSvc.address$.pipe(takeUntilDestroyed()).subscribe(address => {
      if (this.state$.value.walletType === 'tezos') this.setState({ walletConnected: !!address, connectedAddress: address });
    });
    this.bitcoinWalletSvc.address$.pipe(takeUntilDestroyed()).subscribe(address => {
      if (this.state$.value.walletType === 'bitcoin') {
        this.setState({ walletConnected: !!address, connectedAddress: address });
      }
    });
  }

  /**
   * Decodes the given data string and returns the decoded data as a shaped object.
   * @param data - The data string to decode.
   * @returns The decoded data object.
   * @throws Error if the decoding or parsing fails.
   */
  decodeData(data: string): Partial<DecodedData> {
    if (/^[a-f0-9]{64}$/.test(data)) return { nonce: data };
    const decodedData = atob(data);
    if (!decodedData) throw new Error('Failed to decode data');

    const arr = JSON.parse(decodedData);
    if (!arr) throw new Error('Failed to parse decoded data');

    return {
      address: '',  // Will be filled in when wallet is connected
      userId: arr[0],
      userTag: arr[1],
      avatar: arr[2],
      discordId: arr[3],
      discordName: arr[4],
      discordIcon: arr[5],
      nonce: arr[8],
      expiry: arr[9],
    } as DecodedData;
  }

  /**
   * Verifies the provided data by performing the following steps:
   * 1. Checks if the verification has expired.
   * 2. Creates a message to sign using the provided data.
   * 3. Signs the message using the wallet service.
   * 4. Sends the signed message and data to the server for verification.
   *
   * @param data - The decoded data to be verified.
   * @returns A Promise that resolves to void.
   */
  async verify(data: DecodedData): Promise<void> {
    if (!this.state$.value.walletConnected || this.state$.value.walletConnecting || this.state$.value.messageSigning
      || this.state$.value.verificationSubmitting || this.state$.value.messageVerified) return;

    // Check if verification has expired
    const expiry = new Date(data.expiry * 1000).getTime();
    const expired = expiry < Date.now();
    if (expired) return this.setState({ errorMessage: 'This verification link has expired.' });

    try {
      // Set signing state
      this.setState({
        messageSigning: true,
        verificationSubmitting: false,
        messageSigned: false,
        messageVerified: false,
        successMessage: null,
        errorMessage: null,
      });

      const evmAddress = this.state$.value.walletType === 'evm' ? await this.waitForWallet(() => this.walletSvc.syncConnectedAccount(), data.expiry) : undefined;
      // Create message to sign
      const domain = {
        name: 'Bouncer',
        version: '2',
        chainId: this.state$.value.walletType === 'evm' ? await this.waitForWallet(() => this.walletSvc.getSigningChainId(), data.expiry) : 1,
      };

      const types = {
        Verification: [
          { name: 'Purpose', type: 'string' },
          { name: 'Domain', type: 'string' },
          { name: 'WalletAddress', type: 'address' },
          { name: 'Nonce', type: 'string' },
          { name: 'Expiry', type: 'uint256' },
        ]
      };

      const message = {
        Purpose: 'Verify wallet ownership',
        Domain: data.signingOrigin || window.location.origin,
        WalletAddress: evmAddress,
        Nonce: data.nonce,
        Expiry: data.expiry,
      };

      const choice = this.privacyChoice ? { epoch: this.privacyChoice.epoch, share: this.privacyChoice.share, exports: this.privacyChoice.exports, notice: this.privacyChoice.notice } : undefined;
      if (choice) {
        types.Verification.push({ name: 'ConsentHash', type: 'bytes32' });
        (message as any).ConsentHash = sha256(toHex(JSON.stringify([data.nonce, JSON.stringify(choice)])));
      }
      const typedData = {
        types,
        domain,
        message,
        primaryType: 'Verification',
      };

      let proof: { signature: string; address: string };
      let verificationData = { ...data, ...(this.state$.value.walletType === 'evm' ? { chainId: domain.chainId, proofVersion: 2 as const } : {}), ...(choice ? { privacy: choice } : {}), walletType: this.state$.value.walletType };
      if (verificationData.walletType === 'solana') {
        const address = await this.waitForWallet(() => this.solanaWalletSvc.syncConnectedAccount(), data.expiry);
        const challenge = await firstValueFrom(this.http.post<{address:string;message:string;expiry:number}>(env.apiUrl+'/solana-challenge',{userId:data.userId,discordId:data.discordId,nonce:data.nonce,address,...(choice?{privacy:choice}:{})}));
        proof = await this.waitForWallet(() => this.solanaWalletSvc.signMessage(challenge.address,challenge.message), challenge.expiry);
        verificationData = {...verificationData,expiry:challenge.expiry};
      } else if (verificationData.walletType === 'tezos') {
        const address = this.state$.value.connectedAddress, publicKey = this.tezosWalletSvc.publicKey;
        if (!address || !publicKey) throw new Error('Connect your Tezos wallet first.');
        const challenge = await firstValueFrom(this.http.post<{ address: string; message: string; expiry: number }>(env.apiUrl + '/tezos-challenge', {
          userId: data.userId, discordId: data.discordId, nonce: data.nonce, address, publicKey, ...(choice ? { privacy: choice } : {}),
        }));
        proof = await this.waitForWallet(() => this.tezosWalletSvc.signMessage(challenge.address, challenge.message), challenge.expiry);
        verificationData = { ...verificationData, expiry: challenge.expiry };
      } else if (verificationData.walletType === 'bitcoin') {
        const address = await this.waitForWallet(() => this.bitcoinWalletSvc.syncConnectedAccount(), data.expiry);
        const challenge = await firstValueFrom(this.http.post<{ address: string; message: string; expiry: number }>(env.apiUrl + '/bitcoin-challenge', {
          userId: data.userId, discordId: data.discordId, nonce: data.nonce, address, ...(choice ? { privacy: choice } : {}),
        }));
        proof = await this.waitForWallet(() => this.bitcoinWalletSvc.signMessage(challenge.address, challenge.message), challenge.expiry);
        verificationData = { ...verificationData, expiry: challenge.expiry };
      } else {
        proof = await this.waitForWallet(() => this.walletSvc.signTypedMessage(typedData), data.expiry);
      }
      const { signature, address } = proof;
      
      if (!signature) {
        return this.setState({
          messageSigning: false,
          verificationSubmitting: false,
          messageSigned: false,
          messageVerified: false,
          successMessage: null,
          errorMessage: 'Failed to sign message'
        });
      }

      // Keep the action locked while the verification request is in flight.
      this.setState({
        messageSigning: false,
        verificationSubmitting: true,
        messageSigned: true,
      });

      await firstValueFrom(
        this.http.post(env.apiUrl + '/verify-signature', {
          data: {
            ...verificationData,
            address
          },
          signature
        }).pipe(
          map((res: any) => {
            if (res.error) {
              this.setState({
                verificationSubmitting: false,
                messageVerified: false,
                successMessage: null,
                errorMessage: res.error
              });
              return;
            }

            this.setState({
              verificationSubmitting: false,
              messageVerified: true,
              successMessage: res?.walletOwnershipTransferred
                ? 'This wallet was previously linked to another Discord account and has now been moved to this account.'
                : null,
              errorMessage: null
            });
            return;
          }),
          catchError((error) => {
            let errorMessage = this.verificationErrorMessage(error);

            if (
              errorMessage.includes('already verified by another user') &&
              this.state$.value.connectedAddress
            ) {
              errorMessage += ` Connected wallet: ${this.formatAddress(this.state$.value.connectedAddress)}.`;
            }
            
            this.setState({
              verificationSubmitting: false,
              messageVerified: false,
              successMessage: null,
              errorMessage
            });
            return of(null);
          })
        )
      );
    } catch (error) {
      this.bitcoinWalletSvc.cancelManualSignature();
      // Handle wallet signing errors
      const errorMessage = error instanceof HttpErrorResponse
        ? this.verificationErrorMessage(error)
        : error instanceof Error ? error.message : 'Failed to sign message with wallet';
      this.setState({ 
        messageSigning: false,
        verificationSubmitting: false,
        messageVerified: false,
        successMessage: null,
        errorMessage
      });
    }
  }

  /**
   * Updates the state of the subject by merging the provided partial state object
   * with the current state.
   *
   * @param state - The partial state object containing the properties to update.
   * @returns void
   */
  setState(state: Partial<State>, errorSource: 'connection' | 'verification' = 'verification'): void {
    if (state.errorMessage?.includes('This verification link is no longer active') || state.errorMessage?.includes('This verification link has expired')) this.inactiveLink = true;
    if (state.errorMessage !== undefined) this.errorSource = state.errorMessage ? errorSource : null;
    this.zone.run(() => this.state$.next({
      ...this.state$.value,
      ...state
    }));
  }

  /** Wait for the wallet for the full signed-link lifetime, including app handoffs. */
  private waitForWallet<T>(request: () => Promise<T>, expiry: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let unregisterDestroy: (() => void) | undefined;
      const finish = (error?: Error, value?: T) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        window.removeEventListener('focus', checkExpiry);
        window.removeEventListener('pageshow', checkExpiry);
        document.removeEventListener('visibilitychange', checkExpiry);
        unregisterDestroy?.();
        if (error) reject(error); else resolve(value as T);
      };
      const checkExpiry = () => {
        if (Date.now() >= expiry * 1000)
          finish(new Error('This verification link has expired. Please return to Discord and request a new one.'));
      };
      if (this.destroyRef.destroyed) { finish(new Error('Verification page closed.')); return; }
      unregisterDestroy = this.destroyRef.onDestroy(() => finish(new Error('Verification page closed.')));
      window.addEventListener('focus', checkExpiry);
      window.addEventListener('pageshow', checkExpiry);
      document.addEventListener('visibilitychange', checkExpiry);
      checkExpiry();
      if (settled) return;
      timer = setTimeout(checkExpiry, Math.max(0, expiry * 1000 - Date.now()));
      try {
        request().then(value => {
          // Returning from a suspended wallet tab can beat its expiry timer.
          checkExpiry();
          if (!settled) finish(undefined, value);
        }, error => finish(error instanceof Error ? error : new Error('The wallet request failed. Please try again.')));
      } catch (error) { finish(error instanceof Error ? error : new Error('The wallet request failed. Please try again.')); }
    });
  }

  private verificationErrorMessage(error: unknown): string {
    const rateLimit = this.rateLimitMessage(error);
    if (rateLimit) return rateLimit;
    if (!(error instanceof HttpErrorResponse)) {
      return error instanceof Error && error.message
        ? error.message : 'Verification failed. Please try again.';
    }

    // HttpClient also rejects HTTP 2xx responses it cannot decode as JSON.
    // A status label such as OK is never an explanation of that failure.
    if (error.status >= 200 && error.status < 300) {
      return 'Bouncer returned an unreadable response. Please reload this page and try again.';
    }
    if (error.status === 0) {
      return 'Could not reach Bouncer. Check your connection and try again.';
    }
    const body = error.error;
    const message = typeof body === 'string' ? body : body?.message;
    if (typeof message === 'string' && message.trim()
      && !/^ok$/i.test(message.trim()) && !message.trim().startsWith('<')) {
      return message;
    }
    return `Verification failed (HTTP ${error.status}). Please try again.`;
  }

  private rateLimitMessage(error: unknown): string | null {
    if (!(error instanceof HttpErrorResponse) || error.status !== 429) return null;
    const seconds = Math.ceil(Math.max(0, ...[
      'Retry-After', 'Retry-After-short', 'Retry-After-medium', 'Retry-After-long',
    ].map(header => Number(error.headers.get(header))).filter(Number.isFinite)));
    const wait = seconds > 0 ? `${seconds} second${seconds === 1 ? '' : 's'}` : 'a moment';
    return `Too many requests right now. Please wait ${wait} and try again.`;
  }

  selectWallet(walletType: 'evm' | 'bitcoin' | 'solana' | 'tezos', bitcoinProvider?: BitcoinWalletProvider): void {
    const state = this.state$.value;
    if (!state.walletTypes.includes(walletType) || state.walletConnecting || state.messageSigning
      || state.verificationSubmitting || state.messageVerified) return;
    this.setWalletType(walletType, bitcoinProvider);
  }

  private setWalletType(walletType: 'evm' | 'bitcoin' | 'solana' | 'tezos', bitcoinProvider?: BitcoinWalletProvider): void {
    const state = this.state$.value;
    this.bitcoinWalletSvc.disconnect();
    this.solanaWalletSvc.disconnect();
    void this.tezosWalletSvc.disconnect();
    const account = walletType === 'evm' ? this.evmAccount : undefined;
    this.setState({ walletType, bitcoinProvider: walletType === 'bitcoin' ? bitcoinProvider || this.bitcoinWalletSvc.preferredProvider() : state.bitcoinProvider,
      walletConnecting: account?.isConnecting || account?.isReconnecting || false,
      walletConnected: !!account?.isConnected && !account.isReconnecting,
      connectedAddress: account?.isConnected ? account.address || null : null,
      chainId: account?.isConnected ? account.chainId ?? null : null,
      baseAccount: !!account && isBaseAccount(account),
      messageSigning: false, verificationSubmitting: false, messageSigned: false, messageVerified: false,
      successMessage: null, errorMessage: null });
  }

  readonly isPhone = isPhone();
  /** The chosen Solana wallet when several are detected; blank uses the first. */
  solanaWallet = '';
  /** The address entered for manual Bitcoin signing. */
  manualAddress = '';

  get evmNetworks() { return this.walletSvc.evmNetworks; }

  async chooseNetwork(chainId: number): Promise<void> {
    const state = this.state$.value;
    if (state.walletType !== 'evm' || !state.walletConnected || state.walletConnecting || state.networkSwitching
      || state.messageSigning || state.verificationSubmitting || state.messageVerified || state.chainId === chainId) return;
    this.setState({ networkSwitching: true, errorMessage: null });
    try {
      this.setState({ chainId: await this.walletSvc.switchNetwork(chainId) });
    } catch (error) {
      this.setState({ errorMessage: error instanceof Error ? error.message : 'Could not switch networks.' }, 'connection');
    } finally {
      this.setState({ networkSwitching: false });
    }
  }

  async disconnect(): Promise<void> {
    const state = this.state$.value;
    if (state.walletType !== 'evm' || !state.walletConnected || state.walletConnecting
      || state.messageSigning || state.verificationSubmitting || state.messageVerified) return;
    this.disconnecting = true;
    this.setState({ walletConnecting: true, errorMessage: null });
    try {
      await this.walletSvc.disconnectWeb3();
      this.evmAccount = undefined;
      this.setState({ walletConnected: false, connectedAddress: null,
        messageSigned: false, successMessage: null });
    } catch {
      this.setState({ errorMessage: 'Could not disconnect your wallet. Please try again.' }, 'connection');
    } finally {
      this.disconnecting = false;
      this.setState({ walletConnecting: false });
    }
  }

  async connect(): Promise<void> {
    if (this.state$.value.walletConnecting || this.state$.value.messageSigning || this.state$.value.verificationSubmitting) return;
    this.setState({ walletConnecting: true, errorMessage: null });
    try {
      if (this.state$.value.walletType === 'bitcoin') await this.bitcoinWalletSvc.connect(this.state$.value.bitcoinProvider, this.state$.value.bitcoinStamps, this.manualAddress);
      else if (this.state$.value.walletType === 'solana') await this.solanaWalletSvc.connect(this.solanaWallet || undefined);
      else if (this.state$.value.walletType === 'tezos') await this.tezosWalletSvc.connect();
      else await this.walletSvc.connect();
    } catch (error) {
      this.setState({ errorMessage: error instanceof Error ? error.message : 'Could not connect your wallet.' });
    } finally {
      this.setState({ walletConnecting: false });
    }
  }

  openUniSatMobile(): void {
    const state = this.state$.value;
    if (state.walletType !== 'bitcoin' || state.bitcoinProvider !== 'unisat' || state.walletConnecting
      || state.messageSigning || state.verificationSubmitting || state.messageVerified) return;
    try { this.bitcoinWalletSvc.openUniSatMobile(); }
    catch (error) { this.setState({ errorMessage: error instanceof Error ? error.message : 'Could not open UniSat.' }); }
  }

  formatAddress(address: string | null): string {
    if (!address) {
      return '';
    }

    return `${address.slice(0, 6)}...${address.slice(-4)}`;
  }
}
