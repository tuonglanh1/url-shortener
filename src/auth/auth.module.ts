import { Global, Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { JwtAuthGuard, OptionalJwtAuthGuard } from './guards';

/**
 * Thin stand-in for YouPass auth: verifies an HS256 bearer token and exposes `req.user = { id: sub }`.
 * Replace with the real auth module when this is merged into the main backend.
 */
@Global()
@Module({
  imports: [JwtModule.register({ secret: process.env.JWT_SECRET ?? 'dev-secret' })],
  providers: [JwtAuthGuard, OptionalJwtAuthGuard],
  exports: [JwtModule, JwtAuthGuard, OptionalJwtAuthGuard],
})
export class AuthModule {}
