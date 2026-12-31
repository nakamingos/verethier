import { RuleInputError } from '@/utils/rule-input-error';
import { PrivacyService } from './privacy.service';
import {
  ArgumentsHost,
  BadRequestException,
  Body,
  Catch,
  Controller,
  ExceptionFilter,
  Get,
  HttpException,
  Injectable,
  Logger,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
  UseInterceptors,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseFilters,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Request, Response } from 'express';
import { PortalAuthService } from './portal-auth.service';
import { PortalService } from './portal.service';
import {
  PortalActionDto,
  PortalDeleteDto,
  PortalEditDto,
  PortalMessageDto,
  PortalRuleDto,
  PortalSettingsDto,
  PortalWalletBlockDto,
  PortalRoleActionDto,
  PortalWalletAuditDto,
  PortalSetupChannelsDto,
  PortalSetupRecoveryDto,
} from './portal.dto';

@Catch()
export class PortalErrors implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost) {
    const http = host.switchToHttp();
    const response = http.getResponse<Response>();
    if (!(error instanceof RuleInputError) && !(error instanceof HttpException)) {
      const request = http.getRequest?.<Request>();
      const route = request?.route?.path;
      const operation = typeof route === 'string' && /^[a-z0-9_:/-]{1,180}$/i.test(route) ? route : 'unknown';
      const type = error instanceof TypeError ? 'TypeError' : error instanceof Error ? 'Error' : 'Unknown';
      // Stack locations identify the failing code without exposing provider
      // payloads, signing requests, query strings, tokens or raw error messages.
      const heading = error instanceof Error ? `${error.name}: ${error.message}` : '';
      const frames = error instanceof Error && error.stack?.startsWith(heading) ? error.stack.slice(heading.length) : '';
      const location = frames.split('\n').filter(line => /^\s+at\s/.test(line))
        .map(line => line.match(/(?:src|dist)\/[a-z0-9/_.-]+:\d+:\d+/i)?.[0]).find(Boolean);
      Logger.error(`Unexpected portal failure: operation=${operation}; type=${type}; source=${location || 'unknown'}`, 'PortalErrors');
    }
    // Provider/database errors may include URLs or credentials. Never return their raw messages.
    const status = error instanceof RuleInputError ? 400 : error instanceof HttpException ? error.getStatus() : 503;
    const body =
      error instanceof RuleInputError
        ? { message: error.message }
        : error instanceof HttpException
        ? error.getResponse()
        : {
            message:
              'Bouncer could not complete this action. Try again. If it keeps failing, contact a Bouncer operator.',
          };
    response
      .status(status)
      .json(typeof body === 'string' ? { message: body } : body);
  }
}
@Injectable()
export class PortalHeaders implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler) {
    context.switchToHttp().getResponse<Response>().set({
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex, nofollow',
    });
    return next.handle();
  }
}
@Controller('portal')
@UseInterceptors(PortalHeaders)
@UseFilters(PortalErrors)
@Throttle({
  short: { limit: 12, ttl: 1000 },
  medium: { limit: 60, ttl: 10000 },
  long: { limit: 180, ttl: 60000 },
})
export class PortalController {
  constructor(
    private readonly auth: PortalAuthService,
    private readonly portal: PortalService,
    private readonly privacy: PrivacyService,
  ) {}
  @Get('session') async session(@Req() req: Request) {
    const session = await this.auth.session(req, false);
    return {
      user: session?.user || null,
      csrf: session?.csrf || null,
      configured: this.auth.configured,
      operator: !!session && this.privacy.operator(session),
      operator_available: !!session && this.privacy.isOperator(session.user.id),
    };
  }
  @Get('auth/login') login(
    @Res() res: Response,
    @Query('return_to') destination: string,
  ) {
    return this.auth.start(res, destination);
  }
  @Get('auth/callback') async callback(
    @Req() req: Request,
    @Res() res: Response,
    @Query('code') code: string,
    @Query('state') state: string,
  ) {
    try {
      await this.auth.callback(req, res, code, state);
    } catch {
      res.redirect(
        `${res.locals?.portalReturnTo === '/member' ? '/member' : '/admin'}?sign_in=failed`,
      );
    }
  }
  @Post('auth/logout') async logout(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    await this.auth.logout(req, res);
    return { ok: true };
  }
  @Get('servers') async servers(@Req() req: Request) {
    return this.portal.servers(await this.auth.session(req));
  }
  @Get('servers/:server') async server(
    @Req() req: Request,
    @Param('server') server: string,
  ) {
    return this.portal.overview(await this.auth.session(req), server);
  }
  @Get('servers/:server/suggestions') async suggestions(
    @Req() req: Request,
    @Param('server') server: string,
    @Query('asset') asset: string,
    @Query('field') field: string,
    @Query('slug') slug = '',
    @Query('key') key = '',
    @Query('contract') contract = '',
    @Query('network') network = 'ethereum',
  ) {
    return this.portal.suggestions(
      await this.auth.session(req),
      server,
      asset,
      field,
      slug,
      key,
      contract,
      network,
    );
  }
  @Get('servers/:server/nft-collection')
  @Throttle({ short: { limit: 2, ttl: 1000 }, medium: { limit: 6, ttl: 10000 }, long: { limit: 20, ttl: 60000 } })
  async nftCollection(@Req() req: Request, @Param('server') server: string,
    @Query('collection') collection: string, @Query('network') network?: string, @Query('contract') contract?: string) {
    return this.portal.nftCollection(await this.auth.session(req), server, collection, network, contract);
  }
  @Post('servers/:server/rules') async create(
    @Req() req: Request,
    @Param('server') server: string,
    @Body() body: PortalRuleDto,
  ) {
    return this.portal.create(await this.mutation(req), server, body);
  }
  @Post('servers/:server/role-actions') async roleAction(
    @Req() req: Request,
    @Param('server') server: string,
    @Body() body: PortalRoleActionDto,
  ) {
    return this.portal.roleAction(await this.mutation(req), server, body);
  }
  @Post('servers/:server/wallet-audit') async walletAudit(
    @Req() req: Request,
    @Param('server') server: string,
    @Body() body: PortalWalletAuditDto,
  ) {
    return this.portal.walletAudit(await this.mutation(req), server, body);
  }
  @Post('servers/:server/rules/:id/duplicate') async duplicate(
    @Req() req: Request, @Param('server') server: string, @Param('id') id: string, @Body() body: PortalEditDto,
  ) { return this.portal.duplicate(await this.mutation(req), server, id, body); }
  @Post('servers/:server/rules/:id/edit') async edit(
    @Req() req: Request,
    @Param('server') server: string,
    @Param('id') id: string,
    @Body() body: PortalEditDto,
  ) {
    return this.portal.edit(await this.mutation(req), server, id, body);
  }
  @Post('servers/:server/rules/:id/delete') async remove(
    @Req() req: Request,
    @Param('server') server: string,
    @Param('id') id: string,
    @Body() body: PortalDeleteDto,
  ) {
    return this.portal.remove(
      await this.mutation(req),
      server,
      id,
      body.version,
      body.request_id,
    );
  }
  @Post('servers/:server/actions/:id/reverse') async reverse(
    @Req() req: Request,
    @Param('server') server: string,
    @Param('id') id: string,
    @Body() body: PortalActionDto,
  ) {
    if (!/^[a-f0-9-]{36}$/i.test(id))
      throw new BadRequestException('Invalid action ID.');
    return this.portal.reverse(
      await this.mutation(req),
      server,
      id,
      body.request_id,
    );
  }
  @Post('servers/:server/settings') async settings(
    @Req() req: Request,
    @Param('server') server: string,
    @Body() body: PortalSettingsDto,
  ) {
    return this.portal.saveSettings(await this.mutation(req), server, body);
  }
  @Post('servers/:server/message') async message(
    @Req() req: Request,
    @Param('server') server: string,
    @Body() body: PortalMessageDto,
  ) {
    return this.portal.message(await this.mutation(req), server, body);
  }
  @Post('servers/:server/setup/check') async checkSetup(@Req() req: Request, @Param('server') server: string) {
    return this.portal.checkSetup(await this.mutation(req), server);
  }
  @Post('servers/:server/setup/channels/preview') async setupChannels(@Req() req: Request, @Param('server') server: string, @Body() body: PortalSetupChannelsDto) {
    return this.portal.setupChannels(await this.mutation(req), server, body);
  }
  @Post('servers/:server/setup/recover/preview') async setupRecovery(@Req() req: Request, @Param('server') server: string, @Body() body: PortalSetupRecoveryDto) {
    return this.portal.setupRecovery(await this.mutation(req), server, body);
  }
  @Get('servers/:server/setup/:request') async setupRequest(@Req() req: Request, @Param('server') server: string, @Param('request') request: string) {
    return this.portal.setupRequest(await this.auth.session(req), server, request);
  }
  @Post('servers/:server/setup/:request/apply') async applySetup(@Req() req: Request, @Param('server') server: string, @Param('request') request: string) {
    return this.portal.setupRequest(await this.mutation(req), server, request, true);
  }
  @Get('servers/:server/activity') async activity(
    @Req() req: Request,
    @Param('server') server: string,
    @Query('page') page = '1',
    @Query('kind') kind = 'roles',
    @Query('sort') sort = 'desc',
    @Query('limit') limit = '20',
  ) {
    if (
      !/^\d+$/.test(page) ||
      Number(page) < 1 ||
      Number(page) > 10000 ||
      !['roles', 'changes', 'jobs'].includes(kind) ||
      !['asc', 'desc'].includes(sort) ||
      !['10', '20', '50', '100'].includes(limit)
    )
      throw new BadRequestException('Invalid page.');
    return this.portal.activity(
      await this.auth.session(req),
      server,
      Number(page),
      kind,
      sort as 'asc' | 'desc',
      Number(limit),
    );
  }
  @Get('servers/:server/members') async members(
    @Req() req: Request,
    @Param('server') server: string,
    @Query('query') query = '',
  ) {
    return this.portal.memberSuggestions(
      await this.auth.session(req),
      server,
      query,
    );
  }
  @Get('servers/:server/members/:id') async member(
    @Req() req: Request,
    @Param('server') server: string,
    @Param('id') id: string,
  ) {
    return this.portal.member(await this.auth.session(req), server, id, false);
  }
  @Post('servers/:server/members/:id/check') async check(
    @Req() req: Request,
    @Param('server') server: string,
    @Param('id') id: string,
    @Body() body: PortalActionDto,
  ) {
    return this.portal.member(await this.mutation(req), server, id, true);
  }
  @Post('servers/:server/members/:id/fix') async fix(
    @Req() req: Request,
    @Param('server') server: string,
    @Param('id') id: string,
    @Body() body: PortalActionDto,
  ) {
    return this.portal.fix(
      await this.mutation(req),
      server,
      id,
      body.request_id,
    );
  }
  @Post('servers/:server/members/:id/wallet-block') async walletBlock(
    @Req() req: Request,
    @Param('server') server: string,
    @Param('id') id: string,
    @Body() body: PortalWalletBlockDto,
  ) {
    return this.portal.walletBlock(await this.mutation(req), server, id, body);
  }
  @Post('servers/:server/jobs/:id/retry') async retry(
    @Req() req: Request,
    @Param('server') server: string,
    @Param('id') id: string,
    @Body() body: PortalActionDto,
  ) {
    if (!/^[a-f0-9-]{36}$/i.test(id))
      throw new BadRequestException('Invalid job ID.');
    return this.portal.retryJob(
      await this.mutation(req),
      server,
      id,
      body.request_id,
    );
  }
  private async mutation(req: Request) {
    const session = await this.auth.session(req);
    this.auth.assertMutation(req, session);
    return session;
  }
}
