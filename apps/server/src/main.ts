import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import express from 'express';
import { join } from 'node:path';
import { AppModule } from './app.module';
import { McpHttpService } from './modules/mcp/mcp-http.service';

async function bootstrap() {
  // MCP owns its own body parsing and must stay outside Nest's global prefix,
  // body parser and SessionGuard. Nest's API routes get explicit parsers below.
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bodyParser: false });

  const configService = app.get(ConfigService);
  const port = configService.get<number>('PORT', 3001);
  const apiPrefix = configService.get<string>('API_PREFIX', 'api');

  const server = app.getHttpAdapter().getInstance();
  const mcp = app.get(McpHttpService);
  server.all('/mcp', mcp.middleware());

  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true, limit: '10mb' }));

  app.setGlobalPrefix(apiPrefix);
  app.use(cookieParser());
  app.enableCors({
    origin: configService.get<string>('CORS_ORIGIN', 'http://localhost:5173')?.split(','),
    credentials: true,
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );

  const swaggerConfig = new DocumentBuilder()
    .setTitle('DataCube API')
    .setDescription('DataCube 企业 BI 平台 API')
    .setVersion('0.1')
    .addBearerAuth()
    .build();
  const document = SwaggerModule.createDocument(app, swaggerConfig);
  SwaggerModule.setup(`${apiPrefix}/docs`, app, document);

  const webRoot = configService.get<string>('WEB_ROOT');
  if (webRoot) {
    app.useStaticAssets(join(webRoot, 'assets'), {
      prefix: '/assets',
      immutable: true,
      maxAge: '1y',
    });
    app.useStaticAssets(webRoot, { maxAge: 0 });
  }

  await app.listen(port);
  console.log(`DataCube server listening on http://localhost:${port}/${apiPrefix}`);
  console.log(`Swagger docs: http://localhost:${port}/${apiPrefix}/docs`);
}

void bootstrap();
