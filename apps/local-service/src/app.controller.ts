
import { Controller, Get, HttpCode, NotFoundException, Post, Query } from '@nestjs/common';
import { AppService } from './app.service';
import { Public } from './auth/public.decorator';
import { SESSION_TOKEN_ENV } from './auth/session-token.guard';
import { shutdown } from './lifecycle';

@Controller()
export class AppController {
  constructor(private readonly appService: AppService) {}

  @Public()
  @Get()
  getHello(): string {
    return this.appService.getHello();
  }

  @Public()
  @Get('health')
  getHealth() {
    return this.appService.getHealth();
  }

  /**
   * `?java=false` skips reading the Java bridges' memory (their `rss` is null):
   * the desktop app measures its child processes itself.
   */
  @Get('system/memory')
  getMemory(@Query('java') java?: string) {
    return this.appService.getMemory({ java: java !== 'false' });
  }

  /**
   * Shuts the service down gracefully when Electron quits. Only available (and
   * token-protected) when a session token is configured, i.e. when started by the app.
   */
  @Post('internal/shutdown')
  @HttpCode(202)
  requestShutdown() {
    if (!process.env[SESSION_TOKEN_ENV]?.trim()) {
      throw new NotFoundException();
    }

    // Shut down after the response has been sent.
    setImmediate(() => void shutdown('requested by the app'));
    return { success: true, message: 'Shutting down.' };
  }
}
