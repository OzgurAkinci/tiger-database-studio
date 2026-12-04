import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';

import { publicPresets } from './driver-presets';
import {
  CreateJdbcDriverDto,
  DownloadDriverDto,
  MavenArtifactQueryDto,
  UpdateJdbcDriverDto,
} from './dto/jdbc-driver.dto';
import { JdbcDriversService, MAX_JAR_BYTES } from './jdbc-drivers.service';

/** İstek gövdesini (ham bayt) okur; sınırı aşarsa durur. */
function readBody(request: Request, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;

    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new BadRequestException('The file is larger than 200 MB.'));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks)));
    request.on('error', reject);
  });
}

@Controller('drivers')
export class JdbcDriversController {
  constructor(private readonly drivers: JdbcDriversService) {}

  @Get()
  findAll() {
    return this.drivers.findAll();
  }

  /** Veritabanı tiplerine göre önerilen sürücüler. */
  @Get('presets')
  presets() {
    return publicPresets();
  }

  @Get('maven/versions')
  versions(@Query() query: MavenArtifactQueryDto) {
    return this.drivers.listVersions(query.dbType, query);
  }

  @Get(':id')
  findOne(@Param('id', ParseUUIDPipe) id: string) {
    return this.drivers.findOne(id);
  }

  @Post()
  create(@Body() dto: CreateJdbcDriverDto) {
    return this.drivers.create(dto);
  }

  @Patch(':id')
  update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateJdbcDriverDto) {
    return this.drivers.update(id, dto);
  }

  @Delete(':id')
  remove(@Param('id', ParseUUIDPipe) id: string) {
    this.drivers.remove(id);
    return { success: true, message: 'Driver deleted.' };
  }

  /** Maven Central'dan indirir (SHA-1 doğrulamalı). */
  @Post(':id/download')
  download(@Param('id', ParseUUIDPipe) id: string, @Body() dto: DownloadDriverDto) {
    return this.drivers.download(id, dto);
  }

  /** Jar yükleme: gövde dosyanın ham baytlarıdır (application/octet-stream). */
  @Post(':id/files')
  async upload(
    @Param('id', ParseUUIDPipe) id: string,
    @Query('name') name: string,
    @Req() request: Request,
  ) {
    if (!name) throw new BadRequestException('File name is required.');

    const data = await readBody(request, MAX_JAR_BYTES);
    return this.drivers.addFile(id, name, data);
  }

  @Delete(':id/files/:name')
  removeFile(@Param('id', ParseUUIDPipe) id: string, @Param('name') name: string) {
    return this.drivers.removeFile(id, name);
  }

  /** Jar'lardaki java.sql.Driver sınıflarını bulur. */
  @Post(':id/detect')
  detect(@Param('id', ParseUUIDPipe) id: string) {
    return this.drivers.detectDriverClass(id);
  }
}
