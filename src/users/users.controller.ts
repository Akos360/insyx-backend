import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Patch,
  Req,
  Res,
  UseGuards,
  ValidationPipe,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { AuthGuard } from '../auth/auth.guard';
import type { AccessTokenPayload } from '../auth/auth.types';
import { REFRESH_COOKIE_PATH } from '../common/api-version';
import { DeleteAccountDto } from './dto/delete-account.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import { UsersService } from './users.service';

type AuthenticatedRequest = Request & { user: AccessTokenPayload };

@ApiTags('users')
@UseGuards(AuthGuard)
@Controller('users')
export class UsersController {
  constructor(private readonly users: UsersService) {}

  @Get('me')
  @ApiOperation({ summary: 'Get the current user profile' })
  me(@Req() req: AuthenticatedRequest) {
    return this.users.getProfile(req.user.sub);
  }

  // Same tight limit as the auth routes: the export reads every research of the account.
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Get('me/export')
  @ApiOperation({ summary: 'Download all data of the current account as a JSON file (GDPR)' })
  export(@Req() req: AuthenticatedRequest, @Res({ passthrough: true }) res: Response) {
    res.setHeader('Content-Disposition', 'attachment; filename="insyx-data.json"');
    return this.users.exportData(req.user.sub);
  }

  @Patch('me')
  @ApiOperation({ summary: 'Update the current user profile' })
  update(
    @Req() req: AuthenticatedRequest,
    @Body(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }))
    input: UpdateUserDto,
  ) {
    return this.users.updateSelf(req.user.sub, input);
  }

  @Delete('me')
  @HttpCode(204)
  @ApiOperation({
    summary:
      'Delete the current account (confirmed by password, or by email for Google-only accounts) and clear session cookies',
  })
  async remove(
    @Req() req: AuthenticatedRequest,
    @Body(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }))
    confirm: DeleteAccountDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    await this.users.removeConfirmed(req.user.sub, confirm);
    res.clearCookie('access_token', { path: '/' });
    res.clearCookie('refresh_token', { path: REFRESH_COOKIE_PATH });
  }
}
