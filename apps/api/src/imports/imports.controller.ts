import {
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UnsupportedMediaTypeException,
  UseFilters,
} from '@nestjs/common';
import { type Request } from 'express';
import { type Import } from './import';
import { ImportErrorsFilter } from './import-errors.filter';
import { ImportsService } from './imports.service';

@Controller('imports')
@UseFilters(ImportErrorsFilter)
export class ImportsController {
  constructor(private readonly importsService: ImportsService) {}

  /**
   * Upload como corpo bruto `text/csv` (sem multipart): o próprio request é o stream
   * que vai para o disco. Ex.: `curl -T extrato.csv -H 'Content-Type: text/csv' .../imports`
   */
  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  async create(
    @Req() request: Request,
    @Headers('content-type') contentType: string | undefined,
    @Query('filename') filename: string | undefined,
  ): Promise<Import> {
    if (!contentType?.startsWith('text/csv')) {
      throw new UnsupportedMediaTypeException('Envie o arquivo com Content-Type: text/csv');
    }
    return this.importsService.createImport(request, filename?.slice(0, 255) ?? null);
  }

  @Get(':id')
  async findOne(@Param('id', new ParseUUIDPipe()) id: string): Promise<Import> {
    return this.importsService.getImport(id);
  }
}
