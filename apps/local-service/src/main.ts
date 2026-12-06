
import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { AddressInfo } from 'node:net';

import { AppModule } from './app.module';
import { installLifecycle, shutdown } from './lifecycle';

/**
 * Electron `utilityProcess` içinde çalışırken ana süreçle mesajlaşma kanalı.
 * Normal Node.js altında tanımsızdır.
 */
interface ParentPort {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (event: { data: unknown }) => void): void;
}

const parentPort = (process as unknown as { parentPort?: ParentPort })
  .parentPort;

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);

  // Editöre açılan SQL dosyaları 20 MB'a kadar olabilir; Express'in 100 KB
  // varsayılanı bunları "request entity too large" ile reddeder.
  app.useBodyParser('json', { limit: '32mb' });

  // Ctrl+C, Electron kapanışı ya da ebeveyn sürecin ölümü: tek kapanış yolu
  // (havuzlar, tüneller, Java köprüsü kapanır, port serbest kalır).
  installLifecycle(app, parentPort);

  // Ek geliştirme origin'leri virgülle ayrılarak verilebilir
  // (ör. TUKAKA_ALLOWED_ORIGINS=http://127.0.0.1:5273).
  const allowedOrigins = [
    'http://localhost:5173',
    'http://127.0.0.1:5173',
    ...(process.env.TUKAKA_ALLOWED_ORIGINS ?? '')
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean),
  ];

  app.enableCors({
    origin: (
      origin: string | undefined,
      callback: (error: Error | null, allow?: boolean) => void,
    ) => {
      if (!origin || allowedOrigins.includes(origin)) {
        callback(null, true);
        return;
      }

      callback(new Error('Origin not allowed by CORS'), false);
    },
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  // 0 verilirse işletim sistemi boş bir port seçer (paketlenmiş uygulama).
  const requestedPort = Number(process.env.LOCAL_SERVICE_PORT ?? 4317);

  try {
    await app.listen(requestedPort, '127.0.0.1');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
      throw new Error(
        `Port ${requestedPort} is already in use (another TUKAKA Local Service may still be running).`,
        { cause: error },
      );
    }
    throw error;
  }

  const { port } = app.getHttpServer().address() as AddressInfo;

  console.log(`TUKAKA Local Service running at http://127.0.0.1:${port}`);

  // Electron ana sürecine hazır olduğunu ve gerçek portu bildir.
  parentPort?.postMessage({ type: 'ready', port });
}

bootstrap().catch((error: unknown) => {
  console.error('TUKAKA Local Service failed to start:', error);

  parentPort?.postMessage({
    type: 'error',
    message: error instanceof Error ? error.message : String(error),
  });

  // Başlamış modülleri (studio.sqlite vb.) kapatıp çık.
  void shutdown('startup failed', 1);
});
