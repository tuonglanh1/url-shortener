import 'reflect-metadata';
import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import { AppModule } from './app.module';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  // Only trust X-Forwarded-For from known proxies, otherwise clients can spoof IPs past the rate limit
  app.set('trust proxy', parseTrustProxy(process.env.TRUST_PROXY ?? 'loopback'));
  // Populates req.cookies; the resolve endpoint reads the anonymous visitor cookie (yp_vid) from it
  app.use(cookieParser());
  // Validates DTOs (class-validator) and rejects unknown body fields instead of silently ignoring them
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }));
  // Runs onApplicationShutdown hooks on SIGTERM, e.g. closing the Redis connection cleanly
  app.enableShutdownHooks();
  await app.listen(Number(process.env.PORT ?? 3000));
}

// Env vars are strings, but Express reads a string as an address list: "1" would mean the IP "1",
// not "one hop". Convert hop counts and booleans to their real types.
function parseTrustProxy(value: string): number | boolean | string {
  if (/^\d+$/.test(value)) return Number(value);
  if (value === 'true' || value === 'false') return value === 'true';
  return value;
}

void bootstrap();
