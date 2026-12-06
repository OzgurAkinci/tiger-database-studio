
import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { AddressInfo } from 'node:net';

import { AppModule } from './app.module';
import { installLifecycle, shutdown } from './lifecycle';

/**
 * Message channel to the main process when running inside Electron's
 * `utilityProcess`. Undefined under plain Node.js.
 */
interface ParentPort {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (event: { data: unknown }) => void): void;
}

const parentPort = (process as unknown as { parentPort?: ParentPort })
  .parentPort;

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);

  // SQL files opened in the editor can be up to 20 MB; Express's 100 KB
  // default would reject them with "request entity too large".
  app.useBodyParser('json', { limit: '32mb' });

  // Ctrl+C, Electron quitting or the parent process dying: one shutdown path
  // (pools, tunnels and the Java bridge close, the port is released).
  installLifecycle(app, parentPort);

  // Extra development origins can be given, comma-separated
  // (e.g. TUKAKA_ALLOWED_ORIGINS=http://127.0.0.1:5273).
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

  // With 0 the operating system picks a free port (packaged app).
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

  // Tell the Electron main process that the service is ready and which port it uses.
  parentPort?.postMessage({ type: 'ready', port });
}

bootstrap().catch((error: unknown) => {
  console.error('TUKAKA Local Service failed to start:', error);

  parentPort?.postMessage({
    type: 'error',
    message: error instanceof Error ? error.message : String(error),
  });

  // Close the modules already started (studio.sqlite etc.) and exit.
  void shutdown('startup failed', 1);
});
