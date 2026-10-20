import {
  Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post, Req, Res, UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { IsBoolean } from 'class-validator';
import { randomUUID } from 'crypto';
import { Response } from 'express';
import { AuthenticatedRequest, JwtAuthGuard, OptionalJwtAuthGuard } from '../auth/guards';
import { ResolveMissInterceptor, ResolveRateLimitGuard } from './resolve-rate-limit.guard';
import { ShareLink } from './share-link.entity';
import { ShareLinkService } from './share-link.service';

const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL ?? 'https://youpass.vn';
const VISITOR_COOKIE = 'yp_vid';
const VISITOR_COOKIE_MAX_AGE_MS = 365 * 24 * 3600 * 1000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class SetShareLinkStatusDto {
  @IsBoolean()
  enabled!: boolean;
}

type AppRequest = AuthenticatedRequest & { cookies?: Record<string, string> };

@Controller('api')
export class ShareLinkController {
  constructor(private readonly shareLinks: ShareLinkService) {}

  @Post('submissions/:submissionId/share-link')
  @UseGuards(JwtAuthGuard)
  async create(
    @Param('submissionId', ParseUUIDPipe) submissionId: string,
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { link, created } = await this.shareLinks.createOrGet(submissionId, req.user!.id);
    // passthrough: we only set the status; Nest still serializes the returned object as the body
    res.status(created ? HttpStatus.CREATED : HttpStatus.OK);
    return toOwnerDto(link);
  }

  @Get('submissions/:submissionId/share-link')
  @UseGuards(JwtAuthGuard)
  async getForOwner(@Param('submissionId', ParseUUIDPipe) submissionId: string, @Req() req: AppRequest) {
    return toOwnerDto(await this.shareLinks.getForOwner(submissionId, req.user!.id));
  }

  @Patch('share-links/:id')
  @UseGuards(JwtAuthGuard)
  async setStatus(@Param('id') id: string, @Body() body: SetShareLinkStatusDto, @Req() req: AppRequest) {
    return toOwnerDto(await this.shareLinks.setEnabled(id, req.user!.id, body.enabled));
  }

  @Delete('share-links/:id')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(@Param('id') id: string, @Req() req: AppRequest): Promise<void> {
    await this.shareLinks.delete(id, req.user!.id);
  }

  @Get('s/:id')
  // Guards run in order: identify the viewer first (to skip owner views), then apply the rate limit
  @UseGuards(OptionalJwtAuthGuard, ResolveRateLimitGuard)
  @UseInterceptors(ResolveMissInterceptor)
  async resolve(@Param('id') id: string, @Req() req: AppRequest, @Res({ passthrough: true }) res: Response) {
    // No browser/CDN caching: a revocation must take effect on the very next request
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Robots-Tag', 'noindex');

    // Issue the visitorId BEFORE resolving so the first request already marks it (design doc §7.2)
    const cookieVisitorId = req.cookies?.[VISITOR_COOKIE];
    // A tampered or malformed cookie is treated like no cookie, so clients cannot inject arbitrary key material
    const visitorIdIsNew = !cookieVisitorId || !UUID_PATTERN.test(cookieVisitorId);
    const visitorId = visitorIdIsNew ? randomUUID() : cookieVisitorId!;
    if (visitorIdIsNew) {
      // httpOnly: page scripts cannot read it. path: only sent to resolve calls, not to the rest of the API.
      res.cookie(VISITOR_COOKIE, visitorId, {
        httpOnly: true, secure: true, sameSite: 'lax', path: '/api/s', maxAge: VISITOR_COOKIE_MAX_AGE_MS,
      });
    }

    return this.shareLinks.resolve(id, {
      userId: req.user?.id,
      visitorId,
      visitorIdIsNew,
      ip: req.ip ?? '',
      userAgent: req.get('user-agent'),
    });
  }
}

function toOwnerDto(link: ShareLink) {
  return {
    id: link.id,
    url: `${PUBLIC_BASE_URL}/s/${link.id}`,
    status: link.status,
    viewCount: link.viewCount,
    uniqueViewers: link.uniqueViewers,
    createdAt: link.createdAt,
  };
}
