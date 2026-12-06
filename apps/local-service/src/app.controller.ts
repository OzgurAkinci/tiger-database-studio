
import { Controller, Get, HttpCode, NotFoundException, Post } from '@nestjs/common';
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

  @Get('system/memory')
  getMemory() {
    return this.appService.getMemory();
  }

  /**
   * Electron kapanırken servisi düzgünce kapatır. Yalnızca oturum token'ı
   * tanımlıyken (uygulama başlattığında) vardır ve token ister.
   */
  @Post('internal/shutdown')
  @HttpCode(202)
  requestShutdown() {
    if (!process.env[SESSION_TOKEN_ENV]?.trim()) {
      throw new NotFoundException();
    }

    // Yanıt gönderildikten sonra kapan.
    setImmediate(() => void shutdown('requested by the app'));
    return { success: true, message: 'Shutting down.' };
  }
}
